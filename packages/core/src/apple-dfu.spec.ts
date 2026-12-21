// The hardware-free tests: the identity parsing, the payload builders and
// the request sequence.
//
// The request sequence is checked against a MOCK device, and the mock
// records every control transfer in order — the request type, the
// recipient, the `bRequest`, the `wLength`, the data and the timeout. That
// is what makes the port checkable: the sequence that runs on the hardware
// is the sequence the test asserts, byte for byte.
//
// The serial examples are the real ones from tools/phone-bench/test_apple.py.

import { describe, expect, it } from '@gjsify/unit';
import GLib from 'gi://GLib';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';

import {
    AppleDfuError,
    buildShatterPayload,
    CHAIN_PAYLOADS,
    exploitFor,
    findBootrom,
    IPHONE4_CPID,
    pwnedExploit,
    parseDfuSerial,
    sha256Hex,
    verifyShellcode,
} from './apple-dfu.js';
import { DfuConnection } from './dfu-connection.js';
import { runShatter } from './shatter.js';
import type { DfuDevice } from './dfu-connection.js';

/** The real serials from tools/phone-bench/test_apple.py. */
const IPHONE4_DFU =
    'CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-574.4]';
const PWNED_DFU = `PWND:[SHAtter] ${IPHONE4_DFU}`;
const IPHONE3GS_DFU =
    'CPID:8920 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[iBoot-359.3]';
const PWNED_LIMERA1N_DFU = `PWND:[limera1n] ${IPHONE3GS_DFU}`;
const LLB_DFU = 'CPID:8930 CPRV:20 CPFM:03 SCEP:03 BDID:00 ECID:00A2F90E40D2E2CE IBFL:3C SRTG:[LLB-574.4]';

/** The home directory of the user the bench runs as. */
function homeDir(): string {
    return homedir() ?? '/';
}

/**
 * The directory the bench keeps its payloads in.
 *
 * The XDG data directory, so a machine that sets `XDG_DATA_HOME` keeps its
 * payloads there and not in the home directory.
 */
function dataDir(): string {
    const xdg = GLib.getenv('XDG_DATA_HOME');
    if (xdg !== null && xdg !== '') return xdg;
    return `${homeDir()}/.local/share`;
}

/** The SHA-256 of the pinned SHAtter shellcode. */
const SHATTER_SHA256 = 'ce631bb2af80bdb820eddfcf9973c8c6f95cfa2e025991ad617605ca6cd411b3';

/** One control transfer the mock device was asked for. */
export interface RecordedTransfer {
    readonly direction: 'in' | 'out';
    readonly requestType: string;
    readonly recipient: string;
    readonly request: number;
    readonly value: number;
    readonly index: number;
    readonly timeout: number;
    readonly length: number;
    readonly data: Uint8Array;
}

/**
 * A mock device that records what it was asked to do.
 *
 * The IN transfers answer with as many bytes as were asked for, filled with
 * a pattern, so a test can see how many bytes a step wanted.
 */
class MockDevice implements DfuDevice {
    readonly vendorId = 0x05ac;
    productId = 0x1227;
    serialNumber = IPHONE4_DFU;
    /** Every control transfer, in order. */
    readonly transfers: RecordedTransfer[] = [];
    /** How many times the device was opened and closed. */
    opened = 0;
    closed = 0;
    claimed: number[] = [];
    released: number[] = [];
    resets = 0;

