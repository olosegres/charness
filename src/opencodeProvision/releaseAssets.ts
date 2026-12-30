/**
 * @description The release archives of the pinned OpenCode 2 the bot can download, with the sums of the release's `SHA256SUMS`.
 * Built for Linux with glibc on x64 and arm64. No CPU check: the release's `x64` and `x64-baseline` archives are one file.
 */

import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';

/** The release the sums below are of: another pin needs their new values. */
export const releaseSumsVersion = '2.5.1';

const releaseSums: Readonly<Record<string, string>> = {
  'opencode-linux-arm64.tar.gz': '6afc1b953127381518082622e338aec53d4f11f4840d99c3123e3b8845f23372',
  'opencode-linux-x64.tar.gz': '44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def',
};

export type ProcessLibc = 'glibc' | 'other';

export interface OpenCodeAsset {
  fileName: string;
  url: string;
  sha256: string;
}

/** @description The libc this Node runs on: its report names the glibc version only when there is one. */
export function getProcessLibc(): ProcessLibc {
  const report = process.report.getReport();
  const header: unknown = 'header' in report ? report.header : null;
  return typeof header === 'object' && header !== null && 'glibcVersionRuntime' in header ? 'glibc' : 'other';
}

/** @description The archive for a system; `null` when the bot has no build for it. */
export function pickAsset(platform: NodeJS.Platform, arch: string, libc: ProcessLibc): OpenCodeAsset | null {
  if (platform !== 'linux' || libc !== 'glibc') return null;
  const fileName = `opencode-linux-${arch}.tar.gz`;
  const sha256 = releaseSums[fileName];
  if (sha256 === undefined) return null;
  return { fileName, sha256, url: `https://github.com/anomalyco/opencode/releases/download/v${pinnedOpenCodeV2Version}/${fileName}` };
}
