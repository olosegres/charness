/**
 * @description The Telegram connector's inbound half — everything that turns a
 * raw Telegram update into the core's platform-neutral {@link InboundEvent},
 * plus the membership vocabulary the access policy used to import from telegraf
 * directly.
 *
 * Nothing here decides policy. It translates: Telegram's nine `ChatMember`
 * statuses become one `hasElevatedRights` boolean, its six media fields become
 * five {@link AttachmentKind}s, and its `/name@bot args` syntax becomes an
 * {@link InboundCommand} the neutral router can dispatch.
 */

import type { Chat, ChatMember, Message, User } from 'telegraf/typings/core/types/typegram';
import type { SessionKey } from '../../sessionKey';
import { splitCommandArgs } from '../../platform/commandRouter';
import type {
  AttachmentKind,
  ConnectorInbound,
  InboundAuthor,
  InboundCommand,
  InboundEvent,
  InboundEventHandler,
  InboundReplyTo,
  NormalizedAttachment,
  PlatformMember,
} from '../../platform/inbound';
import { getElevatedMemberHandles, getElevatedMemberIds, getSenderRole, type SenderRole } from '../../accessControl';
import { normaliseUsername } from '../../topicTalkers';
import { getMediaGroupId, getTelegramFileMeta, type TelegramFileKind, type TelegramFileMeta } from './fileIntake';
import { getMediaGroupPosition, type MediaGroupRecord } from '../../utils/mediaGroupRecords';
import {
  buildReplyQuoteBlock,
  extractReplyQuote,
  getReplyTargetMessageId,
  type ReplyQuoteAttachment,
  type ReplyQuoteAuthorKind,
  type ReplyQuoteSource,
  type ReplyTargetSource,
} from '../../utils/replyQuote';
import { buildMessageAuthorMark, describeMessageAuthor, type NonOperatorAuthorKind } from '../../utils/authorMark';
import { buildForwardedMark, describeForwardedOrigin, type ForwardedMarkSource } from '../../utils/forwardedMark';
import { joinMessageContextBlocks, type MessageContext } from '../../utils/messageContext';

/**
 * @description The two Telegram membership statuses that grant elevated rights
 * in a group. The core never sees these literals — that is the point of the
 * mapping below.
 */
const elevatedTelegramStatuses: ReadonlyArray<ChatMember['status']> = ['creator', 'administrator'];

/**
 * @description A Telegram chat id as it appears in a {@link SessionKey}'s
 * `space`: an integer, negative for supergroups. Deliberately the same shape the
 * key codec recognises, so a `space` minted by another platform is refused here
 * rather than silently coerced.
 */
const telegramChatIdPattern = /^-?\d+$/;

function checkHasElevatedRights(status: ChatMember['status']): boolean {
  return elevatedTelegramStatuses.includes(status);
}

/**
 * @description The two facts about THIS bot that inbound normalization needs:
 * the username, to tell `/cmd@thisbot` from a command aimed at another bot in
 * the same group, and the user id, to attribute a quoted reply to the assistant
 * rather than to a person.
 */
export interface TelegramBotIdentity {
  username?: string;
  userId?: number;
}

/**
 * @name TelegramMessageAccess
 * @description Who is who in the conversation a message was sent to, for the agent-facing marks: the admins (the
 * operator) and the people allowed to talk to the agent there (the topic's talkers and General's group-wide ones).
 * The sender of a message and the author of a message it replies to are classed with {@link getSenderRole} over these two
 * sets, the same policy the speaker gate applies.
 */
export interface TelegramMessageAccess {
  adminIds: ReadonlySet<string>;
  talkerIds: ReadonlySet<string>;
}

/** The fields a message carries only when its sender wrote or sent something — a service message (a join, a leave, a topic created) has none. */
const writtenContentFields = [
  'text', 'caption', 'animation', 'audio', 'document', 'photo', 'sticker', 'video', 'video_note', 'voice', 'contact', 'dice', 'game', 'location', 'poll', 'venue',
] as const;

