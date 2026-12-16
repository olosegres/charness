import * as fs from 'fs';
import type { AgentRuntimeInfo } from '../types';
import { checkIsRecord } from './checkIsRecord';
import { checkIsCompactBoundaryLine, scanClaudeTranscriptEpochBackwards } from './claudeTranscriptEpoch';

const claude45ContextWindowTokens = 200_000;
const claude46AndLaterContextWindowTokens = 1_000_000;
export const claudeRuntimeInfoTailBytes = 128 * 1024;

function checkIsTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function getClaudeContextUsedTokens(usage: unknown): number | null {
  if (!checkIsRecord(usage) || !checkIsTokenCount(usage.input_tokens)) return null;
  const outputTokens = usage.output_tokens;
  const cacheReadTokens = usage.cache_read_input_tokens;
  const cacheCreationTokens = usage.cache_creation_input_tokens;
  if (
    (outputTokens !== undefined && !checkIsTokenCount(outputTokens)) ||
    (cacheReadTokens !== undefined && !checkIsTokenCount(cacheReadTokens)) ||
    (cacheCreationTokens !== undefined && !checkIsTokenCount(cacheCreationTokens))
  ) {
    return null;
  }
  return usage.input_tokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0) + (outputTokens ?? 0);
}

/**
 * What a model call SAW as its context: the input and both cache counters — the output is what it wrote, which only the next call
 * sees. `null` for a usage that is no valid token record.
 */
function getClaudeCallInputTokens(usage: unknown): number | null {
  if (!checkIsRecord(usage) || !checkIsTokenCount(usage.input_tokens)) return null;
  const cacheReadTokens = usage.cache_read_input_tokens;
  const cacheCreationTokens = usage.cache_creation_input_tokens;
  if ((cacheReadTokens !== undefined && !checkIsTokenCount(cacheReadTokens)) || (cacheCreationTokens !== undefined && !checkIsTokenCount(cacheCreationTokens))) return null;
  return usage.input_tokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
}

/** The key a transcript line must carry to be an assistant record: checked on the raw bytes before the line is decoded. */
const assistantRecordKeyText = '"type":"assistant"';
const assistantRecordKey = Buffer.from(assistantRecordKeyText);

/** Claude Code names the model of the messages it writes itself (an interrupt notice, an API error) `<synthetic>`: no model call. */
const syntheticModelPrefix = '<synthetic>';

/** What one model call of the conversation held: what it SAW (input + both caches) and what it wrote. */
interface ClaudeModelCallUsage {
  callInputTokens: number;
  outputTokens: number;
}

/**
 * @description The usage of a parsed transcript record when it IS a model call of the conversation: a main-conversation assistant
 * record with a usage that is valid and non-empty. The sub-agents' sidechain, a synthetic message (an API error, an interrupt
 * notice, model `<synthetic>`) and a record with no tokens are not — the ONE predicate of the first-call and the newest-call reader,
 * so a turn that ended on an error record reads as the last real call, never as 0.
 */
function parseClaudeModelCallUsage(entry: unknown): ClaudeModelCallUsage | null {
  if (!checkIsRecord(entry) || entry.type !== 'assistant' || entry.isSidechain === true || entry.isApiErrorMessage === true || !checkIsRecord(entry.message)) return null;
  const model = entry.message.model;
  if (typeof model !== 'string' || !model.trim() || model.startsWith(syntheticModelPrefix)) return null;
  const callInputTokens = getClaudeCallInputTokens(entry.message.usage);
  if (callInputTokens === null || callInputTokens <= 0 || !checkIsRecord(entry.message.usage)) return null;
  const outputTokens = entry.message.usage.output_tokens;
  if (outputTokens !== undefined && !checkIsTokenCount(outputTokens)) return null;
  return { callInputTokens, outputTokens: outputTokens ?? 0 };
}

/**
 * The model call a transcript LINE holds, `null` when it is none (or half written). The raw key is checked first — on the bytes when the
 * line is bytes — so a line that cannot be an assistant record (a tool result of megabytes, say) is never decoded.
 */
function parseClaudeModelCallLine(line: string | Buffer): ClaudeModelCallUsage | null {
  if (typeof line === 'string' ? !line.includes(assistantRecordKeyText) : line.indexOf(assistantRecordKey) < 0) return null;
  try {
    return parseClaudeModelCallUsage(JSON.parse(typeof line === 'string' ? line : line.toString('utf8')));
  } catch {
    return null; // a line half written
  }
}

