
import { getHourBucketPath } from './rotatingLogFile';
import { dataDirFs } from '../dataDirFs';

/**
 * @description Tee `process.stdout`/`process.stderr` to an hourly bucket file so
 * the bot's console logs ([transcribe], [Bot], errors, …) are readable AFTER the
 * fact, not only on the operator's live terminal. The original `write` still
 * runs (terminal preserved) — this is a TEE, never a redirect-away.
 *
 * Critical constraints:
 *  - Best-effort: a tap append failure is swallowed; it must NEVER throw into
 *    the hot `write()` path or change the original write's return value.
 *  - NO recursion: the tap appends with `dataDirFs.appendFileSync` directly and uses
 *    NO `console.*` / no `process.std*.write` — logging from inside the tap
 *    would re-enter the wrapped write and loop forever.
 *  - Idempotent: a second install is a no-op (a hot rebuild re-imports cleanly).
 */

/** Bucket file base + extension — `bot-console-YYYYMMDDHH.log` per hour. The
 * janitor (bot.ts) imports these to prune the same family it doesn't write. */
export const consoleFileBase = 'bot-console';
export const consoleFileExt = 'log';

let isInstalled = false;

/** Chunk shapes the wrapped `write` may receive (matches Node's overloads). */
type WriteChunk = string | Uint8Array;

/** Minimal view of a writable stream the tap wraps — just its `write`. */
export interface TappableStream {
  write(...args: unknown[]): boolean;
}

/** How the tap appends a chunk — injectable so tests assert without real IO. */
export type AppendChunkFn = (chunk: WriteChunk) => void;

/**
 * @description Append one chunk to the current hour's console bucket. The
 * bucket is created owner-only (`0600`) — console logs may quote prompts and
 * agent output, so they must not be world-readable on a shared host. Exported
 * for the mode-bits unit test.
 */
export function appendConsoleBucketChunk(dir: string, chunk: WriteChunk): void {
  try {
    dataDirFs.appendFileSync(getHourBucketPath(dir, consoleFileBase, consoleFileExt, Date.now()), chunk, {
      mode: 0o600,
    });
  } catch {
    // Best-effort: a tap write failure must never break the original write.
  }
}

/**
 * @description Wrap ONE stream's `write` so every call ALSO feeds the chunk to
 * `appendChunk` (the tap) before forwarding to the original. The original's
 * arguments are forwarded verbatim and its exact return value is returned, so
 * backpressure semantics are untouched; `appendChunk` is a pure side effect that
 * is called FIRST and must itself never throw (the bucket appender swallows IO
 * errors). Pure of `process`/fs — the unit of test for S3.
 */
export function tapStreamWrite(stream: TappableStream, appendChunk: AppendChunkFn): void {
  const originalWrite = stream.write.bind(stream);
  stream.write = ((chunk: WriteChunk, ...rest: unknown[]): boolean => {
    appendChunk(chunk);
    return originalWrite(chunk, ...rest);
  }) as typeof stream.write;
}

/**
 * The most console output kept in memory before the file writes start ({@link startConsoleFileWrites}): a start that
 * waits long for the lock must not grow without bound; what does not fit is counted and named in the file instead.
 */
const maxBufferedConsoleBytes = 1024 * 1024;

/** The data dir the tap writes into, once {@link startConsoleFileWrites} ran; until then chunks wait in memory. */
let consoleFileDir: string | null = null;
let bufferedChunks: WriteChunk[] = [];
let bufferedBytes = 0;
let droppedBytes = 0;

/** @description Feed one chunk to the bucket file, or keep it for the file while the writes have not started. */
function handleConsoleChunk(chunk: WriteChunk): void {
  if (consoleFileDir !== null) {
    appendConsoleBucketChunk(consoleFileDir, chunk);
    return;
  }
  const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
  if (bufferedBytes + chunkBytes > maxBufferedConsoleBytes) {
    droppedBytes += chunkBytes;
    return;
  }
  // A copy: the caller may reuse its buffer once the write returns.
  bufferedChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk));
  bufferedBytes += chunkBytes;
}

/**
 * @description Tee `process.stdout`/`process.stderr` to the hourly bucket file `DATA_DIR/bot-console-YYYYMMDDHH.log`.
 * Install as EARLY as possible at the bot entry so boot logs are captured: until {@link startConsoleFileWrites} names the
 * data dir the output is kept in memory (it still reaches the terminal at once). Idempotent (a second call is a no-op) so a
 * hot rebuild re-import can't double-wrap.
 */
export function installConsoleFileTap(): void {
  if (isInstalled) return;
  isInstalled = true;
  for (const stream of [process.stdout, process.stderr]) {
    tapStreamWrite(stream, handleConsoleChunk);
  }
}

/**
 * @description Start writing the console output into `dir`, the data dir this process now holds the lock of — never
 * before: a start that loses the lock (a second `charness`, a test or a script run with a running bot's DATA_DIR) must
 * write nothing into that bot's console log. Writes what was kept since the install first. Idempotent.
 */
export function startConsoleFileWrites(dir: string): void {
  if (consoleFileDir !== null) return;
  // Owner-only mode: console logs may quote prompts; the state store additionally chmod-heals the dir at init.
  try {
    dataDirFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Best-effort: if the dir can't be created the per-append swallow still holds.
  }
  consoleFileDir = dir;
  for (const chunk of bufferedChunks) appendConsoleBucketChunk(dir, chunk);
  if (droppedBytes > 0) appendConsoleBucketChunk(dir, `[console-tap] ${droppedBytes} bytes of output before the instance lock did not fit in memory and are not in this file\n`);
  bufferedChunks = [];
  bufferedBytes = 0;
  droppedBytes = 0;
}
