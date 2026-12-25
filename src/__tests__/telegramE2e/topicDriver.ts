/**
 * @description What a process-level Telegram test needs to play the operator in ONE
 * forum topic of the fake Bot API: read the bot's messages in the topic, wait for one,
 * type a message and await the bot's reply to it, tap a button, read a picker's labels.
 *
 * It knows nothing about a flow: the test owns the instance's layout, its env file and
 * its readiness line (`../e2e/isolatedCharness.ts`).
 */

import type { IsolatedCharness } from '../e2e/isolatedCharness';
import type { FakeTelegram, FakeTelegramMessage, TelegramUser } from './fakeTelegram';
import { claudeAuthStatusProbeTimeoutMs } from '../../utils/claudeProfiles';

/** A command's reply: a poll round trip and the paced send. */
export const defaultReplyTimeoutMs = 20 * 1000;

export class TopicDriver {
  constructor(
    protected readonly fakeTelegram: FakeTelegram,
    protected readonly getCharness: () => IsolatedCharness,
    protected readonly threadId: number,
    protected readonly replyTimeoutMs: number = defaultReplyTimeoutMs,
  ) {}

  /** @description The bot's messages in the topic, oldest first, with their CURRENT text. */
  listMessages(): FakeTelegramMessage[] {
    return this.fakeTelegram.listBotMessages(this.threadId);
  }

  /**
   * @description Wait for a bot message `check` accepts, newest first; resolves it. `timeoutMs`: a reply the bot gives only after a wait
   * of its own (a probe it allows a set time) waits that much longer than the driver's usual reply time.
   */
  async waitForMessage(description: string, check: (message: FakeTelegramMessage) => boolean, timeoutMs: number = this.replyTimeoutMs): Promise<FakeTelegramMessage> {
    let found: FakeTelegramMessage | undefined;
    await this.getCharness().waitFor(description, timeoutMs, () => {
      found = [...this.listMessages()].reverse().find(check);
      return found !== undefined;
    });
    if (!found) throw new Error(`no message for ${description}`);
    return found;
  }

  /** @description Wait until the topic shows no bot message `check` accepts: the bot deleted it, or changed its text. */
  async waitForNoMessage(description: string, check: (message: FakeTelegramMessage) => boolean): Promise<void> {
    await this.getCharness().waitFor(description, this.replyTimeoutMs, () => !this.listMessages().some(check));
  }

  /** @description The operator types `text`; resolves the bot's next message containing `expectedText`. */
  async sendAndAwaitReply(text: string, expectedText: string): Promise<FakeTelegramMessage> {
    const sentMessageId = this.pushText(text);
    return this.waitForMessage(`a reply to "${text}" with "${expectedText}"`, (message) => message.message_id > sentMessageId && message.text.includes(expectedText));
  }

  /**
   * @description The operator sends `/accounts`; resolves the bot's next message `check` accepts. The bot draws the main screen only
   * after a `claude auth status` of every Claude account, which it allows `claudeAuthStatusProbeTimeoutMs` (a fake CLI answers late
   * on a loaded box), so the wait is that allowance on top of the driver's reply time. Every flow that opens the screen uses this, and
   * {@link waitForAccountsRedraw} for a tap that draws it again.
   */
  async openAccounts(check: (message: FakeTelegramMessage) => boolean, description = 'the /accounts screen'): Promise<FakeTelegramMessage> {
    const sentMessageId = this.pushText('/accounts');
    return this.waitForMessage(description, (message) => message.message_id > sentMessageId && check(message), this.getAccountsScreenTimeoutMs());
  }

  /**
   * @description Wait until a tap drew the `/accounts` main screen in `message` again (a rename, ⬅️ Back, 🔑) so that `check` accepts
   * its text: the re-draw probes every Claude account first, as opening it does ({@link openAccounts}), so it gets the same allowance.
   */
  async waitForAccountsRedraw(description: string, message: FakeTelegramMessage, check: (text: string) => boolean): Promise<void> {
    await this.waitForMessageText(description, message, check, this.getAccountsScreenTimeoutMs());
  }

  /** The wait for the `/accounts` main screen: the bot's allowance for its account probes on top of the driver's reply time. */
  private getAccountsScreenTimeoutMs(): number {
    return this.replyTimeoutMs + claudeAuthStatusProbeTimeoutMs;
  }

  /** @description The operator's message `text` into this chat; the fake Bot API's id of it. */
  protected pushText(text: string): number {
    return this.fakeTelegram.pushOperatorMessage(this.threadId, text);
  }

