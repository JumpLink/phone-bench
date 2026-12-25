// The devices of the bench: where their keys are and what the combinations do.
//
// Positions are in millimetres on the front view, close enough to find the key
// with a finger. A combination is only listed when it was used on the device
// or its manufacturer documents it.

import { _ } from '../i18n.js';
import type { ModeId } from './modes.js';

export type KeyId = 'power' | 'volume-up' | 'volume-down' | 'home' | 'bixby' | 'alert' | 'rail';

export interface Rect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface Key extends Rect {
    readonly id: KeyId;
    /** A round key, such as the iPhone's Home. */
    readonly round?: boolean;
    /** The key is on the back; the drawing shows it through the phone. */
    readonly back?: boolean;
}

export interface GuideStep {
    readonly text: () => string;
    /** The keys that are down during this step. */
    readonly hold: readonly KeyId[];
    /**
     * How long the step takes. A step without a time waits for the person, so
     * only a step that leaves both hands free may do without one.
     */
    readonly seconds?: number;
}

export interface Trap {
    readonly mode: ModeId;
    readonly hint: () => string;
}

export interface Combo {
    readonly id: string;
    readonly name: () => string;
    /** The mode the device is in afterwards; undefined when it just switches off or restarts. */
    readonly goal?: ModeId;
    /** What to know before the first step. */
    readonly notes: () => readonly string[];
    readonly steps: readonly GuideStep[];
    /** Modes the same keys can end in by mistake. */
    readonly traps: readonly Trap[];
}

export interface DeviceProfile {
    /** A `ProfileId`, or the codename of a phone from `profileFor`. */
    readonly id: string;
    readonly name: string;
    readonly width: number;
    readonly height: number;
    readonly corner: number;
    readonly screen: Rect;
    readonly keys: readonly Key[];
    readonly combos: readonly Combo[];
    /** The keys sit where they usually do for this maker; nobody has measured them. */
    readonly typical?: true;
}

/** The name of a key for a person. */
export function keyName(id: KeyId): string {
    switch (id) {
        case 'power':
            return _('Power');
        case 'volume-up':
            return _('Volume up');
        case 'volume-down':
            return _('Volume down');
        case 'home':
            return _('Home');
        case 'bixby':
            return _('Bixby');
        case 'alert':
            return _('Alert slider');
        case 'rail':
            return _('Right rail');
    }
}

const none = (): readonly string[] => [];

const nintendoSwitch: DeviceProfile = {
    id: 'switch',
    name: 'Nintendo Switch',
    width: 239,
    height: 102,
    corner: 14,
    screen: { x: 42, y: 7, width: 155, height: 88 },
    keys: [
        { id: 'power', x: 50, y: -2, width: 7, height: 3 },
        { id: 'volume-down', x: 62, y: -2, width: 8, height: 3 },
        { id: 'volume-up', x: 70, y: -2, width: 8, height: 3 },
        { id: 'rail', x: 202, y: 4, width: 4, height: 94 },
    ],
    combos: [
        {
            id: 'rcm',
            name: () => _('Recovery mode (RCM)'),
            goal: 'rcm',
            notes: () => [
                _('Use a proper RCM jig. Paper clips, foil and other metal can damage the console.'),
                _('Plug the USB cable straight into this computer, not into a dock.'),
            ],
            steps: [
                {
                    text: () => _('Hold Power for 12 seconds. The console switches off.'),
                    hold: ['power'],
                    seconds: 12,
                },
                {
                    text: () =>
                        _(
                            'Take off the right Joy-Con, push the jig down into the rail and connect the cable.',
                        ),
                    hold: ['rail'],
                },
                {
                    text: () => _('Hold Volume up.'),
                    hold: ['volume-up'],
                    seconds: 3,
                },
                {
                    text: () => _('Keep holding Volume up and tap Power.'),
                    hold: ['volume-up', 'power'],
                    seconds: 3,
                },
            ],
            traps: [],
        },
        {
            id: 'power-off',
            name: () => _('Force power off'),
            notes: none,
            steps: [
                {
                    text: () => _('Disconnect USB and hold Power for 20 seconds.'),
                    hold: ['power'],
                    seconds: 20,
                },
            ],
            traps: [],
        },
    ],
};

