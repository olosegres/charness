/**
 * `/opencode2`: moving the instance from OpenCode 1 to OpenCode 2 (`src/opencodeSwitch/README.md`). In General, for admins:
 *  - before the move: what it means, and the button that begins it;
 *  - during it: how far it is, in that same message, also after the restart;
 *  - after it: since when, which accounts to sign in, what is not ready and «Try again».
 *
 * Whatever is tapped, on a message however old, there is one move or none: a button that does not fit what is now only draws its
 * message anew. The message asked for last follows what goes on, and the one before it says so. What it says:
 * `utils/openCodeSwitchScreenPlan.ts`.
 */
import type { Context } from 'telegraf';
import { t } from '../../../i18n';
import { pinnedOpenCodeV2Version } from '../../../openCodeV2/pin';
import type { OpenCodeSwitch } from '../../../opencodeSwitch/openCodeSwitch';
import type { OpenCodeSwitchMessage } from '../../../opencodeSwitch/switchFile';
import type { SessionKey } from '../../../sessionKey';
import { sleep } from '../../../utils';
import type { OpenCodeSwitchAccounts } from '../../../utils/openCodeSwitchAccounts';
import {
  buildOpenCodeSwitchScreen,
  getOpenCodeSwitchMovedText,
  openCodeSwitchCallbacks,
  type OpenCodeSwitchScreen,
  type OpenCodeSwitchScreenInput,
} from '../../../utils/openCodeSwitchScreenPlan';
import { withDeadline } from '../../../utils/withDeadline';
import { getTelegramChatId } from '../sessionKeyCodec';
import type { BotCore, ThreadMessageEdit } from './botCore';
import { buildButtonKeyboard, getCallbackMessageId } from './callbackMessage';
import { answerCallbackQuerySafely } from './callbackToast';

/** A failed drawing of how it ended is tried again after this: nothing else would draw it anew. */
const endRedrawDelayMs = 5000;

/** The read of the accounts has its own limit for a silent server (`openCodePeekLimitMs`); this one is for whatever else keeps it. */
const defaultAccountsLimitMs = 8000;

export interface OpenCodeSwitchScreenPorts
  extends Pick<BotCore, 'bot' | 'command' | 'replyToThread' | 'editThreadMessageDetailed' | 'authoriseContext' | 'withThreadLocale' | 'checkIsGeneral'>,
  Pick<OpenCodeSwitchScreenInput, 'getTopicName' | 'getAccountName' | 'formatTime'> {
  /** The switch itself is built with this screen as one of its ports. */
  getOpenCodeSwitch: () => Pick<OpenCodeSwitch, 'getStatus' | 'listProblems' | 'start' | 'cancel' | 'retry' | 'getMessage' | 'showIn' | 'checkIsUnderWay'>;
  /** The General topic of a chat. */
  getGeneralKey: (chatId: number) => SessionKey;
  /** What there is to say of the accounts now, on whichever OpenCode the bot runs. */
  readAccounts: () => Promise<OpenCodeSwitchAccounts>;
  /** Whether OpenCode 2 is not on the disk yet. */
  checkIsDownloadNeeded: () => boolean;
  /** Test seam: the clock of {@link endRedrawDelayMs}. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam: how long the accounts are waited for. */
  accountsLimitMs?: number;
}

type ScreenFacts = Pick<OpenCodeSwitchScreenInput, 'offer' | 'notSignedIn' | 'getKeyTitle'>;

const noFacts: ScreenFacts = {
  offer: { problems: [], signInAgain: [], isDownloadNeeded: false },
  notSignedIn: [],
  getKeyTitle: ({ account, provider }) => ({ name: account ?? provider, providerName: provider }),
};

/** Two chats may number their messages alike. */
function getMessageKey({ chatId, messageId }: OpenCodeSwitchMessage): string {
  return `${chatId}:${messageId}`;
}

function checkIsSameMessage(left: OpenCodeSwitchMessage | null, right: OpenCodeSwitchMessage): boolean {
  return left !== null && getMessageKey(left) === getMessageKey(right);
}

