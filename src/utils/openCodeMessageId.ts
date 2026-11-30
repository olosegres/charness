/**
 * @description An OpenCode message id made by the bot, for a prompt it posts with its own `messageID` (the `prompt_async` body takes
 * one; OpenCode's own TUI and web clients make theirs the same way). The format is OpenCode's ascending id: `msg_`, 12 hex digits of
 * `(ms · 4096 + counter) mod 2^48`, then 14 base62 characters — so string order is creation order, which OpenCode's message lists and
 * the bot's own comparisons rely on. An id is never made earlier than `notBeforeId` (the newest id the session has shown): each id
 * carries its time, and a server clock that runs ahead of this one would otherwise sort the new prompt before messages it follows.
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

let lastIdMs = 0;
let idCounterInMs = 0;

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
  if (nowMs !== lastIdMs) {
    lastIdMs = nowMs;
    idCounterInMs = 0;
  }
  idCounterInMs += 1;
  let timePart = (BigInt(nowMs) * idsPerMillisecond + BigInt(idCounterInMs)) % timePartModulus;
  const notBeforeTimePart = notBeforeId === null ? null : getIdTimePart(notBeforeId);
  if (notBeforeTimePart !== null && timePart <= notBeforeTimePart) timePart = (notBeforeTimePart + 1n) % timePartModulus;
  return `${messageIdPrefix}${timePart.toString(16).padStart(timePartHexDigits, '0')}${createRandomPart()}`;
}
