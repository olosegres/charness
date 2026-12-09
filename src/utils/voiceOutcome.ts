import * as path from 'path';

/**
 * How the last voice note ended, for `/doctor`: kept in `state.json` (one record for the instance, replaced by every voice note), so
 * a bug report after a restart still says whether voice works. The error text is cleaned BEFORE it is stored
 * ({@link getSafeVoiceErrorText}): an engine's or a download's error may quote a link with the bot token, a key, or a file path.
 */

/**
 * @name VoiceOutcomeRecord
 * @description The last voice note's end: when (`at`, epoch ms), whether it was recognised, the speech engine that recognised it
 * or failed last (`engineId`, an `stt.json` engine id; absent when no engine was reached — a failed download, none set up), and the
 * cleaned error of a failure.
 */
export interface VoiceOutcomeRecord {
  at: number;
  isRecognised: boolean;
  engineId?: string;
  error?: string;
}

/** The longest error text kept: a line on a phone, not a body dump. */
export const voiceErrorTextMaxLength = 200;
/**
 * The longest error text the cleaning reads: a hosted engine's JSON message reaches it uncut, and the passes run on the bot's one
 * event loop — this bounds their cost whatever their shape. Far above what the kept line can show.
 */
export const voiceErrorInputMaxLength = 16 * 1024;
const ellipsis = '…';

/** A Telegram bot token (`123456789:AA…`): never stored, wherever it appears. */
const botTokenRe = /\b\d{6,}:[A-Za-z0-9_-]{30,}/g;
/**
 * A link of any scheme: the path and query may carry the bot token (`/file/bot<token>/…`) or a key. The scheme starts where a run of
 * scheme characters starts, so a long `a.a.a.…` is scanned once, not once per dot.
 */
const linkRe = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()]+/gi;
/**
 * A character of a Windows folder's name: a space and brackets included (`John Smith`, `Program Files (x86)`), and an apostrophe
 * between two letters (`Sean O'Brien`) — never one beside a space, which is a quote around the path (`'C:\Temp\x.ogg' (see …)`).
 */
const windowsFolderCharSource = String.raw`(?:[^\\\n'"<>|?*:]|(?<=[^\s'\\])'(?=[^\s'\\]))`;
/**
 * An absolute path after a space, a quote, a bracket or `=` / `:` — POSIX (`/tmp/voice_….ogg`) or Windows (`C:\…`). A folder's name
 * may hold spaces (`C:\Users\John Smith\…`, `/home/john smith/…`); a Windows one also an apostrophe inside a word. A POSIX folder
 * name holds a space or `:` only inside it and never `: `, so neither prose between two paths nor the error after `<file>: `
 * (`/tmp/voice.ogg: Input/output error`) is taken for a folder. The last part (the file's name) ends at the first space.
 */
const absolutePathRe = new RegExp(
  String.raw`(^|[\s'"(=:])(\/(?:[^/\s'"()](?:(?:[^/\n'"():]|:(?! ))*[^/\s'"()])?\/)+[^/\s'"(),]+|[A-Za-z]:\\(?:${windowsFolderCharSource}+\\)*[^\\\s'"(),:]+)`,
  'g',
);
/**
 * What the path rule could not place — a relative or UNC path (`Users\john\…`, `\\server\John Smith\…`), a `\`-doubled one
 * (`C:\\Users\\…`): two or more `\`, its folders named like Windows ones but never starting with a space; the last part is kept. A
 * match starts only where a word starts (after a space, a quote or a bracket), so a long run without one costs one scan, not one per
 * character.
 */
const backslashPathRunRe = new RegExp(
  String.raw`(?<=^|[\s'"(])[^\s'"()\\]*\\(?:(?:[^\s\\'"<>|?*:()]${windowsFolderCharSource}*)?\\)+([^\\\s'"(),:]+)`,
  'g',
);
/** A long run of digits: a chat, topic or user id (`-1001234567890`, the voice's temp file name carries both), a timestamp. */
const longDigitRunRe = /\d{7,}/g;
/** A long run of key-like characters: an API key (`sk-…`, `gsk_…`), a token, a hash. */
const secretLikeRunRe = /[A-Za-z0-9_-]{32,}/g;
const whitespaceRunRe = /\s+/g;
const whitespaceCharRe = /\s/;

const hiddenTokenMark = '<token>';
const hiddenSecretMark = '<hidden>';
const hiddenLinkMark = '<link>';
const hiddenNumberMark = '<number>';

/** @description A link as its scheme and host only (`https://api.groq.com`); a local or unreadable one as a bare mark. */
function getLinkOrigin(link: string): string {
  try {
    const url = new URL(link);
    return url.host === '' ? hiddenLinkMark : `${url.protocol}//${url.host}`;
  } catch {
    return hiddenLinkMark;
  }
}

/** @description A path as its last part: the file's name says what is wrong, the folders may name the home. */
function getPathBaseName(fullPath: string): string {
  return fullPath.includes('\\') ? path.win32.basename(fullPath) : path.posix.basename(fullPath);
}

/**
 * @description The error text cut to {@link voiceErrorInputMaxLength}, without the word the cut went through: a half of a token or
 * a path is no longer recognisable as one by the passes. A single word longer than the limit is hidden whole.
 */
function getBoundedErrorText(error: string): string {
  if (error.length <= voiceErrorInputMaxLength) return error;
  let end = voiceErrorInputMaxLength;
  while (end > 0 && !whitespaceCharRe.test(error[end - 1])) end--;
  // One word longer than the limit (a blob): nothing in it is worth keeping.
  return end === 0 ? hiddenSecretMark : error.slice(0, end);
}

/**
 * @description A voice note's error text fit to keep and show — a `/doctor` reply may be pasted into a public bug report: no bot
 * token, no link beyond its host, no folder of a path, no key-like run, no long number (an id), on one line, at most
 * {@link voiceErrorTextMaxLength} characters.
 */
export function getSafeVoiceErrorText(error: string): string {
  const cleaned = getBoundedErrorText(error)
    // Links first: a token hidden inside one would end the link's match early and leave its tail.
    .replace(linkRe, getLinkOrigin)
    .replace(botTokenRe, hiddenTokenMark)
    .replace(absolutePathRe, (_match, before: string, fullPath: string) => `${before}${getPathBaseName(fullPath)}`)
    .replace(backslashPathRunRe, (_match, lastPart: string) => lastPart)
    .replace(secretLikeRunRe, hiddenSecretMark)
    .replace(longDigitRunRe, hiddenNumberMark)
    .replace(whitespaceRunRe, ' ')
    .trim();
  return cleaned.length > voiceErrorTextMaxLength ? `${cleaned.slice(0, voiceErrorTextMaxLength - ellipsis.length)}${ellipsis}` : cleaned;
}

/** @name VoiceOutcome @description How a voice note just ended, as the voice path says it: the error still raw. */
export type VoiceOutcome = { isRecognised: true; engineId?: string } | { isRecognised: false; engineId?: string; error: string };

/** @description The record of a voice note that just ended; a failure's error is cleaned here, before anything keeps it. */
export function createVoiceOutcomeRecord(outcome: VoiceOutcome, at: number): VoiceOutcomeRecord {
  const engine = outcome.engineId === undefined ? {} : { engineId: outcome.engineId };
  return outcome.isRecognised
    ? { at, isRecognised: true, ...engine }
    : { at, isRecognised: false, ...engine, error: getSafeVoiceErrorText(outcome.error) };
}