export function createOpenCodeSwitchScreen(ports: OpenCodeSwitchScreenPorts) {
  const { bot, command, replyToThread, editThreadMessageDetailed, authoriseContext, withThreadLocale, checkIsGeneral, getOpenCodeSwitch, getGeneralKey } = ports;
  /** One edit after another: the last one drawn is the one that shows what is now. */
  let drawing: Promise<void> = Promise.resolve();
  /** Whether the person has been shown how what went on has ended. */
  let isEndShown = false;
  /** What «Switch anyway» in a message agrees to: the accounts it named, and no other that died since. */
  const agreements = new Map<string, ReadonlyArray<string | null>>();

  /** Once OpenCode 2 runs the accounts are a help, and nothing is decided by them: the screen goes on without them. */
  async function readAccountsSoon(): Promise<OpenCodeSwitchAccounts> {
    try {
      return await withDeadline(ports.readAccounts(), ports.accountsLimitMs ?? defaultAccountsLimitMs);
    } catch (error) {
      console.warn('[OpenCode switch] the accounts could not be read, the screen says nothing of them:', error instanceof Error ? error.message : error);
      return { signInAgain: [], notSignedIn: [], getKeyTitle: noFacts.getKeyTitle };
    }
  }

  async function readFacts(): Promise<ScreenFacts> {
    const { runs, job, setup } = getOpenCodeSwitch().getStatus();
    // While OpenCode 2 is being got ready the screen names no account.
    if (job !== null || runs === null || (runs === 2 && setup.isRunning)) return noFacts;
    const [problems, { signInAgain, notSignedIn, getKeyTitle }] = await Promise.all(runs === 1
      ? [getOpenCodeSwitch().listProblems(), ports.readAccounts()]
      : [[], readAccountsSoon()]);
    return { offer: { problems, signInAgain, isDownloadNeeded: ports.checkIsDownloadNeeded() }, notSignedIn, getKeyTitle };
  }

  async function buildScreen(key: SessionKey, isFailureDismissed = false): Promise<OpenCodeSwitchScreen> {
    const facts = await readFacts();
    return withThreadLocale(key, () => buildOpenCodeSwitchScreen({
      ...facts,
      status: getOpenCodeSwitch().getStatus(),
      isFailureDismissed,
      getTopicName: ports.getTopicName,
      getAccountName: ports.getAccountName,
      nodeVersion: process.versions.node,
      version: pinnedOpenCodeV2Version,
      formatTime: ports.formatTime,
    }));
  }

  /** The message that follows what goes on. */
  function checkIsFollowed(message: OpenCodeSwitchMessage): boolean {
    return checkIsSameMessage(getOpenCodeSwitch().getMessage(), message);
  }

  function noteAgreement(message: OpenCodeSwitchMessage, { withoutSummaries }: OpenCodeSwitchScreen): void {
    if (withoutSummaries === undefined) agreements.delete(getMessageKey(message));
    else agreements.set(getMessageKey(message), withoutSummaries);
  }

  async function edit(message: OpenCodeSwitchMessage, isFailureDismissed: boolean): Promise<ThreadMessageEdit> {
    const key = getGeneralKey(message.chatId);
    const isShownElsewhere = getOpenCodeSwitch().checkIsUnderWay() && getOpenCodeSwitch().getMessage() !== null && !checkIsFollowed(message);
    const screen = isShownElsewhere ? { text: withThreadLocale(key, getOpenCodeSwitchMovedText), rows: [] } : await buildScreen(key, isFailureDismissed);
    const outcome = await editThreadMessageDetailed(key, message.messageId, screen.text, buildButtonKeyboard(screen.rows));
    if (outcome === 'edited') noteAgreement(message, screen);
    return outcome;
  }

  /** The message was deleted by hand, and nobody has seen how it ended: it goes on in a new one. */
  async function postAnew({ chatId }: OpenCodeSwitchMessage): Promise<boolean> {
    const key = getGeneralKey(chatId);
    const screen = await buildScreen(key);
    const messageId = await replyToThread(key, screen.text, buildButtonKeyboard(screen.rows));
    if (messageId === null) return false;
    noteAgreement({ chatId, messageId }, screen);
    getOpenCodeSwitch().showIn({ chatId, messageId });
    return true;
  }

  async function drawNow(message: OpenCodeSwitchMessage, isFailureDismissed: boolean): Promise<void> {
    let isEnd = !getOpenCodeSwitch().checkIsUnderWay();
    let outcome = await edit(message, isFailureDismissed);
    if (!checkIsFollowed(message) || isEndShown) return;
    if (isEnd && outcome === 'failed') {
      await (ports.sleep ?? sleep)(endRedrawDelayMs);
      isEnd = !getOpenCodeSwitch().checkIsUnderWay();
      outcome = await edit(message, isFailureDismissed);
    }
    if (outcome === 'edited' || (outcome === 'gone' && await postAnew(message))) isEndShown = isEnd;
  }

  function draw(message: OpenCodeSwitchMessage, { isFailureDismissed = false } = {}): Promise<void> {
    const drawn = drawing.then(() => drawNow(message, isFailureDismissed));
    drawing = drawn.catch(() => undefined);
    return drawn;
  }

  /** From now on `message` follows what goes on. @returns The one that did so far. */
  function follow(message: OpenCodeSwitchMessage): OpenCodeSwitchMessage | null {
    const former = getOpenCodeSwitch().getMessage();
    getOpenCodeSwitch().showIn(message);
    return checkIsSameMessage(former, message) ? null : former;
  }

  /** Draw a message somebody has just asked for; what goes on is followed there, and no longer in the one before. */
  async function show(message: OpenCodeSwitchMessage): Promise<void> {
    const former = getOpenCodeSwitch().checkIsUnderWay() || getOpenCodeSwitch().getStatus().runs !== 1 ? follow(message) : null;
    await draw(message);
    if (former !== null) await draw(former);
  }

  function run(what: string, work: Promise<unknown>): void {
    work.catch((error) => console.error(`[OpenCode switch] ${what} failed:`, error));
  }

  function begin(message: OpenCodeSwitchMessage, withoutSummaries: ReadonlyArray<string | null>): void {
    const begun = getOpenCodeSwitch().start({ message, withoutSummaries });
    if (begun === null) {
      run('drawing the screen', show(message));
      return;
    }
    isEndShown = false;
    run('the switch', begun);
  }

  async function retry(message: OpenCodeSwitchMessage): Promise<void> {
    if (getOpenCodeSwitch().checkIsUnderWay()) {
      await show(message);
      return;
    }
    const former = follow(message);
    isEndShown = false;
    const [isTried] = await Promise.all([getOpenCodeSwitch().retry(), former === null ? undefined : draw(former)]);
    if (!isTried) await draw(message);
  }

  /** What a tap does. None is waited for: the switch may take hours, and Telegram's updates come one after another. */
  const actions: Record<string, (message: OpenCodeSwitchMessage) => void> = {
    [openCodeSwitchCallbacks.start]: (message) => begin(message, []),
    [openCodeSwitchCallbacks.startAnyway]: (message) => begin(message, agreements.get(getMessageKey(message)) ?? []),
    [openCodeSwitchCallbacks.dismiss]: (message) => run('drawing the screen', draw(message, { isFailureDismissed: true })),
    [openCodeSwitchCallbacks.cancel]: (message) => {
      if (!getOpenCodeSwitch().cancel()) run('drawing the screen', show(message));
    },
    [openCodeSwitchCallbacks.retry]: (message) => run('trying again', retry(message)),
  };

  async function handleTap(ctx: Context, data: string): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) {
      await answerCallbackQuerySafely(ctx, t('cb.access_denied'));
      return;
    }
    if (!checkIsGeneral(key)) {
      await answerCallbackQuerySafely(ctx, withThreadLocale(key, () => t('openCodeSwitch.screen.generalOnly')));
      return;
    }
    const messageId = getCallbackMessageId(ctx);
    await answerCallbackQuerySafely(ctx);
    if (messageId !== null) actions[data]?.({ chatId: getTelegramChatId(key), messageId });
  }

  async function handleCommand(key: SessionKey): Promise<void> {
    if (!checkIsGeneral(key)) {
      await replyToThread(key, withThreadLocale(key, () => t('openCodeSwitch.screen.generalOnly')));
      return;
    }
    const wasUnderWay = getOpenCodeSwitch().checkIsUnderWay();
    const screen = await buildScreen(key);
    const messageId = await replyToThread(key, screen.text, buildButtonKeyboard(screen.rows));
    if (messageId === null) return;
    const message = { chatId: getTelegramChatId(key), messageId };
    noteAgreement(message, screen);
    // What it says may be over by the time it is sent.
    if (wasUnderWay || getOpenCodeSwitch().checkIsUnderWay()) {
      await show(message);
    } else if (getOpenCodeSwitch().getStatus().runs !== 1) {
      // A sign-in is shown here from now on.
      follow(message);
      isEndShown = true;
    }
  }

  return {
    registerOpenCodeSwitchCommands: () => {
      command('opencode2', (_ctx, key) => handleCommand(key));
    },
    registerOpenCodeSwitchCallbacks: () => {
      for (const data of Object.values(openCodeSwitchCallbacks)) bot.action(data, (ctx) => handleTap(ctx, data));
    },
    /** The `redraw` port of the switch: the message it is shown in, also one of before the restart. */
    redraw: (message: OpenCodeSwitchMessage): Promise<void> => draw(message),
  };
}