/**
 * @description Whether `message` is something its sender wrote or sent (text, a caption, media, a contact, a poll …) and not a
 * service message the group made about them (`new_chat_members`, `left_chat_member`, `forum_topic_created`, a pin …): `from` of
 * those is a person who only joined, left or was acted on. A list of what counts rather than of what does not, so a service message
 * type Telegram adds later is never taken for somebody writing.
 */
export function checkIsWrittenMessage(message: Message): boolean {
  return writtenContentFields.some((field) => field in message);
}

/** A Telegram user's best available human-readable name. */
export function getDisplayName(user: User): string {
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return full || user.username || user.id.toString();
}

/**
 * @description Reduce a `getChatAdministrators` response to the core's neutral
 * member shape. Bots are kept but flagged, so the policy's "real person" rule
 * stays in the policy instead of being silently pre-applied here.
 */
export function getPlatformMembers(members: ChatMember[]): PlatformMember[] {
  return members.map((member) => ({
    id: member.user.id.toString(),
    displayName: getDisplayName(member.user),
    isBot: member.user.is_bot,
    hasElevatedRights: checkHasElevatedRights(member.status),
    ...(member.user.username !== undefined ? { handle: member.user.username } : {}),
  }));
}

/**
 * @description Should a `chat_member` status transition invalidate the cached
 * admin set? Only transitions that TOUCH elevated status matter — someone was
 * or becomes creator/administrator (promotion, demotion, an admin leaving).
 * Joins/leaves of regular members can't change the admin set, so they must not
 * trigger a `getChatAdministrators` refetch.
 *
 * Lives in the connector because the decision is expressed entirely in
 * Telegram's status vocabulary.
 */
export function checkShouldInvalidateAdminCache(
  oldStatus: ChatMember['status'],
  newStatus: ChatMember['status'],
): boolean {
  return checkHasElevatedRights(oldStatus) || checkHasElevatedRights(newStatus);
}

/**
 * @description Whether this membership change means the person is no longer IN the group: they left, were removed or banned,
 * or were restricted after leaving (`restricted` carries an `is_member` flag). Their talker entries go with them — coming back
 * needs a new grant.
 */
export function checkHasLeftGroup(member: ChatMember): boolean {
  if (member.status === 'left' || member.status === 'kicked') return true;
  return member.status === 'restricted' && !member.is_member;
}

/**
 * @description Whether this membership change is the member COMING IN: before, they were out of the group
 * (`checkHasLeftGroup`: never in, left, removed, banned), now they are a member or an administrator. A promotion
 * (`member` → `administrator`) or an edit of an admin's rights (`administrator` → `administrator`) is a change of someone
 * already there — Telegram reports both to the bot itself as `my_chat_member`.
 */
export function checkHasJoinedGroup(oldMember: ChatMember, newMember: ChatMember): boolean {
  return checkHasLeftGroup(oldMember) && (newMember.status === 'member' || newMember.status === 'administrator');
}

/**
 * @description Telegram's six ingestible media kinds collapsed onto the core's
 * five. `video_note` (a round video) and `animation` (a GIF) are Telegram UI
 * distinctions with no bearing on how the core treats the bytes.
 */
const attachmentKindByTelegramKind: Record<TelegramFileKind, AttachmentKind> = {
  photo: 'photo',
  document: 'document',
  video: 'video',
  video_note: 'video',
  animation: 'video',
  audio: 'audio',
};

/**
 * @description Normalize a message's media into the core's attachment shape.
 *
 * Voice is handled separately from {@link getTelegramFileMeta} because the bot
 * routes it to transcription rather than file intake — but the core still needs
 * to see that the message CARRIED something, so it is normalized here.
 */