/**
 * @description The context size, in tokens, of the FIRST model call after the transcript's last compaction — the compacted summary,
 * the system prompt and CLAUDE.md, the skills restored, the prompt: input + cache read + cache write of the first main-conversation
 * assistant record after the last `compact_boundary` (of the whole file when it was never compacted). This is what the conversation
 * weighs with everything loaded, the figure the idle compaction measures its growth from. The walk goes backwards from the end of the
 * file and keeps the oldest record it meets, so a long first turn — which pushes that record far out of any tail — costs the epoch's
 * reading, not the file's, and memory for one record. `null` when the file cannot be read or the epoch holds no model call yet.
 */
export async function readClaudeFirstCallContextTokens(filePath: string): Promise<number | null> {
  let firstCallTokens: number | null = null;
  const isRead = await scanClaudeTranscriptEpochBackwards(filePath, (lineBytes) => {
    // Newest to oldest: every record that qualifies replaces the one before, so the oldest is left.
    const call = parseClaudeModelCallLine(lineBytes);
    if (call !== null) firstCallTokens = call.callInputTokens;
    return false; // the OLDEST record is wanted: the walk goes on to the boundary
  });
  return isRead ? firstCallTokens : null;
}

/**
 * @description The context size after the newest model call of a transcript TAIL (its input, cache and output): what the conversation
 * weighs now. Newest first, the records that are no model call (a synthetic API-error or interrupt record, a sidechain, zero tokens)
 * are skipped — a turn that ended on an error still reads as its last real call — and the scan stops at a compaction boundary: a call
 * behind it is the older epoch's, no figure of the conversation now. `null` when the tail holds no model call of the last epoch.
 */
export function parseClaudeNewestCallContextUsedTokens(transcriptTail: string): number | null {
  const lines = transcriptTail.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (checkIsCompactBoundaryLine(lines[index])) return null;
    const call = parseClaudeModelCallLine(lines[index]);
    if (call !== null) return call.callInputTokens + call.outputTokens;
  }
  return null;
}

/**
 * @description The context size after the transcript's newest main-conversation model call (its input, cache and output): what the
 * conversation weighs now. First from the last {@link claudeRuntimeInfoTailBytes} of the file ({@link parseClaudeNewestCallContextUsedTokens});
 * when that tail holds no model call — a real call followed by more than the tail of lines that are none, a huge tool result and an
 * API-error record after it — the epoch is walked backwards and the walk stops at the first record that is one. `null` when it cannot be
 * told (a file that cannot be read, no model call since the last compaction).
 */
export async function readClaudeContextUsedTokens(filePath: string): Promise<number | null> {
  try {
    const tailTokens = parseClaudeNewestCallContextUsedTokens(await readClaudeTranscriptTail(filePath));
    if (tailTokens !== null) return tailTokens;
    let newestCallTokens: number | null = null;
    await scanClaudeTranscriptEpochBackwards(filePath, (lineBytes) => {
      const call = parseClaudeModelCallLine(lineBytes);
      if (call === null) return false;
      newestCallTokens = call.callInputTokens + call.outputTokens;
      return true;
    });
    return newestCallTokens;
  } catch {
    return null;
  }
}

/**
 * @description Return the documented context window for an exact Claude model
 * family. Unknown aliases and model ids deliberately stay unknown rather than
 * inheriting a default from a neighbouring model.
 *
 * The minor group is capped at two digits so a released id whose family carries
 * no minor at all (`claude-opus-4-20250514`) can never have its 8-digit DATE
 * read as the minor — that misread reported a 1M window for a 200k model.
 * Such an id has no minor to match on, so it stays honestly unknown.
 */
export function getClaudeContextWindowTokens(model: string): number | null {
  const match = model.toLowerCase().match(/(?:^|\/)claude-(?:opus|sonnet|haiku)-(\d+)-(\d{1,2})(?:-|$)/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 4 && minor === 5) return claude45ContextWindowTokens;
  if (major === 5 || (major === 4 && minor >= 6)) return claude46AndLaterContextWindowTokens;
  return null;
}