const iphone4: DeviceProfile = {
    id: 'iphone4',
    name: 'iPhone 4',
    width: 58.6,
    height: 115.2,
    corner: 8.8,
    screen: { x: 4.6, y: 20.6, width: 49.4, height: 74 },
    keys: [
        { id: 'power', x: 39, y: -1.6, width: 10, height: 2 },
        { id: 'volume-up', x: -1.4, y: 24, width: 2, height: 5 },
        { id: 'volume-down', x: -1.4, y: 34, width: 2, height: 5 },
        { id: 'home', x: 23.8, y: 99.5, width: 11, height: 11, round: true },
    ],
    combos: [
        {
            id: 'dfu',
            name: () => _('DFU mode'),
            goal: 'dfu',
            notes: () => [_('Connect the phone to USB. The screen may show anything.')],
            steps: [
                {
                    text: () => _('Hold Power and Home together until the screen is black.'),
                    hold: ['power', 'home'],
                    seconds: 10,
                },
                {
                    text: () => _('Let go of Power and keep holding Home.'),
                    hold: ['home'],
                    seconds: 15,
                },
            ],
            traps: [
                {
                    mode: 'recovery',
                    hint: () =>
                        _(
                            'This is recovery mode. Hold Power and Home until the screen is black and try again.',
                        ),
                },
                {
                    mode: 'ios',
                    hint: () => _('iOS has started. Let go of Power a little earlier next time.'),
                },
            ],
        },
        {
            id: 'restart',
            name: () => _('Restart'),
            notes: none,
            steps: [
                {
                    text: () => _('Hold Power and Home until the Apple logo appears, then let go.'),
                    hold: ['power', 'home'],
                    seconds: 12,
                },
            ],
            traps: [],
        },
    ],
};

const oneplus6t: DeviceProfile = {
    id: 'oneplus6t',
    name: 'OnePlus 6T',
    width: 74.8,
    height: 157.5,
    corner: 9,
    screen: { x: 2, y: 3, width: 70.8, height: 148 },
    keys: [
        { id: 'alert', x: 74.2, y: 39, width: 2, height: 7 },
        { id: 'power', x: 74.2, y: 55, width: 2, height: 11 },
        { id: 'volume-up', x: -1.4, y: 45, width: 2, height: 11 },
        { id: 'volume-down', x: -1.4, y: 57, width: 2, height: 11 },
    ],
    combos: [
        {
            id: 'fastboot',
            name: () => _('Fastboot'),
            goal: 'fastboot',
            notes: () => [
                _('Unplug the USB cable first. With the cable in, both volume keys can lead to EDL.'),
            ],
            steps: [
                {
                    text: () => _('Hold Power until the screen is black.'),
                    hold: ['power'],
                    seconds: 12,
                },
                {
                    text: () => _('Now hold all three keys. Let go of Power when the phone vibrates.'),
                    hold: ['power', 'volume-up', 'volume-down'],
                    seconds: 10,
                },
                {
                    text: () => _('The bootloader menu is on the screen. Connect the USB cable.'),
                    hold: [],
                },
            ],
            traps: [
                {
                    mode: 'edl',
                    hint: () => _('This is EDL. Hold Power alone for 15 seconds, then try again.'),
                },
                {
                    mode: 'crashdump',
                    hint: () =>
                        _('The phone crashed. Hold Power until the screen is black, then all three keys.'),
                },
            ],
        },
        {
            id: 'edl',
            name: () => _('Emergency download (EDL)'),
            goal: 'edl',
            notes: () => [_('Switch the phone off and unplug it.')],
            steps: [
                {
                    text: () => _('Hold both volume keys and connect the USB cable. The screen stays black.'),
                    hold: ['volume-up', 'volume-down'],
                    seconds: 10,
                },
            ],
            traps: [],
        },
        {
            id: 'leave-edl',
            name: () => _('Leave EDL'),
            notes: none,
            steps: [
                {
                    text: () => _('Hold Power and Volume up until the phone starts.'),
                    hold: ['power', 'volume-up'],
                    seconds: 15,
                },
            ],
            traps: [],
        },
        {
            id: 'recovery',
            name: () => _('Recovery'),
            notes: () => [_('Switch the phone off first.')],
            steps: [
                {
                    text: () => _('Hold Power and Volume down until the logo appears.'),
                    hold: ['power', 'volume-down'],
                    seconds: 10,
                },
            ],
            traps: [],
        },
    ],
};