export function getNormalizedAttachments(message: Message): NormalizedAttachment[] {
  if ('voice' in message && message.voice) {
    return [
      {
        kind: 'voice',
        handle: message.voice.file_id,
        uniqueId: message.voice.file_unique_id,
        fileName: null,
        sizeBytes: message.voice.file_size ?? null,
        caption: 'caption' in message ? (message.caption ?? null) : null,
      },
    ];
  }
  const meta = getTelegramFileMeta(message);
  if (!meta) return [];
  return [
    {
      kind: attachmentKindByTelegramKind[meta.kind],
      handle: meta.fileId,
      uniqueId: meta.fileUniqueId,
      fileName: meta.fileName ?? null,
      sizeBytes: meta.fileSize ?? null,
      caption: meta.caption ?? null,
    },
  ];
}

/** The command a message begins with, and whom it names; `null` without one. A FORWARDED message has none: see {@link getTelegramCommand}. */
function getCommandToken(message: Message.TextMessage): { command: string; addressee: string | undefined; rest: string } | null {
  if (checkIsTelegramForward(message)) return null;
  const commandEntity = message.entities?.[0];
  if (commandEntity?.type !== 'bot_command' || commandEntity.offset > 0) return null;
  const [command, addressee] = message.text.slice(0, commandEntity.length).split('@');
  return { command, addressee, rest: message.text.slice(commandEntity.length) };
}

function checkIsAnotherBot(addressee: string | undefined, identity: TelegramBotIdentity): boolean {
  return Boolean(addressee) && addressee?.toLowerCase() !== identity.username?.toLowerCase();
}

/** @description Whether the message is a command for another bot of the group (`/status@OtherBot`). */
export function checkIsCommandForAnotherBot(message: Message.TextMessage, identity: TelegramBotIdentity): boolean {
  return checkIsAnotherBot(getCommandToken(message)?.addressee, identity);
}

/**
 * @description Recognise Telegram's command syntax in a text message.
 *
 * Deliberately mirrors telegraf's own `Composer.command` matching rule so
 * routing commands through the neutral router cannot change which messages
 * count as commands:
 *
 *   - the message's FIRST entity must be a `bot_command` at offset 0;
 *   - `/name@someone` only counts when `someone` is this bot (case-insensitive),
 *     so a command addressed to another bot in the same group falls through;
 *   - capital letters do not matter: `/Status` is `/status` (the one thing telegraf sees otherwise);
 *   - everything after the command token is the argument remainder.
 *
 * Returns `null` when the message is not a command — the caller then treats it
 * as plain text. A FORWARDED message is never one, whatever its entities say
 * (Telegram keeps the `bot_command` entity of the original): somebody else's
 * `/quit` is content to read, not an order to run.
 */
export function getTelegramCommand(
  message: Message.TextMessage,
  identity: TelegramBotIdentity,
): InboundCommand | null {
  const token = getCommandToken(message);
  if (token === null || checkIsAnotherBot(token.addressee, identity)) return null;
  const name = token.command.slice(1).toLowerCase();
  if (!name) return null;
  return { name, ...splitCommandArgs(token.rest) };
}

function getInboundAuthor(user: User | undefined): InboundAuthor {
  if (!user) return { id: '', displayName: '' };
  return { id: user.id.toString(), displayName: getDisplayName(user) };
}

/**
 * @description What the bot has of a file a reply points at: its saved copy (taken in when the file was sent to the conversation,
 * or fetched for this reply), or the word that fetching one failed.
 */
export type SavedFileLookup = { savedPath: string } | { isFetchFailed: true };

/**
 * @description Finds the bot's copy of a file of the conversation (the file intake keeps it under `DATA_DIR`), or `undefined` when it
 * has none and did not try to fetch one.
 */
export type SavedFileFinder = (meta: TelegramFileMeta) => SavedFileLookup | undefined;

/** @description Finds the bot's record of an album of the conversation by its `media_group_id`, or `undefined` when it kept none. */
export type MediaGroupFinder = (mediaGroupId: string) => MediaGroupRecord | undefined;

/**
 * @description What the bot knows of a replied-to file beyond the message Telegram embeds: its own copy of the file and its record of
 * the album the file belongs to. Both optional: without them the quote names the file only.
 */
