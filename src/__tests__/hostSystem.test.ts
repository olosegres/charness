/**
 * @description `detectHostSystem` (`utils/hostSystem.ts`): native Windows and Windows via WSL told apart — WSL by its kernel
 * (`/proc/version`, `os.release()`) and `WSL_DISTRO_NAME`, its version 1 or 2 from the kernel's wording — and macOS / Linux named
 * from their release files. The line `/doctor` words from it: `doctorLine.test.ts` › the system line.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { detectHostSystem, getMacProductVersion, getOsReleaseName, getWindowsName, getWslVersion, type HostSystemFacts } from '../utils/hostSystem';

const ubuntuOsRelease = 'NAME="Ubuntu"\nVERSION_ID="22.04"\nPRETTY_NAME="Ubuntu 22.04.3 LTS"\nID=ubuntu\n';
const wsl2Kernel = '5.15.167.4-microsoft-standard-WSL2';
const wsl2ProcVersion = `Linux version ${wsl2Kernel} (root@f9c826d3017f) (gcc (GCC) 11.2.0, GNU ld (GNU Binutils) 2.37) #1 SMP Tue Nov 5 00:21:55 UTC 2024\n`;
const wsl1Kernel = '4.4.0-19041-Microsoft';
const wsl1ProcVersion = `Linux version ${wsl1Kernel} (Microsoft@Microsoft.com) (gcc version 5.4.0 (GCC) ) #488-Microsoft Mon Sep 01 13:43:00 PST 2020\n`;

function createFacts(overrides: Partial<HostSystemFacts>): HostSystemFacts {
  return {
    platform: 'linux',
    release: '6.8.0-48-generic',
    typeName: 'Linux',
    versionName: '#48-Ubuntu SMP PREEMPT_DYNAMIC',
    arch: 'x64',
    wslDistroName: undefined,
    procVersion: 'Linux version 6.8.0-48-generic (buildd@lcy02-amd64-010) (x86_64-linux-gnu-gcc-13) #48-Ubuntu SMP\n',
    osRelease: 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\n',
    macSystemVersionPlist: null,
    ...overrides,
  };
}

test('native Windows is Windows itself, by the platform, named 10 or 11 by its build (both report version 10.0)', () => {
  const windowsFacts = { platform: 'win32' as const, typeName: 'Windows_NT', versionName: 'Windows 10 Pro', procVersion: null, osRelease: null };
  assert.deepEqual(
    detectHostSystem(createFacts({ ...windowsFacts, release: '10.0.22631' })),
    { kind: 'windowsNative', name: 'Windows 11', release: '10.0.22631', arch: 'x64' },
    'Windows 11 calls its edition «Windows 10 Pro» too: the build decides',
  );
  assert.deepEqual(detectHostSystem(createFacts({ ...windowsFacts, release: '10.0.19045' })), { kind: 'windowsNative', name: 'Windows 10', release: '10.0.19045', arch: 'x64' });
});

test('the Windows name: 11 from build 22000, 10 below it, a Server edition by its own name, an older or unreadable version plain', () => {
  assert.equal(getWindowsName('10.0.22000', 'Windows 10 Home'), 'Windows 11');
  assert.equal(getWindowsName('10.0.21999', 'Windows 10 Home'), 'Windows 10');
  assert.equal(getWindowsName('10.0.26100', 'Windows Server 2025 Datacenter'), 'Windows Server 2025 Datacenter', 'its build would read as Windows 11');
  assert.equal(getWindowsName('10.0.20348', 'Windows Server 2022 Standard'), 'Windows Server 2022 Standard');
  assert.equal(getWindowsName('6.3.9600', 'Windows 8.1 Pro'), 'Windows');
  assert.equal(getWindowsName('', ''), 'Windows');
});

test('WSL 2: the kernel names microsoft-standard / WSL2; the distribution is WSL_DISTRO_NAME', () => {
  assert.deepEqual(
    detectHostSystem(createFacts({ release: wsl2Kernel, procVersion: wsl2ProcVersion, osRelease: ubuntuOsRelease, wslDistroName: 'Ubuntu-22.04' })),
    { kind: 'wsl', wslVersion: 2, distro: 'Ubuntu-22.04', kernel: wsl2Kernel, arch: 'x64' },
  );
});

test('WSL 2 under a service that lost WSL_DISTRO_NAME: still WSL 2, the distribution from /etc/os-release', () => {
  assert.deepEqual(
    detectHostSystem(createFacts({ release: wsl2Kernel, procVersion: wsl2ProcVersion, osRelease: ubuntuOsRelease })),
    { kind: 'wsl', wslVersion: 2, distro: 'Ubuntu 22.04.3 LTS', kernel: wsl2Kernel, arch: 'x64' },
  );
});

test('WSL 1: the emulated kernel ends in -Microsoft', () => {
  assert.deepEqual(
    detectHostSystem(createFacts({ release: wsl1Kernel, procVersion: wsl1ProcVersion, osRelease: ubuntuOsRelease, wslDistroName: 'Ubuntu' })),
    { kind: 'wsl', wslVersion: 1, distro: 'Ubuntu', kernel: wsl1Kernel, arch: 'x64' },
  );
});

test('WSL whose kernel does not say which (a custom kernel, an unreadable /proc/version): WSL with no version', () => {
  assert.deepEqual(
    detectHostSystem(createFacts({ release: '6.6.0-custom', procVersion: null, osRelease: null, wslDistroName: 'Debian' })),
    { kind: 'wsl', wslVersion: null, distro: 'Debian', kernel: '6.6.0-custom', arch: 'x64' },
  );
  assert.deepEqual(getWslVersion('Linux version 5.10.16.3-Microsoft-custom', undefined), { wslVersion: null }, 'a capital M on a 5.x kernel is no WSL 1');
  assert.deepEqual(getWslVersion('4.4.0-22621-Microsoft', undefined), { wslVersion: 1 }, 'WSL 1 by os.release() alone');
  assert.deepEqual(getWslVersion('Linux version 4.19.104-microsoft-standard', undefined), { wslVersion: 2 }, 'an early WSL 2 kernel');
  assert.deepEqual(getWslVersion('Linux version 5.4.0-microsoft', undefined), { wslVersion: null }, 'Microsoft named, the version not');
});

test('plain Linux: no Microsoft kernel and no WSL variable', () => {
  assert.deepEqual(detectHostSystem(createFacts({})), { kind: 'linux', distro: 'Ubuntu 24.04.1 LTS', kernel: '6.8.0-48-generic', arch: 'x64' });
  assert.deepEqual(detectHostSystem(createFacts({ osRelease: null, arch: 'arm64' })), { kind: 'linux', distro: null, kernel: '6.8.0-48-generic', arch: 'arm64' });
});

test('macOS by its product version from SystemVersion.plist; another platform by its kernel name', () => {
  const plist = '<?xml version="1.0"?>\n<plist version="1.0">\n<dict>\n\t<key>ProductName</key>\n\t<string>macOS</string>\n\t<key>ProductVersion</key>\n\t<string>15.1</string>\n</dict>\n</plist>\n';
  assert.deepEqual(
    detectHostSystem(createFacts({ platform: 'darwin', release: '24.1.0', typeName: 'Darwin', arch: 'arm64', procVersion: null, osRelease: null, macSystemVersionPlist: plist })),
    { kind: 'macos', version: '15.1', darwinRelease: '24.1.0', arch: 'arm64' },
  );
  assert.equal(getMacProductVersion(null), null);
  assert.equal(getMacProductVersion('<plist></plist>'), null);
  assert.deepEqual(
    detectHostSystem(createFacts({ platform: 'freebsd', release: '14.1-RELEASE', typeName: 'FreeBSD', procVersion: null, osRelease: null })),
    { kind: 'other', name: 'FreeBSD', release: '14.1-RELEASE', arch: 'x64' },
  );
});

test('the OS name of /etc/os-release: PRETTY_NAME, else NAME, without quotes', () => {
  assert.equal(getOsReleaseName('NAME=Alpine Linux\nID=alpine\n'), 'Alpine Linux');
  assert.equal(getOsReleaseName("PRETTY_NAME='Debian GNU/Linux 12 (bookworm)'\n"), 'Debian GNU/Linux 12 (bookworm)');
  assert.equal(getOsReleaseName('PRETTY_NAME=""\nID=x\n'), null, 'an empty name is no name');
  assert.equal(getOsReleaseName(null), null);
});
