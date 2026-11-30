/**
 * @description An OpenCode message id made by the bot: every prompt it posts to an OpenCode session carries its own `messageID` (the
 * `prompt_async` body takes one; OpenCode's own TUI and web clients make theirs the same way). The format is OpenCode's ascending id:
 * `msg_`, 12 hex digits of `(ms · 4096 + counter) mod 2^48`, then 14 base62 characters — so string order is creation order, which
 * OpenCode's message lists and the bot's own comparisons rely on. The ids the bot makes always ascend among themselves (the time part
 * issued last is kept here), and an id is never made earlier than `notBeforeId` (the newest id the session has shown): each id carries
 * its time, and a server clock that runs ahead of this one would otherwise sort the new prompt before messages it follows.
 * The 48-bit time part rolls over on 2028-10-17 20:04 UTC (OpenCode's own ids share the limit). A running worker does not wrap: its
 * ids stay just above the last one it made, one unit per id, until it restarts — it is OpenCode's own new ids that then sort before the
 * bot's (for the mid-turn watch the worst case is one reminder too many).
 */

import { randomInt } from 'node:crypto';

const messageIdPrefix = 'msg_';
/** How many ids one millisecond holds: the counter's room under the millisecond in the time part. */
const idsPerMillisecond = 4096n;
/** The time part is 6 bytes: 12 hex digits. */
const timePartHexDigits = 12;
const timePartModulus = 1n << 48n;
const randomPartLength = 14;
const timePartRe = new RegExp(`^[0-9a-f]{${timePartHexDigits}}$`);
const base62Alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** The time part of the id made last: the next one is always after it. */
let lastIssuedTimePart = -1n;

/** The time part of an OpenCode id (`null` for an id of another shape). */
function getIdTimePart(id: string): bigint | null {
  const hex = id.slice(messageIdPrefix.length, messageIdPrefix.length + timePartHexDigits);
  return id.startsWith(messageIdPrefix) && timePartRe.test(hex) ? BigInt(`0x${hex}`) : null;
}

function createRandomPart(): string {
  return Array.from({ length: randomPartLength }, () => base62Alphabet[randomInt(base62Alphabet.length)]).join('');
}

/** @description Whether `id` has the shape of an OpenCode message id (its time part readable). */
export function checkIsOpenCodeMessageId(id: string): boolean {
  return getIdTimePart(id) !== null;
}

/** @description A new OpenCode message id, sorting after `notBeforeId` (when given and of OpenCode's shape). */
export function createOpenCodeMessageId(notBeforeId: string | null, nowMs: number = Date.now()): string {
  const clockTimePart = (BigInt(nowMs) * idsPerMillisecond) % timePartModulus;
  const notBeforeTimePart = notBeforeId === null ? null : getIdTimePart(notBeforeId);
  // The latest of: the clock (the millisecond, counter 0), past the id made last (two ids of one millisecond — or two bumped by the
  // same future id — still ascend), past the session's newest id.
  const candidates = [clockTimePart, lastIssuedTimePart + 1n, ...(notBeforeTimePart === null ? [] : [notBeforeTimePart + 1n])];
  const timePart = candidates.reduce((latest, candidate) => (candidate > latest ? candidate : latest)) % timePartModulus;
  lastIssuedTimePart = timePart;
  return `${messageIdPrefix}${timePart.toString(16).padStart(timePartHexDigits, '0')}${createRandomPart()}`;
}