export interface ReplyFileLookups {
  findSavedFile?: SavedFileFinder;
  findMediaGroup?: MediaGroupFinder;
}

/**
 * @description The file a replied-to message carries, for the quote to name: a
 * voice note (never saved, its transcript went to the agent) or one of the six
 * intake kinds, with the bot's copy (or the word that fetching it failed) and,
 * for an album item, its place in the album the bot recorded.
 */
function getReplyQuoteAttachment(replied: Message, lookups: ReplyFileLookups, mediaGroup: MediaGroupRecord | undefined): ReplyQuoteAttachment | undefined {
  if ('voice' in replied && replied.voice) return { kind: 'voice' };
  const meta = getTelegramFileMeta(replied);
  if (!meta) return undefined;
  const saved = lookups.findSavedFile?.(meta);
  const albumPosition = mediaGroup ? getMediaGroupPosition(mediaGroup, replied.message_id) : undefined;
  return {
    kind: meta.kind,
    fileName: meta.fileName,
    ...(saved && 'savedPath' in saved ? { savedPath: saved.savedPath } : {}),
    ...(saved && 'isFetchFailed' in saved ? { isFetchFailed: true } : {}),
    ...(albumPosition ? { albumPosition } : {}),
  };
}

/** The bot's record of the album the replied-to message belongs to, when it is an album item and the bot kept one. */
function findRepliedMediaGroup(replied: Message, lookups: ReplyFileLookups): MediaGroupRecord | undefined {
  const mediaGroupId = getMediaGroupId(replied);
  return mediaGroupId === undefined ? undefined : lookups.findMediaGroup?.(mediaGroupId);
}

/** Who first wrote a replied-to message that was itself forwarded into the topic, or `undefined` when it was not. */
function describeRepliedForward(replied: Message): string | undefined {
  const origin = getForwardedMarkSource(replied);
  return origin ? describeForwardedOrigin(origin) : undefined;
}

/** For the neutral reply, which only says whether the assistant wrote the quoted message: nobody is classed, so no one reads as a talker. */
const unclassifiedAccess: TelegramMessageAccess = { adminIds: new Set(), talkerIds: new Set() };

/** How each role reads as the author of a quoted message: an admin is the operator, a talker is a topic member, nobody else is trusted. */
const replyQuoteAuthorKindByRole: Readonly<Record<SenderRole, ReplyQuoteAuthorKind>> = {
  admin: 'operator',
  talker: 'talker',
  none: 'other',
};

/** The role the user has in the conversation; a message with no user behind it (a channel's post) has none. */
function getUserRole(user: User | undefined, access: TelegramMessageAccess): SenderRole {
  if (!user) return 'none';
  return getSenderRole({ userId: user.id.toString(), adminIds: access.adminIds, talkerIds: access.talkerIds });
}

/**
 * Who wrote `message`: the chat it was posted as, when there is one — an anonymous admin posts as the group, a channel post
 * as the channel, and Telegram's own `from` of such a message is only a service identity (`GroupAnonymousBot`, `Channel_Bot`,
 * the «Telegram» user of an automatic forward) that names nobody — else the person.
 */
function getMessageAuthorSource(message: Message): { name: string; username?: string } {
  const senderChat = 'sender_chat' in message ? message.sender_chat : undefined;
  if (senderChat) return { name: getChatTitle(senderChat), username: 'username' in senderChat ? senderChat.username : undefined };
  if (message.from) return { name: getDisplayName(message.from), username: message.from.username };
  return { name: '' };
}

/**
 * @description The author of a replied-to message: the bot, the operator, a topic member or an untrusted group member. A
 * message made as a group or a channel is never the operator's, whoever posted it (`getUserRole` of the group's own
 * anonymous identity is none).
 */
function getReplyQuoteAuthor(
  replied: Message,
  identity: TelegramBotIdentity,
  access: TelegramMessageAccess,
): { kind: ReplyQuoteAuthorKind; name?: string; username?: string } {
  if (identity.userId !== undefined && replied.from?.id === identity.userId) return { kind: 'bot' };
  const kind = replyQuoteAuthorKindByRole[getUserRole(replied.from, access)];
  if (kind === 'operator') return { kind };
  const { name, username } = getMessageAuthorSource(replied);
  return { kind, name, username };
}