  /** @description Wait until `message`'s CURRENT text satisfies `check` (the bot edits a screen in place); `timeoutMs` as for {@link waitForMessage}. */
  async waitForMessageText(description: string, message: FakeTelegramMessage, check: (text: string) => boolean, timeoutMs: number = this.replyTimeoutMs): Promise<void> {
    await this.getCharness().waitFor(description, timeoutMs, () => check(message.text));
  }

  /** @description The operator (or `from`) taps `callbackData` on `message` and waits for the callback to be answered. */
  async tapAndAwaitAnswer(message: FakeTelegramMessage, callbackData: string, from?: TelegramUser): Promise<string> {
    return this.awaitTapAnswer(callbackData, () => this.fakeTelegram.pushCallback(message.message_id, callbackData, from));
  }

  /** @description The same tap on a message Telegram no longer hands over: the bot is not told which topic it is in. */
  async tapInaccessibleAndAwaitAnswer(message: FakeTelegramMessage, callbackData: string): Promise<string> {
    return this.awaitTapAnswer(callbackData, () => this.fakeTelegram.pushCallbackOnInaccessibleMessage(message.message_id, callbackData));
  }

  private async awaitTapAnswer(callbackData: string, tap: () => void): Promise<string> {
    const answersBefore = this.fakeTelegram.callbackAnswers.length;
    tap();
    await this.getCharness().waitFor(`the tap on ${callbackData} to be answered`, this.replyTimeoutMs, () => this.fakeTelegram.callbackAnswers.length > answersBefore);
    return this.fakeTelegram.callbackAnswers[answersBefore];
  }

  /** @description The button labels of a message's keyboard, row by row. */
  getKeyboardLabels(message: FakeTelegramMessage): string[][] {
    return (message.reply_markup?.inline_keyboard ?? []).map((row) => row.map((button) => button.text));
  }

  /** @description The callback data of a message's keyboard, row by row (a link button has none). */
  getKeyboardData(message: FakeTelegramMessage): string[][] {
    return (message.reply_markup?.inline_keyboard ?? []).map((row) => row.flatMap((button) => ('callback_data' in button ? [button.callback_data] : [])));
  }

  /** @description The callback data of the keyboard button with this caption (the captions of a picker are unique). */
  getButtonData(message: FakeTelegramMessage, label: string): string {
    const labels = this.getKeyboardLabels(message).flat();
    const data = this.getKeyboardData(message).flat();
    const index = labels.indexOf(label);
    if (index < 0) throw new Error(`no button «${label}» in ${labels.join(' | ')}`);
    return data[index];
  }

  /**
   * @description The callback data of the button of the conversation titled `title` in a `/sessions` list: the button carries the number of
   * its line and the title. A title longer than a button shows is cut there, so a test's own title has to be short.
   */
  getSessionButtonData(list: FakeTelegramMessage, title: string): string {
    const labels = this.getKeyboardLabels(list).flat();
    const position = labels.findIndex((label, index) => label === `${index + 1}. ${title}`);
    if (position < 0) throw new Error(`no conversation «${title}» in ${labels.join(' | ')}`);
    return this.getKeyboardData(list).flat()[position];
  }

  /** @description The links of a message's keyboard, in order. */
  getKeyboardUrls(message: FakeTelegramMessage): string[] {
    return (message.reply_markup?.inline_keyboard ?? []).flat().flatMap((button) => ('url' in button ? [button.url] : []));
  }
}

/**
 * @description The same, in the private chat of the bot with `user`: its messages are the bot's messages there, a typed message is
 * `user`'s own to the bot, and a tap is theirs. Without a `privateThreadId` it writes to no topic.
 */
export class PrivateChatDriver extends TopicDriver {
  constructor(fakeTelegram: FakeTelegram, getCharness: () => IsolatedCharness, private readonly user: TelegramUser, replyTimeoutMs: number = defaultReplyTimeoutMs, private readonly privateThreadId: number | null = null) {
    super(fakeTelegram, getCharness, privateThreadId ?? 0, replyTimeoutMs);
  }

  override listMessages(): FakeTelegramMessage[] {
    return this.fakeTelegram.listPrivateBotMessages(this.user.id);
  }

  protected override pushText(text: string): number {
    return this.fakeTelegram.pushPrivateMessage(this.user, text, this.privateThreadId);
  }

  override tapAndAwaitAnswer(message: FakeTelegramMessage, callbackData: string, from: TelegramUser = this.user): Promise<string> {
    return super.tapAndAwaitAnswer(message, callbackData, from);
  }
}
