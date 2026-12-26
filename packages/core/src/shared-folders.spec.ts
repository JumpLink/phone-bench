import { describe, expect, it } from '@gjsify/unit';

import {
    ANDROID_FILES,
    DEFAULT_SHARED_FOLDERS,
    SHARED_FOLDERS,
    androidPackage,
    chosenFolders,
    folderList,
    readFolderList,
    sharingProblems,
    vbmetaFlags,
} from './index.js';

const failure = (work: () => unknown): string => {
    try {
        work();
        return '';
    } catch (error) {
        return (error as Error).message;
    }
};

export default async () => {
    await describe('the choice of shared folders', async () => {
        await it('is a list in one order, or none', async () => {
            expect(chosenFolders(' Music,pictures,music ')).toStrictEqual(['pictures', 'music']);
            expect(chosenFolders('none')).toStrictEqual([]);
            for (const wrong of ['', ',', 'music,none', 'photos']) {
                expect(failure(() => chosenFolders(wrong))).toContain('pictures, videos');
            }
            expect(DEFAULT_SHARED_FOLDERS.includes('documents')).toBe(false);
        });

        await it('goes into the file of the partition and comes back', async () => {
            expect(folderList(['music', 'pictures'])).toBe('pictures\nmusic\n');
            expect(folderList([])).toBe('');
            expect(readFolderList(folderList(SHARED_FOLDERS))).toStrictEqual([...SHARED_FOLDERS]);
            expect(readFolderList('mounted yes\r\nmusic\r\n../x\n')).toStrictEqual(['music']);
        });
    });

    await describe('what a phone needs for shared folders', async () => {
        const head = (flags: string): string => `41564230${'0'.repeat(232)}${flags}`;
        await it('is read from vbmeta', async () => {
            expect(vbmetaFlags(`${head('00000003')}\n`)).toBe(3);
            expect(vbmetaFlags(head('00000000'))).toBe(0);
            for (const bad of ['', '41564230', head('00'), head('00000003').replace('41', '00')]) {
                expect(vbmetaFlags(bad)).toBeUndefined();
            }
        });

        await it('is the partition, a system without its check and the view', async () => {
            const good = { partition: true, view: true, vbmetaFlags: 3 };
            expect(sharingProblems(good)).toStrictEqual([]);
            // One of the two flags alone still checks something.
            for (const vbmeta of [0, 1, 2]) {
                expect(sharingProblems({ ...good, vbmetaFlags: vbmeta })).toHaveLength(1);
            }
            expect(sharingProblems({ partition: false, view: false })).toHaveLength(3);
        });
    });

    await describe('the Android side of shared folders', async () => {
        await it('is unpacked, installed and kept as a whole', async () => {
            const files = androidPackage();
            const updater = files.get('META-INF/com/google/android/updater-script') ?? '';
            const install = files.get('install.sh') ?? '';
            const keep = files.get('60-shared-folders.sh') ?? '';
            for (const { name, path } of ANDROID_FILES) {
                expect(updater).toContain(`package_extract_file("${name}"`);
                expect(install).toContain(`"$S/${path}"`);
                if (!path.startsWith('addon.d/')) expect(keep).toContain(path);
            }
        });
        await it('knows every folder', async () => {
            const script = ANDROID_FILES.find(({ name }) => name === 'shared-folders.sh')?.text ?? '';
            for (const folder of SHARED_FOLDERS) expect(script).toContain(`wanted ${folder}`);
        });
    });
};
