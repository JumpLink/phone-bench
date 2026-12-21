import { describe, expect, it } from '@gjsify/unit';

import {
    ANSWER_MS,
    GuideRun,
    PROFILES,
    findCombo,
    findProfile,
    modeHint,
    modeName,
    usbIdText,
    usbMode,
} from './guide/index.js';
import type { BusEntry, Combo, GuideState } from './guide/index.js';

const entry = (key: string, vendorId: number, productId: number): BusEntry => ({ key, vendorId, productId });
const combo = (profile: string, id: string): Combo => findCombo(findProfile(profile)!, id)!;
const at = (state: GuideState): string => (state.kind === 'step' ? `step ${state.index}` : state.kind);

const DFU = entry('1-2/7', 0x05ac, 0x1227);
const RECOVERY = entry('1-2/7', 0x05ac, 0x1281);

export default async () => {
    await describe('the USB modes', async () => {
        await it('name the mode and only claim a device the id proves', async () => {
            expect(usbIdText({ vendorId: 0x5ac, productId: 0x1227 })).toBe('05ac:1227');
            expect(usbMode({ vendorId: 0x0955, productId: 0x7321 })).toStrictEqual({
                id: 'rcm',
                profile: 'switch',
            });
            expect(usbMode({ vendorId: 0x05c6, productId: 0x9008 })).toStrictEqual({ id: 'edl' });
            expect(usbMode({ vendorId: 0x05ac, productId: 0x1297 })?.id).toBe('ios');
            expect(usbMode({ vendorId: 0x05ac, productId: 0x024f })).toBe(undefined);
        });
    });

    await describe('the device profiles', async () => {
        await it('hold only keys the device has, and draw them at its edge or on its front', async () => {
            for (const profile of PROFILES) {
                const keys = new Set(profile.keys.map((key) => key.id));
                for (const { steps } of profile.combos) {
                    for (const step of steps) {
                        for (const key of step.hold) expect(keys.has(key)).toBe(true);
                    }
                }
                for (const key of profile.keys) {
                    expect(key.x + key.width >= 0 && key.x <= profile.width).toBe(true);
                    expect(key.y + key.height >= 0 && key.y <= profile.height).toBe(true);
                }
            }
        });

        await it('have a text for every step, goal and trap', async () => {
            for (const { combos } of PROFILES) {
                expect(new Set(combos.map((item) => item.id)).size).toBe(combos.length);
                for (const { goal, steps, traps, name } of combos) {
                    expect(name().length > 0 && steps.length > 0).toBe(true);
                    for (const step of steps) expect(step.text().length > 0).toBe(true);
                    for (const mode of [goal, ...traps.map((trap) => trap.mode)]) {
                        if (mode !== undefined) expect(modeName(mode) + modeHint(mode)).toBeTruthy();
                    }
                }
            }
        });
    });

    await describe('a run through the key guide', async () => {
        await it('counts the steps down and then waits for the bus', async () => {
            const run = new GuideRun(combo('iphone4', 'dfu'), [], 0);
            const first = run.observe([], 1);
            expect(first.kind === 'step' && first.secondsLeft).toBe(10);
            expect(at(run.observe([], 10_000))).toBe('step 1');
            expect(at(run.observe([], 25_000))).toBe('waiting');
            expect(at(run.observe([], 25_000 + ANSWER_MS))).toBe('missed');
        });

        await it('is done the moment the device appears, in the middle of a step', async () => {
            const run = new GuideRun(combo('iphone4', 'dfu'), [], 0);
            expect(run.observe([DFU], 12_000)).toStrictEqual({ kind: 'done', mode: 'dfu' });
            expect(run.observe([], 13_000)).toStrictEqual({ kind: 'done', mode: 'dfu' });
        });

        await it('says so when the keys led to the wrong mode', async () => {
            const state = new GuideRun(combo('iphone4', 'dfu'), [], 0).observe([RECOVERY], 9_000);
            expect(state.kind === 'trapped' && state.mode).toBe('recovery');
        });

        await it('ignores what was attached before, but not the same port plugged again', async () => {
            const run = new GuideRun(combo('iphone4', 'dfu'), [DFU], 0);
            expect(at(run.observe([DFU], 1_000))).toBe('step 0');
            expect(at(run.observe([{ ...DFU, key: '1-2/8' }], 2_000))).toBe('done');
        });

        await it('waits for the person on a step without a time, and only there', async () => {
            const run = new GuideRun(combo('switch', 'rcm'), [], 0);
            run.next(1_000);
            expect(at(run.observe([], 1_000))).toBe('step 0');
            expect(at(run.observe([], 60_000))).toBe('step 1');
            run.next(60_000);
            const hold = run.observe([], 61_000);
            expect(hold.kind === 'step' && hold.index === 2 && hold.secondsLeft).toBe(2);
        });

        await it('ends by itself when no USB mode follows', async () => {
            const run = new GuideRun(combo('switch', 'power-off'), [], 0);
            expect(at(run.observe([], 19_000))).toBe('step 0');
            expect(run.observe([], 20_000)).toStrictEqual({ kind: 'done' });
        });
    });
};
