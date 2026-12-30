/**
 * The ports every Telegram command module takes from `bot.ts`: the telegraf instance, the neutral command
 * registrar, the topic send helpers and the few cross-cutting calls a handler makes. A module asks for the
 * members it uses (`Pick<BotCore, …>`), and `bot.ts` builds the one object that satisfies them all.
 */
import type { Context, NarrowedContext, Telegraf } from 'telegraf';
import type { InlineKeyboardMarkup, Message, Update } from 'telegraf/typings/core/types/typegram';
import type { InboundCommand } from '../../../platform/inbound';
import type { CommandRegistrationOptions } from '../../../platform/commandRouter';
import type { SenderRole } from '../../../accessControl';
import type { SessionKey } from '../../../sessionKey';
import type { StateStore } from '../../../state';
import type { ClaudeAccountModelsView } from '../../../claudeModels';
import type { ThreadSendOutcome } from '../sendOutcome';

/** The Telegram context a command handler receives — a text message, always. */
export type CommandContext = NarrowedContext<Context, Update.MessageUpdate<Message.TextMessage>>;

/** Register a command handler on the neutral router; `options.isTalkerAllowed` opens it to a talker (default-deny). */
export type RegisterCommand = (
  name: string | string[],
  handler: (ctx: CommandContext, key: SessionKey, parsed: InboundCommand) => Promise<void> | void,
  options?: CommandRegistrationOptions,
) => void;

/**
 * @name TopicSpeaker
 * @description Who is writing to a topic and what they are there: the topic's key and the {@link SenderRole} the speaker gate
 * gave them — `admin` (everything) or `talker` (an admin let them talk to the agent in this topic, or in General).
 */
export interface TopicSpeaker {
  key: SessionKey;
  role: Exclude<SenderRole, 'none'>;
}

/**
 * @description How an edit of a thread message ended: `edited` (a no-change edit counts); `gone` — the message is not there (the
 * person deleted it by hand, say): there is nothing to edit and nothing to retry; `failed` — anything else, the message may still
 * be there and a caller that must change it tries again.
 */
export type ThreadMessageEdit = 'edited' | 'gone' | 'failed';

/**
 * @description How a delete of a thread message ended: `deleted`; `gone` — it was not there (the person deleted it by hand, say):
 * nothing left to tidy; `stayed` — Telegram refused (older than 48 hours, no right), or no Telegram topic's key: the message is
 * still there.
 */
export type ThreadMessageDeletion = 'deleted' | 'gone' | 'stayed';

/** The options of a send into the topic: outside the pacer, a credential to keep out of the trace, the plain twin of a markup text. */
export interface ReplyToThreadPortOptions {
  unpaced?: boolean;
  isSecret?: boolean;
  plainFallbackText?: string;
}

export interface BotCore {
  bot: Telegraf;
  command: RegisterCommand;
  /**
   * The state store, assigned when the bot boots — after the handlers are registered. Read it through this
   * getter each time a handler RUNS; a copy taken at registration would be `undefined`.
   */
  getState: () => StateStore;
  /**
   * Send into the topic (paced, tracked for `/clear_messages`); the sent message id, or `null` when the send failed.
   * `isSecret`: the text is a credential, the output trace records its length and nothing else.
   */
  replyToThread: (key: SessionKey, text: string, extra?: object, options?: ReplyToThreadPortOptions) => Promise<number | null>;
  /**
   * The same send, telling a send whose outcome is unknown (the Bot API did not answer in time: the message may be in the topic)
   * from one that failed — for a caller that would otherwise post the same message again later.
   */
  replyToThreadDetailed: (key: SessionKey, text: string, extra?: object, options?: ReplyToThreadPortOptions) => Promise<ThreadSendOutcome>;
  /**
   * Edit a message of the topic in place; `false` when the edit failed. `plainFallbackText` is the text a Telegram that cannot
   * parse the markup of `text` is given instead (default: `text` itself).
   */
  editThreadMessage: (key: SessionKey, messageId: number, text: string, extra?: object, plainFallbackText?: string) => Promise<boolean>;
  /** The same edit, telling a message that is gone from one that failed to change — for a caller that must not retry a message nobody can edit any more. */
  editThreadMessageDetailed: (key: SessionKey, messageId: number, text: string, extra?: object) => Promise<ThreadMessageEdit>;
  /**
   * Replace the inline keyboard of a message of the topic through the paced send queue (`null` removes it). A no-change
   * edit is no failure; any other failure is logged under `logTag` and answered with `false`.
   */
  editThreadKeyboard: (key: SessionKey, messageId: number, keyboard: InlineKeyboardMarkup | null, logTag: string) => Promise<boolean>;
  /** Delete a message of the topic; `false` when it stayed (older than 48 hours, already gone, not a topic of Telegram). */
  deleteThreadMessage: (key: SessionKey, messageId: number) => Promise<boolean>;
  /** The same delete, telling a message that was already gone from one that stayed — for a caller that must not retry a message nobody can delete any more. */
  deleteThreadMessageDetailed: (key: SessionKey, messageId: number) => Promise<ThreadMessageDeletion>;
  /** Gate a callback or message to an admin of the served group; the topic's key, or `null` when it is refused. */
  authoriseContext: (ctx: Context) => Promise<SessionKey | null>;
  /**
   * The speaker gate: an admin anywhere, or a talker in a topic whose list (or General's) holds them; `null` for anybody else.
   * ONLY the routes a talker may use ask this — talking to the agent and answering its questions; everything else asks
   * {@link BotCore.authoriseContext}, which refuses a talker.
   */
  authoriseSpeaker: (ctx: Context) => Promise<TopicSpeaker | null>;
  /** Run `fn` with the topic's resolved locale for `t(…)`. */
  withThreadLocale: <TResult>(key: SessionKey, fn: () => TResult) => TResult;
  checkIsGeneral: (key: SessionKey) => boolean;
  /** What the bot knows of an account's Claude models, by the account's id: the versions of the short names now, the exact versions to pick. Never waits for a process. */
  getClaudeModelsView: (account: string) => ClaudeAccountModelsView;
  /** A bound folder as a person reads it: the work root by its own name and the word for «root» (`formatFolderLabel`). */
  getFolderLabel: (subdir: string) => string;
  /** Refresh (or create) the topic's pinned status banner. */
  updatePinnedStatus: (key: SessionKey) => Promise<void>;
  /** Close the topic's open request as cancelled (the conversation was cancelled or ended). */
  cancelConversationRequest: (key: SessionKey) => void;
  /**
   * Wake the topic's SLEEPING conversation (process stopped, session kept) before a command that needs a live
   * agent. The notice to post (a resume that failed and a fresh start), `''` for a silent resume, `null` when
   * nothing slept.
   */
  wakeSleepingSession: (key: SessionKey) => Promise<string | null>;
  /**
   * Call right before the module asks for a typed text (a name, a key, an address): whatever else waited for one in the topic is over,
   * and the topic is told (`typedTextWaits.ts`). A module that asks its own question again drops its own wait first.
   */
  endOtherTextWaits: (key: SessionKey) => void;
}
