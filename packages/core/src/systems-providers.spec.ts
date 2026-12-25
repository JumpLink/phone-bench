import { describe, expect, it } from '@gjsify/unit';

import {
    DENIAL_BOOT,
    DENIAL_IMAGES,
    E_OS_MATA,
    E_OS_SHARK,
    LINEAGEOS_SHARK,
    NURA,
} from './systems-providers.samples.js';
import { PHONE_MODELS as EXPORTED_MODELS } from './index.js';
import {
    PHONE_MODELS,
    PINNED_KEYS,
    PROVIDERS,
    checkSteps,
    findProvider,
    matchPhone,
    offerOf,
    planInstall,
    requireReady,
    sideloadOrder,
} from './systems/index.js';
import { LINEAGEOS_PHONES } from './systems/providers/data/lineageos.js';
import type { InstallStep, PhoneFacts, PhoneModel, Release, SystemProvider } from './systems/index.js';

const facts: PhoneFacts = { link: 'fastboot', names: [], unlocked: true, currentSlot: 'a' };

const model = (codename: string): PhoneModel => PHONE_MODELS.find((one) => one.codename === codename)!;
const provider = (id: string): SystemProvider => findProvider(PROVIDERS, id)!;

const NO_FILES: Release = {
    system: 'nura',
    codename: '',
    version: '',
    channel: '',
    date: '',
    files: [],
};

/** One line for each step, without the words for a person. */
const outline = (steps: readonly InstallStep[]): string[] =>
    steps.map((step) => {
        switch (step.kind) {
            case 'flash':
                return `flash ${step.partition} ${step.file}`;
            case 'erase':
                return `erase ${step.partition}`;
            case 'reboot':
                return `reboot ${step.to}`;
            case 'person':
                return step.until === undefined ? 'person' : `person until ${step.until}`;
            default:
                return `${step.kind} ${step.file}`;
        }
    });

const LINEAGE_URL = 'https://download.lineageos.org/api/v2/devices/shark/builds';
const E_URL = (codename: string) => `https://images.ecloud.global/api/v2/devices/${codename}/downloads`;
const NURA_URL = 'https://images.nura.eco/bpo/index.json';
const DENIAL_URL = 'https://packages.denialwm.org/images/boot/index.json.asc';
const DENIAL_FOLDER = 'https://packages.denialwm.org/images/';

/** The made-up release has every file the steps ask for. */
function madeUp(system: SystemProvider, phone: PhoneModel): Release {
    const base = { system: system.info.id, codename: phone.codename, version: '1', channel: 'stable' };
    const empty: Release = { ...base, date: '2026-12-24', files: [] };
    const roles = new Set(
        system.steps(phone, empty, facts).flatMap((step) => ('file' in step ? [step.file] : [])),
    );
    return {
        ...empty,
        files: [...roles].map((role) => ({
            role,
            name: `${role}.img`,
            url: `https://example.org/${role}.img`,
            check: { kind: 'sha256', sha256: 'a'.repeat(64) },
        })),
    };
}

