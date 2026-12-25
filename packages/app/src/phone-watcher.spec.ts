import { describe, expect, it } from '@gjsify/unit';

import type { BusDevice } from '@phone-bench/host';

import { BusWatcher } from './bus-watcher.js';
import { demoSystems } from './demo-systems.js';
import { PhoneWatcher } from './phone-watcher.js';
import type { ComputerState, DetectedPhone } from './systems-api.js';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function watched(
    answer: () => Promise<readonly DetectedPhone[]>,
    computer: () => ComputerState = () => ({}),
) {
    let reads = 0;
    let time = 0;
    const bus = new BusWatcher(() => []);
    const backend = {
        ...demoSystems(0),
        computer,
        phones: () => {
            reads += 1;
            return answer();
        },
    };
    const phones = new PhoneWatcher(backend, bus, () => time);
    /** The number of reads after a beat at `at`. */
    const beat = async (at: number): Promise<number> => {
        time = at;
        phones.tick();
        await settle();
        return reads;
    };
    return { bus, phones, beat };
}

export default async () => {
    const demo = await demoSystems(0).phones();
    const fine = demo.filter(({ problem }) => problem === undefined);

    await describe('the phone watcher', async () => {
        await it('reads after a change of the bus, not on every beat', async () => {
            const { bus, beat } = await watched(async () => fine);
            expect(await beat(0)).toBe(1);
            expect(await beat(300)).toBe(1);
            expect(await beat(2_100)).toBe(2);
            expect(await beat(6_100)).toBe(3);
            expect(await beat(60_000)).toBe(3);
            bus.devices = [{ name: '1-1', address: 4 } as BusDevice];
            expect(await beat(60_300)).toBe(4);
        });

        await it('looks again while a phone waits for the person', async () => {
            const { beat } = await watched(async () => demo);
            await beat(0);
            const before = await beat(60_000);
            expect(await beat(61_000)).toBe(before);
            expect(await beat(63_100)).toBe(before + 1);
        });

        await it('looks again while a battery is too low', async () => {
            const empty = fine.map((phone) => ({ ...phone, facts: { ...phone.facts, batteryOk: false } }));
            const { beat } = await watched(async () => empty);
            await beat(0);
            const before = await beat(60_000);
            expect(await beat(63_100)).toBe(before + 1);
        });

        await it('leaves the phone alone during an install', async () => {
            const { phones, beat } = await watched(async () => demo);
            phones.pause();
            expect(await beat(0)).toBe(0);
            expect(await beat(60_000)).toBe(0);
            phones.resume();
            expect(await beat(60_300)).toBe(1);
        });

        await it('tells when this computer needs power, and when it has it', async () => {
            let computer: ComputerState = {};
            const { phones, beat } = await watched(
                async () => [],
                () => computer,
            );
            let calls = 0;
            phones.subscribe(() => (calls += 1));
            await beat(0);
            computer = { problem: 'no power' };
            await beat(300);
            expect(calls).toBe(0);
            await beat(3_300);
            expect([calls, phones.computer.problem]).toStrictEqual([1, 'no power']);
            computer = {};
            await beat(6_600);
            expect([calls, phones.computer.problem]).toStrictEqual([2, undefined]);
        });

        await it('tells about a change and about a failure', async () => {
            let fails = false;
            const { phones, beat } = await watched(async () => {
                if (fails) throw new Error('no adb');
                return fine;
            });
            let calls = 0;
            phones.subscribe(() => (calls += 1));
            await beat(0);
            await beat(2_100);
            expect(calls).toBe(1);
            expect(phones.at('1-1')?.port).toBe('1-1');
            fails = true;
            await beat(6_100);
            expect(calls).toBe(2);
            expect(phones.error).toBe('no adb');
            expect(phones.phones.length).toBe(0);
        });
    });
};
