/**
 * @description Voice-note transcription against an OpenAI-compatible
 * `/audio/transcriptions` HTTP API (Groq, OpenAI, a custom server or the local
 * GigaAM sidecar), with automatic retries on transient failures. Which engine
 * answers, and in which order, is decided by `../stt/transcribeChain`.
 *
 * Extracted from `bot.ts` so it is side-effect-free and testable against a
 * local HTTP server (importing `bot.ts` would construct a Telegraf instance and
 * read ENV at module load) — the same reasoning as `./download`.
 *
 * Why retries: Groq normally answers in well under a second, yet a request
 * occasionally stalls past the timeout. Without a retry that voice note was
 * simply lost and the user had to re-record it. A timeout, a network error, an
 * HTTP 408 / 409 and a 5xx are retried after a pause (5 s, then 15 s); a 429
 * waits at least as long as the provider's `Retry-After`; any other 4xx fails
 * at once, since resending the same request would fail the same way.
 */

import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import FormData from 'form-data';
import { getRetryAfterHeaderMs } from './retryAfterHeader';

/** Pauses before the automatic retries: the 1st after 5 s, the 2nd after 15 s. */
export const transcribeRetryDelaysMs: readonly number[] = [5_000, 15_000];

const groqTranscriptionUrl = 'https://api.groq.com/openai/v1/audio/transcriptions';
const openAiTranscriptionUrl = 'https://api.openai.com/v1/audio/transcriptions';
const groqTranscriptionModel = 'whisper-large-v3';
const openAiTranscriptionModel = 'whisper-1';
const tooManyRequestsStatus = 429;
const firstServerErrorStatus = 500;
/**
 * 408 Request Timeout and 409 Conflict pass on a resend — the same set the
 * official OpenAI / Groq SDKs retry besides 429 and 5xx.
 */
const retryableClientErrorStatuses: ReadonlySet<number> = new Set([408, 409]);
const errorBodyPreviewLength = 500;
/**
 * The interim (1xx) response header in which the local engine names the seconds of audio queued ahead of this upload:
 * it recognises voices strictly in arrival order, so a voice may wait in line before its own recognition starts.
 */
export const queuedAudioSecondsHeader = 'x-charness-queued-audio-seconds';
/** The longest timer Node holds (2^31 − 1 ms, ~24.8 days); a longer one is cut to 1 ms with a warning. */
const maxTimerMs = 2 ** 31 - 1;

/**
 * @description Where and how a voice note is transcribed.
 */
export interface TranscriptionEndpoint {
  url: string;
  /** Sent as a bearer token; a keyless custom server has none. */
  apiKey?: string;
  model: string;
  /** ISO-639-1 hint (`ru`); absent → the engine detects the language itself, and no field is sent. */
  language?: string;
}

/**
 * @description Whether a failed attempt is worth repeating: `transient`
 * (timeout / network error / 408 / 409 / 5xx), `rateLimited` (429 — honour
 * `Retry-After`), or `permanent` (any other failure — a retry would fail the
 * same way).
 */
export type TranscribeFailureKind = 'transient' | 'rateLimited' | 'permanent';

export type TranscribeResult =
  | { ok: true; text: string }
  | { ok: false; error: string; isDefinitive?: true };

type TranscribeAttemptResult =
  | { ok: true; text: string }
  | { ok: false; error: string; failureKind: TranscribeFailureKind; retryAfterSec?: number; isDefinitive?: true };

/**
 * @description Details of a failed attempt that is about to be retried.
 */
export interface TranscribeRetryInfo {
  /** 1-based number of the attempt that just failed. */
  attemptNumber: number;
  error: string;
  /** Pause before the next attempt. */
  delayMs: number;
}

export interface TranscribeAudioOptions {
  /** Per-attempt socket inactivity timeout. */
  timeoutMs: number;
  /** Pause before each retry; its length is the retry count. Defaults to {@link transcribeRetryDelaysMs}. */
  retryDelaysMs?: readonly number[];
  /** Fired before each retry, e.g. to tell the user a retry is coming. */
  onRetry?: (info: TranscribeRetryInfo) => void;
  /**
   * The endpoint to use for the next attempt, asked for before every RETRY. An engine backed by a process may have
   * restarted on another port since the first attempt: a retry on the old endpoint would hit a refused port. A
   * rejection ends the attempts with its message.
   */
  refreshEndpoint?: () => Promise<TranscriptionEndpoint>;
  /**
   * The timeout once the engine reports the audio queued ahead of the upload ({@link queuedAudioSecondsHeader}), so the
   * wait in line does not count against a budget sized for the voice alone. Without it a report changes nothing.
   */
  getTimeoutMsForQueuedAudio?: (queuedAudioSeconds: number) => number;
}

