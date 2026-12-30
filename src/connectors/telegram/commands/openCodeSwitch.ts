/**
 * `/opencode2`: moving the instance from OpenCode 1 to OpenCode 2 (`src/opencodeSwitch/README.md`). In General, for admins:
 *  - before the move: what it means, and the button that begins it;
 *  - during it: how far it is, in that same message, also after the restart;
 *  - after it: since when, which accounts to sign in, what is not ready and «Try again».
 *
 * Whatever is tapped, on a message however old, there is one move or none: a button that does not fit what is now only draws its
 * message anew. What it says: `utils/openCodeSwitchScreenPlan.ts`.
 */
import type { Context } from 'telegraf';
import { t } from '../../../i18n';
import { pinnedOpenCodeV2Version } from '../../../openCodeV2/pin';
import type { OpenCodeSwitch } from '../../../opencodeSwitch/openCodeSwitch';
import type { OpenCodeSwitchMessage } from '../../../opencodeSwitch/switchFile';
import type { SessionKey } from '../../../sessionKey';
import type { OpenCodeSwitchAccounts } from '../../../utils/openCodeSwitchAccounts';
import {
  buildOpenCodeSwitchScreen,
  getOpenCodeSwitchMovedText,
  openCodeSwitchCallbacks,
  type OpenCodeSwitchScreen,
  type OpenCodeSwitchScreenInput,
} from '../../../utils/openCodeSwitchScreenPlan';
import { getTelegramChatId } from '../sessionKeyCodec';
import type { BotCore } from './botCore';
import { buildButtonKeyboard, getCallbackMessageId } from './callbackMessage';
import { answerCallbackQuerySafely } from './callbackToast';

export interface OpenCodeSwitchScreenPorts
  extends Pick<BotCore, 'bot' | 'command' | 'replyToThread' | 'editThreadMessage' | 'authoriseContext' | 'withThreadLocale' | 'checkIsGeneral'>,
  Pick<OpenCodeSwitchScreenInput, 'getTopicName' | 'getAccountName' | 'formatTime'> {
  /** The switch itself is built with this screen as one of its ports. */
  getOpenCodeSwitch: () => Pick<OpenCodeSwitch, 'getStatus' | 'listProblems' | 'start' | 'cancel' | 'retry' | 'showIn' | 'checkIsUnderWay'>;
  /** The General topic of a chat. */
  getGeneralKey: (chatId: number) => SessionKey;
  /** What there is to say of the accounts now, on whichever OpenCode the bot runs. */
  readAccounts: () => Promise<OpenCodeSwitchAccounts>;
}

type ScreenFacts = Pick<OpenCodeSwitchScreenInput, 'offer' | 'notSignedIn' | 'getKeyTitle'>;

const noFacts: ScreenFacts = {
  offer: { problems: [], signInAgain: [] },
  notSignedIn: [],
  getKeyTitle: ({ account, provider }) => ({ name: account ?? provider, providerName: provider }),
};

function checkIsSameMessage(left: OpenCodeSwitchMessage, right: OpenCodeSwitchMessage): boolean {
  return left.chatId === right.chatId && left.messageId === right.messageId;
}

export function createOpenCodeSwitchScreen(ports: OpenCodeSwitchScreenPorts) {
  const { bot, command, replyToThread, editThreadMessage, authoriseContext, withThreadLocale, checkIsGeneral, getOpenCodeSwitch, getGeneralKey } = ports;
  /** The one message that follows what goes on. */
  let live: OpenCodeSwitchMessage | null = null;
  /** One edit after another: the last one drawn is the one that shows what is now. */
  let drawing: Promise<void> = Promise.resolve();

  async function readFacts(): Promise<ScreenFacts> {
    const { runs, job } = getOpenCodeSwitch().getStatus();
    if (job !== null || runs === null) return noFacts;
    const [problems, { signInAgain, notSignedIn, getKeyTitle }] = await Promise.all([runs === 1 ? getOpenCodeSwitch().listProblems() : [], ports.readAccounts()]);
    return { offer: { problems, signInAgain }, notSignedIn, getKeyTitle };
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

  function checkIsShownElsewhere(message: OpenCodeSwitchMessage): boolean {
    return live !== null && !checkIsSameMessage(live, message) && getOpenCodeSwitch().checkIsUnderWay();
  }

  function draw(message: OpenCodeSwitchMessage, { isFailureDismissed = false } = {}): Promise<void> {
    const drawn = drawing.then(async () => {
      const key = getGeneralKey(message.chatId);
      const screen = checkIsShownElsewhere(message)
        ? { text: withThreadLocale(key, getOpenCodeSwitchMovedText), rows: [] }
        : await buildScreen(key, isFailureDismissed);
      await editThreadMessage(key, message.messageId, screen.text, buildButtonKeyboard(screen.rows));
    });
    drawing = drawn.catch(() => undefined);
    return drawn;
  }

  /** From now on `message` follows what goes on. */
  function follow(message: OpenCodeSwitchMessage): void {
    live = message;
    getOpenCodeSwitch().showIn(message);
  }

  /** Draw a message somebody has just asked for; what goes on is followed there, and no longer in the one before. */
  async function show(message: OpenCodeSwitchMessage): Promise<void> {
    const former = live;
    if (getOpenCodeSwitch().checkIsUnderWay()) follow(message);
    await draw(message);
    if (former !== null && checkIsShownElsewhere(former)) await draw(former);
  }

  function run(what: string, work: Promise<unknown>): void {
    work.catch((error) => console.error(`[OpenCode switch] ${what} failed:`, error));
  }

  function begin(message: OpenCodeSwitchMessage, isWithoutSummaries: boolean): void {
    const begun = getOpenCodeSwitch().start({ message, isWithoutSummaries });
    if (begun === null) {
      run('drawing the screen', show(message));
      return;
    }
    live = message;
    run('the switch', begun);
  }

  async function retry(message: OpenCodeSwitchMessage): Promise<void> {
    follow(message);
    const isTried = await getOpenCodeSwitch().retry();
    if (!isTried) await show(message);
  }

  /** What a tap does. None is waited for: the switch may take hours, and Telegram's updates come one after another. */
  const actions: Record<string, (message: OpenCodeSwitchMessage) => void> = {
    [openCodeSwitchCallbacks.start]: (message) => begin(message, false),
    // Only for one who has just read that conversations cannot be read.
    [openCodeSwitchCallbacks.startAnyway]: (message) => begin(message, getOpenCodeSwitch().getStatus().lastFailure?.kind === 'formerServerDown'),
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
    // What it says may be over by the time it is sent.
    if (messageId !== null && (wasUnderWay || getOpenCodeSwitch().checkIsUnderWay())) await show({ chatId: getTelegramChatId(key), messageId });
  }

  return {
    registerOpenCodeSwitchCommands: () => {
      command('opencode2', (_ctx, key) => handleCommand(key));
    },
    registerOpenCodeSwitchCallbacks: () => {
      for (const data of Object.values(openCodeSwitchCallbacks)) bot.action(data, (ctx) => handleTap(ctx, data));
    },
    /** The `redraw` port of the switch: the message it is shown in, also one of before the restart. */
    redraw: (message: OpenCodeSwitchMessage): Promise<void> => {
      live = message;
      return draw(message);
    },
  };
}
