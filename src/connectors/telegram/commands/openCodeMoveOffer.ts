/**
 * The message of a picked OpenCode account that waits for work the agent left running, with no turn under way (a command, a sub-agent;
 * a dev server never ends): «Switches to «Work» when this ends: «npm run dev».» with a «Switch now» button, which stops that work and
 * moves the conversation at once. The button goes with the move it is of (`utils/openCodePendingMoves.ts`, which decides when the
 * message is posted and what the tap does); one from before a restart, or left by a failed edit, only says it is out of date.
 * See README.md in this folder.
 */
import { Markup } from 'telegraf';
import type { SessionKey } from '../../../sessionKey';
import { t } from '../../../i18n';
import { formatOpenCodeMoveWait } from '../../../utils/openCodeMoveWait';
import type { OpenCodeSwitchNowResult } from '../../../utils/openCodePendingMoves';
import type { BotCore } from './botCore';
import { getCallbackMessageId, rememberBoundedSnapshot } from './callbackMessage';
import { answerCallbackQuerySafely } from './callbackToast';

/** `ocmv_<token of the waiting move>`. */
const switchNowCallbackPrefix = 'ocmv_';
const switchNowCallbackRe = /^ocmv_(\d+)$/;
/** Taps remembered (the newest), so that a second one already on its way does not claim that nothing was switched. */
const rememberedTapLimit = 20;

export interface OpenCodeMoveOfferPorts
  extends Pick<BotCore, 'bot' | 'replyToThread' | 'editThreadMessage' | 'editThreadKeyboard' | 'authoriseContext' | 'withThreadLocale'> {
  /** Make the move of `token` without waiting for the work left running. */
  switchNow: (key: SessionKey, token: number) => OpenCodeSwitchNowResult;
  /** The account the topic's waiting move goes to, as the topic knows it; `null` when none waits. */
  getWaitingName: (key: SessionKey) => string | null;
}

/** What the topic is told: the account `name`, the `work` waited for, and the waiting move the button is of. */
export interface OpenCodeMoveOffer {
  name: string;
  work: string;
  token: number;
}

export function createOpenCodeMoveOffer(ports: OpenCodeMoveOfferPorts) {
  const { bot, replyToThread, editThreadMessage, editThreadKeyboard, authoriseContext, withThreadLocale, switchNow, getWaitingName } = ports;
  const tapped = new Map<string, true>();

  /** The message's id; `null` when it was not sent. */
  function postOffer(key: SessionKey, { name, work, token }: OpenCodeMoveOffer): Promise<number | null> {
    const button = t('accounts.openCodeMoveNowButton');
    const text = `${formatOpenCodeMoveWait(name, work)}\n${t('accounts.openCodeMoveNowHint', { button })}`;
    return replyToThread(key, text, Markup.inlineKeyboard([[Markup.button.callback(button, `${switchNowCallbackPrefix}${token}`)]]));
  }

  async function withdrawOffer(key: SessionKey, messageId: number): Promise<void> {
    await editThreadKeyboard(key, messageId, null, 'accounts');
  }

  function registerOpenCodeMoveOfferCallbacks(): void {
    bot.action(switchNowCallbackRe, async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
      await withThreadLocale(key, async () => {
        const messageId = getCallbackMessageId(ctx);
        const [data, token] = ctx.match;
        if (tapped.has(data)) { await answerCallbackQuerySafely(ctx); return; }
        const result = switchNow(key, Number(token));
        if (result === 'stale') {
          await answerCallbackQuerySafely(ctx, t('backendSwitch.stale'));
          if (messageId !== null) await withdrawOffer(key, messageId);
          return;
        }
        rememberBoundedSnapshot(tapped, data, true, rememberedTapLimit);
        await answerCallbackQuerySafely(ctx);
        if (messageId === null) return;
        const name = result === 'waitsForTurn' ? getWaitingName(key) : null;
        if (name === null) await withdrawOffer(key, messageId);
        else await editThreadMessage(key, messageId, formatOpenCodeMoveWait(name, null));
      });
    });
  }

  return { postOffer, withdrawOffer, registerOpenCodeMoveOfferCallbacks };
}
