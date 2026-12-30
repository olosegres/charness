/**
 * @description What a unit test of a Telegram command module (`connectors/telegram/commands/`) needs: a
 * `BotCore` whose telegraf instance is REAL (its middleware chain runs, so a button tap goes through
 * `handleUpdate`) and talks to the fake Bot API, whose state is the REAL store, and whose topic sends are
 * recorders. The harness hands the module its ports and keeps what the module registered and what it sent.
 *
 * Matches neither the `*.test.ts` nor the `*.e2e.ts` runner globs, so it is never run as a test itself.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Telegraf } from 'telegraf';
import type { User } from 'telegraf/typings/core/types/typegram';
import type { BotCore, CommandContext, RegisterCommand } from '../connectors/telegram/commands/botCore';
import type { ModelProvidersPorts } from '../connectors/telegram/commands/modelProviders';
import { createTypedSteps } from '../connectors/telegram/commands/typedStep';
import { formatFolderLabel } from '../utils/folderLabel';
import { buildClaudeModelsView } from '../utils/claudeModelVersions';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { SessionKey } from '../sessionKey';
import { getStateStore, type StateStore } from '../state';
import type { ThreadSendOutcome } from '../connectors/telegram/sendOutcome';
import type { CompactSelfReviewFlagDirs } from '../utils/compactSelfReviewFlags';
import { createCompactionSettingsReader, resetInstanceSettingsCache, type CompactionSettings } from '../instanceSettings';
import { userIdleSettleMs } from '../utils/compactOnIdle';
import { FakeTelegram } from './telegramE2e/fakeTelegram';

export const harnessGroup = { id: -1001111111111, title: 'ExampleGroup' };
export const harnessThreadId = 111;
/** The work root a module under test names the root folder by. */
export const harnessWorkRoot = '/home/user/src';
export const harnessOperator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true as const, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
/** Where the ids of the messages the module sends start, clear of the fake Bot API's own sequence. */
const firstRecordedMessageId = 500;

/** One send or edit the module made through the topic helpers. */
export interface RecordedSend {
  /** The conversation the send or edit was addressed to. */
  key: SessionKey;
  messageId: number | null;
  text: string;
  extra: object | undefined;
  /** The send options the module passed (`unpaced`, `isSecret`); present only when it passed some. */
  options?: object;
}

type CommandHandler = Parameters<RegisterCommand>[1];

/** @description A command's context as far as the handlers read it: the typed message's id, text and chat. */
function createCommandContext(messageId: number, text: string, extras: object = {}): CommandContext {
  return { message: { message_id: messageId, text, chat: { type: 'supergroup' }, is_topic_message: true, ...extras } } as CommandContext;
}

/** The longest message Telegram takes. */
const maxTelegramTextLength = 4096;

/** A message Telegram refuses for good: half a character in its text or a button, or more than it takes. */
function getRefusalOfTelegram(text: string, extra: object | undefined): Exclude<ThreadSendOutcome, { kind: 'sent' }> | null {
  // `JSON.stringify` writes half of a surrogate pair as its escape, a whole character as it is.
  const hasHalfCharacter = /\\ud[89a-f]/.test(JSON.stringify([text, extra ?? {}]));
  return hasHalfCharacter || text.length > maxTelegramTextLength ? { kind: 'failed', isRetryable: false, reason: 'Bad Request' } : null;
}

/** A second chat's id (placeholder) for the taps that must not meet the harness chat's snapshots. */
const foreignChatSpace = '-1002222222222';

/** The id of the operator's command message when a test does not name one. */
const defaultCommandMessageId = 1;

