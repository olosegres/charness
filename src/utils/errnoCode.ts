/**
 * @description The OS error code (`ENOENT`, `EACCES`) of a failed fs or process call. A code names the problem, while a
 * message may quote a path (a home folder, a folder named after the bot token), so a code is what an answer, a log line or
 * a classifier reads. The one copy: every module that branches on or reports an errno takes it from here.
 */

const unknownErrnoCode = 'unknown';

/** @description The errno code of whatever a `catch` caught; `undefined` when it carries none (not an `Error`, or no string `code`). */
export function getErrnoCode(caught: unknown): string | undefined {
  return caught instanceof Error && 'code' in caught && typeof caught.code === 'string' ? caught.code : undefined;
}

/** @description The errno code of whatever a `catch` caught, `unknown` when it carries none — for a message that always names one. */
export function getCaughtErrnoCode(caught: unknown): string {
  return getErrnoCode(caught) ?? unknownErrnoCode;
}
