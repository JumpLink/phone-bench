// The pure half of the Linux phone backup: PolicyTests, SourceTests and the
// counts of tools/phone-bench/test_linux_backup.py, and the scripts' bytes.

import { describe, expect, it } from '@gjsify/unit';

import { sha256Hex } from './apple-dfu.js';
import {
    BackupError,
    COUNTS_SCRIPT,
    KEYRING_SCRIPT,
    KNOWN_SOURCES,
    NotFound,
    RESTORE_SYSTEM_SCRIPT,
    compareCounts,
    downloadDeb,
    flatpakInstallation,
    forgetHost,
    hostKeyAlias,
    hostKeyFingerprints,
    isFingerprint,
    isHostKeyRefusal,
    isSshHost,
    knownHostsLines,
    mergeSources,
    parseInstalled,
    parsePolicy,
    sourceOf,
    sourceUrls,
    splitPackages,
    sshArgv,
} from './linux/index.js';
import type { FetchBytes, PackageSource } from './linux/index.js';
import { shellQuote } from './shell.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const POLICY = `bash:
  Installed: 5.2-1
  Candidate: 5.2-1
  Version table:
 *** 5.2-1 500
        500 http://deb.example/debian trixie/main arm64 Packages
        100 /var/lib/dpkg/status
curlew:
  Installed: 1.2.3
  Candidate: 1.2.3
  Version table:
 *** 1.2.3 100
        100 /var/lib/dpkg/status
vim:
  Installed: (none)
  Candidate: 9