/**
 * @description Parse the latest valid main-session runtime fields from a Claude
 * transcript. Sidechain records are not part of the topic's live conversation,
 * so their version, model, and usage must never overwrite main-session data.
 */
export function parseClaudeRuntimeInfo(transcript: string): AgentRuntimeInfo {
  let version: string | null = null;
  let latestContextEntry: { model: string; contextUsedTokens: number } | null = null;

  for (const line of transcript.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!checkIsRecord(entry) || entry.isSidechain === true) continue;

    if (typeof entry.version === 'string' && entry.version.trim()) {
      version = entry.version;
    }
    if (entry.type !== 'assistant' || !checkIsRecord(entry.message)) continue;

    const model = entry.message.model;
    const usedTokens = getClaudeContextUsedTokens(entry.message.usage);
    if (typeof model === 'string' && model.trim() && usedTokens !== null) {
      latestContextEntry = { model, contextUsedTokens: usedTokens };
    }
  }

  return {
    version,
    model: latestContextEntry?.model ?? null,
    contextWindowTokens: latestContextEntry === null ? null : getClaudeContextWindowTokens(latestContextEntry.model),
    contextUsedTokens: latestContextEntry?.contextUsedTokens ?? null,
  };
}

/**
 * @description Read only the transcript tail needed for the latest runtime
 * metadata. A nonzero read offset can start in a JSONL record, so that partial
 * first line is discarded before parsing.
 */
export async function readClaudeRuntimeInfo(filePath: string): Promise<AgentRuntimeInfo> {
  return parseClaudeRuntimeInfo(await readClaudeTranscriptTail(filePath));
}

/**
 * @description The last {@link claudeRuntimeInfoTailBytes} of a transcript as text, from the first complete line (a nonzero read
 * offset can start in a JSONL record, so that partial first line is discarded); `''` for an empty file. The descriptor is always closed.
 */
async function readClaudeTranscriptTail(filePath: string): Promise<string> {
  let fileHandle: fs.promises.FileHandle | null = null;
  try {
    fileHandle = await fs.promises.open(filePath, 'r');
    const { size } = await fileHandle.stat();
    const bytesToRead = Math.min(size, claudeRuntimeInfoTailBytes);
    if (bytesToRead === 0) return '';

    const offset = size - bytesToRead;
    const buffer = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fileHandle.read(buffer, 0, bytesToRead, offset);
    return getTranscriptTailText(buffer.toString('utf8', 0, bytesRead), offset);
  } finally {
    if (fileHandle) await fileHandle.close();
  }
}

/** The tail read at `offset` from its first complete line: a nonzero offset can start inside a JSONL record. */
function getTranscriptTailText(text: string, offset: number): string {
  if (offset === 0) return text;
  const firstLineBreak = text.indexOf('\n');
  return firstLineBreak === -1 ? '' : text.slice(firstLineBreak + 1);
}

/**
 * @description When the newest main-conversation model call of a transcript TAIL was written (its record's `timestamp`, epoch ms) — the
 * same records {@link parseClaudeNewestCallContextUsedTokens} counts. `null` when the tail holds none, or it carries no readable time.
 */
export function parseClaudeNewestCallAtMs(transcriptTail: string): number | null {
  const lines = transcriptTail.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (parseClaudeModelCallLine(lines[index]) === null) continue;
    const entry: unknown = JSON.parse(lines[index]);
    const writtenAtMs = checkIsRecord(entry) && typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    return Number.isFinite(writtenAtMs) ? writtenAtMs : null;
  }
  return null;
}

/**
 * @description When a SLEEPING conversation's model was last called, from its transcript's last {@link claudeRuntimeInfoTailBytes}
 * ({@link parseClaudeNewestCallAtMs}) — read synchronously: the wake queue's warm test asks it in the step that decides whether a wake
 * waits, and only for a conversation the bot keeps no turn or compaction time for. `null` when the file cannot be read or its tail
 * holds no model call.
 */
export function readClaudeLastModelCallAtMsSync(filePath: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    const bytesToRead = Math.min(size, claudeRuntimeInfoTailBytes);
    if (bytesToRead === 0) return null;
    const offset = size - bytesToRead;
    const buffer = Buffer.alloc(bytesToRead);
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, offset);
    return parseClaudeNewestCallAtMs(getTranscriptTailText(buffer.toString('utf8', 0, bytesRead), offset));
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
