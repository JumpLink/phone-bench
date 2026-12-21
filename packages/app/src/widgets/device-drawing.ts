// The front of a device with its keys. The keys to hold are filled with the
// accent colour, and an arrow points at each one: a key at the edge is only a
// few pixels wide.

import Adw from 'gi://Adw?version=1';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import type cairo from 'cairo';

import { keyName } from '@phone-bench/core';
import type { DeviceProfile, Key, KeyId } from '@phone-bench/core';

const MARGIN = 34;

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
        const scale = Math.min((width - 2 * MARGIN) / profile.width, (height - 2 * MARGIN) / profile.height);
        if (scale <= 0) return;
        cr.translate((width - profile.width * scale) / 2, (height - profile.height * scale) / 2);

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
                cr.stroke();
            }
        }
        cr.setSourceRGBA(accent.red, accent.green, accent.blue, 1);
        for (const key of profile.keys) {
            if (this.held.includes(key.id) && !this.isFront(profile, key)) {
                this.arrow(cr, profile, key, scale);
            }
        }
        cr.$dispose();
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
