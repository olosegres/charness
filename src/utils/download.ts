/**
 * @description Resilient file download for Telegram media (voice notes, etc.).
 *
 * Extracted from `bot.ts` so it is side-effect-free and unit-testable against a
 * local HTTP server (importing `bot.ts` would construct a Telegraf instance and
 * read ENV at module load).
 *
 * Why this exists as its own module with retries:
 *
 * Telegram **API calls** (getUpdates, getFileLink, sendMessage) ride a tuned,
 * keep-alive, IPv4-pinned `https.Agent` shared by Telegraf — so they reuse a
 * warm socket. File **downloads** previously used the global agent: a fresh
 * cold TCP+TLS handshake to `api.telegram.org` on every voice note. On a
 * throttled / high-latency link that handshake intermittently stalls and trips
 * the 20s timeout — surfacing to the user as "Download timed out", forcing a
 * manual re-send. We fix that two ways:
 *
 *   1. Reuse the caller's warm agent (passed via `opts.agent`) so downloads
 *      ride the same pooled IPv4 connection as the API calls.
 *   2. Retry transient failures (timeout / connection reset / 5xx / 429)
 *      automatically with exponential backoff, so a single stall recovers on
 *      its own instead of bubbling up to the user.
 *
 * A self-hosted Bot API server run with `--local` serves no file over HTTP: its
 * `getFile` answers the ABSOLUTE path of the file on its own disk (its README asks
 * bots to handle exactly that). The Telegram side hands that path, as it is, to
 * {@link copyLocalBotApiFile} (`connectors/telegram/telegramFileSource.ts`) — never
 * through a link. A download takes http(s) links only: a `file:` link is refused like
 * any other protocol, and a redirect never leads to the disk. Error messages never
 * carry a link or a local path — both may hold the bot token or the OS user's name,
 * and a voice failure is shown in the topic.
 */

import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import { once } from 'events';
import { pipeline } from 'stream/promises';
import { dataDirFs } from '../dataDirFs';
import { getErrnoCode } from './errnoCode';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_RETRIES = 2; // → up to 3 attempts total
const MAX_REDIRECTS = 5;

const httpProtocols: ReadonlySet<string> = new Set(['http:', 'https:']);
const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** What {@link copyLocalBotApiFile}'s time limit resolves to when it ends first. */
const localCopyTimedOut = 'timedOut';

/**
 * @description Why a file a `--local` Bot API server keeps on ITS disk could not be read here: `missing` — this machine has
 * no such file (the server's disk is not the bot's: another container or host, or its folder mounted at another path),
 * `noAccess` — the file is there but the bot's user may not read it, `unreadable` — any other read error.
 */
export type LocalFileFailure = 'missing' | 'noAccess' | 'unreadable';

const missingFileCodes: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const noAccessCodes: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

/** @description The {@link LocalFileFailure} of a failed local read, by its errno code. */
export function getLocalFileFailure(code: string | undefined): LocalFileFailure {
  if (code !== undefined && missingFileCodes.has(code)) return 'missing';
  if (code !== undefined && noAccessCodes.has(code)) return 'noAccess';
  return 'unreadable';
}

/** Backoff before retry attempt N (1-based): 500ms, 1500ms, 3500ms, … (capped). */
function backoffMs(attempt: number): number {
  return Math.min(500 * (2 ** attempt - 1), 8_000);
}

export interface DownloadOptions {
  /** Reuse a warm keep-alive agent (HTTPS only). Cuts the cold-handshake stall. */
  agent?: https.Agent;
  /** Per-attempt socket timeout: the most a download (or a `--local` server's copy) may wait with nothing coming. */
  timeoutMs?: number;
  /** Number of RETRIES after the first attempt (so attempts = retries + 1). */
  retries?: number;
  /** Observability hook fired before each retry (1-based attempt that just failed). */
  onRetry?: (attempt: number, err: Error, delayMs: number) => void;
}

