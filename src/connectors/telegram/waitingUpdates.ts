/**
 * @description What a COLD start (down for longer than a hot reload) keeps of the updates that waited for the bot. It hands them to nobody
 * (a flood of replies to old messages is worse), but reads them ONCE, for:
 *
 *   • an owner's rename of a topic: the bot would otherwise write the old name plus a mark over it;
 *   • an answer to a question of the agent, given by a reply or a tap: the question would otherwise be withdrawn as if nobody had answered;
 *   • of everything else, that a person wrote or tapped there: the agent whose question is withdrawn is not told that nobody did, and the topic
 *     says once that what was written was not taken ({@link listMissedInputs}).
 *
 * Telegram keeps an unconfirmed update for up to 24 hours and hands out at most 100 per `getUpdates`; reading with `timeout: 0` returns at
 * once and an `offset` past a page confirms it. The read goes on until nothing waits, so everything it read is confirmed, and what is written
 * from then on comes in live; only after a read that did not get there does the launch drop what is left. Telegram REMEMBERS `allowed_updates` between
 * calls, so the read asks for the bot's FULL list (a partial one would unsubscribe the rest until the launch's first poll resets it, and
 * for good if the process died in between).
 */
import type { Message, Update } from 'telegraf/typings/core/types/typegram';
import type { UpdateType } from 'telegraf/typings/telegram-types';
import { keyToString, type SessionKey } from '../../sessionKey';
import type { LostInputRecord } from '../../utils/lostInputs';
import { checkIsCommandForAnotherBot, checkIsTelegramForward, checkIsWrittenMessage, getTelegramReplyTargetId, type TelegramBotIdentity } from './inbound';
import { getWaitingInputs } from './waitingInputs';

/** A `forum_topic_edited` service message that carries a new name (an icon-only edit has none). */
export type WaitingTopicRename = Message.ForumTopicEditedMessage & { forum_topic_edited: { name: string } };

/** The `getUpdates` call the reader needs: it only ever reads (`timeout: 0`) and asks for the bot's own list of update types. */
export interface WaitingUpdatesRequest {
  offset?: number;
  limit: number;
  timeout: 0;
  allowed_updates: readonly UpdateType[];
}

/** How long Telegram keeps an update nobody fetched. */
export const telegramUpdateRetentionMs = 24 * 60 * 60 * 1000;

/** How many updates one read takes — the most the Bot API gives. */
export const waitingUpdatesPageSize = 100;
/** How many pages are read at most: 5000 updates is more than a group produces in a day of downtime, and a stuck loop must end. */
export const waitingUpdatesMaxPages = 50;

function checkIsNamedTopicEdit(message: Message.ForumTopicEditedMessage): message is WaitingTopicRename {
  return typeof message.forum_topic_edited.name === 'string' && message.forum_topic_edited.name !== '';
}

/** @description The rename of a topic in `update`, if it is one. */
export function getWaitingTopicRename(update: Update): WaitingTopicRename | null {
  if (!('message' in update) || !('forum_topic_edited' in update.message)) return null;
  return checkIsNamedTopicEdit(update.message) ? update.message : null;
}

export interface WaitingUpdatesRead {
  updates: Update[];
  /** The read got to the end: Telegram has nothing left of what waited. */
  isComplete: boolean;
}

/**
 * @description Read what waits for the bot, oldest first, and confirm it. `allowedUpdates` is the bot's own subscription, handed back to
 * Telegram unchanged. Resolves what was read so far when a call fails — not a failed boot — and reports the failure through `onError`.
 */
export async function readWaitingUpdates(
  getUpdates: (request: WaitingUpdatesRequest) => Promise<readonly Update[]>,
  onError: (error: unknown) => void,
  allowedUpdates: readonly UpdateType[],
): Promise<WaitingUpdatesRead> {
  const updates: Update[] = [];
  let offset: number | undefined;
  for (let pageIndex = 0; pageIndex < waitingUpdatesMaxPages; pageIndex += 1) {
    let page: readonly Update[];
    try {
      page = await getUpdates({ ...(offset === undefined ? {} : { offset }), limit: waitingUpdatesPageSize, timeout: 0, allowed_updates: allowedUpdates });
    } catch (error) {
      onError(error);
      return { updates, isComplete: false };
    }
    const lastUpdate = page.at(-1);
    if (lastUpdate === undefined) return { updates, isComplete: true };
    updates.push(...page);
    offset = lastUpdate.update_id + 1;
  }
  return { updates, isComplete: false };
}