/** The structural facts of a message's reply that tell a genuine reply from «post in this topic» ({@link checkIsReplyToNobody}). */
function getReplyTargetSource(message: Message, replied: Message): ReplyTargetSource {
  // In a group only a topic message names a topic's root: a reply in General may carry a thread id too, its reply chain's.
  const isTopicThread = message.chat.type === 'private' || ('is_topic_message' in message && message.is_topic_message === true);
  return {
    replyMessageId: replied.message_id,
    topicRootId: isTopicThread && 'message_thread_id' in message ? message.message_thread_id : undefined,
    isServiceMessage: 'forum_topic_created' in replied,
  };
}

/**
 * @description The message a Telegram message is genuinely a REPLY to: its id, or `null` when it replies to nothing — or to nobody:
 * a client attaches the forum topic's root message to a plain message typed in a topic («post in this topic»), and that is no reply.
 * Every route that asks what a reply is for reads this, never `reply_to_message` itself.
 */
export function getTelegramReplyTargetId(message: Message): number | null {
  const replied = 'reply_to_message' in message ? message.reply_to_message : undefined;
  return replied ? getReplyTargetMessageId(getReplyTargetSource(message, replied)) : null;
}

/**
 * @description The file a message REPLIES to (a genuine reply, {@link getTelegramReplyTargetId}), or `null` when it replies to no
 * file — what the bot may fetch a copy of before it reads the message's context.
 */
export function getRepliedFileMeta(message: Message): TelegramFileMeta | null {
  const replied = 'reply_to_message' in message ? message.reply_to_message : undefined;
  if (!replied || getTelegramReplyTargetId(message) === null) return null;
  return getTelegramFileMeta(replied);
}

/**
 * @description The name a forum topic was CREATED with, as the root message a client attaches to a message typed in the topic carries it
 * (`reply_to_message.forum_topic_created`); `null` when the message carries none (General, a private chat, a genuine reply Telegram
 * embeds without it). The topic may have been renamed since — a name to offer, never one to trust.
 */
export function getTopicCreationName(message: Message): string | null {
  const replied = 'reply_to_message' in message ? message.reply_to_message : undefined;
  if (!replied || !('forum_topic_created' in replied)) return null;
  return replied.forum_topic_created.name || null;
}

/**
 * @description A message's Telegram REPLY reduced to the structural input of
 * {@link extractReplyQuote}, or `undefined` when the message replies to nothing.
 * Read off the message itself, so a typed text and a voice note reply the same
 * way — the reply is a property of the message, not of its content.
 */
function getReplyQuoteSource(
  message: Message,
  identity: TelegramBotIdentity,
  access: TelegramMessageAccess,
  lookups: ReplyFileLookups = {},
): ReplyQuoteSource | undefined {
  const replied = 'reply_to_message' in message ? message.reply_to_message : undefined;
  if (!replied) return undefined;
  const author = getReplyQuoteAuthor(replied, identity, access);
  const mediaGroup = findRepliedMediaGroup(replied, lookups);
  return {
    manualQuoteText: 'quote' in message ? message.quote?.text : undefined,
    replyText: 'text' in replied ? replied.text : undefined,
    replyCaption: 'caption' in replied ? replied.caption : undefined,
    albumCaption: mediaGroup?.caption,
    replyAttachment: getReplyQuoteAttachment(replied, lookups, mediaGroup),
    ...getReplyTargetSource(message, replied),
    authorKind: author.kind,
    authorName: author.name,
    authorUsername: author.username,
    replyForwardedFrom: describeRepliedForward(replied),
  };
}

