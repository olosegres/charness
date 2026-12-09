import * as fs from 'fs';
import * as os from 'os';

/**
 * What `/doctor` says about the machine the bot runs on. Windows comes in two shapes that behave very differently: the bot on
 * Windows itself (native — no tmux, no in-place restart: `utils/nativeWindows.ts`) and the bot inside WSL, where it is a Linux
 * process and everything works. WSL is told apart by its kernel (`/proc/version` names Microsoft) and by the variable WSL sets.
 */

/**
 * @name HostSystem
 * @description The machine as `/doctor` names it. `wsl`: Linux inside Windows' WSL — `wslVersion` 1 or 2 when the kernel says
 * which, `distro` the WSL distribution's name (`WSL_DISTRO_NAME`, else the OS name of `/etc/os-release`). `linux.distro` is the
 * OS name of `/etc/os-release` (`Ubuntu 24.04.1 LTS`); `macos.version` the product version (`15.1`). `kernel` / `release` is the
 * kernel's release string, `arch` the CPU architecture as Node names it (`x64`, `arm64`). An unread part is `null`.
 */
export type HostSystem =
  | { kind: 'windowsNative'; release: string; arch: string }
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
/** WSL 1's emulated kernel: `<version>-<build>-Microsoft`, with a capital M. */
const wsl1KernelRe = /-Microsoft\b/;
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
 * @description Which WSL a Linux kernel belongs to, or `null` for a Linux that is not WSL: 2 or 1 from the kernel's wording,
 * `null` version when it names Microsoft without saying which, or when only `WSL_DISTRO_NAME` tells it is WSL.
 */
export function getWslVersion(kernelText: string, wslDistroName: string | undefined): { wslVersion: 1 | 2 | null } | null {
  if (!wslKernelRe.test(kernelText)) return wslDistroName ? { wslVersion: null } : null;
  if (wsl2KernelRe.test(kernelText)) return { wslVersion: 2 };
  return { wslVersion: wsl1KernelRe.test(kernelText) ? 1 : null };
}

/** @description Name the machine from what was read of it. */
export function detectHostSystem(facts: HostSystemFacts): HostSystem {
  const { arch, release } = facts;
  if (facts.platform === 'win32') return { kind: 'windowsNative', release, arch };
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
    arch: process.arch,
    wslDistroName: process.env.WSL_DISTRO_NAME,
    procVersion: platform === 'linux' ? readSystemFile(procVersionPath) : null,
    osRelease: platform === 'linux' ? readSystemFile(osReleasePath) : null,
    macSystemVersionPlist: platform === 'darwin' ? readSystemFile(macSystemVersionPlistPath) : null,
  };
}