/** What {@link sortWaitingUpdates} asks the bot. */
export interface WaitingUpdateSorting {
  /** The topic of an update, `null` for one the bot does not serve. */
  getKey: (update: Update) => SessionKey | null;
  /** Whether a message shows a question of the topic that can still be answered. */
  checkIsQuestionMessage: (key: SessionKey, messageId: number) => boolean;
  /** Whether the data of a tapped button names such a question: the bot may never have learnt which message carries it. */
  checkIsQuestionButton: (key: SessionKey, data: string) => boolean;
  /** This bot, to tell a command for another one of the group from its own. */
  botIdentity: TelegramBotIdentity;
}

/** Something a person wrote or tapped that reaches nobody. Whether the bot listens to them at all is not looked at. */
export interface MissedUpdate {
  key: SessionKey;
  senderId: number;
  /** The message to be sent again; `null` for what nobody would: a tap, whose button is still there, a sticker, a command for another bot. */
  input: Pick<LostInputRecord, 'kind'> & { messageId: number } | null;
}

/** What the bot does with the updates that waited; each list in the order they came. */
export interface SortedWaitingUpdates {
  /** To be applied: the last rename of a topic wins. */
  renames: WaitingTopicRename[];
  /** To be handled like live ones. */
  answers: Update[];
  missed: MissedUpdate[];
}

/** The message an update may answer: the one a text or a voice note replies to, the one a tapped button is on. */
function getAnsweredMessageId(update: Update): number | null {
  if ('callback_query' in update) return update.callback_query.message?.message_id ?? null;
  if (!('message' in update)) return null;
  const { message } = update;
  const isAnswer = 'voice' in message || ('text' in message && !message.text.trim().startsWith('/'));
  return isAnswer && !checkIsTelegramForward(message) ? getTelegramReplyTargetId(message) : null;
}

/** Who wrote or tapped, when it was a person. */
function getPersonId(update: Update): number | null {
  if ('callback_query' in update) return update.callback_query.from.id;
  if (!('message' in update) || !checkIsWrittenMessage(update.message)) return null;
  const { from } = update.message;
  return from === undefined || from.is_bot ? null : from.id;
}

/** @description Tell apart what a cold start still takes of the updates that waited. */
export function sortWaitingUpdates(updates: readonly Update[], { getKey, checkIsQuestionMessage, checkIsQuestionButton, botIdentity }: WaitingUpdateSorting): SortedWaitingUpdates {
  const sorted: SortedWaitingUpdates = { renames: [], answers: [], missed: [] };
  for (const update of updates) {
    const rename = getWaitingTopicRename(update);
    if (rename !== null) {
      sorted.renames.push(rename);
      continue;
    }
    const senderId = getPersonId(update);
    const key = senderId === null ? null : getKey(update);
    if (senderId === null || key === null) continue;
    const answeredMessageId = getAnsweredMessageId(update);
    const isQuestionButton = 'callback_query' in update && 'data' in update.callback_query && checkIsQuestionButton(key, update.callback_query.data);
    if (isQuestionButton || (answeredMessageId !== null && checkIsQuestionMessage(key, answeredMessageId))) sorted.answers.push(update);
    else sorted.missed.push({ key, senderId, input: getInputToSendAgain(update, botIdentity) });
  }
  return sorted;
}

function getInputToSendAgain(update: Update, botIdentity: TelegramBotIdentity): MissedUpdate['input'] {
  if ('message' in update && 'text' in update.message && checkIsCommandForAnotherBot(update.message, botIdentity)) return null;
  const [input] = getWaitingInputs([update]);
  return input === undefined ? null : { kind: input.kind, messageId: input.messageId };
}

/**
 * @description The lines a cold start owes the topics it took nothing from: one per topic, under the newest message of a person the bot listens
 * to there. With only such whom it cannot tell yet (`null`: the group's admins could not be read) it stands under theirs, and they are asked
 * about again before it goes out.
 */
export async function listMissedInputs(missed: readonly MissedUpdate[], checkIsSpeaker: (key: SessionKey, senderId: number) => Promise<boolean | null>): Promise<LostInputRecord[]> {
  const lines = new Map<string, { record: LostInputRecord; isSpeakerKnown: boolean }>();
  for (const { key, senderId, input } of missed) {
    if (input === null) continue;
    const isSpeaker = await checkIsSpeaker(key, senderId);
    const threadKey = keyToString(key);
    if (isSpeaker === false || (isSpeaker === null && lines.get(threadKey)?.isSpeakerKnown === true)) continue;
    lines.set(threadKey, { record: { threadKey, ...input, senderId, isBotOff: true }, isSpeakerKnown: isSpeaker === true });
  }
  return [...lines.values()].map(({ record }) => record);
}
