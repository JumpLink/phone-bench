// The phones on the cable and what they say about themselves. Reads only.
//
// SYSFS COMES FIRST. The kernel says which device has an adb or a fastboot
// interface, without opening it. So no adb server starts for an empty bus,
// and every answer belongs to one port.

import { _, fmt, matchPhone, modeHint, modeName, usbMode } from '@phone-bench/core';
import type { PhoneFacts } from '@phone-bench/core';

import { lines, value } from '../fastboot.js';
import type { ProgramResult } from '../program.js';
import { listInterfaces, listUsb, peerPort } from '../sysfs-usb.js';
import type { BusDevice } from '../sysfs-usb.js';
import { parseAdbDevices, parseGetprop } from './adb.js';
import type { AdbDevice } from './adb.js';
import type { DetectedPhone } from './api.js';
import type { SystemsContext } from './seams.js';

/** One question to a phone. A bootloader answers in milliseconds, or never. */
const ASK_MS = 5_000;
/** The first adb command also starts the server. */
const LIST_MS = 15_000;

const ADB = 'ff/42/01';
const FASTBOOT = 'ff/42/03';
const PTP = '06/01/01';

const PLAIN_SERIAL = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Makers of phones: a camera speaks PTP too. */
const PHONE_VENDORS = new Set([
    0x04e8, 0x05c6, 0x0489, 0x0b05, 0x0bb4, 0x0e8d, 0x0fce, 0x1004, 0x12d1, 0x17ef, 0x18d1, 0x19d2, 0x1bbb,
    0x22b8, 0x22d9, 0x2717, 0x2a70, 0x2ae5, 0x2d95,
]);

type Way = 'adb' | 'fastboot' | 'usb';

interface Candidate {
    readonly device: BusDevice;
    readonly way: Way;
    /** What `-s` takes. */
    readonly target: string;
}

/** A phone with what the installer needs to talk to it. */
export interface SeenPhone extends DetectedPhone {
    /** The device number on the bus; a restart changes it. */
    readonly address: number;
    /** What `fastboot -s` and `adb -s` take. */
    readonly target: string;
    /** The serials of everything on the bus, this phone included. */
    readonly serials: readonly string[];
}

/** The lease name of a port. An install holds it, so that nobody asks the phone meanwhile. */
export const portLease = (port: string): string => `usb-${port.replaceAll('.', '_')}`;

function candidates(context: SystemsContext): Candidate[] {
    const bus = listUsb(context.sysfsRoot);
    const found: Candidate[] = [];
    for (const device of bus) {
        const interfaces = listInterfaces(device, context.sysfsRoot);
        const has = (type: string): boolean => interfaces.some((one) => one.type === type);
        const mode = usbMode(device)?.id;
        let way: Way;
        if (has(FASTBOOT)) way = 'fastboot';
        else if (has(ADB)) way = 'adb';
        else if (mode === 'edl' || mode === 'crashdump' || mode === 'download' || mode === 'android') {
            way = 'usb';
        } else if (
            PHONE_VENDORS.has(device.vendorId) &&
            (has(PTP) || interfaces.some(({ label }) => label === 'MTP'))
        ) {
            way = 'usb';
        } else continue;
        // Some phones have no serial or all the same one. Both tools take the port as well.
        // A serial like `usb:1-3` or `product:x` would even choose another phone.
        const unique =
            PLAIN_SERIAL.test(device.serial) &&
            bus.filter(({ serial }) => serial === device.serial).length === 1;
        found.push({ device, way, target: unique ? device.serial : `usb:${device.name}` });
    }
    return found;
}

const YES = new Set(['yes', 'true', '1', 'unlocked', 'flashing_unlocked']);
const NO = new Set(['no', 'false', '0', 'locked', 'flashing_locked', 'oem_locked']);

/** What a variable means; a word the bench does not know is no answer. */
function meaning(answer: string | undefined): boolean | undefined {
    const word = answer?.trim().toLowerCase() ?? '';
    if (YES.has(word)) return true;
    return NO.has(word) ? false : undefined;
}

const slotOf = (answer: string | undefined): 'a' | 'b' | undefined => {
    const slot = answer?.trim().replace(/^_/, '').toLowerCase();
    return slot === 'a' || slot === 'b' ? slot : undefined;
};

const numberOf = (answer: string | undefined): number | undefined => {
    const number = Number.parseInt(answer ?? '', 10);
    return Number.isNaN(number) ? undefined : number;
};

/** Leaves out what the phone did not say. */
const known = <T extends object>(facts: T): T =>
    Object.fromEntries(Object.entries(facts).filter(([, fact]) => fact !== undefined && fact !== '')) as T;

const noPermission = (): string =>
    _(
        'this computer does not let the bench open the phone. Install the udev rules for Android phones (package android-udev-rules or android-sdk-platform-tools-common), then plug it in again.',
    );

