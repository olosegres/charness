/**
 * `/sleep` — the operator puts the topic's agent to sleep NOW and removes everything that would wake it (`utils/sleepPlan.ts`: what is
 * removed, stopped and kept; `bot.ts` `putTopicToSleep`: the sleep itself). Admins only (no `isTalkerAllowed` flag). No choices on the
 * screen: it sleeps at once, unless something RUNS that it stops — a turn, workers — and then it asks first, with «💤 Sleep» /
 * «Cancel». That confirmation is a one-shot keyboard: a tap consumes it (the message becomes the result, or «Cancelled»), and an old
 * one — a newer `/sleep` asked again, the bot restarted — only says it is out of date. See README.md in this folder.
 */
import { Markup, type Context } from 'telegraf';
import type { SessionKey } from '../../../sessionKey';
import { keyToString } from '../../../sessionKey';
import { t } from '../../../i18n';
import {
  buildSleepCallbackData,
  buildSleepConfirmText,
  buildSleepResultText,
  getSleepEntry,
  parseSleepCallbackData,
  sleepCallbackPattern,
  type SleepEntry,
  type SleepOutcome,
  type SleepTopicReading,
} from '../../../utils/sleepPlan';
import { buildMessageSnapshotKey, createDrawingRevisions, getCallbackMessageId } from './callbackMessage';
import type { BotCore } from './botCore';

/** Confirmations whose snapshot is kept (the newest); an older keyboard is refused as out of date. */
const pendingConfirmationLimit = 20;

/** The replies of the entries that do nothing but answer. */
const entryReplyKeys: Partial<Record<SleepEntry, string>> = {
  generalOnly: 'sleep.generalOnlyText',
  nothingHere: 'sleep.nothingHereText',
  tmuxRefused: 'sleep.tmuxRefusedText',
  alreadyAsleep: 'sleep.alreadyAsleepText',
};

/** What `/sleep` needs from the bot: the shared core, the topic as `/sleep` reads it, and the sleep itself. */
export interface SleepPorts
  extends Pick<BotCore, 'bot' | 'command' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'withThreadLocale'> {
  /** The topic now: its agent, process, turn, armed retry and how its schedules would be handled. */
  readSleepTopic: (key: SessionKey) => Promise<SleepTopicReading>;
  /** Put the topic to sleep and say what was done. */
  putTopicToSleep: (key: SessionKey) => Promise<SleepOutcome>;
}

/** What a confirmation remembers, per MESSAGE: its topic and the drawing its buttons carry. */
interface PendingConfirmation {
  topicKey: string;
  drawing: number;
}

/** @description Build `/sleep` and its confirmation buttons over their ports. */
export function createSleep(ports: SleepPorts) {
  const { bot, command, replyToThread, editThreadMessage, authoriseContext, withThreadLocale, readSleepTopic, putTopicToSleep } = ports;

  const drawings = createDrawingRevisions();
  /** Per MESSAGE, keyed by chat + message id (`buildMessageSnapshotKey`): a message id is unique only within one chat. */
  const pendingByMessage = new Map<string, PendingConfirmation>();

  function rememberConfirmation(snapshotKey: string, confirmation: PendingConfirmation): void {
    // One open confirmation per topic: a newer `/sleep` retires the older one's buttons.
    for (const [otherKey, other] of pendingByMessage) {
      if (other.topicKey === confirmation.topicKey) pendingByMessage.delete(otherKey);
    }
    pendingByMessage.set(snapshotKey, confirmation);
    while (pendingByMessage.size > pendingConfirmationLimit) {
      const oldest = pendingByMessage.keys().next().value;
      if (oldest === undefined) break;
      pendingByMessage.delete(oldest);
    }
  }

  /** @description Sleep now and say what was done (or why it failed). */
  async function runSleep(key: SessionKey): Promise<string> {
    try {
      return buildSleepResultText(await putTopicToSleep(key));
    } catch (e) {
      console.error(`[sleep] ${keyToString(key)}: putting the topic to sleep failed:`, e instanceof Error ? e.message : e);
      return t('sleep.failedText', { error: e instanceof Error ? e.message : 'unknown error' });
    }
  }

  /** @description Ask before a sleep that stops something running: what will be stopped, and the two buttons. */
  async function askConfirmation(key: SessionKey, reading: SleepTopicReading): Promise<void> {
    const drawing = drawings.allocate();
    const keyboard = Markup.inlineKeyboard([[
      Markup.button.callback(t('sleep.sleepButtonLabel'), buildSleepCallbackData(drawing, true)),
      Markup.button.callback(t('sleep.cancelButtonLabel'), buildSleepCallbackData(drawing, false)),
    ]]);
    const text = buildSleepConfirmText({ isTurnRunning: reading.isTurnRunning, workerStops: reading.schedules.workerStops, nowMs: Date.now() });
    const messageId = await replyToThread(key, text, keyboard);
    if (messageId === null) return;
    rememberConfirmation(buildMessageSnapshotKey(key, messageId), { topicKey: keyToString(key), drawing });
  }

  function registerSleepCommand(): void {
    command('sleep', async (_ctx, key) => {
      const reading = await readSleepTopic(key);
      const entry = getSleepEntry(reading);
      const replyKey = entryReplyKeys[entry];
      if (replyKey !== undefined) {
        await replyToThread(key, t(replyKey));
        return;
      }
      if (entry === 'confirm') {
        await askConfirmation(key, reading);
        return;
      }
      await replyToThread(key, await runSleep(key));
    });
  }

  async function handleTap(ctx: Context & { match: RegExpExecArray }): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) {
      await ctx.answerCbQuery(t('cb.access_denied'));
      return;
    }
    await withThreadLocale(key, async () => {
      const tap = parseSleepCallbackData(ctx.match[0]);
      const messageId = getCallbackMessageId(ctx);
      // A button with no message to resolve a snapshot against (a very old message) is out of date by definition.
      if (tap === null || messageId === null) {
        await ctx.answerCbQuery(t('sleep.staleText'));
        return;
      }
      const snapshotKey = buildMessageSnapshotKey(key, messageId);
      const pending = pendingByMessage.get(snapshotKey);
      pendingByMessage.delete(snapshotKey);
      // Out of date: nothing remembered (a newer /sleep, a restart), another topic's, or another drawing. The keyboard is consumed.
      if (!pending || pending.topicKey !== keyToString(key) || pending.drawing !== tap.drawing) {
        await ctx.answerCbQuery(t('sleep.staleText'));
        await editThreadMessage(key, messageId, t('sleep.staleText'));
        return;
      }
      await ctx.answerCbQuery();
      if (!tap.isConfirmed) {
        await editThreadMessage(key, messageId, t('sleep.cancelledText'));
        return;
      }
      // Read again at the tap: the turn may have ended or the agent fallen asleep since the question.
      const replyKey = entryReplyKeys[getSleepEntry(await readSleepTopic(key))];
      await editThreadMessage(key, messageId, replyKey === undefined ? await runSleep(key) : t(replyKey));
    });
  }

  function registerSleepCallbacks(): void {
    bot.action(sleepCallbackPattern, (ctx) => handleTap(ctx));
  }

  return { registerSleepCommand, registerSleepCallbacks };
}