export class CommandHarness {
  /** The folder the flags of `/compact_self_review` go to: the module under test never reaches the real DATA_DIR or OpenCode config of the machine. */
  private readonly flagRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'command-harness-flags-'));
  readonly compactSelfReviewFlagDirs: CompactSelfReviewFlagDirs = {
    claudeOffDir: path.join(this.flagRoot, 'claude-off'),
    openCodeOffDir: path.join(this.flagRoot, 'opencode-off'),
  };
  /**
   * The `settings.json` the compaction module reads and General's taps write (`compaction`): a file of the harness's own. It starts
   * with the user-idle mark OFF, so a test of the idle mark is never met by it; a test of the user-idle mark writes its own value.
   */
  readonly settingsPath = path.join(this.flagRoot, 'settings.json');
  /** The compaction module's settings ports over {@link settingsPath}, the user-idle window and its settle as a test sets them. */
  readonly compactionSettingsPorts: {
    /** Nothing the agent wrote is on its way. */
    landStreamedOutput: (key: SessionKey) => Promise<void>;
    readCompactionSettings: () => CompactionSettings;
    getSettingsPath: () => string;
    userIdleWindowOverrideMs: number | null;
    userIdleSettleMs: number;
  } = {
    landStreamedOutput: async () => {},
    readCompactionSettings: createCompactionSettingsReader(() => this.settingsPath, (line) => { throw new Error(`the harness settings are invalid: ${line}`); }),
    getSettingsPath: () => this.settingsPath,
    userIdleWindowOverrideMs: null,
    userIdleSettleMs,
  };
  readonly key: SessionKey = makeTelegramKey(harnessGroup.id, harnessThreadId);
  /** General's key: the sender of {@link asGeneral}. */
  readonly generalKey: SessionKey = makeTelegramKey(harnessGroup.id, 0);
  readonly replies: RecordedSend[] = [];
  readonly edits: RecordedSend[] = [];
  readonly deletedMessageIds: number[] = [];
  /** The messages the person deleted by hand: an edit or a delete finds nothing («message … not found»). */
  readonly goneMessageIds = new Set<number>();
  /** The next sends into the topic end this way instead of landing, one each. */
  readonly nextSendFailures: Exclude<ThreadSendOutcome, { kind: 'sent' }>[] = [];
  /** So many of the next edits fail, the message being there. */
  failingEdits = 0;
  private lastSendFailure: Exclude<ThreadSendOutcome, { kind: 'sent' }> = { kind: 'failed', isRetryable: false };
  readonly cancelledRequestKeys: SessionKey[] = [];
  readonly pinnedStatusUpdateKeys: SessionKey[] = [];
  /** The conversations whose other waits for a typed text the module ended, one entry per call. */
  readonly endedTextWaitKeys: SessionKey[] = [];
  readonly registeredCommandNames: string[] = [];
  /** Every `bot.action` trigger, in registration order, as telegraf was given it (a regex as its source text). */
  readonly registeredActionPatterns: string[] = [];
  /** Does the module see the General topic? Flip it to drive a command as the operator in General. */
  isGeneral = false;
  /** When set, a command or a callback comes from THIS key (another chat, General) instead of the harness's own. */
  foreignChatKey: SessionKey | null = null;
  /** Whether the admin gate lets the sender through; a test of «not an admin» turns it off. */
  isAuthorised = true;
  readonly core: BotCore;
  private readonly commandHandlers = new Map<string, CommandHandler>();
  private nextSentMessageId = firstRecordedMessageId;
  private callbackSequence = 0;

  constructor(
    readonly fakeTelegram: FakeTelegram,
    readonly state: StateStore,
    apiRoot: string,
  ) {
    this.writeSettings({ compaction: { idleMinutes: 0 } });
    const bot = new Telegraf(fakeBotToken, { telegram: { apiRoot } });
    bot.botInfo = { ...botUser, can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
    const originalAction = bot.action.bind(bot);
    bot.action = (...args: Parameters<Telegraf['action']>) => {
      this.registeredActionPatterns.push(String(args[0]));
      return originalAction(...args);
    };
    this.core = {
      bot,
      command: (name, handler) => {
        for (const commandName of [name].flat()) {
          this.registeredCommandNames.push(commandName);
          this.commandHandlers.set(commandName, handler);
        }
      },
      getState: () => this.state,
      replyToThread: async (key, text, extra, options) => {
        const failure = this.nextSendFailures.shift() ?? getRefusalOfTelegram(text, extra);
        if (failure) {
          this.lastSendFailure = failure;
          return null;
        }
        const messageId = this.nextSentMessageId++;
        this.replies.push({ key, messageId, text, extra, ...(options === undefined ? {} : { options }) });
        return messageId;
      },
      replyToThreadDetailed: async (key, text, extra, options) => {
        const messageId = await this.core.replyToThread(key, text, extra, options);
        return messageId === null ? this.lastSendFailure : { kind: 'sent', messageId };
      },
      editThreadMessage: async (key, messageId, text, extra) => (await this.core.editThreadMessageDetailed(key, messageId, text, extra)) === 'edited',
      editThreadMessageDetailed: async (key, messageId, text, extra) => {
        if (this.goneMessageIds.has(messageId)) return 'gone';
        if (this.failingEdits > 0) {
          this.failingEdits -= 1;
          return 'failed';
        }
        this.edits.push({ key, messageId, text, extra });
        return 'edited';
      },
      // Straight to the fake Bot API, so a test counts the keyboard edits the way it counts any other call; a refused edit
      // is `false`, as the bot's own helper answers it (the ids the harness gives its sends are no messages of the fake).
      editThreadKeyboard: async (_key, messageId, keyboard) => {
        try {
          await bot.telegram.editMessageReplyMarkup(harnessGroup.id, messageId, undefined, keyboard ?? undefined);
          return true;
        } catch {
          return false;
        }
      },
      deleteThreadMessage: async (key, messageId) => (await this.core.deleteThreadMessageDetailed(key, messageId)) === 'deleted',
      deleteThreadMessageDetailed: async (_key, messageId) => {
        if (this.goneMessageIds.has(messageId)) return 'gone';
        this.deletedMessageIds.push(messageId);
        return 'deleted';
      },
      authoriseContext: async () => (this.isAuthorised ? this.foreignChatKey ?? this.key : null),
      authoriseSpeaker: async () => ({ key: this.foreignChatKey ?? this.key, role: 'admin' }),
      withThreadLocale: (_key, run) => run(),
      checkIsGeneral: () => this.isGeneral,
      getClaudeModelsView: (account) => ({
        ...buildClaudeModelsView(this.state.getClaudeModels(), account, { kind: 'notRead' }, this.state.listRefusedClaudeModels(account)),
        modelForAll: this.state.getClaudeModelForAllOn(account),
      }),
      getFolderLabel: (subdir) => formatFolderLabel(subdir, harnessWorkRoot),
      updatePinnedStatus: async (key) => {
        this.pinnedStatusUpdateKeys.push(key);
      },
      cancelConversationRequest: (key) => {
        this.cancelledRequestKeys.push(key);
      },
      // The harness has no sleeping session to wake; a command's wake is a no-op here.
      wakeSleepingSession: async () => null,
      endOtherTextWaits: (key) => {
        this.endedTextWaitKeys.push(key);
      },
    };
  }

  /** @description Replace the harness's `settings.json` with `settings`; the next read sees it. */
  writeSettings(settings: object): void {
    fs.writeFileSync(this.settingsPath, JSON.stringify(settings));
    resetInstanceSettingsCache();
  }

  /**
   * @description Run `tap` as if its callbacks came from ANOTHER chat (same message ids are reused there): `key`'s
   * chat is replaced, topic and platform kept. A module's per-message snapshots must not answer across chats.
   */
  async asForeignChat<T>(tap: () => Promise<T>): Promise<T> {
    this.foreignChatKey = { ...this.key, space: foreignChatSpace };
    try {
      return await tap();
    } finally {
      this.foreignChatKey = null;
    }
  }

  /** @description Run `run` as the operator in General: its commands and taps come from {@link generalKey}. */
  async asGeneral<T>(run: () => Promise<T>): Promise<T> {
    this.isGeneral = true;
    this.foreignChatKey = this.generalKey;
    try {
      return await run();
    } finally {
      this.isGeneral = false;
      this.foreignChatKey = null;
    }
  }

  /**
   * @description Run the registered handler of `/name args` as the operator typing it in message `messageId`; `messageExtras` are
   * further fields of that message (a `reply_to_message`, `entities`) for a command that reads them.
   */
  async runCommand(name: string, argsText = '', messageId = defaultCommandMessageId, messageExtras: object = {}): Promise<void> {
    const handler = this.commandHandlers.get(name);
    if (!handler) throw new Error(`/${name} is not registered`);
    await handler(createCommandContext(messageId, `/${name}${argsText ? ` ${argsText}` : ''}`, messageExtras), this.foreignChatKey ?? this.key, { name, args: argsText ? argsText.split(' ') : [], argsText });
  }

  /** @description The operator (or `from`, another admin) taps `callbackData` on the bot's message `messageId`, which reads `text`, through telegraf's middleware chain. */
  async tapButton(messageId: number, callbackData: string, from: User = harnessOperator, text = `screen ${messageId}`): Promise<void> {
    this.callbackSequence += 1;
    const message = this.fakeTelegram.getMessage(this.fakeTelegram.pushOperatorMessage(harnessThreadId, text));
    if (!message) throw new Error('the fake Bot API lost the message it just stored');
    await this.core.bot.handleUpdate({
      update_id: this.callbackSequence,
      callback_query: {
        id: this.callbackSequence.toString(),
        from,
        message: { ...message, message_id: messageId },
        chat_instance: 'fake-chat-instance',
        data: callbackData,
      },
    });
  }

  /** @description The inline keyboard a send or edit carried, as callback data row by row. */
  getKeyboardData(sent: RecordedSend | undefined): string[][] {
    const extra = sent?.extra;
    if (!extra || !('reply_markup' in extra)) return [];
    const markup = extra.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    return markup.inline_keyboard.map((row) => row.map((button) => button.callback_data));
  }

  /** @description The button captions of the inline keyboard a send or edit carried, row by row. */
  getKeyboardLabels(sent: RecordedSend | undefined): string[][] {
    const extra = sent?.extra;
    if (!extra || !('reply_markup' in extra)) return [];
    const markup = extra.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> };
    return markup.inline_keyboard.map((row) => row.map((button) => button.text));
  }

  async stop(): Promise<void> {
    await this.fakeTelegram.stop();
    fs.rmSync(this.flagRoot, { recursive: true, force: true });
  }
}