/** @description The seconds an interim response reports as queued ahead, or `null` when it reports nothing usable. */
function getQueuedAudioSeconds(headers: http.IncomingHttpHeaders): number | null {
  const header = headers[queuedAudioSecondsHeader];
  const seconds = Number(Array.isArray(header) ? header[0] : header);
  return header !== undefined && Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** @description The Groq Whisper endpoint for `apiKey`. */
export function createGroqEndpoint(apiKey: string): TranscriptionEndpoint {
  return { url: groqTranscriptionUrl, apiKey, model: groqTranscriptionModel };
}

/** @description The OpenAI Whisper endpoint for `apiKey`. */
export function createOpenAiEndpoint(apiKey: string): TranscriptionEndpoint {
  return { url: openAiTranscriptionUrl, apiKey, model: openAiTranscriptionModel };
}

/** @description A custom OpenAI-compatible server; `model` defaults to `whisper-1`. */
export function createCustomEndpoint(input: { url: string; apiKey?: string; model?: string }): TranscriptionEndpoint {
  return { url: input.url, apiKey: input.apiKey, model: input.model ?? openAiTranscriptionModel };
}

/**
 * @description Classify a non-2xx HTTP status of the transcription API.
 */
export function getTranscribeFailureKind(status: number): TranscribeFailureKind {
  if (status === tooManyRequestsStatus) return 'rateLimited';
  if (status >= firstServerErrorStatus || retryableClientErrorStatuses.has(status)) return 'transient';
  return 'permanent';
}

/**
 * @description Pause before retry number `retryIndex` (0-based), or `null`
 * when the failure must not be retried (permanent, or the schedule is used
 * up). A 429 never retries sooner than the schedule NOR sooner than the
 * provider's `Retry-After` asks.
 */
export function getTranscribeRetryDelayMs(input: {
  failureKind: TranscribeFailureKind;
  retryIndex: number;
  retryAfterSec?: number;
  retryDelaysMs?: readonly number[];
}): number | null {
  if (input.failureKind === 'permanent') return null;
  const scheduledDelayMs = (input.retryDelaysMs ?? transcribeRetryDelaysMs)[input.retryIndex];
  if (scheduledDelayMs === undefined) return null;
  if (input.failureKind === 'rateLimited' && input.retryAfterSec !== undefined) {
    return Math.max(input.retryAfterSec * 1000, scheduledDelayMs);
  }
  return scheduledDelayMs;
}

function parseRetryAfterSec(header: string | string[] | undefined): number | undefined {
  const waitMs = getRetryAfterHeaderMs(Array.isArray(header) ? header[0] : header, Date.now());
  return waitMs ? Math.ceil(waitMs / 1000) : undefined;
}

function getApiErrorMessage(body: string): string {
  const bodyPreview = body.slice(0, errorBodyPreviewLength);
  try {
    const errorJson = JSON.parse(body);
    const apiMessage = errorJson?.error?.message ?? errorJson?.error;
    return typeof apiMessage === 'string' ? apiMessage : bodyPreview;
  } catch {
    return bodyPreview;
  }
}

/**
 * @description One transcription request. Never rejects: every failure comes
 * back classified so {@link transcribeAudio} can decide whether to retry — one
 * Node refuses before sending anything included.
 */
async function transcribeAudioOnce(
  filePath: string,
  endpoint: TranscriptionEndpoint,
  timeoutMs: number,
  getTimeoutMsForQueuedAudio?: (queuedAudioSeconds: number) => number,
): Promise<TranscribeAttemptResult> {
  // Detect a 0-byte download up-front: previously this would still be sent
  // to Whisper, which replies 400 with a generic "file is empty" body that
  // the old error path swallowed silently. Failing here gives the operator
  // a concrete cause (download produced no bytes) without the round-trip.
  let fileSize = 0;
  try {
    fileSize = (await fsp.stat(filePath)).size;
  } catch (e) {
    return { ok: false, error: `stat failed: ${e instanceof Error ? e.message : e}`, failureKind: 'permanent', isDefinitive: true };
  }
  if (fileSize === 0) return { ok: false, error: 'downloaded audio is empty', failureKind: 'permanent', isDefinitive: true };

  const form = new FormData();

  return new Promise((resolve) => {
    // Audit S14 / #33: install the error handler before piping the form
    // so a socket error during the initial handshake can't escape. Also
    // add a hard timeout so a hung Groq/OpenAI response can't block the
    // voice-message path indefinitely.
    let req: http.ClientRequest;
    try {
      const url = new URL(endpoint.url);
      const client = url.protocol === 'https:' ? https : http;
      req = client.request(url, {
        method: 'POST',
        headers: {
          ...form.getHeaders(),
          ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
        },
      }, handleResponse);
    } catch (e) {
      // Node refuses some requests before sending anything — a header value with a character no header may carry (a key
      // pasted with a zero-width space into a hand-written stt.json). That is this engine's failure, not the voice's: the
      // chain moves on to the next engine. Node's message names the header, never its value.
      resolve({ ok: false, error: `the request could not be sent: ${e instanceof Error ? e.message : 'unknown error'}`, failureKind: 'permanent' });
      return;
    }
    // The file is opened only for a request that exists: an upload that never starts leaves no open file behind.
    // Explicit filename + content-type: form-data's auto-detection from the
    // ReadStream's path usually works, but some intermediaries strip
    // path-based hints. Setting both makes the multipart upload deterministic.
    form.append('file', fs.createReadStream(filePath), {
      filename: path.basename(filePath),
      contentType: 'audio/ogg',
    });
    form.append('model', endpoint.model);
    if (endpoint.language) form.append('language', endpoint.language);

    function handleResponse(res: http.IncomingMessage): void {
      // Decode across chunk boundaries: per-chunk `toString()` garbled a
      // multi-byte character (e.g. Cyrillic) split between two chunks.
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk: string) => { body += chunk; });
      // A connection reset mid-body destroys only the RESPONSE: `end` never
      // fires and the request emits no `error`, so without this the attempt
      // would hang forever and stall the thread's voice queue.
      res.on('error', (e) => {
        resolve({ ok: false, error: e.message, failureKind: 'transient' });
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          resolve({
            ok: false,
            error: `HTTP ${status}: ${getApiErrorMessage(body)}`,
            failureKind: getTranscribeFailureKind(status),
            retryAfterSec: parseRetryAfterSec(res.headers['retry-after']),
          });
          return;
        }
        try {
          const json = JSON.parse(body);
          if (typeof json.text === 'string' && json.text.length > 0) {
            resolve({ ok: true, text: json.text });
            return;
          }
          // Definitive: Groq hallucinates on silence, so another engine's text would not be more true.
          resolve({ ok: false, error: 'transcription returned empty text', failureKind: 'permanent', isDefinitive: true });
        } catch {
          resolve({
            ok: false,
            // A page of a proxy is quoted; anything else may be the recognised words, and the error goes to the log.
            error: `malformed response from Whisper API: ${body.trimStart().startsWith('<') ? body.slice(0, errorBodyPreviewLength) : `${body.length} characters that are no JSON`}`,
            failureKind: 'permanent',
          });
        }
      });
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('transcription timed out'));
    });
    req.on('information', (info) => {
      const queuedAudioSeconds = getQueuedAudioSeconds(info.headers);
      if (queuedAudioSeconds !== null && getTimeoutMsForQueuedAudio) {
        req.setTimeout(Math.min(getTimeoutMsForQueuedAudio(queuedAudioSeconds), maxTimerMs));
      }
    });
    req.on('error', (e) => {
      resolve({ ok: false, error: e instanceof Error ? e.message : String(e), failureKind: 'transient' });
    });
    form.pipe(req);
  });
}