`;

const PKG = { name: 'curlew', version: '1.2.3', arch: 'arm64' };
const CURLEW = KNOWN_SOURCES.curlew as PackageSource;
const DEB = 'https://github.com/JumpLink/curlew/releases/download/v1.2.3/curlew_1.2.3_arm64.deb';

/** A web server with these files. */
const serve =
    (files: Record<string, string>): FetchBytes =>
    async (url) => {
        const text = files[url];
        if (text === undefined) throw new NotFound(url);
        return utf8(text);
    };

async function failure(work: () => Promise<unknown> | unknown): Promise<unknown> {
    try {
        await work();
    } catch (error) {
        return error;
    }
    return undefined;
}

export default async () => {
    await describe('the package list of a Linux phone', async () => {
        await it('counts a package as outside apt when only the dpkg status offers it', async () => {
            const installed = parseInstalled(
                'bash\t5.2-1\tarm64\tii \ncurlew\t1.2.3\tarm64\tii \nold\t1\tall\trc \n',
            );
            const { apt, outside } = splitPackages(installed, parsePolicy(POLICY));
            expect(apt.map((pkg) => pkg.name)).toStrictEqual(['bash']);
            expect(outside).toStrictEqual([PKG]);
            expect(parsePolicy(POLICY).get('vim')?.installed).toBe(null);
            expect(parsePolicy(POLICY).get('vim')?.candidate).toBe('9');
        });

        await it('counts a package unknown to apt as outside', async () => {
            const { apt, outside } = splitPackages([PKG], new Map());
            expect([apt.length, outside.length]).toStrictEqual([0, 1]);
        });

        await it('keeps the sources of a phased version apart from the one above it', async () => {
            const policy = parsePolicy(
                'tool:\n  Installed: 2\n  Candidate: 2\n  Version table:\n *** 2 100\n' +
                    '        100 /var/lib/dpkg/status\n     1 500 (phased 10%)\n        500 http://deb.example x\n',
            );
            const { outside } = splitPackages([{ name: 'tool', version: '2', arch: 'all' }], policy);
            expect(outside.length).toBe(1);
        });
    });

    await describe('the source of a package', async () => {
        await it('is a GitHub release with a v tag, then a bare one, without the epoch', async () => {
            const urls = sourceUrls(CURLEW, PKG);
            expect(urls[0]).toBe(DEB);
            expect(urls[1]?.includes('/download/1.2.3/')).toBe(true);
            const epoch = sourceUrls(CURLEW, { ...PKG, version: '1:2.0' });
            expect(epoch[0]?.endsWith('/v2.0/curlew_2.0_arm64.deb')).toBe(true);
            expect(sourceUrls({ ...CURLEW, tag: 'r{version}' }, PKG).length).toBe(1);
        });

        await it('is verified against a checksum next to the file or in SHA256SUMS', async () => {
            const digest = sha256Hex(utf8('deb-bytes'));
            const beside = { [DEB]: 'deb-bytes', [`${DEB}.sha256`]: `${digest}  curlew.deb\n` };
            const folder = DEB.slice(0, DEB.lastIndexOf('/'));
            const sums = {
                [DEB]: 'deb-bytes',
                [`${folder}/SHA256SUMS`]: `${'0'.repeat(64)}  other.deb\n${digest} *curlew_1.2.3_arm64.deb\n`,
            };
            for (const files of [beside, sums]) {
                const { data, verified } = await downloadDeb(CURLEW, PKG, serve(files), sha256Hex);
                expect(new TextDecoder().decode(data)).toBe('deb-bytes');
                expect(verified).toBe(true);
            }
        });

        await it('is refused on a mismatch and unverified without a checksum', async () => {
            const wrong = serve({ [DEB]: 'deb', [`${DEB}.sha256`]: '0'.repeat(64) });
            const error = await failure(() => downloadDeb(CURLEW, PKG, wrong, sha256Hex));
            expect(error instanceof BackupError).toBe(true);
            const pinned = { ...CURLEW, sha256: '0'.repeat(64) };
            const plain = serve({ [DEB]: 'deb' });
            expect((await failure(() => downloadDeb(pinned, PKG, plain, sha256Hex))) instanceof Error).toBe(
                true,
            );
            const unverified = await failure(() => downloadDeb(CURLEW, PKG, plain, sha256Hex));
            expect((unverified as Error).message.includes('no SHA-256')).toBe(true);
            const allowed = await downloadDeb(CURLEW, PKG, plain, sha256Hex, { allowUnverified: true });
            expect(allowed.verified).toBe(false);
            const missing = await failure(() => downloadDeb(CURLEW, PKG, serve({}), sha256Hex));
            expect((missing as Error).message.includes('not found')).toBe(true);
        });

        await it('is fetched over plain http only with a pinned checksum, and never with a bad pin', async () => {
            const digest = sha256Hex(utf8('deb'));
            const http = { type: 'url', url: 'http://deb.example/{name}.deb' };
            const files = serve({ 'http://deb.example/curlew.deb': 'deb' });
            for (const allowUnverified of [false, true]) {
                const error = await failure(() =>
                    downloadDeb(http, PKG, files, sha256Hex, { allowUnverified }),
                );
                expect((error as Error).message.includes('not https')).toBe(true);
            }
            expect((await downloadDeb({ ...http, sha256: digest }, PKG, files, sha256Hex)).verified).toBe(
                true,
            );
            const short = await failure(() =>
                downloadDeb({ ...CURLEW, sha256: 'abc' }, PKG, files, sha256Hex),
            );
            expect((short as Error).message.includes('64 hex')).toBe(true);
        });

        await it('can come from a map that extends the known ones', async () => {
            const sources = mergeSources({
                tool: { type: 'url', url: 'https://x.example/{name}_{version}.deb' },
            });
            expect(sourceOf(sources, 'curlew')).toBe(CURLEW);
            expect(sourceOf(sources, 'constructor')).toBe(undefined);
            const tool = { name: 'tool', version: '2', arch: 'all' };
            expect(sourceUrls(sourceOf(sources, 'tool') as PackageSource, tool)).toStrictEqual([
                'https://x.example/tool_2.deb',
            ]);
            expect(() => mergeSources(['tool'])).toThrow();
            expect(() => mergeSources({ tool: 'https://x.example' })).toThrow();
        });

        await it('names what is wrong with an entry instead of crashing', async () => {
            for (const source of [
                { type: 'ftp' },
                { type: 'url' },
                { type: 'url', url: 'https://x.example/{file}' },
                { type: 'github-release', asset: 'x.deb' },
            ]) {
                expect((await failure(() => sourceUrls(source, PKG))) instanceof BackupError).toBe(true);
            }
        });
    });

    await describe('the counts', async () => {
        await it('may grow but not shrink', async () => {
            expect(compareCounts({ a: 2 }, { a: 3 }).ok).toBe(true);
            const { ok, rows } = compareCounts({ a: 2, b: 1 }, { a: 1 });
            expect(ok).toBe(false);
            expect(rows.filter((row) => !row.ok).map((row) => row.name)).toStrictEqual(['a', 'b']);
        });
    });

    await describe('the commands for the phone', async () => {
        await it("carry the Python prototype's scripts byte for byte", async () => {
            const digests = [COUNTS_SCRIPT, RESTORE_SYSTEM_SCRIPT, KEYRING_SCRIPT].map((script) =>
                sha256Hex(utf8(script)),
            );
            expect(digests).toStrictEqual([
                'a75af535f4d4ff7531512a474b337f9b77fb81dc5154ad95961ea5af7a8dafc9',
                'bd9dfc9e97a55a87419f35563f23ec396e2456a7afb584fc1f3179ee612cc005',
                '2c67d1c6605e8d6efad26c719136f1d82e9b7043de8d64515fed3544781fc9fb',
            ]);
            expect(/gnome-keyring-daemon|--unlock|Unlock\(/.test(KEYRING_SCRIPT)).toBe(false);
        });

        await it("quote like Python's shlex", async () => {
            const words = ['', 'a b', "it's", 'x/y.z-1', 'ä', '$x', 'a~b'];
            expect(words.map(shellQuote)).toStrictEqual([
                "''",
                "'a b'",
                `'it'"'"'s'`,
                'x/y.z-1',
                "'ä'",
                "'$x'",
                "'a~b'",
            ]);
            expect(flatpakInstallation('user')).toBe('--user');
            expect(flatpakInstallation('extra')).toBe('--installation=extra');
            expect(flatpakInstallation('x; reboot')).toBe("'--installation=x; reboot'");
        });

        await it('never take a host that ssh would read as an option', async () => {
            expect(['user@phone.local', '192.0.2.7', '-oProxyCommand=x', 'a b'].map(isSshHost)).toStrictEqual(
                [true, true, false, false],
            );
        });

        await it('check the host key against a file of their own, filed under the device', async () => {
            const target = { host: 'u@h', alias: hostKeyAlias('fajita'), knownHostsFile: '/k/100%/known' };
            expect(sshArgv(target, 'true')).toStrictEqual([
                'ssh',
                ...[
                    'BatchMode=yes',
                    'ForwardAgent=no',
                    'ForwardX11=no',
                    'ClearAllForwardings=yes',
                    'GlobalKnownHostsFile=/dev/null',
                    'HashKnownHosts=no',
                    'CheckHostIP=no',
                    'LogLevel=ERROR',
                    'ConnectTimeout=10',
                    'ServerAliveInterval=15',
                    'ServerAliveCountMax=8',
                    'StrictHostKeyChecking=accept-new',
                    'UserKnownHostsFile="/k/100%%/known"',
                    'HostKeyAlias=phone-bench-fajita',
                ].flatMap((option) => ['-o', option]),
                'u@h',
                'true',
            ]);
            for (const path of ['relative', '/a"b', '/a\\b', '/a\nb']) {
                expect(() => sshArgv({ ...target, knownHostsFile: path }, 'true')).toThrow(/known_hosts/);
            }
            expect(sshArgv({ ...target, strict: true }, 'true').includes('StrictHostKeyChecking=yes')).toBe(
                true,
            );
            expect(() => hostKeyAlias('a b')).toThrow(/device/);
            expect(() => hostKeyAlias('-x')).toThrow(/device/);
        });

        await it('read a refused host key from what ssh prints', async () => {
            expect(isHostKeyRefusal('Host key verification failed.\r\n')).toBe(true);
            expect(isHostKeyRefusal('Permission denied (publickey).')).toBe(false);
        });

        await it('turn public keys into known_hosts lines and forget one phone only', async () => {
            const keys =
                'ssh-ed25519 AAAAC3Nza root@phone\n' +
                'ecdsa-sha2-nistp256 AAAAE2VjZ== root@phone\n' +
                'garbage\nssh-ed25519 bad!key\n' +
                'other-host ssh-ed25519 AAAA\n';
            expect(knownHostsLines('phone-bench-a', keys)).toStrictEqual([
                'phone-bench-a ssh-ed25519 AAAAC3Nza',
                'phone-bench-a ecdsa-sha2-nistp256 AAAAE2VjZ==',
            ]);
            const text =
                'phone-bench-a ssh-ed25519 X\nphone-bench-ab ssh-ed25519 Y\nphone-bench-a ssh-rsa Z\n';
            expect(forgetHost(text, 'phone-bench-a')).toBe('phone-bench-ab ssh-ed25519 Y\n');
            expect(forgetHost('', 'phone-bench-a')).toBe('');
        });

        await it('compute the fingerprint ssh-keygen -lf prints', async () => {
            // A throwaway key; ssh-keygen -lf printed this fingerprint for it.
            const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJrmDTvNF+aIoQvjZl2ypkiOZJSjZQ8Jc68H6cpEPM9x';
            const fingerprint = 'SHA256:MSM5K1jQ3HJ4grfxjaRGr1o40qL2ds3+roJdIUJMTlQ';
            const text = `phone-bench-b ${key}\nphone-bench-a ${key}\nphone-bench-a ssh-rsa !!\n`;
            expect(hostKeyFingerprints(text, 'phone-bench-a')).toStrictEqual([
                { line: `phone-bench-a ${key}`, type: 'ssh-ed25519', fingerprint },
            ]);
            expect(
                [fingerprint, 'SHA256:short', `MD5:${fingerprint.slice(7)}`].map(isFingerprint),
            ).toStrictEqual([true, false, false]);
        });
    });
};
