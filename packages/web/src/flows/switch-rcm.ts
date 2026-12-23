// The first flow: upload an RCM payload to a Switch over WebUSB.
//
// The protocol is @phone-bench/core's; this file is the page around it: the
// device picker, the payload file and the progress a person reads while the
// console takes the bytes.

import { MAX_PAYLOAD_BYTES, fmt, sha256Hex } from '@phone-bench/core';

import { el, messageOf } from '../dom.js';
import type { Flow } from '../flows.js';
import { t } from '../i18n.js';
import { injectPayload, progressText } from '../rcm.js';
import {
    consoleState,
    consoleStateText,
    isRcmDevice,
    permissionNote,
    rcmDeviceFilter,
    usbId,
    usbManager,
} from '../usb.js';
import type { RcmUsbDevice } from '../usb.js';

export const switchRcmFlow: Flow = {
    id: 'switch-rcm',
    title: () => t('Switch RCM payload injection'),
    summary: () => t('Uploads a payload to a Nintendo Switch in RCM mode over WebUSB.'),
    mount: (container) => new SwitchRcmPanel(container),
};

interface PayloadChoice {
    readonly name: string;
    readonly bytes: Uint8Array;
}

class SwitchRcmPanel {
    private readonly deviceField: HTMLElement;
    private readonly deviceSelect = el('select', { attrs: { id: 'switch-rcm-device' } });
    private readonly connectButton = el('button', { attrs: { type: 'button' } });
    private readonly fileInput = el('input', {
        attrs: {
            id: 'switch-rcm-payload',
            type: 'file',
            accept: '.bin,application/octet-stream',
        },
    });
    private readonly payloadInfo = el('p', { class: 'hint' });
    private readonly injectButton = el('button', { attrs: { type: 'button' } });
    private readonly status = el('p', { attrs: { role: 'status', 'aria-live': 'polite' } });
    private readonly progress = el('p', { attrs: { role: 'status', 'aria-live': 'polite' } });
    private devices: RcmUsbDevice[] = [];
    private selected: RcmUsbDevice | undefined;
    private payload: PayloadChoice | undefined;
    private busy = false;

    constructor(container: HTMLElement) {
        this.deviceField = el('p', {
            children: [
                el('label', { text: t('Console'), attrs: { for: 'switch-rcm-device' } }),
                this.deviceSelect,
            ],
        });
        this.connectButton.addEventListener('click', () => void this.connect());
        this.fileInput.addEventListener('change', () => void this.readPayload());
        this.injectButton.addEventListener('click', () => void this.inject());
        this.deviceSelect.addEventListener('change', () => {
            this.selected = this.devices[Number(this.deviceSelect.value)];
            this.update();
        });
        container.append(
            this.status,
            this.connectButton,
            this.deviceField,
            el('p', { class: 'hint', text: permissionNote() }),
            el('fieldset', {
                children: [
                    el('legend', { text: t('Payload') }),
                    el('label', {
                        text: t('Payload file (.bin)'),
                        attrs: { for: 'switch-rcm-payload' },
                    }),
                    this.fileInput,
                    this.payloadInfo,
                    this.injectButton,
                    this.progress,
                ],
            }),
        );
        this.connectButton.textContent = t('Connect a Switch in RCM mode');
        this.injectButton.textContent = t('Inject payload');
        this.update();
        void this.refresh();
        const usb = usbManager();
        usb?.addEventListener('connect', () => void this.refresh());
        usb?.addEventListener('disconnect', () => void this.refresh());
    }

    private update(): void {
        const supported = usbManager() !== undefined;
        this.status.textContent = consoleStateText(consoleState({ supported, device: this.selected }));
        this.connectButton.disabled = !supported || this.busy;
        this.deviceField.hidden = this.devices.length === 0;
        this.deviceSelect.disabled = this.busy;
        this.renderDevices();
        this.fileInput.disabled = this.busy;
        this.injectButton.disabled =
            this.busy ||
            this.selected === undefined ||
            !isRcmDevice(this.selected) ||
            this.payload === undefined ||
            this.payload.bytes.length > MAX_PAYLOAD_BYTES;
        this.payloadInfo.textContent = this.payloadText();
    }

    private renderDevices(): void {
        this.deviceSelect.replaceChildren(
            ...this.devices.map((device, index) => {
                const option = el('option', {
                    text: fmt(t('RCM console {number} ({usb})'), {
                        number: String(index + 1),
                        usb: usbId(device),
                    }),
                    attrs: { value: String(index) },
                });
                option.selected = device === this.selected;
                return option;
            }),
        );
    }

    private async refresh(): Promise<void> {
        const usb = usbManager();
        if (usb === undefined) {
            this.devices = [];
            this.selected = undefined;
            this.update();
            return;
        }
        try {
            this.devices = (await usb.getDevices()).filter(isRcmDevice);
        } catch {
            this.devices = [];
        }
        if (this.selected !== undefined && !this.devices.includes(this.selected)) {
            this.selected = undefined;
        }
        this.selected ??= this.devices[0];
        this.update();
    }

    private async connect(): Promise<void> {
        const usb = usbManager();
        if (usb === undefined || this.busy) return;
        try {
            const device = await usb.requestDevice({ filters: rcmDeviceFilter() });
            this.selected = device;
            if (isRcmDevice(device)) {
                this.devices = [...this.devices.filter((known) => known !== device), device];
            }
            this.update();
        } catch (error) {
            // Closing the picker is a decision, not a failure.
            if ((error as { name?: string }).name === 'NotFoundError') return;
            this.progress.textContent = fmt(t('Connecting failed: {error}'), {
                error: messageOf(error),
            });
        }
    }

    private async readPayload(): Promise<void> {
        this.payload = undefined;
        const file = this.fileInput.files?.[0];
        if (file !== undefined) {
            try {
                this.payload = { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
            } catch (error) {
                this.progress.textContent = fmt(t('Reading the payload failed: {error}'), {
                    error: messageOf(error),
                });
            }
        }
        this.update();
    }

    private payloadText(): string {
        if (this.payload === undefined) return '';
        const { name, bytes } = this.payload;
        if (bytes.length > MAX_PAYLOAD_BYTES) {
            return fmt(t('The payload is {size} bytes; the limit is {limit} bytes.'), {
                size: String(bytes.length),
                limit: String(MAX_PAYLOAD_BYTES),
            });
        }
        return fmt(t('{name}: {size} bytes, SHA-256 {sha256}'), {
            name,
            size: String(bytes.length),
            sha256: sha256Hex(bytes),
        });
    }

    private async inject(): Promise<void> {
        const device = this.selected;
        const payload = this.payload;
        if (this.busy || device === undefined || payload === undefined || !isRcmDevice(device)) {
            return;
        }
        this.busy = true;
        this.progress.textContent = progressText({ phase: 'device-id', done: 0, total: 0 });
        this.update();
        try {
            const result = await injectPayload(device, payload.bytes, {
                onProgress: (progress) => {
                    this.progress.textContent = progressText(progress);
                },
            });
            this.progress.textContent = fmt(
                t(
                    'Payload sent ({chunks} chunks, {bytes} bytes). If the injection worked, the console restarts; if it stays in RCM mode, it did not.',
                ),
                { chunks: String(result.chunks), bytes: String(result.writtenBytes) },
            );
        } catch (error) {
            this.progress.textContent = fmt(t('Injection failed: {error}'), {
                error: messageOf(error),
            });
        } finally {
            this.busy = false;
            this.update();
            void this.refresh();
        }
    }
}
