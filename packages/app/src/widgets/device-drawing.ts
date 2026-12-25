// The front of a device with its keys. The keys to hold are filled with the
// accent colour, and an arrow points at each one: a key at the edge is only a
// few pixels wide. Every key has its name beside it.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import type cairo from 'cairo';

import { _, fmt, keyName } from '@phone-bench/core';
import type { DeviceProfile, Key, KeyId } from '@phone-bench/core';

/** Above and below: the arrow on a key at the top. */
const MARGIN = 34;
/** From the edge of the body to the name of a key: room for the arrow. */
const NAME_GAP = 30;
const GAP = 6;

interface Name {
    readonly key: Key;
    readonly held: boolean;
    readonly layout: Pango.Layout;
    readonly width: number;
    readonly height: number;
}

export class DeviceDrawing extends Gtk.DrawingArea {
    static {
        GObject.registerClass({ GTypeName: 'PhoneBenchDeviceDrawing' }, this);
    }

    private profile: DeviceProfile | undefined;
    private held: readonly KeyId[] = [];

    constructor() {
        super({
            hexpand: true,
            vexpand: true,
            contentWidth: 260,
            contentHeight: 300,
            accessibleRole: Gtk.AccessibleRole.IMG,
        });
        this.set_draw_func((_area, cr, width, height) => this.draw(cr as cairo.Context, width, height));
        // The colours come from the style, which can change while the window is open.
        const style = Adw.StyleManager.get_default();
        style.connect('notify::dark', () => this.queue_draw());
        style.connect('notify::accent-color', () => this.queue_draw());
    }

    show_device(profile: DeviceProfile, held: readonly KeyId[] = []): void {
        const same = this.profile === profile && this.held.join() === held.join();
        if (same) return;
        this.profile = profile;
        this.held = held;
        const keys = held.map(keyName).join(', ');
        this.update_property([Gtk.AccessibleProperty.LABEL], [
            keys === '' ? profile.name : `${profile.name}: ${keys}`,
        ] as unknown as GObject.Value[]);
        this.queue_draw();
    }

    private draw(cr: cairo.Context, width: number, height: number): void {
        const { profile } = this;
        if (profile === undefined) return;
        const names = this.names(profile);
        const room = (side: 'left' | 'right'): number =>
            Math.max(
                MARGIN,
                ...names
                    .filter(({ key }) => this.nameSide(profile, key) === side)
                    .map(({ key, width: wide }) => wide + GAP + (key.back === true ? 2 * GAP : NAME_GAP)),
            );
        const [left, right] = [room('left'), room('right')];
        const scale = Math.min(
            (width - left - right) / profile.width,
            (height - 2 * MARGIN) / profile.height,
        );
        if (scale <= 0) return;
        const wide = profile.width * scale;
        // In the middle, unless a long name needs the place.
        const x = Math.min(Math.max((width - wide) / 2, left), width - right - wide);
        cr.translate(x, (height - profile.height * scale) / 2);

        const ink = this.get_color();
        const paint = (alpha: number): void => cr.setSourceRGBA(ink.red, ink.green, ink.blue, alpha);
        const accent = Adw.StyleManager.get_default().get_accent_color_rgba();
        const box = (x: number, y: number, w: number, h: number, radius: number): void => {
            const r = Math.min(radius, w / 2, h / 2);
            cr.newSubPath();
            cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
            cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
            cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
            cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
            cr.closePath();
        };
        const outline = (key: Key): void => {
            const [x, y, w, h] = [key.x, key.y, key.width, key.height].map((v) => v * scale) as [
                number,
                number,
                number,
                number,
            ];
            box(x, y, w, h, key.round === true ? w / 2 : 3);
        };

        // The keys at the edge first: the body covers the half that sits inside it.
        for (const key of profile.keys) {
            if (this.isFront(profile, key)) continue;
            outline(key);
            if (this.held.includes(key.id)) cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
            else paint(0.45);
            cr.fill();
        }

        box(0, 0, profile.width * scale, profile.height * scale, profile.corner * scale);
        paint(0.12);
        cr.fillPreserve();
        paint(0.5);
        cr.setLineWidth(1.5);
        cr.stroke();
        const { screen } = profile;
        box(screen.x * scale, screen.y * scale, screen.width * scale, screen.height * scale, 4);
        paint(0.18);
        cr.fill();

        for (const key of profile.keys) {
            if (!this.isFront(profile, key)) continue;
            outline(key);
            const held = this.held.includes(key.id);
            if (held) cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
            else paint(0.4);
            if (held) cr.fill();
            else {
                cr.setLineWidth(1.5);
                if (key.back === true) cr.setDash([3, 3], 0);
                cr.stroke();
                cr.setDash([], 0);
            }
        }
        cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
        for (const key of profile.keys) {
            if (this.held.includes(key.id) && !this.isFront(profile, key)) {
                this.arrow(cr, profile, key, scale);
            }
        }
        this.drawNames(cr, profile, names, scale, (held) => {
            if (held) cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
            else paint(0.7);
        });
        cr.$dispose();
    }

