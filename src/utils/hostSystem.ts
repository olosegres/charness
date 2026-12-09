import * as fs from 'fs';
import * as os from 'os';

/**
 * What `/doctor` says about the machine the bot runs on. Windows comes in two shapes that behave very differently: the bot on
 * Windows itself (native — no tmux, no in-place restart: `utils/nativeWindows.ts`) and the bot inside WSL, where it is a Linux
 * process and everything works. WSL is told apart by its kernel (`/proc/version` names Microsoft) and by the variable WSL sets.
 */

/**
 * @name HostSystem
 * @description The machine as `/doctor` names it. `windowsNative.name`: `Windows 11`, `Windows 10`, a Server edition's own name,
 * else `Windows` ({@link getWindowsName}); `release` its version with the build (`10.0.22631`). `wsl`: Linux inside Windows' WSL — `wslVersion` 1 or 2 when the kernel says
 * which, `distro` the WSL distribution's name (`WSL_DISTRO_NAME`, else the OS name of `/etc/os-release`). `linux.distro` is the
 * OS name of `/etc/os-release` (`Ubuntu 24.04.1 LTS`); `macos.version` the product version (`15.1`). `kernel` / `release` is the
 * kernel's release string, `arch` the CPU architecture as Node names it (`x64`, `arm64`). An unread part is `null`.
 */
export type HostSystem =
  | { kind: 'windowsNative'; name: string; release: string; arch: string }
  | { kind: 'wsl'; wslVersion: 1 | 2 | null; distro: string | null; kernel: string; arch: string }
  | { kind: 'linux'; distro: string | null; kernel: string; arch: string }
  | { kind: 'macos'; version: string | null; darwinRelease: string; arch: string }
  | { kind: 'other'; name: string; release: string; arch: string };

/** What the detection reads of the machine — injected, so a test needs neither Windows nor WSL. */
export interface HostSystemFacts {
  platform: NodeJS.Platform;
  /** `os.release()`: the kernel's release (`5.15.167.4-microsoft-standard-WSL2`), Windows' version (`10.0.22631`). */
  release: string;
  /** `os.type()`: the kernel's name, for a platform without a case of its own (`FreeBSD`). */
  typeName: string;
  /** `os.version()`: on Windows the edition's name (`Windows 10 Pro` — also on Windows 11 — or `Windows Server 2022 Datacenter`). */
  versionName: string;
  arch: string;
  /** `WSL_DISTRO_NAME`, which WSL sets in the distribution's processes. */
  wslDistroName: string | undefined;
  /** The text of `/proc/version`, `null` when unreadable. */
  procVersion: string | null;
  /** The text of `/etc/os-release`, `null` when unreadable. */
  osRelease: string | null;
  /** The text of macOS' `/System/Library/CoreServices/SystemVersion.plist`, `null` when unreadable. */
  macSystemVersionPlist: string | null;
}

const procVersionPath = '/proc/version';
const osReleasePath = '/etc/os-release';
const macSystemVersionPlistPath = '/System/Library/CoreServices/SystemVersion.plist';

/** Both WSL kernels name Microsoft: WSL 2 its own Linux build (`…-microsoft-standard-WSL2`), WSL 1 the emulation (`4.4.0-19041-Microsoft`). */
const wslKernelRe = /microsoft/i;
/** WSL 2's kernel: `-microsoft-standard` (also the older `4.19.…-microsoft-standard`) or `WSL2`. */
const wsl2KernelRe = /microsoft-standard|wsl2/i;
/** WSL 1's emulated kernel is always `4.4.0-<Windows build>-Microsoft`; any other kernel naming Microsoft is a WSL 2 build. */
const wsl1KernelRe = /(?:^|\s)4\.4\.0-\d+-Microsoft\b/m;
/** The first Windows 11 build: Windows 11 still reports version 10.0 (`10.0.22631`), only the build tells it from Windows 10. */
const firstWindows11Build = 22000;
const windowsServerRe = /\bServer\b/;
const windows11Name = 'Windows 11';
const windows10Name = 'Windows 10';
/** A Windows that is neither 10 nor 11 (version 6.x and older), or whose version could not be read. */
const windowsName = 'Windows';
/** Windows 10 and 11 both report version 10.0. */
const windows10And11Major = 10;
const osReleasePrettyNameRe = /^PRETTY_NAME=(.*)$/m;
const osReleaseNameRe = /^NAME=(.*)$/m;
const plistProductVersionRe = /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/;

