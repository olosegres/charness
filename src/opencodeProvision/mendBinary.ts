/**
 * @description Having the binary of the OpenCode 2 in use there and whole: `tools` may have been cleaned up, or left out of a backup,
 * and nobody can go back to OpenCode 1. No start of a server waits for the download: it runs once, apart from them, for all accounts.
 */

import { AgentBackendNoticeError } from '../adapters/backendUnavailableError';
import { t } from '../i18n';
import { checkIsOpenCodeV2Installed, readInstalledOpenCodeV2Version } from '../openCodeV2/binaryVersion';
import { getOpenCodeV2BinaryPath } from '../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import type { CliVersionReading } from '../utils/cliVersionRead';
import { installOpenCodeBinary, OpenCodeInstallError } from './installBinary';
import { getOpenCodeInstallFailureReason } from './installFailureReason';
import { getProcessLibc, pickAsset, type OpenCodeAsset } from './releaseAssets';

/** For so long the starts that follow a failed download are told of it and begin no other one. */
const failureMemoryMs = 4 * 60_000;
/** The same over a full disk: it is noticed late, after most of about 135 MB, and nobody frees it within minutes. */
const diskFailureMemoryMs = 60 * 60_000;
/** For so long a file that gives no version is not downloaded again, once a whole download gave none here either. */
const unrunnableMemoryMs = 60 * 60_000;

/** @description No server can start yet: its binary is being downloaded. `ended` settles as the download does, with the line to tell. */
export class OpenCodeBinaryDownloadingError extends AgentBackendNoticeError {
  constructor(readonly ended: Promise<void>) {
    super('OpenCode', t('openCodeSwitch.notReady', { version: 2, reason: t('openCodeSwitch.binaryDownloadingReason') }), new Error('its binary is being downloaded'));
    this.name = 'OpenCodeBinaryDownloadingError';
  }
}

let look: Promise<CliVersionReading> | null = null;
let download: Promise<void> | null = null;
let failure: { error: unknown; at: number } | null = null;
let unrunnableAt: number | null = null;
const downloadListeners = new Set<() => void>();

/** What the topics are told of a download that failed. */
function getLostBinaryError(error: unknown): unknown {
  if (!(error instanceof OpenCodeInstallError) || error.kind === 'cancelled') return error;
  return new AgentBackendNoticeError('OpenCode', t('openCodeSwitch.binaryLostNotice', { reason: getOpenCodeInstallFailureReason(error.kind) }), error);
}

function checkIsDiskFailure(error: unknown): boolean {
  return error instanceof OpenCodeInstallError && error.kind === 'disk';
}

function checkIsFailureRecent(): boolean {
  return failure !== null && Date.now() - failure.at < (checkIsDiskFailure(failure.error) ? diskFailureMemoryMs : failureMemoryMs);
}

/** Is a server started from it, whatever the reading? Not from one that is missing, of another version, or damaged: it ends by itself. */
function checkIsServerTried(reading: CliVersionReading): boolean {
  if (reading.version !== null) return reading.version === pinnedOpenCodeV2Version;
  if (reading.isBinaryMissing) return false;
  return !reading.isEndedByItself || (unrunnableAt !== null && Date.now() - unrunnableAt < unrunnableMemoryMs);
}

function beginDownload(dataDirectory: string, asset: OpenCodeAsset): Promise<void> {
  failure = null;
  download = installOpenCodeBinary({ dataDirectory, asset }).then(() => undefined, (error: unknown) => {
    console.error('[OpenCode 2] its binary could not be downloaded again:', error instanceof Error ? error.message : error);
    failure = { error, at: Date.now() };
    if (error instanceof OpenCodeInstallError && error.kind === 'version') unrunnableAt = Date.now();
    throw getLostBinaryError(error);
  }).finally(() => { download = null; });
  // Whoever waits for it hears of it.
  download.catch(() => undefined);
  for (const listener of downloadListeners) listener();
  return download;
}

/**
 * @description Look at the binary before a server is started from it. Rejects at once with {@link OpenCodeBinaryDownloadingError} while
 * it is downloaded, and with the line the topics are told for a while after that failed. A binary that gave no version is downloaded when
 * it ended by itself; one that was stopped at the deadline or could not be started is not judged: the server is tried.
 */
export async function mendOpenCodeBinary(dataDirectory: string, asset = pickAsset(process.platform, process.arch, getProcessLibc())): Promise<void> {
  // The operator put it there: the bot has no build for this system.
  if (asset === null) return;
  if (download === null) {
    look ??= readInstalledOpenCodeV2Version(dataDirectory).finally(() => { look = null; });
    const reading = await look;
    const isServerTried = checkIsServerTried(reading);
    const finding = `[OpenCode 2] ${getOpenCodeV2BinaryPath(dataDirectory)}: ${reading.version === null ? reading.failureReason : `version ${reading.version}`}`;
    if (isServerTried) {
      if (reading.version === null) console.warn(`${finding}; the server is tried from it`);
      failure = null;
      return;
    }
    if (failure !== null && checkIsFailureRecent()) throw getLostBinaryError(failure.error);
    if (download === null) console.warn(`${finding}; it is downloaded again`);
  }
  throw new OpenCodeBinaryDownloadingError(download ?? beginDownload(dataDirectory, asset));
}

/** @description Is the binary being downloaded now? */
export function checkIsOpenCodeBinaryDownloading(): boolean {
  return download !== null;
}

/** @description Is it known that no server can be started now: the binary is not there, is downloaded, or could not be a moment ago? */
export function checkIsOpenCodeBinaryUnusable(dataDirectory: string): boolean {
  return download !== null || checkIsFailureRecent() || !checkIsOpenCodeV2Installed(dataDirectory);
}

/** @description A person tries again: the next start may download, however short ago that failed. */
export function forgetOpenCodeBinaryFailure(): void {
  failure = null;
}

/** @description The bot tries again by itself, every few minutes: the next start may download, unless the disk was full within the hour. */
export function forgetOpenCodeBinaryFailureForRetry(): void {
  if (failure !== null && !checkIsDiskFailure(failure.error)) failure = null;
}

/** @description `listener` hears of every download that begins from now on. Returns the end of it. */
export function watchOpenCodeBinaryDownload(listener: () => void): () => void {
  downloadListeners.add(listener);
  return () => { downloadListeners.delete(listener); };
}