/** @description Start the fake Bot API and build a harness over it and the real state store. */
export async function createCommandHarness(): Promise<CommandHarness> {
  const fakeTelegram = new FakeTelegram({ botUser, operator: harnessOperator, group: harnessGroup });
  const apiRoot = await fakeTelegram.start();
  return new CommandHarness(fakeTelegram, await getStateStore(), apiRoot);
}

/**
 * @description A core whose members do nothing — for a test that exercises a module's pure decisions and never
 * reaches a port (its telegraf instance is real but never launched; the state is not available).
 */
export function createInertBotCore(): BotCore {
  return {
    bot: new Telegraf(fakeBotToken),
    command: () => {},
    getState: () => {
      throw new Error('this test did not set up a state store');
    },
    replyToThread: async () => null,
    replyToThreadDetailed: async () => ({ kind: 'failed', isRetryable: false }),
    editThreadMessage: async () => false,
    editThreadMessageDetailed: async () => 'failed',
    editThreadKeyboard: async () => false,
    deleteThreadMessage: async () => false,
    deleteThreadMessageDetailed: async () => 'stayed',
    authoriseContext: async () => null,
    authoriseSpeaker: async () => null,
    withThreadLocale: (_key, run) => run(),
    checkIsGeneral: () => false,
    getClaudeModelsView: () => ({ versions: {}, exactModels: [], modelForAll: null }),
    getFolderLabel: (subdir) => formatFolderLabel(subdir, harnessWorkRoot),
    updatePinnedStatus: async () => {},
    cancelConversationRequest: () => {},
    wakeSleepingSession: async () => null,
    endOtherTextWaits: () => {},
  };
}