/**
 * @description The replied-to message reduced to what the core renders into the
 * agent prompt.
 *
 * The candidate order and the exclusions (service message, forum topic-root
 * "post in this topic" reply, nothing quotable) are NOT restated here — they are
 * {@link extractReplyQuote}, the same pure helper the reply-quote prompt block
 * already uses. A second, subtly weaker copy is exactly how the highlighted
 * partial quote (`message.quote`) would silently stop winning.
 */
function getInboundReplyTo(
  message: Message,
  identity: TelegramBotIdentity,
): InboundReplyTo | undefined {
  const replied = 'reply_to_message' in message ? message.reply_to_message : undefined;
  const quote = extractReplyQuote(getReplyQuoteSource(message, identity, unclassifiedAccess));
  if (!replied || !quote) return undefined;
  return {
    text: quote.quotedText,
    author: 'from' in replied ? getInboundAuthor(replied.from) : null,
    isFromAssistant: quote.authorKind === 'bot',
  };
}

/**
 * @description The agent-facing reply-quote block for a message the bot forwards
 * as a prompt — a typed text, a voice note whose transcript becomes one, or a
 * file whose announcement does — or `undefined` when there is nothing to fold in
 * (no reply, the topic root, a service message, nothing quotable). One reader for
 * all of them, so a spoken reply or a file sent as a reply carries exactly the
 * block a typed reply to the same message does. A reply TO a file names that
 * file, with the copy `lookups.findSavedFile` returns for it and, for an album
 * item, its place in the album and the album's caption (`lookups.findMediaGroup`).
 */
export function getTelegramReplyQuoteBlock(
  message: Message,
  identity: TelegramBotIdentity,
  access: TelegramMessageAccess,
  lookups: ReplyFileLookups = {},
): string | undefined {
  return buildReplyQuoteBlock(extractReplyQuote(getReplyQuoteSource(message, identity, access, lookups))) ?? undefined;
}

/**
 * @description A message's Telegram FORWARD ORIGIN (`forward_origin`: a known user,
 * a hidden one, a chat or a channel, each with the date of the original) reduced
 * to the structural input of {@link buildForwardedMark}, or `undefined` for a
 * message that was not forwarded. Read off the message itself, so a typed text, a
 * voice note and a file are marked the same way.
 */
function getForwardedMarkSource(message: Message): ForwardedMarkSource | undefined {
  const origin = 'forward_origin' in message ? message.forward_origin : undefined;
  if (!origin) return undefined;
  const originalSentAtSeconds = getOriginDateSeconds(origin);
  switch (origin.type) {
    case 'user':
      return { kind: 'user', name: getDisplayName(origin.sender_user), username: origin.sender_user.username, originalSentAtSeconds };
    case 'hidden_user':
      return { kind: 'hiddenUser', name: origin.sender_user_name, originalSentAtSeconds };
    case 'chat':
      return { kind: 'chat', name: getChatTitle(origin.sender_chat), signature: origin.author_signature, originalSentAtSeconds };
    case 'channel':
      return { kind: 'channel', name: getChatTitle(origin.chat), signature: origin.author_signature, originalSentAtSeconds };
  }
}

/**
 * The `date` the Bot API puts on EVERY message origin (unix seconds) — the typings
 * declare it only on an abstract base the four origin types do not extend.
 */
function getOriginDateSeconds(origin: NonNullable<Message.CommonMessage['forward_origin']>): number | undefined {
  return 'date' in origin && typeof origin.date === 'number' ? origin.date : undefined;
}

/** A group's or channel's title; a private chat has none (its name is the person's). */
function getChatTitle(chat: Chat): string {
  return 'title' in chat ? chat.title : '';
}

/**
 * @description The agent-facing forwarded mark for a message the bot forwards as a
 * prompt, or `undefined` when the message was not forwarded. One reader for a
 * typed text, a voice note whose transcript becomes the prompt, and a file or
 * album whose announcement does — like {@link getTelegramReplyQuoteBlock}.
 */
export function getTelegramForwardedMark(message: Message): string | undefined {
  return buildForwardedMark(getForwardedMarkSource(message)) ?? undefined;
}