/**
 * @description A download failure that knows whether retrying could help.
 * Network stalls (timeout, ECONNRESET, …), HTTP 429 and 5xx are retryable;
 * HTTP 4xx and "too many redirects" are not (resending the same request will
 * keep failing).
 */
export class DownloadError extends Error {
  readonly retryable: boolean;
  readonly statusCode?: number;
  /** Set when the link named a file on the disk of a `--local` Bot API server and it could not be read here. */
  readonly localFileFailure?: LocalFileFailure;
  constructor(message: string, opts: { retryable: boolean; statusCode?: number; localFileFailure?: LocalFileFailure; cause?: unknown } ) {
    super(message);
    this.name = 'DownloadError';
    this.retryable = opts.retryable;
    this.statusCode = opts.statusCode;
    this.localFileFailure = opts.localFileFailure;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}

/** @description `link` parsed, or `null` when it is no URL at all. */
function parseLink(link: string, base?: URL): URL | null {
  try {
    return new URL(link, base);
  } catch {
    return null;
  }
}

/** @description A failure to write the copy on the bot's own side: final, and named by its errno code only (the message quotes the path). */
function createWriteFailedError(error: unknown): DownloadError {
  return new DownloadError(`Write failed: ${getErrnoCode(error) ?? 'unknown error'}`, { retryable: false, cause: error });
}

/**
 * @description Make a private folder (mode 700) for a download's copy, as `mkdtemp(prefix)` does: a random name no other local
 * user can guess, read or plant a link at. A folder that cannot be made (a temp folder that is not there, a full disk) is the
 * download's own write failure, named by its errno code only.
 */
export async function createPrivateDownloadFolder(prefix: string): Promise<string> {
  try {
    return await dataDirFs.promises.mkdtemp(prefix);
  } catch (error) {
    throw createWriteFailedError(error);
  }
}

/**
 * How many local copies gave up while their read was still blocked. Each such read holds one of Node's few thread-pool threads
 * (fs, dns) until the disk answers; a new copy from that disk would block another, and a few of them stall the whole bot.
 */
let stuckLocalReadCount = 0;

/**
 * @description Copy the file a `--local` Bot API server named by its absolute `filePath` from the local disk: the server keeps
 * its file, the caller gets its own copy at `destPath`. The path is read exactly as the server named it. The copy gives up when
 * nothing comes for `timeoutMs` (an idle limit, like the HTTP download's socket timeout: a slow but moving network mount gets
 * the whole file, a stalled one would hold the topic's voice queue forever); while a read that gave up is still blocked, a new
 * copy is refused at once. A read failure is final (the server finished writing the file before it answered, so a retry finds
 * the same) and names only its errno code — the path holds the bot token; a failure to write `destPath` is a write failure.
 * Nothing is left at `destPath`.
 */
export async function copyLocalBotApiFile(filePath: string, destPath: string, options: { timeoutMs?: number } = {}): Promise<void> {
  const leadIn = 'Could not read the file the local Bot API server keeps on its disk';
  if (stuckLocalReadCount > 0) {
    throw new DownloadError(`${leadIn}: an earlier read from that disk is still stuck`, { retryable: false, localFileFailure: 'unreadable' });
  }
  const idleLimitMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stopCopy = new AbortController();
  const source = fs.createReadStream(filePath);
  const destination = dataDirFs.createWriteStream(destPath);
  // The stream that failed first decides the kind of failure: `pipeline` destroys the other one with its own error after it.
  let failedSide: 'read' | 'write' | null = null;
  source.once('error', () => { failedSide ??= 'read'; });
  destination.once('error', () => { failedSide ??= 'write'; });
  const copy = pipeline(source, destination, { signal: stopCopy.signal });
  // Raced, not awaited alone: a stopped copy settles only once its read returns, and a read from a stalled mount may never.
  let timer: NodeJS.Timeout | undefined;
  let endIdle: (value: typeof localCopyTimedOut) => void = () => {};
  const idleLimit = new Promise<typeof localCopyTimedOut>((resolve) => { endIdle = resolve; });
  const armIdleLimit = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => endIdle(localCopyTimedOut), idleLimitMs);
  };
  armIdleLimit();
  source.on('data', armIdleLimit);
  let failure: unknown = null;
  let isTimedOut = false;
  try {
    isTimedOut = (await Promise.race([copy, idleLimit])) === localCopyTimedOut;
  } catch (err) {
    failure = err;
  } finally {
    clearTimeout(timer);
    source.off('data', armIdleLimit);
  }
  if (!isTimedOut && failure === null) return;
  if (isTimedOut) {
    stopCopy.abort();
    stuckLocalReadCount++;
    // Its late end is no one's to report: the idle limit already failed the copy. It settles once the read returns.
    copy.catch(() => {}).finally(() => { stuckLocalReadCount--; });
  }
  // Removed once closed: a destination still opening would otherwise be created after the removal.
  if (!destination.closed) await once(destination, 'close').catch(() => {});
  await dataDirFs.promises.unlink(destPath).catch(() => {});
  if (isTimedOut) throw new DownloadError(`${leadIn}: nothing came for ${idleLimitMs}ms`, { retryable: false, localFileFailure: 'unreadable' });
  if (failedSide === 'write') throw createWriteFailedError(failure);
  const code = getErrnoCode(failure);
  throw new DownloadError(`${leadIn} (${code ?? 'unknown error'})`, { retryable: false, localFileFailure: getLocalFileFailure(code), cause: failure });
}