const mi10tpro: DeviceProfile = {
    id: 'mi10tpro',
    name: 'Xiaomi Mi 10T Pro',
    width: 76.4,
    height: 165.1,
    corner: 9,
    screen: { x: 2, y: 3, width: 72.4, height: 157 },
    keys: [
        { id: 'volume-up', x: 75.8, y: 42, width: 2, height: 11 },
        { id: 'volume-down', x: 75.8, y: 53, width: 2, height: 11 },
        { id: 'power', x: 75.8, y: 71, width: 2, height: 13 },
    ],
    combos: [
        {
            id: 'fastboot',
            name: () => _('Fastboot'),
            goal: 'fastboot',
            notes: () => [_('Switch the phone off first.')],
            steps: [
                {
                    text: () => _('Hold Power and Volume down until the word FASTBOOT appears.'),
                    hold: ['power', 'volume-down'],
                    seconds: 12,
                },
                { text: () => _('Connect the USB cable.'), hold: [] },
            ],
            traps: [],
        },
    ],
};

const htcM7: DeviceProfile = {
    id: 'htc-m7',
    name: 'HTC One M7',
    width: 68.2,
    height: 137.4,
    corner: 9,
    screen: { x: 5, y: 18, width: 58.2, height: 104 },
    keys: [
        { id: 'power', x: 8, y: -1.4, width: 11, height: 2 },
        { id: 'volume-up', x: 67.6, y: 23, width: 2, height: 10 },
        { id: 'volume-down', x: 67.6, y: 33, width: 2, height: 10 },
    ],
    combos: [
        {
            id: 'fastboot',
            name: () => _('Fastboot'),
            goal: 'fastboot',
            notes: none,
            steps: [
                {
                    text: () => _('Hold Power and Volume down until the white bootloader menu appears.'),
                    hold: ['power', 'volume-down'],
                    seconds: 15,
                },
                {
                    text: () => _('Choose FASTBOOT with the volume keys, press Power and connect the cable.'),
                    hold: [],
                },
            ],
            traps: [],
        },
    ],
};

const galaxyS9: DeviceProfile = {
    id: 'galaxy-s9',
    name: 'Samsung Galaxy S9',
    width: 68.7,
    height: 147.7,
    corner: 9,
    screen: { x: 1, y: 10, width: 66.7, height: 129 },
    keys: [
        { id: 'volume-up', x: -1.4, y: 33, width: 2, height: 11 },
        { id: 'volume-down', x: -1.4, y: 44, width: 2, height: 11 },
        { id: 'bixby', x: -1.4, y: 62, width: 2, height: 9 },
        { id: 'power', x: 68.1, y: 52, width: 2, height: 11 },
    ],
    combos: [
        {
            id: 'download',
            name: () => _('Download mode'),
            goal: 'download',
            notes: () => [_('Switch the phone off first.')],
            steps: [
                {
                    text: () => _('Hold Volume down, Bixby and Power until a warning appears.'),
                    hold: ['volume-down', 'bixby', 'power'],
                    seconds: 10,
                },
                {
                    text: () => _('Press Volume up briefly to accept the warning and connect the cable.'),
                    hold: ['volume-up'],
                },
            ],
            traps: [],
        },
        {
            id: 'recovery',
            name: () => _('Recovery'),
            notes: () => [_('Switch the phone off first.')],
            steps: [
                {
                    text: () => _('Hold Volume up, Bixby and Power until the logo appears.'),
                    hold: ['volume-up', 'bixby', 'power'],
                    seconds: 10,
                },
            ],
            traps: [],
        },
    ],
};

export const PROFILES: readonly DeviceProfile[] = [
    nintendoSwitch,
    iphone4,
    oneplus6t,
    mi10tpro,
    htcM7,
    galaxyS9,
];

export function findProfile(id: string): DeviceProfile | undefined {
    return PROFILES.find((profile) => profile.id === id);
}

export function findCombo(profile: DeviceProfile, id: string): Combo | undefined {
    return profile.combos.find((combo) => combo.id === id);
}