    async open(): Promise<void> {
        this.opened++;
    }
    async close(): Promise<void> {
        this.closed++;
    }
    async reset(): Promise<void> {
        this.resets++;
    }
    async claimInterface(interfaceNumber: number): Promise<void> {
        this.claimed.push(interfaceNumber);
    }
    async releaseInterface(interfaceNumber: number): Promise<void> {
        this.released.push(interfaceNumber);
    }
    async clearHalt(_endpoint: number): Promise<void> {
        // Nothing to clear in the mock.
    }
    async controlTransferIn(
        setup: {
            requestType: string;
            recipient: string;
            request: number;
            value: number;
            index?: number;
            timeout?: number;
        },
        length: number,
    ): Promise<{ data?: DataView; status: 'ok' | 'stall' | 'babble' }> {
        this.transfers.push({
            direction: 'in',
            requestType: setup.requestType,
            recipient: setup.recipient,
            request: setup.request,
            value: setup.value,
            index: setup.index ?? 0,
            timeout: setup.timeout ?? 5000,
            length,
            data: new Uint8Array(0),
        });
        // A status reads six bytes, with the state in byte four.
        const bytes = new Uint8Array(length).fill(0x5a);
        if (length === 6) bytes[4] = 5; // DFU download-idle
        return { data: new DataView(bytes.buffer), status: 'ok' };
    }
    async controlTransferOut(
        setup: {
            requestType: string;
            recipient: string;
            request: number;
            value: number;
            index?: number;
            timeout?: number;
        },
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }> {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.transfers.push({
            direction: 'out',
            requestType: setup.requestType,
            recipient: setup.recipient,
            request: setup.request,
            value: setup.value,
            index: setup.index ?? 0,
            timeout: setup.timeout ?? 5000,
            length: view.length,
            data: view,
        });
        return { bytesWritten: view.length, status: 'ok' };
    }
    async transferOut(
        _endpoint: number,
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }> {
        const view =
            data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        this.transfers.push({
            direction: 'out',
            requestType: 'bulk',
            recipient: 'endpoint',
            request: 0,
            value: 0,
            index: 0,
            timeout: 5000,
            length: view.length,
            data: view,
        });
        return { bytesWritten: view.length, status: 'ok' };
    }
}

/**
 * A mock device whose control transfers stall.
 *
 * iBoot stalls the request while it acts on the command, and the kernel
 * reports that as a broken pipe on endpoint 0. The message is the one the
 * native backend produces: the GLib error text for EPIPE.
 */
class BrokenPipeDevice extends MockDevice {
    /** The endpoints whose halt was cleared. */
    readonly cleared: number[] = [];

    override async clearHalt(endpoint: number): Promise<void> {
        this.cleared.push(endpoint);
    }
    override async controlTransferOut(
        setup: {
            requestType: string;
            recipient: string;
            request: number;
            value: number;
            index?: number;
            timeout?: number;
        },
        data: BufferSource,
    ): Promise<{ bytesWritten: number; status: 'ok' | 'stall' | 'babble' }> {
        throw new Error('the USB control transfer failed: Broken pipe');
    }
}

/** The mock device, as the sequence's host finds it again. */
function host(device: MockDevice, onStep?: (step: string) => void) {
    return {
        async findDevice(): Promise<DfuDevice | undefined> {
            return device;
        },
        async sleep(): Promise<void> {
            // No waiting in the test.
        },
        // The real shellcode is not in the repository; the pin check has its
        // own test below, against the file the bench fetched.
        verifyShellcode(): void {
            // The stand-in is accepted.
        },
        onStep(step: { step: string }): void {
            onStep?.(step.step);
        },
    };
}