/**
 * @description Transcribe a voice note, retrying transient failures on the
 * {@link transcribeRetryDelaysMs} schedule. Resolves with the text, or with
 * the LAST error (annotated with the attempt count once a retry happened).
 */
export async function transcribeAudio(
  filePath: string,
  endpoint: TranscriptionEndpoint,
  options: TranscribeAudioOptions,
): Promise<TranscribeResult> {
  let currentEndpoint = endpoint;
  for (let retryIndex = 0; ; retryIndex++) {
    const attempt = await transcribeAudioOnce(filePath, currentEndpoint, options.timeoutMs, options.getTimeoutMsForQueuedAudio);
    if (attempt.ok) return attempt;

    const delayMs = getTranscribeRetryDelayMs({
      failureKind: attempt.failureKind,
      retryIndex,
      retryAfterSec: attempt.retryAfterSec,
      retryDelaysMs: options.retryDelaysMs,
    });
    const attemptCount = retryIndex + 1;
    if (delayMs === null) {
      return {
        ok: false,
        error: attemptCount > 1 ? `${attempt.error} (after ${attemptCount} attempts)` : attempt.error,
        ...(attempt.isDefinitive ? { isDefinitive: true as const } : {}),
      };
    }
    options.onRetry?.({ attemptNumber: attemptCount, error: attempt.error, delayMs });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (options.refreshEndpoint) {
      try {
        currentEndpoint = await options.refreshEndpoint();
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'the endpoint could not be refreshed' };
      }
    }
  }
}