    /** Where the name of a key goes; undefined when it stands above the key. */
    private nameSide(profile: DeviceProfile, key: Key): 'left' | 'right' | undefined {
        if (key.back === true || key.x + key.width > profile.width) return 'right';
        return key.x < 0 ? 'left' : undefined;
    }

    /** The held keys first: where two names have no room, theirs stays. */
    private names(profile: DeviceProfile): Name[] {
        const made = profile.keys.map((key): Name => {
            const held = this.held.includes(key.id);
            const text =
                key.back === true ? fmt(_('{key} (back)'), { key: keyName(key.id) }) : keyName(key.id);
            const layout = this.create_pango_layout(text);
            const font = layout.get_context().get_font_description()?.copy();
            if (held && font != null) {
                font.set_weight(Pango.Weight.BOLD);
                layout.set_font_description(font);
            }
            const [width, height] = layout.get_pixel_size();
            return { key, held, layout, width, height };
        });
        return [...made.filter(({ held }) => held), ...made.filter(({ held }) => !held)];
    }

    private drawNames(
        cr: cairo.Context,
        profile: DeviceProfile,
        names: readonly Name[],
        scale: number,
        ink: (held: boolean) => void,
    ): void {
        const taken: { x: number; y: number; width: number; height: number }[] = [];
        for (const { key, held, layout, width, height } of names) {
            const middle = (key.y + key.height / 2) * scale;
            let x = (key.x + key.width / 2) * scale - width / 2;
            let y = middle - height / 2;
            if (key.back === true) x = profile.width * scale + 2 * GAP;
            else if (this.isFront(profile, key)) y = key.y * scale - height - GAP;
            else if (key.y < 0) y = key.y * scale - height - (held ? NAME_GAP - GAP : GAP);
            else if (key.x < 0) x = key.x * scale - width - (held ? NAME_GAP : GAP);
            else x = (key.x + key.width) * scale + (held ? NAME_GAP : GAP);
            const over = () =>
                taken.find(
                    (one) =>
                        x < one.x + one.width + GAP &&
                        one.x < x + width + GAP &&
                        y < one.y + one.height &&
                        one.y < y + height,
                );
            // Two keys close together: the name moves away from the other one.
            const other = over();
            if (other !== undefined) {
                y = middle > other.y + other.height / 2 ? other.y + other.height : other.y - height;
                // No room at all: the text of the step names the keys too.
                if (over() !== undefined) continue;
            }
            taken.push({ x, y, width, height });
            ink(held);
            if (key.back === true) {
                cr.setLineWidth(held ? 2 : 1);
                cr.moveTo((key.x + key.width) * scale, middle);
                cr.lineTo(x - GAP / 2, y + height / 2);
                cr.stroke();
            }
            cr.moveTo(x, y);
            PangoCairo.show_layout(cr as never, layout);
        }
    }

    private isFront(profile: DeviceProfile, key: Key): boolean {
        return (
            key.x > 0 && key.y > 0 && key.x + key.width < profile.width && key.y + key.height < profile.height
        );
    }

    /** An arrow from outside onto a key at the edge. */
    private arrow(cr: cairo.Context, profile: DeviceProfile, key: Key, scale: number): void {
        const cx = (key.x + key.width / 2) * scale;
        const cy = (key.y + key.height / 2) * scale;
        // The direction from the edge to the outside.
        const [dx, dy] = key.y < 0 ? [0, -1] : key.x < 0 ? [-1, 0] : [1, 0];
        const half = ((dx === 0 ? key.height : key.width) * scale) / 2;
        const tip = half + 4;
        const at = (out: number, side: number): [number, number] => [
            cx + dx * out - dy * side,
            cy + dy * out + dx * side,
        ];
        cr.moveTo(...at(tip, 0));
        cr.lineTo(...at(tip + 11, 8));
        cr.lineTo(...at(tip + 11, 3));
        cr.lineTo(...at(tip + 22, 3));
        cr.lineTo(...at(tip + 22, -3));
        cr.lineTo(...at(tip + 11, -3));
        cr.lineTo(...at(tip + 11, -8));
        cr.closePath();
        cr.fill();
    }
}