/** @description An `/etc/os-release` value without the quotes around it. */
function getUnquotedValue(rawValue: string): string {
  return rawValue.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

/** @description The OS name `/etc/os-release` gives (`PRETTY_NAME`, else `NAME`), or `null`. */
export function getOsReleaseName(osRelease: string | null): string | null {
  if (osRelease === null) return null;
  const match = osReleasePrettyNameRe.exec(osRelease) ?? osReleaseNameRe.exec(osRelease);
  const name = match ? getUnquotedValue(match[1]) : '';
  return name === '' ? null : name;
}

/** @description macOS' product version (`15.1`) from `SystemVersion.plist`, or `null`. */
export function getMacProductVersion(plist: string | null): string | null {
  const version = plist === null ? null : plistProductVersionRe.exec(plist)?.[1].trim();
  return version ? version : null;
}

/**
 * @description Which WSL a Linux kernel belongs to, or `null` for a Linux that is not WSL: 2 for WSL 2's own kernel wording, 1 only
 * for WSL 1's emulated `4.4.0-<build>-Microsoft`, `null` version for another kernel naming Microsoft (a custom build) or when only
 * `WSL_DISTRO_NAME` tells it is WSL.
 */
export function getWslVersion(kernelText: string, wslDistroName: string | undefined): { wslVersion: 1 | 2 | null } | null {
  if (!wslKernelRe.test(kernelText)) return wslDistroName ? { wslVersion: null } : null;
  if (wsl2KernelRe.test(kernelText)) return { wslVersion: 2 };
  return { wslVersion: wsl1KernelRe.test(kernelText) ? 1 : null };
}

/**
 * @description Windows' name from its release (`10.0.<build>`) and edition: a Server edition by its own name (Server 2022 has build
 * 20348, Server 2025 26100 — the build alone would call them 10 and 11), else Windows 11 from build 22000, Windows 10 below it.
 */
export function getWindowsName(release: string, versionName: string): string {
  if (windowsServerRe.test(versionName)) return versionName.trim();
  const [major, , build] = release.split('.').map((part) => Number.parseInt(part, 10));
  if (major !== windows10And11Major || Number.isNaN(build)) return windowsName;
  return build >= firstWindows11Build ? windows11Name : windows10Name;
}

/** @description Name the machine from what was read of it. */
export function detectHostSystem(facts: HostSystemFacts): HostSystem {
  const { arch, release } = facts;
  if (facts.platform === 'win32') return { kind: 'windowsNative', name: getWindowsName(release, facts.versionName), release, arch };
  if (facts.platform === 'darwin') return { kind: 'macos', version: getMacProductVersion(facts.macSystemVersionPlist), darwinRelease: release, arch };
  if (facts.platform !== 'linux') return { kind: 'other', name: facts.typeName, release, arch };
  const distro = getOsReleaseName(facts.osRelease);
  const wsl = getWslVersion(`${release}\n${facts.procVersion ?? ''}`, facts.wslDistroName);
  if (wsl === null) return { kind: 'linux', distro, kernel: release, arch };
  return { kind: 'wsl', wslVersion: wsl.wslVersion, distro: facts.wslDistroName || distro, kernel: release, arch };
}

/** @description A small system file's text, or `null` when it is not there or cannot be read. */
function readSystemFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** @description What this process reads of its machine; each file only on the platform that has it. */
export function readHostSystemFacts(): HostSystemFacts {
  const { platform } = process;
  return {
    platform,
    release: os.release(),
    typeName: os.type(),
    versionName: os.version(),
    arch: process.arch,
    wslDistroName: process.env.WSL_DISTRO_NAME,
    procVersion: platform === 'linux' ? readSystemFile(procVersionPath) : null,
    osRelease: platform === 'linux' ? readSystemFile(osReleasePath) : null,
    macSystemVersionPlist: platform === 'darwin' ? readSystemFile(macSystemVersionPlistPath) : null,
  };
}