/**
 * @description Whether the message was FORWARDED into the topic (it carries a `forward_origin`). A forwarded message is
 * content, never control input: it runs no bot command, answers no question, starts no agent.
 */
export function checkIsTelegramForward(message: Message): boolean {
  return 'forward_origin' in message && !!message.forward_origin;
}

/**
 * @description The sender of a message who is not the operator — a topic member the admins allowed, or (a backstop: the
 * speaker gate admits nobody else) any other — as the agent reads them, and the mark that leads their message. `undefined`
 * for an admin: the operator's own messages stay unmarked.
 */
function getNonOperatorSender(
  message: Message,
  access: TelegramMessageAccess,
): { description: string; mark: string } | undefined {
  const role = getUserRole(message.from, access);
  if (role === 'admin') return undefined;
  const kind: NonOperatorAuthorKind = role === 'talker' ? 'talker' : 'other';
  const author = getMessageAuthorSource(message);
  return { description: describeMessageAuthor(kind, author), mark: buildMessageAuthorMark(kind, author) };
}

/**
 * @description The message context of a talker who TAPPED a button of the agent's question, for the answer the tap delivers as a
 * prompt (a re-asked question's label): the author mark that leads it and the sender's description, as for a message they wrote.
 */
export function getTelegramTalkerContext(user: User): MessageContext {
  const author = { name: getDisplayName(user), username: user.username };
  return { block: buildMessageAuthorMark('talker', author), isForwarded: false, nonOperatorSender: describeMessageAuthor('talker', author) };
}

/**
 * @description EVERYTHING the bot folds ahead of a prompt because of how its
 * Telegram message arrived — the author mark of a sender who is not the operator, the reply quote, then the forwarded
 * mark (which sits next to the forwarded words it describes) — and whether the message was forwarded, and who sent it
 * when that is not the operator, or `undefined` when it is a plain message of the operator's. The one entry point of the
 * text, voice, file and album handlers: `access` is required, so no route can read a message without telling the
 * operator's words from anyone else's.
 */
export function getTelegramMessageContext(
  message: Message,
  identity: TelegramBotIdentity,
  access: TelegramMessageAccess,
  lookups: ReplyFileLookups = {},
): MessageContext | undefined {
  const sender = getNonOperatorSender(message, access);
  const block = joinMessageContextBlocks([
    sender?.mark,
    getTelegramReplyQuoteBlock(message, identity, access, lookups),
    getTelegramForwardedMark(message),
  ]);
  if (block === undefined) return undefined;
  return { block, isForwarded: checkIsTelegramForward(message), ...(sender ? { nonOperatorSender: sender.description } : {}) };
}

/**
 * @description Turn one Telegram message into the core's {@link InboundEvent}.
 *
 * `key` is passed in rather than derived here because resolving it needs the
 * surface configuration (owner id, served group, chat mode) that lives in the
 * bot's routing layer, not in this translation step.
 *
 * `raw` overrides what lands on the event's connector-private escape hatch. It
 * exists because the not-yet-relocated command handlers still read Telegram
 * fields off the telegraf CONTEXT rather than off the bare message; once they
 * move into this directory the override goes away and `raw` is the message.
 */
export function getInboundEvent(
  message: Message,
  key: SessionKey,
  identity: TelegramBotIdentity,
  raw: unknown = message,
): InboundEvent {
  const text = ('text' in message ? message.text : undefined) ?? '';
  const caption = ('caption' in message ? message.caption : undefined) ?? '';
  const command =
    'text' in message ? (getTelegramCommand(message, identity) ?? undefined) : undefined;
  return {
    key,
    author: getInboundAuthor('from' in message ? message.from : undefined),
    text: text || caption,
    attachments: getNormalizedAttachments(message),
    replyTo: getInboundReplyTo(message, identity),
    command,
    raw,
  };
}

/**
 * @description What the Telegram connector needs from the bot to serve the
 * inbound side. Injected so this module never imports `bot.ts` (which would be
 * a cycle) and so the connector is testable without Telegraf.
 */
