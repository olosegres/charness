/**
 * @description Reads the part of a Claude transcript written since its previous compaction — what the skills restore
 * (`utils/skillsRestore.ts`) needs at a compaction — BACKWARDS from the end, so a transcript of a hundred megabytes costs
 * only its last epoch. Older epochs are not needed: what they loaded is carried by the records right after the previous
 * boundary (Claude's own `invoked_skills` re-attach, the bot's previous restore).
 */

import { checkIsRecord } from './checkIsRecord';
import { walkFileLinesBackwards, walkFileLinesBackwardsSync } from './fileLines';

/** The key a line must carry to be a compaction boundary: checked on the raw line before anything is decoded. */
const compactBoundaryKeyText = '"compact_boundary"';
const compactBoundaryKey = Buffer.from(compactBoundaryKeyText);

/**
 * @description Whether a transcript line (its bytes, or its text) is a compaction boundary record — the ONE epoch rule of every reader
 * that walks the transcript backwards, so none of them reaches into the epoch before it.
 */
export function checkIsCompactBoundaryLine(line: Buffer | string): boolean {
  if (typeof line === 'string' ? !line.includes(compactBoundaryKeyText) : line.indexOf(compactBoundaryKey) < 0) return false;
  try {
    const record: unknown = JSON.parse(typeof line === 'string' ? line : line.toString('utf8'));
    return checkIsRecord(record) && record.type === 'system' && record.subtype === 'compact_boundary';
  } catch {
    return false;
  }
}

/** Stops a backwards walk at the last compaction boundary; every newer line goes to `onLine`. */
function createEpochLineTaker(onLine: (lineBytes: Buffer) => boolean): (lineBytes: Buffer) => boolean {
  return (lineBytes) => checkIsCompactBoundaryLine(lineBytes) || onLine(lineBytes);
}

/**
 * Walks the lines of `transcriptPath` after its LAST `compact_boundary` record (the whole file when there is none) from the NEWEST to the
 * oldest, synchronously, handing each to `onLine` until it returns `true` (found) or the boundary is reached. A file that cannot be opened
 * hands nothing; a read that fails midway (the file truncated under the reader) ends the walk with what was handed so far.
 */
function walkClaudeTranscriptEpochBackwardsSync(transcriptPath: string, onLine: (lineBytes: Buffer) => boolean): void {
  walkFileLinesBackwardsSync(transcriptPath, createEpochLineTaker(onLine));
}

/**
 * @description The lines of `transcriptPath` after its LAST `compact_boundary` record (the whole file when there is none),
 * oldest first, keeping only those that hold one of `wantedKeys` — matched on the RAW bytes, so a line that holds none is never
 * decoded and the reader holds the lines that matter, not the epoch (every slot of the Claude restore runs this at once). A
 * line is split only at newline bytes (never inside a UTF-8 character); a last line without a newline is kept as it is (a
 * reader that parses it skips it if it is half written). `[]` for a file that cannot be read; a read that fails midway keeps the
 * newer lines it got (a restore of the skills those name beats none).
 */
export function readClaudeTranscriptEpochLines(transcriptPath: string, wantedKeys: readonly string[]): string[] {
  const wantedKeyBytes = wantedKeys.map((key) => Buffer.from(key));
  const newestFirst: string[] = [];
  walkClaudeTranscriptEpochBackwardsSync(transcriptPath, (lineBytes) => {
    if (wantedKeyBytes.some((key) => lineBytes.indexOf(key) >= 0)) newestFirst.push(lineBytes.toString('utf8'));
    return false;
  });
  return newestFirst.reverse();
}

/** The key a record that names its CLI version carries (every message and attachment record of Claude Code does). */
const versionKey = Buffer.from('"version":"');

/**
 * @description The Claude Code version of the NEWEST record of the last epoch that names one (`version`): the CLI running the
 * conversation now — its current turn's records are the newest. `null` when no record of the epoch names one, or the file cannot
 * be read. Only lines that hold the key are decoded; a text that merely quotes it holds it escaped, and a record with no
 * `version` of its own is passed over.
 */
export function readClaudeTranscriptNewestVersion(transcriptPath: string): string | null {
  let version: string | null = null;
  walkClaudeTranscriptEpochBackwardsSync(transcriptPath, (lineBytes) => {
    if (lineBytes.indexOf(versionKey) < 0) return false;
    try {
      const record: unknown = JSON.parse(lineBytes.toString('utf8'));
      if (checkIsRecord(record) && typeof record.version === 'string') {
        version = record.version;
        return true;
      }
    } catch {
      // A half-written last line: an older line names the version.
    }
    return false;
  });
  return version;
}

/**
 * @description Walks the lines of `transcriptPath` after its LAST `compact_boundary` record (the whole file when there is none) from
 * the NEWEST to the oldest, handing each to `onLine` — the same walk as {@link readClaudeTranscriptEpochLines} (a line is split only
 * at newline bytes, a last line without a newline is handed as it is), but asynchronous and holding no line beyond the one in hand, so
 * the bot can look for one record of an epoch of tens of megabytes without blocking its event loop or keeping the epoch in memory.
 * `onLine` returns `true` to stop the walk (the record it looked for was found), `false` to go on. Resolves `false` for a file that
 * cannot be read (what was handed before the failure stands).
 */
export async function scanClaudeTranscriptEpochBackwards(transcriptPath: string, onLine: (lineBytes: Buffer) => boolean): Promise<boolean> {
  const size = await walkFileLinesBackwards(transcriptPath, createEpochLineTaker(onLine));
  return size !== null;
}
