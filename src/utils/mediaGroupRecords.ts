/**
 * @description The bot's own record of the albums (Telegram media groups) seen in a conversation — the ones it sent and the ones a
 * person sent to it — so a later REPLY to one album item can say which item it is («photo 2 of 7») and carry the album's caption.
 * Telegram embeds only the replied-to item in a reply (`reply_to_message`, with its `media_group_id`), never its siblings, and puts an
 * album's caption on one item only: without a record of its own the bot cannot tell either.
 *
 * Pure: the store (`state.ts`) keeps the records per conversation; the Telegram side feeds them and reads them.
 */

/** One album as the bot recorded it: its items by message id, in the order they show, and the caption the album carries. */
export interface MediaGroupRecord {
  /** Telegram's `media_group_id`, shared by every item of the album. */
  mediaGroupId: string;
  /** The items' message ids, ascending — the order Telegram shows them in (an album's ids are consecutive). */
  messageIds: number[];
  /** The album's caption (the one item that carries a caption), when it has one. */
  caption?: string;
}

/** One album item the bot saw: the message, its album and the caption that rode it. */
export interface MediaGroupItem {
  mediaGroupId: string;
  messageId: number;
  caption?: string;
}

/** Where an item sits in its album: `index` counts from 1, `count` is the album's size. */
export interface MediaGroupPosition {
  index: number;
  count: number;
}

/**
 * How many albums a conversation keeps on record; the oldest goes first. A reply to an album older than this many albums back reads
 * as a reply to a lone photo, which is all a reply said before the bot kept a record.
 */
export const mediaGroupRecordsPerConversationCap = 50;

/**
 * @description `records` with `items` merged in: an item joins the record of its album (a new album is appended as the newest), its
 * message id kept once and in order, and the first non-empty caption the album shows is kept. Past
 * {@link mediaGroupRecordsPerConversationCap} the oldest albums drop. Returns a new list; `records` is not changed.
 */
export function addMediaGroupItems(records: readonly MediaGroupRecord[], items: readonly MediaGroupItem[]): MediaGroupRecord[] {
  const next = records.map((record) => ({ ...record, messageIds: [...record.messageIds] }));
  for (const item of items) {
    let record = next.find((candidate) => candidate.mediaGroupId === item.mediaGroupId);
    if (!record) {
      record = { mediaGroupId: item.mediaGroupId, messageIds: [] };
      next.push(record);
    }
    if (!record.messageIds.includes(item.messageId)) {
      record.messageIds.push(item.messageId);
      record.messageIds.sort((first, second) => first - second);
    }
    const caption = item.caption?.trim();
    if (caption && !record.caption) record.caption = caption;
  }
  return next.slice(-mediaGroupRecordsPerConversationCap);
}

/** @description Where message `messageId` sits in the album `record`, or `undefined` when the record does not hold it. */
export function getMediaGroupPosition(record: MediaGroupRecord, messageId: number): MediaGroupPosition | undefined {
  const index = record.messageIds.indexOf(messageId);
  return index === -1 ? undefined : { index: index + 1, count: record.messageIds.length };
}

/**
 * @description The records of a stored list that are well formed — a hand-edited or older `state.json` may hold anything — so a reader
 * never trips over one that is not.
 */
export function getValidMediaGroupRecords(stored: unknown): MediaGroupRecord[] {
  if (!Array.isArray(stored)) return [];
  return stored.filter((record): record is MediaGroupRecord => typeof record === 'object' && record !== null
    && typeof record.mediaGroupId === 'string'
    && Array.isArray(record.messageIds) && record.messageIds.every((id: unknown) => typeof id === 'number' && Number.isFinite(id))
    && (record.caption === undefined || typeof record.caption === 'string'));
}