/** @description The ports of `/model`, `/effort` and the provider sign-ins that are no part of the core, each doing nothing: a test names those it is about. */
export function createInertModelProvidersPorts(): Omit<ModelProvidersPorts, keyof BotCore> {
  return {
    typedSteps: createTypedSteps({ ...createInertBotCore(), exitOtherInputSteps: async () => {}, checkIsOtherInputAwaited: () => false }),
    awaitingModelSelection: new Set(),
    awaitingSessionSelection: new Set(),
    awaitingFolderName: new Set(),
    threadModelLists: new Map(),
    pendingProviderConnects: new Map(),
    connectMethodLists: new Map(),
    waitForCarriedKeys: async () => {},
    disconnectProviderLists: new Map(),
    showClaudeAccountPicker: async () => {},
    startOpenCodeOAuthLogin: async () => {},
    endPendingSignIns: () => async () => {},
    getOpenCodeAccountTitle: async (providerId) => ({ name: providerId, providerName: providerId }),
    checkIsOpenCodeAccountMissingFromLimitsList: () => false,
    getInstanceSettingsPath: () => '/nowhere/settings.json',
    getTopicWorkDir: () => undefined,
    adoptInheritedOpenCode: async () => {},
    getTopicOpenCodeLoginId: () => undefined,
    moveOpenCodeAccount: async () => ({ status: 'refused', text: '' }),
    runInTransition: (_key, step) => step(),
    runPersonPick: (_key, pick) => pick(),
    runModelPick: (_key, pick) => pick(),
    noteClaudeModelForAll: () => {},
    noteOpenCodeModelPicked: () => {},
    onOpenCodeAccountSignedIn: async () => {},
    keepOpenCodeChoice: async () => {},
    checkHasOpenCodeAccount: async () => false,
    followGeneralOpenCode: async () => {},
    forgetOpenCodeStoreLogin: async () => {},
  };
}