type Reading = Pick<DetectedPhone, 'facts' | 'problem'>;

async function readFastboot(
    context: SystemsContext,
    { device, target }: Candidate,
    listing: ProgramResult,
): Promise<Reading> {
    const base: PhoneFacts = known({
        link: 'fastboot',
        serial: device.serial,
        names: [device.product].filter(Boolean),
    });
    const line = listing.stdout
        .split('\n')
        .find((one) => ` ${one} `.includes(` usb:${device.name} `) || one.split(/\s/)[0] === device.serial);
    if (line === undefined || line === '') {
        const why = listing.ok ? _('fastboot does not see the phone; plug it in again') : listing.stderr;
        return { facts: base, problem: why.trim() };
    }
    if (line.includes('no permissions')) return { facts: base, problem: noPermission() };

    let silent = false;
    const ask = async (...names: string[]): Promise<string | undefined> => {
        for (const name of names) {
            if (silent) return undefined;
            const result = await context.run(['fastboot', '-s', target, 'getvar', name], {
                timeoutMs: ASK_MS,
            });
            // Killed by the timeout: one more question would only wait again.
            if (result.status === -1) silent = true;
            const answer = value(lines(result), name);
            if (answer !== undefined && answer !== '') return answer;
        }
        return undefined;
    };
    const product = await ask('product');
    // Motorola says `securestate: flashing_unlocked`, U-Boot and some others `device-state`.
    const locks: (boolean | undefined)[] = [];
    for (const name of ['unlocked', 'device-state', 'securestate']) {
        locks.push(meaning(await ask(name)));
        if (locks.at(-1) !== undefined) break;
    }
    // Denial's install screen speaks fastboot itself and has no word for the lock
    // (github.com/denialwm/phonewave, image/fastboot/fastboot.c, value()).
    const denial = locks.at(-1) === undefined && meaning(await ask('denial-install')) === true;
    // Only the bootloaders of Xiaomi have this number, against going back to older firmware. Others
    // answer that they do not know the variable, or with nothing.
    const xiaomi = numberOf(await ask('anti')) !== undefined;
    const facts = known<PhoneFacts>({
        ...base,
        manufacturer: xiaomi ? 'Xiaomi' : undefined,
        link: meaning(await ask('is-userspace')) === true ? 'fastbootd' : 'fastboot',
        names: [product, device.product].filter((name): name is string => !!name),
        unlocked: locks.at(-1),
        installScreen: denial ? 'denial' : undefined,
        currentSlot: slotOf(await ask('current-slot')),
        slotCount: numberOf(await ask('slot-count')),
        batteryOk: meaning(await ask('battery-soc-ok')),
    });
    return silent
        ? { facts, problem: _('the bootloader does not answer; hold Power until the phone restarts') }
        : { facts };
}

/** What stands in the way in this adb state, or undefined when nothing does. */
function adbProblem(state: string | undefined): string | undefined {
    switch (state) {
        case 'device':
        case 'recovery':
        case 'sideload':
            return undefined;
        case 'unauthorized':
        case 'authorizing':
            return _('the phone asks whether to allow USB debugging. Unlock its screen and confirm.');
        case 'no permissions':
            return noPermission();
        case undefined:
            return _('adb does not see the phone; plug it in again');
        default:
            return fmt(_('adb reports the phone as "{state}"; plug it in again'), { state });
    }
}

async function readAdb(
    context: SystemsContext,
    { device, target }: Candidate,
    listed: readonly AdbDevice[],
): Promise<Reading> {
    const entry =
        listed.find(({ port }) => port === device.name) ??
        listed.find(({ port, serial }) => port === undefined && serial !== '' && serial === device.serial);
    const state = entry?.state;
    const link = state === 'recovery' || state === 'sideload' ? state : 'adb';
    const base = known<PhoneFacts>({
        link,
        serial: device.serial,
        names: [entry?.device, device.product].filter((name): name is string => !!name),
        // A recovery has no shell to ask, but names the maker on the bus: `apollo` alone is two phones.
        ...(link !== 'adb' && { manufacturer: device.manufacturer }),
    });
    const problem = adbProblem(state);
    if (problem !== undefined) return { facts: base, problem };
    // It has no shell; its `device:` label is all it says.
    if (state === 'sideload') return { facts: base };

    const answer = await context.adb.run(['-s', target, 'shell', 'getprop'], { timeoutMs: ASK_MS });
    const props = parseGetprop(answer.stdout);
    if (props.size === 0) {
        // Many recoveries have adb without a shell.
        return state === 'recovery'
            ? { facts: base }
            : { facts: base, problem: _('the phone does not answer adb') };
    }
    const locked = meaning(props.get('ro.boot.flash.locked'));
    const flash = locked === undefined ? undefined : !locked;
    const vbmeta = meaning(props.get('ro.boot.vbmeta.device_state'));
    const slot = slotOf(props.get('ro.boot.slot_suffix'));
    const names = ['ro.product.device', 'ro.build.product', 'ro.product.vendor.device'].map((name) =>
        props.get(name),
    );
    return {
        facts: known<PhoneFacts>({
            ...base,
            names: [...new Set([...names, ...base.names])].filter((name): name is string => !!name),
            manufacturer: props.get('ro.product.manufacturer'),
            model: props.get('ro.product.model'),
            // Two answers that disagree are none.
            unlocked:
                flash === undefined || vbmeta === undefined || flash === vbmeta
                    ? (flash ?? vbmeta)
                    : undefined,
            currentSlot: slot,
            slotCount: slot === undefined ? undefined : 2,
            androidVersion: numberOf(props.get('ro.build.version.release')),
            // Xiaomi's MIUI and HyperOS both set it. For other makers the bench has no such sign yet.
            makerSystem: props.has('ro.miui.ui.version.name') ? true : undefined,
        }),
    };
}

