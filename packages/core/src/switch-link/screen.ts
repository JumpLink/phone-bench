// The console's screenshot: `pixelPeek` answers the JPEG of the screen as hex.

import { _ } from '../i18n.js';
import { SwitchRemoteError } from './errors.js';

/** sys-botbase's capture buffer is 0x7D000 bytes; the hex text is twice that. */
export const SCREEN_LIMIT = 2 * 0x7d000 + 16;

export function decodeScreen(text: string): Uint8Array {
    const failed = (reason: string): SwitchRemoteError =>
        new SwitchRemoteError(`${_('screen capture failed on the console')}: ${reason}`);
    if (text === '') {
        throw failed(
            _(
                'it answered with nothing (Atmosphère may lack the debug flag capssc needs, or the screen is protected)',
            ),
        );
    }
    if (text.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(text)) {
        throw failed(`${_('not a hex JPEG')} (${JSON.stringify(text.slice(0, 60))})`);
    }
    const data = new Uint8Array(text.length / 2);
    for (let i = 0; i < data.length; i += 1) data[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
    if (data[0] !== 0xff || data[1] !== 0xd8) throw failed(_('the answer is not a JPEG'));
    // The capture buffer is longer than the picture: keep it up to the end marker.
    for (let end = data.length - 2; end >= 2; end -= 1) {
        if (data[end] === 0xff && data[end + 1] === 0xd9) return data.slice(0, end + 2);
    }
    throw failed(_('the JPEG is cut off'));
}

/** Width and height from the first start-of-frame marker. */
export function jpegSize(data: Uint8Array): { width: number; height: number } | undefined {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let position = 2;
    while (position + 4 <= data.length) {
        if (data[position] !== 0xff) return undefined;
        const marker = data[position + 1] as number;
        if (marker === 0xff) {
            position += 1;
            continue;
        }
        // C4, C8 and CC lie in the range of the frame markers but are none.
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            if (position + 9 > data.length) return undefined;
            return { height: view.getUint16(position + 5), width: view.getUint16(position + 7) };
        }
        position += 2 + view.getUint16(position + 2);
    }
    return undefined;
}