export interface TelegramInboundDeps {
  /** `bot.telegram.getChatAdministrators` for one chat id. */
  listAdministrators: (chatId: number) => Promise<ChatMember[]>;
  /**
   * `bot.botInfo` reduced to the two facts normalization needs. Read lazily:
   * `botInfo` is only populated once telegraf has called `getMe` at launch,
   * which happens after this connector is constructed.
   */
  getIdentity: () => TelegramBotIdentity;
}

/**
 * @description The Telegram connector's inbound side.
 *
 * {@link deliver} is the connector-facing entry: the telegraf handlers call it
 * with a raw message and the resolved key, it normalizes, and the core's
 * registered handler receives a platform-neutral {@link InboundEvent}.
 *
 * `start` / `stop` arm and disarm that delivery. They deliberately do NOT own
 * the long-polling transport yet: `bot.launch` still lives in the bot's startup
 * sequence alongside the rest of the telegraf wiring, and moves in behind this
 * interface when that wiring relocates into this directory.
 */
export interface TelegramConnectorInbound extends ConnectorInbound {
  /**
   * The lowercase @usernames (as the lists match them) of the humans {@link ConnectorInbound.listMembersWithElevatedRights} lists —
   * the same roster, asked the same way (and rejecting a space that is no chat id), for `AdminCache` to refresh together with the ids.
   */
  listHandlesOfMembersWithElevatedRights(space: string): Promise<string[]>;
  /**
   * Normalize one Telegram message and hand it to the registered core handler.
   * `raw` overrides the event's escape hatch — see {@link getInboundEvent}.
   */
  deliver(message: Message, key: SessionKey, raw?: unknown): Promise<void>;
}

export function createTelegramConnectorInbound(
  deps: TelegramInboundDeps,
): TelegramConnectorInbound {
  let onEvent: InboundEventHandler | null = null;

  /** The roster being fetched per space: the ids and the @usernames asked together (one cache refresh) share ONE API call. */
  const rostersInFlight = new Map<string, Promise<PlatformMember[]>>();

  function listMembers(space: string): Promise<PlatformMember[]> {
    const pending = rostersInFlight.get(space);
    if (pending) return pending;
    const roster = fetchMembers(space).finally(() => rostersInFlight.delete(space));
    rostersInFlight.set(space, roster);
    return roster;
  }

  async function fetchMembers(space: string): Promise<PlatformMember[]> {
    // REJECT rather than resolve `[]`: an empty resolve is a SUCCESSFUL fetch
    // to `AdminCache`, which would stamp it fresh and lock every admin out for
    // the whole TTL with no retry and nothing logged. A rejection is the only
    // answer that keeps the last-known set and re-tries on the failure backoff.
    // Matched syntactically, not via `Number`, which turns `""` into a
    // perfectly finite `0` and would hand `getChatAdministrators` a bogus id.
    if (!telegramChatIdPattern.test(space)) {
      throw new Error(`telegram: "${space}" is not a chat id, cannot list its members`);
    }
    return getPlatformMembers(await deps.listAdministrators(Number(space)));
  }

  return {
    async start(handler: InboundEventHandler): Promise<void> {
      onEvent = handler;
    },

    async stop(): Promise<void> {
      onEvent = null;
    },

    async listMembersWithElevatedRights(space: string): Promise<string[]> {
      return getElevatedMemberIds(await listMembers(space));
    },

    async listHandlesOfMembersWithElevatedRights(space: string): Promise<string[]> {
      return getElevatedMemberHandles(await listMembers(space)).map(normaliseUsername);
    },

    async deliver(message: Message, key: SessionKey, raw?: unknown): Promise<void> {
      // Dropped rather than queued when inbound is not armed: an event that
      // arrives before `start` (or after `stop`) has no core to route to, and
      // buffering it would replay stale work at an arbitrary later moment.
      if (!onEvent) return;
      await onEvent(getInboundEvent(message, key, deps.getIdentity(), raw ?? message));
    },
  };
}
