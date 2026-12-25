// The fastboot archives of Xiaomi the bench knows. Each one was downloaded and looked into.
//
// To add one: take the address from data/latest.yml of github.com/XiaomiFirmwareUpdater/miui-updates-tracker,
// download it from Xiaomi, compare its MD5 with the one in that list (its start is in the file name), then
// note the SHA-256 and the sizes from `tar -tvzf`. Check `flash_all.sh` against the steps in ../miui.ts.

export interface MiuiArchive {
    readonly codename: string;
    readonly version: string;
    readonly region: string;
    /** ISO date. */
    readonly date: string;
    readonly url: string;
    readonly size: number;
    readonly sha256: string;
    /** The folder in the archive. */
    readonly folder: string;
    /** The size of each image, in bytes. */
    readonly images: Readonly<
        Record<
            'vbmeta' | 'vbmeta_system' | 'dtbo' | 'recovery' | 'super' | 'cust' | 'userdata' | 'boot',
            number
        >
    >;
}

export const MIUI_ARCHIVES: readonly MiuiArchive[] = [
    {
        codename: 'apollon',
        version: 'V14.0.4.0.SJDMIXM',
        region: 'global',
        date: '2023-07-05',
        url: 'https://cdnorg.d.miui.com/V14.0.4.0.SJDMIXM/apollo_global_images_V14.0.4.0.SJDMIXM_20230705.0000.00_12.0_global_8bd90035e5.tgz',
        size: 4_960_397_316,
        sha256: '1d05f2ccf0f5e993b94148b6f4372f725b700433c186d4e1d3ee3fb6ebf4cd8a',
        folder: 'apollo_global_images_V14.0.4.0.SJDMIXM_20230705.0000.00_12.0_global',
        images: {
            vbmeta: 4096,
            vbmeta_system: 4096,
            dtbo: 33_554_432,
            recovery: 134_217_728,
            super: 7_222_248_616,
            cust: 375_619_864,
            userdata: 953_106_960,
            boot: 134_217_728,
        },
    },
];