export default async () => {
    await describe('the phones of all systems', async () => {
        await it('are what the package exports, beside the Apple ones', async () => {
            expect(EXPORTED_MODELS).toBe(PHONE_MODELS);
            expect(EXPORTED_MODELS.some(({ codename }) => codename === 'fajita')).toBe(true);
        });
        await it('are told apart by the maker where two makers use one name', async () => {
            const byName = matchPhone({ names: ['apollo'] }, PHONE_MODELS);
            expect(
                byName.kind === 'ambiguous' && byName.models.map(({ vendor }) => vendor).sort(),
            ).toStrictEqual(['Sony', 'Xiaomi']);
            const by = (names: string[], manufacturer: string) => {
                const match = matchPhone({ names, manufacturer }, PHONE_MODELS);
                return match.kind === 'exact' ? match.model.codename : match.kind;
            };
            expect(by(['apollo'], 'Xiaomi')).toBe('apollon');
            expect(by(['apollo', 'apollon'], 'xiaomi')).toBe('apollon');
            expect(by(['apollo'], 'Sony')).toBe('apollo');
            expect(by(['apollo'], 'OnePlus')).toBe('ambiguous');
            // Names that contradict each other stay ambiguous, whoever made the phone.
            expect(by(['apollon', 'fajita'], 'Xiaomi')).toBe('ambiguous');
        });
        await it('are each found by all of their names, and by no other phone', async () => {
            const wrong = PHONE_MODELS.flatMap((phone) =>
                [phone.codename, ...phone.aliases].filter((name) => {
                    const match = matchPhone({ names: [name] }, PHONE_MODELS);
                    return match.kind !== 'exact' || match.model.codename !== phone.codename;
                }),
            );
            // Once as the Sony's codename, once as the Xiaomi's alias.
            expect(wrong).toStrictEqual(['apollo', 'apollo']);
        });
        await it('merge what the projects call one phone', async () => {
            expect(matchPhone({ names: ['oneplus-fajita', 'OnePlus6T'] }, PHONE_MODELS).kind).toBe('exact');
            expect(PHONE_MODELS.filter(({ codename }) => codename.toLowerCase() === 'fp4').length).toBe(1);
        });
        await it('have a system each, and a page for it over https', async () => {
            expect(new Set(PROVIDERS.map(({ info }) => info.id)).size).toBe(PROVIDERS.length);
            for (const phone of PHONE_MODELS) {
                const systems = PROVIDERS.filter((one) => one.supports(phone));
                expect(systems.length > 0).toBe(true);
                expect(systems.every((one) => one.url(phone).startsWith('https://'))).toBe(true);
            }
        });
    });

    await describe('every automatic recipe', async () => {
        const recipes = PROVIDERS.flatMap((system) =>
            PHONE_MODELS.filter(
                (phone) => system.supports(phone) && system.support(phone) === 'automatic',
            ).map((phone) => ({ system, phone })),
        );
        /** Systems without an index: the bench itself pins their files. */
        const PINNED = ['miui'];
        const indexed = recipes.filter(({ system }) => !PINNED.includes(system.info.id));
        await it('without an index has a pinned checksum for each file', async () => {
            const pinned = recipes.filter(({ system }) => PINNED.includes(system.info.id));
            expect(pinned.length > 0).toBe(true);
            for (const { system, phone } of pinned) {
                const releases = system.releases(phone, new Map());
                expect([system.sources(phone).length, releases.length > 0]).toStrictEqual([0, true]);
                for (const release of releases) {
                    expect(release.files.every(({ check }) => check.kind === 'sha256')).toBe(true);
                    expect(() => checkSteps(release, system.steps(phone, release, facts))).not.toThrow();
                }
            }
        });
        await it('is safe to run', async () => {
            for (const { system, phone } of recipes) {
                const release = madeUp(system, phone);
                expect(() => checkSteps(release, system.steps(phone, release, facts))).not.toThrow();
            }
            expect(recipes.length > 0).toBe(true);
        });
        await it('names an index over https, and only pinned keys', async () => {
            for (const { system, phone } of indexed) {
                const sources = system.sources(phone);
                expect(sources.length > 0).toBe(true);
                for (const { url, clearsigned } of sources) {
                    expect(url.startsWith('https://')).toBe(true);
                    expect(clearsigned === undefined || clearsigned in PINNED_KEYS).toBe(true);
                }
            }
        });
        await it('offers nothing from an index that is missing, broken or of another kind', async () => {
            for (const { system, phone } of indexed) {
                for (const body of [
                    undefined,
                    '',
                    '{',
                    '[]',
                    '[null, 3]',
                    '{"releases": 1, "devices": []}',
                ]) {
                    const entries = system.sources(phone).map(({ url }) => [url, body] as const);
                    const bodies = new Map(
                        entries.filter((one): one is [string, string] => one[1] !== undefined),
                    );
                    expect(system.releases(phone, bodies).length).toBe(0);
                }
            }
        });
        await it('never stands beside a reason to be guided', async () => {
            const guided = PROVIDERS.flatMap((system) =>
                PHONE_MODELS.filter(
                    (phone) => system.supports(phone) && system.support(phone) === 'guided',
                ).map((phone) => ({ system, phone })),
            );
            for (const { system, phone } of guided) {
                expect(system.sources(phone).length + system.steps(phone, NO_FILES, facts).length).toBe(0);
                expect(system.notes(phone).length > 0).toBe(true);
            }
        });
    });

    await describe('Omamobile', async () => {
        const omamobile = provider('omamobile');
        await it('warns of the versions that overcharge the Mi 10T Pro', async () => {
            const [warning] = omamobile.notes(model('apollon'));
            expect(warning!.includes('0.7.0')).toBe(true);
            expect(omamobile.url(model('apollon')).includes('OmamobileApollo')).toBe(true);
        });
        await it('says of every phone but the Pixel 7 Pro and that one that there is no download', async () => {
            const without = PHONE_MODELS.filter(
                (phone) => omamobile.supports(phone) && !['cheetah', 'apollon'].includes(phone.codename),
            );
            expect(without.length).toBe(16);
            for (const phone of without) {
                expect(omamobile.notes(phone).join().includes('no download')).toBe(true);
            }
        });
    });

    await describe('LineageOS', async () => {
        const lineageos = provider('lineageos');
        const bodies = new Map([[LINEAGE_URL, LINEAGEOS_SHARK]]);
        await it('reads a build and installs it the way of the wiki', async () => {
            const [release] = lineageos.releases(model('shark'), bodies);
            expect(release!.date).toBe('2026-12-22');
            expect(release!.files.map(({ role, name }) => `${role}: ${name}`)).toStrictEqual([
                'dtbo: dtbo.img',
                'recovery-image: boot.img',
                'package: lineage-22.2-20261222-nightly-shark-signed.zip',
            ]);
            const plan = planInstall(lineageos, model('shark'), release!, facts);
            expect(outline(plan.steps)).toStrictEqual([
                'flash dtbo dtbo',
                'reboot bootloader',
                'flash boot recovery-image',
                'person',
                'person until sideload',
                'sideload package',
                'person',
            ]);
        });
        await it('leaves out a build with a missing image or of another phone', async () => {
            const less = LINEAGEOS_SHARK.replace('"dtbo.img"', '"other.img"');
            expect(lineageos.releases(model('shark'), new Map([[LINEAGE_URL, less]])).length).toBe(0);
            const other = LINEAGEOS_SHARK.replaceAll('-shark-', '-sharky-');
            expect(lineageos.releases(model('shark'), new Map([[LINEAGE_URL, other]])).length).toBe(0);
        });
        await it('asks for the firmware first and warns of another one', async () => {
            const steps = lineageos.steps(model('umi'), madeUp(lineageos, model('umi')), facts);
            expect(outline(steps).slice(0, 3)).toStrictEqual([
                'person',
                'flash recovery recovery-image',
                'reboot recovery',
            ]);
            const warn = (androidVersion: number) =>
                lineageos.warnings!(model('umi'), madeUp(lineageos, model('umi')), {
                    ...facts,
                    model: 'M2001J2G',
                    androidVersion,
                });
            expect(warn(13).length).toBe(0);
            expect(warn(12).length).toBe(1);
        });
        await it('warns when the package brings firmware', async () => {
            const warnings = (codename: string) =>
                lineageos.warnings!(model(codename), madeUp(lineageos, model(codename)), {
                    ...facts,
                    model: 'SKR-A0',
                }).length;
            expect(warnings('fajita')).toBe(2);
            expect(warnings('shark')).toBe(0);
            const steps = lineageos.steps(model('fajita'), madeUp(lineageos, model('fajita')), facts);
            expect(outline(steps).slice(0, 4)).toStrictEqual([
                'person',
                'flash dtbo dtbo',
                'reboot bootloader',
                'flash boot recovery-image',
            ]);
        });
        await it('needs no hand on a phone whose recovery takes an order', async () => {
            const steps = (extra: Partial<PhoneFacts>) =>
                outline(
                    planInstall(lineageos, model('apollon'), madeUp(lineageos, model('apollon')), {
                        ...facts,
                        link: 'adb',
                        ...extra,
                    }).steps,
                );
            const rest = [
                'reboot bootloader',
                'flash recovery recovery-image',
                'erase userdata',
                'erase metadata',
                'reboot sideload',
                'sideload package',
            ];
            expect(steps({ androidVersion: 12, makerSystem: true })).toStrictEqual(rest);
            // Another system can be Android 12 too, on any firmware.
            expect(steps({ androidVersion: 12 })).toStrictEqual(['person', ...rest]);
            expect(steps({ androidVersion: 11, makerSystem: true })).toStrictEqual(['person', ...rest]);
            // A run that stopped in the recovery starts again from the bootloader.
            expect(steps({ link: 'sideload' })).toStrictEqual(['person', ...rest]);
        });
        await it('writes the order the way the recovery reads it', async () => {
            const order = sideloadOrder();
            const text = (from: number, length: number) =>
                String.fromCharCode(...order.slice(from, from + length)).replace(/\0+$/, '');
            expect(order.length).toBe(4096);
            expect(text(0, 32)).toBe('boot-recovery');
            expect(text(32, 32)).toBe('');
            expect(text(64, 4032)).toBe('recovery\n--sideload_auto_reboot\n');
        });
        await it('names the model numbers of its guide unless the phone has one of them', async () => {
            const numbers = (own?: string) =>
                lineageos.warnings!(model('aston'), madeUp(lineageos, model('aston')), {
                    ...facts,
                    ...(own !== undefined && { model: own }),
                }).filter((text) => text.includes('CPH2585, CPH2609, CPH2611'));
            expect([numbers().length, numbers('CPH9999').length]).toStrictEqual([1, 1]);
            expect(numbers('cph2609').length).toBe(0);
        });
        await it('asks for the Android version wherever the package brings firmware', async () => {
            const silent = LINEAGEOS_PHONES.filter(
                ({ recipe }) => recipe?.shipsFirmware === true && recipe.android === undefined,
            );
            expect(silent).toStrictEqual([]);
        });
        await it('leaves phones to the wiki that copy slots or need firmware by model number', async () => {
            for (const codename of ['alioth', 'miatoll', 'vayu']) {
                expect(lineageos.support(model(codename))).toBe('guided');
            }
        });
    });

    await describe('/e/OS', async () => {
        const eOs = provider('e-os');
        await it('takes all images out of the one archive', async () => {
            const [release] = eOs.releases(model('shark'), new Map([[E_URL('shark'), E_OS_SHARK]]));
            const [dtbo, recovery, zip] = release!.files;
            expect(dtbo!.url).toBe(recovery!.url);
            expect(
                [dtbo!.unpack, recovery!.unpack].map((one) => (one as { member: string }).member),
            ).toStrictEqual(
                ['dtbo', 'recovery'].map((name) => `${name}-${zip!.name.replace(/\.zip$/, '.img')}`),
            );
            expect(() => planInstall(eOs, model('shark'), release!, facts)).not.toThrow();
        });
        await it('offers only the newest Android: an older package can bring an older bootloader', async () => {
            const { builds } = JSON.parse(E_OS_SHARK) as { builds: { android_version: number }[] };
            const [build] = builds;
            const newest = Math.max(...builds.map(({ android_version }) => android_version));
            const older = { ...build, android_version: newest - 1, date: '2099-01-01T00:00:00' };
            const all = eOs.releases(
                model('shark'),
                new Map([[E_URL('shark'), JSON.stringify({ builds: [older, ...builds] })]]),
            );
            expect(all.length > 0).toBe(true);
            expect(all.every(({ variant }) => variant === `Android ${newest}`)).toBe(true);
        });
        await it('takes a bare recovery image as it is', async () => {
            const [release] = eOs.releases(model('mata'), new Map([[E_URL('mata'), E_OS_MATA]]));
            expect(release!.files.map(({ role, unpack }) => `${role} ${unpack?.kind}`)).toStrictEqual([
                'recovery-image undefined',
                'package undefined',
            ]);
        });
    });

    await describe('Nura', async () => {
        const nura = provider('nura');
        const bodies = new Map([[NURA_URL, NURA]]);
        await it('offers the newest pair of each release, the stable one first', async () => {
            const releases = nura.releases(model('fajita'), bodies);
            expect(releases.map(({ version, variant }) => `${version} ${variant}`)).toStrictEqual([
                'v26.12 phosh',
                'edge phosh',
            ]);
            const [boot, userdata] = releases[0]!.files;
            expect(boot!.name).toBe(userdata!.name.replace('.img.xz', '-boot.img.xz'));
            expect(outline(planInstall(nura, model('fajita'), releases[0]!, facts).steps)).toStrictEqual([
                'erase dtbo',
                'flash userdata userdata',
                'flash boot boot',
                'reboot system',
            ]);
        });
        await it('never picks a screen for a person', async () => {
            const offer = offerOf(nura, model('beryllium'), bodies);
            expect(offer.support).toBe('guided');
            expect(offer.notes.length).toBe(2);
        });
        await it('refuses a phone on the slot its steps are not written for', async () => {
            const release = madeUp(nura, model('axolotl'));
            for (const currentSlot of ['b', undefined] as const) {
                expect(() =>
                    planInstall(nura, model('axolotl'), release, { ...facts, currentSlot }),
                ).toThrow();
            }
        });
    });

    await describe('Denial', async () => {
        const denial = provider('denial');
        const bodies = new Map([
            [DENIAL_URL, DENIAL_BOOT],
            [DENIAL_FOLDER, DENIAL_IMAGES],
        ]);
        await it('writes the start first and the system from the install screen', async () => {
            const [release] = denial.releases(model('aston'), bodies);
            const [boot, init, root] = release!.files;
            expect(release!.variant).toBe('kernel 2026-12-22');
            expect(boot!.url).toBe('https://packages.denialwm.org/images/boot/aston/boot-599.img.zst');
            expect(init!.name).toBe('init_boot-2026-12-21-210388f.img.zst');
            expect(root!.unpack).toStrictEqual({
                kind: 'zip',
                member: 'denial-mobile-2026.12.20/userdata.img',
            });
            expect(root!.check).toStrictEqual({ kind: 'sha256-file', url: `${root!.url}.sha256` });
            expect(outline(planInstall(denial, model('aston'), release!, facts).steps)).toStrictEqual([
                'person',
                'flash boot boot',
                'flash init_boot init_boot',
                'reboot system',
                'person until installScreen',
                'flash userdata userdata',
                'reboot system',
            ]);
        });
        await it('writes no init_boot where the phone has none', async () => {
            const [release] = denial.releases(model('vili'), bodies);
            expect(release!.files.map(({ role }) => role)).toStrictEqual(['boot', 'userdata']);
        });
        await it('stops when the list no longer fits the table', async () => {
            const changed = DENIAL_BOOT.replaceAll('"bootloader": true', '"bootloader": false');
            const other = new Map([...bodies, [DENIAL_URL, changed]]);
            expect(denial.releases(model('aston'), other).length).toBe(0);
            const undated = new Map([...bodies, [DENIAL_URL, DENIAL_BOOT.replace('"signed"', '"other"')]]);
            expect(denial.releases(model('aston'), undated).length).toBe(0);
            expect(offerOf(denial, model('nx809j'), bodies).support).toBe('guided');
        });
        await it('goes on in its install screen, which answers no lock state', async () => {
            const [release] = denial.releases(model('aston'), bodies);
            const plan = planInstall(denial, model('aston'), release!, facts);
            const match = matchPhone({ names: ['aston'] }, PHONE_MODELS);
            const silent: PhoneFacts = { link: 'fastboot', names: ['aston'] };
            expect(() => requireReady(plan, match, silent)).toThrow();
            expect(() => requireReady(plan, match, { ...silent, installScreen: 'nura' })).toThrow();
            expect(() => requireReady(plan, match, { ...silent, installScreen: 'denial' })).not.toThrow();
            expect(() =>
                requireReady(plan, match, { ...silent, installScreen: 'denial', unlocked: false }),
            ).toThrow();
        });
    });

    await describe('MIUI', async () => {
        const miui = provider('miui');
        const phone = model('apollon');
        const [release] = miui.releases(phone, new Map());

        await it('writes what another system replaced, and never the firmware', async () => {
            expect(outline(planInstall(miui, phone, release!, facts).steps)).toStrictEqual([
                'erase boot',
                'erase metadata',
                'flash vbmeta vbmeta',
                'flash vbmeta_system vbmeta_system',
                'flash dtbo dtbo',
                'flash recovery recovery',
                'flash super super',
                'flash cust cust',
                'flash userdata userdata',
                'flash boot boot',
                'reboot system',
            ]);
        });
        await it('is one download from Xiaomi with a member for each step', async () => {
            const files = release!.files;
            expect(new Set(files.map(({ url }) => url)).size).toBe(1);
            expect(files[0]!.url.startsWith('https://cdnorg.d.miui.com/')).toBe(true);
            const plan = planInstall(miui, phone, release!, facts);
            expect(plan.downloadBytes).toBe(4_960_397_316);
            expect(plan.warnings.some((text) => text.includes('V14.0.4.0.SJDMIXM'))).toBe(true);
            for (const { role, unpack } of files) {
                expect(unpack?.kind === 'tar.gz' && unpack.member.endsWith(`/images/${role}.img`)).toBe(true);
            }
        });
        await it('keeps the name the other lists give the phone', async () => {
            expect(phone.aliases).toContain('apollo');
            expect(offerOf(miui, phone, new Map()).support).toBe('automatic');
            expect(miui.supports(model('umi'))).toBe(false);
        });
    });
};