function readUsb({ device }: Candidate): Reading {
    const mode = usbMode(device)?.id;
    const special = mode === 'edl' || mode === 'crashdump' || mode === 'download';
    return {
        facts: known<PhoneFacts>({
            link: 'usb',
            serial: device.serial,
            // The label belongs to the loader in these modes, not to the phone.
            names: special ? [] : [device.product].filter(Boolean),
            manufacturer: special ? undefined : device.manufacturer,
        }),
        problem: special
            ? `${modeName(mode)}. ${modeHint(mode)}`
            : _(
                  'USB debugging is off. Turn it on in the developer options, or start the phone into its bootloader.',
              ),
    };
}

/** Who installs on the phone in this socket. In its bootloader a phone can move to the port's other name. */
export function portHolder(context: SystemsContext, port: string): string | null {
    const peer = peerPort(port, context.sysfsRoot);
    return (
        context.leaseHolder(portLease(port)) ??
        (peer === undefined ? null : context.leaseHolder(portLease(peer)))
    );
}

/**
 * Reads the phones. `ports` limits it to those and skips the lease check: that
 * is for the run that holds the lease itself.
 */
export async function readPhones(context: SystemsContext, ports?: ReadonlySet<string>): Promise<SeenPhone[]> {
    const everything = candidates(context);
    const serials = listUsb(context.sysfsRoot)
        .map(({ serial }) => serial)
        .filter(Boolean);
    const all = everything.filter(({ device }) => ports?.has(device.name) ?? true);
    const holders = new Map(
        ports === undefined ? all.map(({ device }) => [device.name, portHolder(context, device.name)]) : [],
    );
    const free = all.filter(({ device }) => !holders.get(device.name));
    const reads = (way: Way): boolean => free.some((candidate) => candidate.way === way);

    return context.adb.session(async () => {
        const [fastboot, adb] = await Promise.all([
            reads('fastboot')
                ? context.run(['fastboot', 'devices', '-l'], { timeoutMs: LIST_MS })
                : undefined,
            reads('adb') ? context.adb.run(['devices', '-l'], { timeoutMs: LIST_MS }) : undefined,
        ]);
        const listed = parseAdbDevices(adb?.stdout ?? '');
        const read = async (candidate: Candidate): Promise<Reading> => {
            const holder = holders.get(candidate.device.name);
            if (holder) {
                return {
                    facts: known<PhoneFacts>({
                        link: candidate.way,
                        serial: candidate.device.serial,
                        names: [],
                    }),
                    problem: fmt(_('another run uses the phone: {holder}'), { holder }),
                };
            }
            if (candidate.way === 'usb') return readUsb(candidate);
            if (candidate.way === 'fastboot') {
                return readFastboot(context, candidate, fastboot as ProgramResult);
            }
            if (adb?.ok === false && listed.length === 0) {
                const { facts } = await readAdb(context, candidate, []);
                return { facts, problem: adb.stderr.trim() || _('adb does not work on this computer') };
            }
            return readAdb(context, candidate, listed);
        };
        return Promise.all(
            all.map(async (candidate) => {
                const reading = await read(candidate);
                return {
                    port: candidate.device.name,
                    address: candidate.device.address,
                    target: candidate.target,
                    serials,
                    match: matchPhone(reading.facts, context.models),
                    ...reading,
                };
            }),
        );
    });
}

/** The phones for a frontend. */
export async function listPhones(context: SystemsContext): Promise<DetectedPhone[]> {
    return (await readPhones(context)).map(({ port, facts, match, problem }) => ({
        port,
        facts,
        match,
        ...(problem !== undefined && { problem }),
    }));
}
