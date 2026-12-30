/**
 * The typed step of a settings screen — «My own time» of `/question_wait`, «Type a name» of `/model`: the screen's message becomes the
 * prompt, and the next text of the person who tapped may be the value. One mechanism and ONE step per topic, whatever screen opened it:
 * a topic waits for one typed text. What the text means is the screen's (`read`); whom it is for is decided here, so that words meant
 * for the agent are never swallowed. See README.md in this folder.
 */
import { Markup } from 'telegraf';
import { keyToString, type SessionKey } from '../../../sessionKey';
import { t } from '../../../i18n';
import type { ArrivingInputTicket } from '../../../utils/arrivingInputs';
import type { BotCore } from './botCore';

/** How long a typed value is waited for before the screen takes its buttons back. */
export const typedStepTimeoutMs = 10 * 60 * 1000;

/** A text of the topic, as the typed step reads it. */
export interface TypedText {
  text: string;
  senderId: number | undefined;
  /** The message it is genuinely a reply to, `null` for none. */
  replyToMessageId: number | null;
  isForwarded: boolean;
}

/**
 * @description What a screen makes of a text that may be its value: `take` — it is; `apply` sets it and resolves the answer (empty: none).
 * `hint` — an attempt it cannot take: the text goes no further, the step waits on. `release` — words for the agent: the step ends.
 */
export type TypedTextReading =
  | { kind: 'take'; apply: () => Promise<string> }
  | { kind: 'hint'; text: string }
  | { kind: 'release' };

/** A step as the screen opens it. */
export interface TypedStep {
  /** The person who tapped: nobody else's text is the value. */
  userId: number;
  /** The screen's message, which holds the prompt meanwhile. */
  messageId: number;
  /** Builds the prompt; run in the topic's language. */
  buildPrompt: () => string;
  /** The `callback_data` of Cancel: the screen's own, so that it still redraws the screen after a restart. */
  cancelCallback: string;
  /** Run in the topic's language. */
  read: (text: string, options: { isReplyToPrompt: boolean }) => TypedTextReading;
  /** Draw the screen again in the message that held the prompt. */
  redraw: (messageId: number) => Promise<void>;
}

interface PendingTypedStep extends TypedStep {
  timer: NodeJS.Timeout;
}

export interface TypedStepsPorts extends Pick<BotCore, 'replyToThread' | 'editThreadMessage' | 'withThreadLocale'> {
  /** End whatever typed step another feature waits in (a key, a name, an address), before this one is armed. */
  exitOtherInputSteps: (key: SessionKey) => Promise<void>;
  /** Whether another feature's typed step takes the topic's next text. */
  checkIsOtherInputAwaited: (key: SessionKey) => boolean;
}

export type TypedSteps = ReturnType<typeof createTypedSteps>;

/** @description Build the typed steps of the bot over their ports: one instance, handed to every screen that has such a step. */
export function createTypedSteps(ports: TypedStepsPorts) {
  const { replyToThread, editThreadMessage, withThreadLocale, exitOtherInputSteps, checkIsOtherInputAwaited } = ports;

  const pendingSteps = new Map<string, PendingTypedStep>();

  /** Drop the topic's step, if it has one, at once. */
  function clear(key: SessionKey): PendingTypedStep | undefined {
    const threadKey = keyToString(key);
    const pending = pendingSteps.get(threadKey);
    if (pending) clearTimeout(pending.timer);
    pendingSteps.delete(threadKey);
    return pending;
  }

  /** End the topic's step: nothing more is read as a value, and the screen shows its buttons again (`redrawnMessageId`: the caller draws that one). */
  async function end(key: SessionKey, redrawnMessageId: number | null = null): Promise<void> {
    const pending = clear(key);
    if (pending && pending.messageId !== redrawnMessageId) await pending.redraw(pending.messageId);
  }

  /** {@link end} for a path that must not wait for the edit: the step is gone on return. */
  function endInBackground(key: SessionKey): void {
    end(key).catch((error: unknown) => {
      console.warn(`[typed-step] ${keyToString(key)}: the screen was not redrawn: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** The screen's message becomes the prompt; a message that takes no edit is left and the prompt is sent. */
  async function open(key: SessionKey, step: TypedStep): Promise<void> {
    await end(key, step.messageId);
    await exitOtherInputSteps(key);
    // Armed before the prompt is out, so that whatever ends the step meanwhile draws the screen after the prompt, not before it.
    clear(key);
    const timer = setTimeout(() => endInBackground(key), typedStepTimeoutMs);
    timer.unref();
    const pending: PendingTypedStep = { ...step, timer };
    pendingSteps.set(keyToString(key), pending);
    const { text, markup } = withThreadLocale(key, () => ({
      text: step.buildPrompt(),
      markup: Markup.inlineKeyboard([[Markup.button.callback(t('typedStep.cancelButton'), step.cancelCallback)]]),
    }));
    if (await editThreadMessage(key, step.messageId, text, markup)) return;
    const promptMessageId = await replyToThread(key, text, markup);
    if (promptMessageId !== null) pending.messageId = promptMessageId;
  }

  /** Whom the text is for, and what the step's screen reads in it; `stays`: not for the step, which waits on. */
  function read(key: SessionKey, pending: PendingTypedStep, message: TypedText): TypedTextReading | { kind: 'stays' } {
    // Another typed step is the newer question, whoever writes now.
    if (checkIsOtherInputAwaited(key)) return { kind: 'release' };
    if (message.senderId !== pending.userId || message.isForwarded) return { kind: 'stays' };
    const isReplyToPrompt = message.replyToMessageId === pending.messageId;
    // A reply to another message (a question, the agent's words) is meant for that message.
    if (message.replyToMessageId !== null && !isReplyToPrompt) return { kind: 'release' };
    return withThreadLocale(key, () => pending.read(message.text, { isReplyToPrompt }));
  }

  /**
   * Read a text of the topic against its step: `true` — the text was the step's (a value, or an attempt at one) and goes no further;
   * `false` — it goes its usual way, the step ended or not. `arrival` is claimed for a text that is taken.
   */
  async function takeText(key: SessionKey, message: TypedText, arrival?: ArrivingInputTicket): Promise<boolean> {
    const pending = pendingSteps.get(keyToString(key));
    if (!pending) return false;
    const reading = read(key, pending, message);
    if (reading.kind === 'stays') return false;
    if (reading.kind === 'release') {
      endInBackground(key);
      return false;
    }
    if (arrival?.claimHandOver() === false) return true;
    if (reading.kind === 'hint') {
      await replyToThread(key, reading.text);
      return true;
    }
    clear(key);
    const answer = await reading.apply();
    await pending.redraw(pending.messageId);
    if (answer !== '') await replyToThread(key, answer);
    return true;
  }

  /** Whether `key`'s topic waits for a typed value; without a key, whether any topic does — a restart would drop it. */
  function checkIsAwaited(key?: SessionKey): boolean {
    return key === undefined ? pendingSteps.size > 0 : pendingSteps.has(keyToString(key));
  }

  return { open, takeText, end, endInBackground, checkIsAwaited };
}