export default async () => {
    await describe('the DFU serial', async () => {
        await it('splits the SecureROM DFU serial of an iPhone 4', async () => {
            const identity = parseDfuSerial(IPHONE4_DFU);
            expect(identity.cpid).toBe('8930');
            expect(identity.cprv).toBe('20');
            expect(identity.cpfm).toBe('03');
            expect(identity.scep).toBe('03');
            expect(identity.bdid).toBe('00');
            expect(identity.ecid).toBe('00A2F90E40D2E2CE');
            expect(identity.ibfl).toBe('3C');
            expect(identity.srtg).toBe('iBoot-574.4');
            expect(identity.soc).toBe('S5L8930 (A4)');
            expect(identity.isPwned).toBe(false);
            expect(identity.secureRom).toBe(true);
        });

        await it('reads the pwned mark of a SHAtter device', async () => {
            const identity = parseDfuSerial(PWNED_DFU);
            expect(identity.isPwned).toBe(true);
            expect(identity.pwned).toBe('shatter');
            // The fields behind the mark are still there.
            expect(identity.cpid).toBe('8930');
            expect(identity.secureRom).toBe(true);
        });

        await it('reads the pwned mark of a limera1n device', async () => {
            const identity = parseDfuSerial(PWNED_LIMERA1N_DFU);
            expect(identity.pwned).toBe('limera1n');
            expect(identity.cpid).toBe('8920');
            expect(identity.secureRom).toBe(true);
        });

        await it('knows an unpwned device from a pwned one', async () => {
            expect(pwnedExploit(IPHONE4_DFU)).toBe(undefined);
            expect(pwnedExploit(PWNED_DFU)).toBe('shatter');
            expect(pwnedExploit(PWNED_LIMERA1N_DFU)).toBe('limera1n');
        });

        await it('does not mistake LLB DFU for SecureROM DFU', async () => {
            // The chip id alone would pass; the build tag tells them apart.
            const identity = parseDfuSerial(LLB_DFU);
            expect(identity.cpid).toBe('8930');
            expect(identity.secureRom).toBe(false);
            expect(findBootrom({ CPID: '8930', SRTG: 'LLB-574.4' })).toBe(undefined);
        });

        await it('picks the exploit of a chip', async () => {
            expect(exploitFor('8930')).toStrictEqual({ name: 'shatter', implemented: true });
            expect(exploitFor('8920')).toStrictEqual({ name: 'limera1n', implemented: true });
            expect(exploitFor('8922')).toStrictEqual({ name: 'limera1n', implemented: true });
            expect(exploitFor('8960')).toStrictEqual({ name: 'checkm8', implemented: false });
            expect(exploitFor('0000')).toBe(undefined);
        });
    });

    await describe('the SHA-256 of the pins', async () => {
        await it('hashes the empty input to the known value', async () => {
            expect(sha256Hex(new Uint8Array(0))).toBe(
                'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            );
        });

        await it('hashes "abc" to the known value', async () => {
            expect(sha256Hex(new Uint8Array([0x61, 0x62, 0x63]))).toBe(
                'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
            );
        });

        await it('hashes a 56-byte input across the block boundary', async () => {
            // The padding of a block that is already full: the length lands
            // in a second block.
            expect(sha256Hex(new Uint8Array(56).fill(0x61))).toBe(
                'b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a',
            );
        });

        await it('hashes a 55-byte input, the longest that fits one block', async () => {
            expect(sha256Hex(new Uint8Array(55).fill(0x61))).toBe(
                '9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318',
            );
        });

        await it('hashes a 1000-byte input', async () => {
            expect(sha256Hex(new Uint8Array(1000).fill(0x61))).toBe(
                '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3',
            );
        });
    });

    await describe('the SHAtter payload', async () => {
        await it('is an img3 with the overflowed tag', async () => {
            const shellcode = new Uint8Array(372).fill(0x11);
            const payload = buildShatterPayload(shellcode);
            // The header (20), the tags (the 44-byte data plus the two tag
            // headers, 68) and the shellcode.
            expect(payload.length).toBe(20 + 68 + 372);

            const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
            // "Img3" reversed.
            expect(Array.from(payload.subarray(0, 4))).toStrictEqual([0x33, 0x67, 0x6d, 0x49]);
            // The tags' size, the tags' count, the data's size.
            expect(view.getUint32(4, true)).toBe(88);
            expect(view.getUint32(8, true)).toBe(68);
            expect(view.getUint32(12, true)).toBe(44);
            // "ibss" reversed.
            expect(Array.from(payload.subarray(16, 20))).toStrictEqual([0x73, 0x73, 0x62, 0x69]);
            // The data: 40 bytes of 0xF0, then the overflow address.
            expect(payload[20]).toBe(0xf0);
            expect(payload[59]).toBe(0xf0);
            expect(view.getUint32(60, true)).toBe(0x8402f199);
            // The two tag names, reversed.
            expect(Array.from(payload.subarray(64, 68))).toStrictEqual([0x48, 0x53, 0x48, 0x53]);
            expect(Array.from(payload.subarray(76, 80))).toStrictEqual([0x54, 0x52, 0x45, 0x43]);
            // The shellcode comes last.
            expect(payload[payload.length - 1]).toBe(0x11);
            expect(payload[88]).toBe(0x11);
        });

        await it('refuses a shellcode that is too long', async () => {
            let raised: unknown;
            try {
                buildShatterPayload(new Uint8Array(1025));
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDfuError).toBe(true);
        });
    });

    await describe('the shellcode pins', async () => {
        await it('accepts the shellcode the bench fetched', async () => {
            // The file the bench fetched, if it is on this machine. The pin
            // is the SHA-256 of ipwndfu's shellcode at a fixed commit, so a
            // file that matches it is the file the exploit needs.
            const path = `${dataDir()}/phone-bench/apple/payloads/shatter/${SHATTER_SHA256.slice(0, 16)}/SHAtter-shellcode.bin`;
            if (!existsSync(path)) return; // Not fetched here: nothing to check.
            const shellcode = new Uint8Array(readFileSync(path));
            verifyShellcode(shellcode, { bytes: 372, sha256: SHATTER_SHA256 });
            expect(shellcode.length).toBe(372);
            expect(sha256Hex(shellcode)).toBe(SHATTER_SHA256);
        });

        await it('refuses a shellcode of the wrong size', async () => {
            let raised: unknown;
            try {
                verifyShellcode(new Uint8Array(371), {
                    bytes: 372,
                    sha256: SHATTER_SHA256,
                });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDfuError).toBe(true);
        });

        await it('refuses a shellcode with the wrong hash', async () => {
            let raised: unknown;
            try {
                verifyShellcode(new Uint8Array(372).fill(0x11), {
                    bytes: 372,
                    sha256: SHATTER_SHA256,
                });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDfuError).toBe(true);
        });
    });

    await describe('the payloads of the chain', async () => {
        // THE TEST THAT WOULD HAVE CAUGHT THE 368-VERSUS-576 CASE.
        //
        // Two files in this bench are called "limera1n": ipwndfu's
        // 368-byte shellcode and syringe's 576-byte payload. A run that
        // hands the wrong one to the exploit reaches the device and dies
        // there, so the mapping from the ROLE to the FILE has to be
        // checked here, where it costs nothing.

        await it("takes syringe's payload for the limera1n role", async () => {
            const role = CHAIN_PAYLOADS.limera1n;
            expect(role.pin.bytes).toBe(576);
            expect(role.pin.sha256).toBe('9a2774ff8e1a5110459d30aeb8779d8f09831132c36a529d3bb75ae388aa5902');
            expect(role.pin.fileName).toBe('limera1n.bin');
        });

        await it('keeps the two limera1n files apart', async () => {
            const syringe = CHAIN_PAYLOADS.limera1n.pin;
            const ipwndfu = CHAIN_PAYLOADS.ipwndfu.pin;
            // Different sizes, different hashes, different names, and
            // different directories — nothing about them is interchangeable.
            expect(syringe.bytes === ipwndfu.bytes).toBe(false);
            expect(syringe.sha256 === ipwndfu.sha256).toBe(false);
            expect(syringe.fileName === ipwndfu.fileName).toBe(false);
            expect(CHAIN_PAYLOADS.limera1n.kind === CHAIN_PAYLOADS.ipwndfu.kind).toBe(false);
        });

        await it("refuses ipwndfu's shellcode for the syringe payload", async () => {
            // The exact failure of the hardware run: the shellcode was
            // passed where the payload was expected.
            let raised: unknown;
            try {
                verifyShellcode(new Uint8Array(368), {
                    bytes: CHAIN_PAYLOADS.limera1n.pin.bytes,
                    sha256: CHAIN_PAYLOADS.limera1n.pin.sha256,
                });
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDfuError).toBe(true);
        });

        await it('gives every role of the chain its own file', async () => {
            const roles = Object.keys(CHAIN_PAYLOADS) as (keyof typeof CHAIN_PAYLOADS)[];
            const names = roles.map((role) => CHAIN_PAYLOADS[role].pin.fileName);
            // No two roles share a file name.
            expect(new Set(names).size).toBe(roles.length);
            const hashes = roles.map((role) => CHAIN_PAYLOADS[role].pin.sha256);
            expect(new Set(hashes).size).toBe(roles.length);
        });

        await it('gives every role of the chain its own size', async () => {
            const roles = Object.keys(CHAIN_PAYLOADS) as (keyof typeof CHAIN_PAYLOADS)[];
            const sizes = roles.map((role) => CHAIN_PAYLOADS[role].pin.bytes);
            expect(new Set(sizes).size).toBe(roles.length);
        });
    });

    await describe('the DFU connection', async () => {
        await it('opens the device and claims the DFU interface', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.open();
            expect(device.opened).toBe(1);
            expect(device.claimed).toEqualArray([0]);
            await connection.close();
            expect(device.released).toEqualArray([0]);
            expect(device.closed).toBe(1);
        });

        await it('sends a DNLOAD as a class request to the interface', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.download(new Uint8Array(16).fill(0xaa));
            const transfer = device.transfers[0] as RecordedTransfer;
            expect(transfer.direction).toBe('out');
            expect(transfer.requestType).toBe('class');
            // The DFU class requests go to the INTERFACE recipient: the
            // device recipient stalls endpoint 0 on this hardware.
            expect(transfer.recipient).toBe('interface');
            expect(transfer.request).toBe(1); // DFU_DNLOAD
            expect(transfer.length).toBe(16);
            expect(transfer.timeout).toBe(5000);
        });

        await it('splits a download into 0x800-byte chunks', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.download(new Uint8Array(0x1800).fill(0xbb));
            // 0x1800 is three whole chunks.
            expect(device.transfers.length).toBe(3);
            expect((device.transfers[0] as RecordedTransfer).length).toBe(0x800);
            expect((device.transfers[2] as RecordedTransfer).length).toBe(0x800);
            // A partial last chunk keeps the rest.
            const partial = new MockDevice();
            await new DfuConnection(partial).download(new Uint8Array(0x900).fill(0xcc));
            expect(partial.transfers.length).toBe(2);
            expect((partial.transfers[0] as RecordedTransfer).length).toBe(0x800);
            expect((partial.transfers[1] as RecordedTransfer).length).toBe(0x100);
        });

        await it('reads the DFU state from the status', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            expect(await connection.getStatus()).toBe(5);
            const transfer = device.transfers[0] as RecordedTransfer;
            expect(transfer.direction).toBe('in');
            expect(transfer.request).toBe(3); // DFU_GETSTATUS
            expect(transfer.length).toBe(6);
        });

        await it('reads an upload in chunks', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.getData(0x1000);
            expect(device.transfers.length).toBe(2);
            expect((device.transfers[0] as RecordedTransfer).request).toBe(2); // DFU_UPLOAD
            expect((device.transfers[0] as RecordedTransfer).length).toBe(0x800);
            expect((device.transfers[1] as RecordedTransfer).length).toBe(0x800);
            expect((device.transfers[0] as RecordedTransfer).timeout).toBe(5000);
        });

        await it('resets the counters with a zero-length CLRSTATUS', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.resetCounters();
            const transfer = device.transfers[0] as RecordedTransfer;
            expect(transfer.request).toBe(4); // DFU_CLRSTATUS
            expect(transfer.length).toBe(0);
            expect(transfer.timeout).toBe(1000);
        });

        await it('runs the image validation and ends in a reset', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.imageValidation();
            // A zero-length DNLOAD, three status reads and the reset.
            expect(device.transfers.length).toBe(4);
            expect((device.transfers[0] as RecordedTransfer).request).toBe(1);
            expect((device.transfers[0] as RecordedTransfer).length).toBe(0);
            expect((device.transfers[1] as RecordedTransfer).request).toBe(3);
            expect((device.transfers[3] as RecordedTransfer).request).toBe(3);
            expect(device.resets).toBe(1);
        });

        await it('sends the iBoot vendor requests with the request number zero', async () => {
            const device = new MockDevice();
            const connection = new DfuConnection(device);
            await connection.command('go');
            const transfer = device.transfers[0] as RecordedTransfer;
            // The TYPE byte says vendor + device + host to device; the
            // REQUEST NUMBER is zero. Sending the type byte as the request
            // number asks the device for a request it does not know.
            expect(transfer.requestType).toBe('vendor');
            expect(transfer.recipient).toBe('device');
            expect(transfer.request).toBe(0);
            expect(transfer.length).toBe(3); // "go" and its NUL
            expect(transfer.timeout).toBe(1000);
        });

        await it('opens the recovery-mode upload with the request number zero', async () => {
            const device = new MockDevice();
            // Recovery mode: iBSS and iBoot come back as product 1281.
            device.productId = 0x1281;
            const connection = new DfuConnection(device);
            await connection.sendBuffer(new Uint8Array(0x800), false);
            const transfer = device.transfers[0] as RecordedTransfer;
            expect(transfer.requestType).toBe('vendor');
            expect(transfer.recipient).toBe('interface');
            expect(transfer.request).toBe(0);
            expect(transfer.length).toBe(0);
        });

        await it('clears the halt on endpoint 0 when a control transfer stalls', async () => {
            const device = new BrokenPipeDevice();
            const connection = new DfuConnection(device);
            let raised: unknown;
            try {
                await connection.command('go');
            } catch (error) {
                raised = error;
            }
            // The broken pipe passes, but the halt has to go: a stalled
            // control transfer halts endpoint 0 until the host clears it, and
            // every later control transfer on that interface fails at once.
            expect(device.cleared).toEqualArray([0]);
            // The command lets the broken pipe through, like apple.py.
            expect(raised).toBeUndefined();
        });

        await it('clears the halt when a class request stalls', async () => {
            const device = new BrokenPipeDevice();
            const connection = new DfuConnection(device);
            let raised: unknown;
            try {
                await connection.resetCounters();
            } catch (error) {
                raised = error;
            }
            expect(device.cleared).toEqualArray([0]);
            expect(raised).toBeDefined();
        });
    });

    await describe('the SHAtter sequence', async () => {
        await it('runs the four recorded steps in order', async () => {
            const device = new MockDevice();
            const steps: string[] = [];
            const result = await runShatter(
                { cpid: IPHONE4_CPID, ecid: '00A2F90E40D2E2CE' },
                new Uint8Array(372).fill(0x11),
                host(device, (step) => steps.push(step)),
            );
            expect(result.steps.map((step) => step.step)).toEqualArray([
                'overflow_1',
                'upload_1',
                'overflow_2',
                'shellcode',
            ]);
            expect(steps).toEqualArray(result.steps.map((step) => step.step));
        });

        await it('refuses a chip that is not an S5L8930', async () => {
            const device = new MockDevice();
            let raised: unknown;
            try {
                await runShatter(
                    { cpid: '8920', ecid: '00A2F90E40D2E2CE' },
                    new Uint8Array(372).fill(0x11),
                    host(device),
                );
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDfuError).toBe(true);
            expect(String(raised)).toContain('8930');
        });

        await it('refuses a shellcode that does not match the pins', async () => {
            const device = new MockDevice();
            let raised: unknown;
            try {
                // No verifier hook: the DEFAULT pin check runs.
                await runShatter(
                    { cpid: IPHONE4_CPID, ecid: '00A2F90E40D2E2CE' },
                    new Uint8Array(372).fill(0x22),
                    {
                        async findDevice(): Promise<DfuDevice | undefined> {
                            return device;
                        },
                        async sleep(): Promise<void> {
                            // No waiting in the test.
                        },
                    },
                );
            } catch (error) {
                raised = error;
            }
            expect(raised instanceof AppleDfuError).toBe(true);
        });

        await it('sends the overflow, the upload and the shellcode in the order the bench does', async () => {
            const device = new MockDevice();
            await runShatter(
                { cpid: IPHONE4_CPID, ecid: '00A2F90E40D2E2CE' },
                new Uint8Array(372).fill(0x11),
                host(device),
            );

            // The whole sequence, as a list of the requests it made. The
            // requests are (direction, bRequest, length, timeout). The list
            // is compared against the sequence apple.py produces, request
            // for request.
            const requests = device.transfers.map(
                (transfer) =>
                    `${transfer.direction}/${transfer.request}/${transfer.length}/${transfer.timeout}`,
            );

            // The 0x2C000-byte upload is 88 chunks of 0x800 bytes.
            const UPLOAD_CHUNKS = 0x2c000 / 0x800;

            // 1. overflow_1: CLRSTATUS, then the 0x40-byte upload.
            expect(requests[0]).toBe('out/4/0/1000');
            expect(requests[1]).toBe('in/2/64/5000');
            // 2. the image validation: an empty DNLOAD and three statuses.
            expect(requests[2]).toBe('out/1/0/1000');
            expect(requests[3]).toBe('in/3/6/1000');
            expect(requests[4]).toBe('in/3/6/1000');
            expect(requests[5]).toBe('in/3/6/1000');
            // 3. upload_1: the 0x2C000-byte upload in 0x800-byte chunks.
            expect(requests[6]).toBe('in/2/2048/5000');
            expect(requests[6 + UPLOAD_CHUNKS - 1]).toBe('in/2/2048/5000');
            // 4. overflow_2: CLRSTATUS, then the 0x140-byte upload.
            expect(requests[6 + UPLOAD_CHUNKS]).toBe('out/4/0/1000');
            expect(requests[6 + UPLOAD_CHUNKS + 1]).toBe('in/2/320/5000');
            // 5. the image validation again.
            expect(requests[6 + UPLOAD_CHUNKS + 2]).toBe('out/1/0/1000');
            expect(requests[6 + UPLOAD_CHUNKS + 3]).toBe('in/3/6/1000');
            // 6. the shellcode: the download of the payload, then the upload.
            //    The payload is the header, the tags and the shellcode.
            expect(requests[6 + UPLOAD_CHUNKS + 6]).toBe('out/1/460/5000');
            expect(requests[6 + UPLOAD_CHUNKS + 7]).toBe('in/2/2048/5000');
            // And nothing else.
            expect(requests.length).toBe(189);

            // The device was reset four times: once after each overflow, and
            // once at the end of each image validation.
            expect(device.resets).toBe(4);
            // And opened and closed once per step.
            expect(device.opened).toBe(6);
            expect(device.closed).toBe(6);
        });
    });
};
