import { describe, expect, it } from '@gjsify/unit';

import { isOwnPartition, updateWrites } from './index.js';

export default async () => {
    await describe('what the script of an update writes', async () => {
        await it('is read from the script of LineageOS', async () => {
            // Shortened from the zip of LineageOS 24 for a phone without slots.
            const script = `assert(getprop("ro.product.device") == "apollon" || getprop("ro.build.product") == "apollon" || abort("E3004: This package is for device: apollon; this device is " + getprop("ro.product.device") + "."););
package_extract_dir("install", "/tmp/install");
set_metadata_recursive("/tmp/install/bin", "uid", 0, "gid", 0, "dmode", 0755, "fmode", 0755);
run_program("/tmp/install/bin/backuptool.sh", "backup", map_partition("system"), "ext4");
# package_extract_file("x", "/dev/block/by-name/xbl");
assert(update_dynamic_partitions(package_extract_file("dynamic_partitions_op_list"), package_extract_file("unsparse_super_empty.img")));
show_progress(0.500000, 0);
block_image_update(map_partition("system"), package_extract_file("system.transfer.list"), "system.new.dat.br", "system.patch.dat") ||
  abort("E1001: Failed to update system image.");
package_extract_file("boot.img", "/dev/block/bootdevice/by-name/boot");
package_extract_file("vbmeta_system.img", "/dev/block/platform/soc/1d84000.ufshc/by-name/vbmeta_system");
write_raw_image(package_extract_file("dtbo.img"), "/dev/block/by-name/dtbo");
set_progress(1.000000);`;
            expect(updateWrites(script)).toStrictEqual({
                partitions: ['super', 'boot', 'vbmeta_system', 'dtbo'],
                unknown: [],
            });
        });

        await it('names every other partition', async () => {
            const { partitions } = updateWrites(
                'package_extract_file(a, "/dev/block/by-name/xbl"); if x == "1" then package_extract_file("b", "/dev/block/by-name/modem") endif;',
            );
            expect(partitions).toStrictEqual(['xbl', 'modem']);
            expect(partitions.some(isOwnPartition)).toBe(false);
            for (const name of ['super', 'boot', 'vbmeta', 'vbmeta_system', 'recovery', 'dtbo']) {
                expect(isOwnPartition(name)).toBe(true);
            }
            for (const name of ['userdata', 'misc', 'metadata', 'boot_a', 'abl', 'shared']) {
                expect(isOwnPartition(name)).toBe(false);
            }
        });

        await it('says what it cannot follow', async () => {
            for (const script of [
                'run_program("/tmp/flash.sh");',
                'run_program("/tmp/install/bin/backuptool.sh", "backup", "/dev/block/by-name/xbl");',
                'format("ext4", "EMMC", "/dev/block/by-name/userdata");',
                '"delete"("/data");',
                'package_extract_file("a", "/dev/block/by-" + "name/xbl");',
                'package_extract_file("a", "/dev/block/sda4");',
                'package_extract_file("a", "/dev/block/by-name/x\\x62l");',
                'package_extract_file("a", "/tmp/../dev/block/sda4");',
                'package_extract_file("a", "/tmp/\\x2e\\x2e/dev/block/sda4");',
                'package_extract_dir("a", "/tmp/\\056\\056/dev");',
                'package_extract_file("a", map_partition("system") + "/../../sda4");',
                'package_extract_dir("a", "/system");',
                "ui_print('a');",
                // Without quotes the language knows no minus.
                'package_extract_file(a, /dev/block/by-name/xbl);',
            ]) {
                expect(updateWrites(script).unknown.length > 0).toBe(true);
            }
        });
    });
};