/** Node socket/DNS error codes that are worth a retry. */
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
]);

/**
 * @description Classify an arbitrary thrown value into retryable / not.
 * `DownloadError` carries its own verdict; raw socket errors are matched by
 * `code`; an unknown error is treated as NON-retryable (fail fast rather than
 * loop on a bug).
 */
export function checkIsRetryableDownloadError(err: unknown): boolean {
  if (err instanceof DownloadError) return err.retryable;
  const code = getErrnoCode(err);
  if (code && RETRYABLE_CODES.has(code)) return true;
  // Telegraf/undici sometimes surface socket resets as a bare "socket hang up".
  const msg = err instanceof Error ? err.message : '';
  return /socket hang up|timed out|timeout/i.test(msg);
}

/**
 * @description One download attempt. Follows up to {@link MAX_REDIRECTS} 3xx
 * hops, rejects non-2xx with a status-tagged {@link DownloadError}, and tears
 * down the partial file on any failure. Reuses `opts.agent` for HTTPS so the
 * request rides the warm pooled connection instead of a cold handshake.
 */
export function downloadFileOnce(url: string, destPath: string, opts: DownloadOptions = {}, depth = 0): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (depth > MAX_REDIRECTS) {
    return Promise.reject(new DownloadError(`Too many redirects (>${MAX_REDIRECTS})`, { retryable: false }));
  }
  // Checked before anything is opened: Node's http client throws at once on another protocol, which left the write
  // stream below open and an empty file behind. A redirect to a `file:` link lands here too and is refused.
  const link = parseLink(url);
  if (!link) return Promise.reject(new DownloadError('Download link is not a valid URL', { retryable: false }));
  if (!httpProtocols.has(link.protocol)) {
    const leadIn = depth > 0 ? 'Download was redirected to a link' : 'Download link';
    return Promise.reject(new DownloadError(`${leadIn} of an unsupported protocol (${link.protocol})`, { retryable: false }));
  }

  return new Promise((resolve, reject) => {
    const isHttps = link.protocol === 'https:';
    const client = isHttps ? https : http;
    const file = dataDirFs.createWriteStream(destPath);
    const cleanup = () => dataDirFs.promises.unlink(destPath).catch(() => {});
    let isFailed = false;
    /** Ends the attempt once, whichever of the request and the file fails first: the file is closed and removed. */
    const fail = (error: DownloadError): void => {
      if (isFailed) return;
      isFailed = true;
      file.destroy();
      cleanup().then(() => reject(error));
    };

    // Only an https.Agent makes sense for https requests; never hand it to the
    // plain-http client (Telegram file URLs are https, but stay defensive).
    const reqOptions = isHttps && opts.agent ? { agent: opts.agent } : {};

    const req = client.get(link, reqOptions, (response) => {
      const status = response.statusCode ?? 0;

      // Follow redirects (301/302/303/307/308). Drain the response so the
      // socket can be returned to the keep-alive pool instead of being torn
      // down — important when reusing a shared agent. A relative `Location`
      // is resolved against the link it came from.
      const redirectLink = redirectStatuses.has(status) && response.headers.location
        ? parseLink(response.headers.location, link)
        : null;
      if (redirectLink) {
        response.resume();
        file.close(() => {
          cleanup().then(() =>
            downloadFileOnce(redirectLink.toString(), destPath, opts, depth + 1).then(resolve, reject),
          );
        });
        return;
      }

      // Anything outside 2xx is a failure. Without this the error body (HTML /
      // JSON) was piped into the file, yielding broken "audio" that Whisper
      // later rejected with an opaque 400. 4xx is permanent; 429/5xx may pass
      // on a retry.
      if (status < 200 || status >= 300) {
        response.resume();
        const retryable = status === 429 || status >= 500;
        file.close(() => {
          cleanup().then(() =>
            reject(new DownloadError(
              `Download failed: HTTP ${status} ${response.statusMessage ?? ''}`.trim(),
              { retryable, statusCode: status },
            )),
          );
        });
        return;
      }

      // A connection that closes in the middle of the body is an error of the RESPONSE only: the request stays silent and `pipe`
      // never ends the file, so without this the attempt never settled, and the topic it belongs to took no message until the
      // bot restarted (TGC-119).
      response.on('error', (err) => {
        fail(new DownloadError('Download was cut in the middle', { retryable: true, cause: err }));
      });
      response.pipe(file);
      file.on('finish', () => { file.close(() => resolve()); });
    });

    // A local write error (a folder that is not there, a full disk) is not worth retrying. Listened to from the start:
    // opening the file fails long before the answer comes, and a stream error nobody listens to is thrown, which ends
    // the bot. While the voice's temp folder was a fixed `/tmp` — `<drive>:\tmp` on Windows, which Windows does not
    // create by default — every voice note on such a machine hit exactly this. Only the errno code: the message quotes
    // the destination path, which names the OS user, and a voice failure is shown in the topic.
    file.on('error', (err) => {
      fail(createWriteFailedError(err));
      req.destroy();
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new DownloadError(`Download timed out after ${timeoutMs}ms`, { retryable: true }));
    });

    req.on('error', (err) => {
      // `req.destroy(downloadError)` re-emits our own error here — pass it
      // through unchanged so its `retryable` verdict survives.
      fail(err instanceof DownloadError ? err : new DownloadError(
        err.message,
        { retryable: checkIsRetryableDownloadError(err), cause: err },
      ));
    });
  });
}

/**
 * @description Download with automatic retries on transient failures. Resolves
 * once the file is written; rejects with the LAST error after exhausting
 * retries (or immediately on a non-retryable error). This is the function
 * callers should use — a stalled connection now recovers on its own instead of
 * forcing the user to re-send the media. Only http(s) links: a `file:` link is
 * refused, so no caller can make a download read the local disk.
 */
export async function downloadFile(url: string, destPath: string, opts: DownloadOptions = {}): Promise<void> {
  const retries = opts.retries ?? DEFAULT_RETRIES;
  let lastErr: Error = new DownloadError('download not attempted', { retryable: false });

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await downloadFileOnce(url, destPath, opts);
      return;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const canRetry = attempt < retries && checkIsRetryableDownloadError(err);
      if (!canRetry) throw lastErr;
      const delay = backoffMs(attempt + 1);
      opts.onRetry?.(attempt + 1, lastErr, delay);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}
