// The order Android leaves for its recovery in the partition `misc`.
//
// Source: github.com/LineageOS/android_bootable_recovery, bootloader_message.h
// (`struct bootloader_message`) and recovery.cpp (the arguments). `adb reboot
// sideload` leaves the same order. The bootloader starts the recovery as long as
// the order is there, and the recovery removes it when it is done. So a phone that
// loses power on the way comes back to the same place, not to the old system.

/** The rest of the first block, which the bootloader writes as a whole. Only phones with slots use it. */
const BLOCK = 4096;
const COMMAND = 0;
const RECOVERY = 64;

/** Wait for one package over adb, install it, then restart. */
export function sideloadOrder(): Uint8Array {
    const block = new Uint8Array(BLOCK);
    const put = (offset: number, text: string): void => {
        block.set(
            Array.from(text, (char) => char.charCodeAt(0)),
            offset,
        );
    };
    put(COMMAND, 'boot-recovery');
    put(RECOVERY, 'recovery\n--sideload_auto_reboot\n');
    return block;
}
