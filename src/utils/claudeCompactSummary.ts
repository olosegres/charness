/**
 * @description Reads the summary a Claude compaction left in the conversation's on-disk transcript. Read by the
 * json-stream adapter's `getLatestCompactionSummary` (the idle-compaction notice) and by both Claude adapters'
 * `getSessionCompactionSummary` (the context bridge), so it lives apart from the adapters, one of which imports the other.
 */

import { checkIsRecord } from './checkIsRecord';
import { walkFileLinesBackwardsSync } from './fileLines';

/**
 * The key a line must carry to be a compaction summary. Checked on the raw line BEFORE `JSON.parse`: a transcript can be
 * a hundred megabytes, almost none of it a summary, and parsing every line blocks the bot's event loop for seconds.
 */
const compactSummaryKey = Buffer.from('"isCompactSummary"');

/** The summary a transcript line holds, or `null` when it is no summary, an empty one, or torn. */
function getCompactSummary(line: string): string | null {
  let entry: unknown;
  try { entry = JSON.parse(line.trim()); } catch { return null; }
  if (!checkIsRecord(entry) || entry.isCompactSummary !== true) return null;
  const content = checkIsRecord(entry.message) ? entry.message.content : null;
  if (typeof content === 'string') return content.trim() ? content : null;
  if (!Array.isArray(content)) return null;
  const text = content.map((block) => (checkIsRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('');
  return text.trim() ? text : null;
}

/**
 * @description Extract the newest compaction summary from a Claude on-disk
 * transcript: the last JSONL line with `isCompactSummary === true`, whose
 * `message.content` (a string, or `{type:'text'}` blocks) holds the summary the
 * `/compact` turn produced. Returns `null` for an unreadable file or when no
 * summary line is present. Reads the file from its end, so only as far back as
 * the last compaction, and parses only the lines that carry the summary flag's key.
 */
export function readLatestCompactSummaryFromTranscript(filePath: string): string | null {
  let summary: string | null = null;
  walkFileLinesBackwardsSync(filePath, (lineBytes) => {
    if (lineBytes.indexOf(compactSummaryKey) >= 0) summary = getCompactSummary(lineBytes.toString('utf8'));
    return summary !== null;
  });
  return summary;
}
