/**
 * @description The sign-in of an OpenCode account that runs Claude Code (the provider `claude-agent` of OpenCode 2): instead of ways to
 * sign in, the person picks which of the bot's Claude accounts pays for it. Every «sign in» of such an account ends here (`/connect`,
 * `/login`, `/accounts` ➕ and 🔑, the limits screens), through `showConnectMethodPicker` of `modelProviders.ts`.
 *
 *  - A new account: name → this question → «is ready»; ⬅️ and `/esc` drop the account again.
 *  - An account whose Claude account is signed out: that one can be signed in again from here, or another one picked.
 *  - Nothing to pick from, or no Claude Code on the machine: one line that says what to do.
 */

import { Markup } from 'telegraf';
import { appendLimitsListNote, formatOpenCodeAccountTitle, type OpenCodeAccountTitle } from '../../../agentLogin/agentLogin';
import { getOpenCodeProfileAdapter } from '../../../adapters/createAdapter';
import { t } from '../../../i18n';
import { claudeAgentProviderId } from '../../../opencodePlugin/claudeAgentProvider';
import { keyToString, type SessionKey } from '../../../sessionKey';
import type { ClaudeAccountConnectResult } from '../../../types';
import { buildAccountSignInCallback } from '../../../utils/claudeAccountPickerPlan';
import { listClaudeAgentChoices, readLinkedClaudeAccount, removeLinkedClaudeAccount, writeLinkedClaudeAccount } from '../../../utils/claudeAgentAccounts';
import { getClaudeProfileLabel, shortenClaudeProfileLabel } from '../../../utils/claudeProfileLabels';
import type { ClaudeProfileUsageView } from '../../../utils/claudeUsage';
import { rereadOpenCodeProfile, type OpenCodeProfile } from '../../../utils/openCodeProfiles';
import type { BotCore } from './botCore';
import { buildMessageSnapshotKey, getCallbackMessageId, rememberBoundedSnapshot } from './callbackMessage';
import { answerCallbackQuerySafely } from './callbackToast';
import { connectMethodSnapshotLimit, type ConnectMethodSnapshot } from './modelProviders';

export interface ClaudeAgentPickerPorts extends Pick<BotCore, 'bot' | 'replyToThread' | 'editThreadMessage' | 'deleteThreadMessage' | 'authoriseContext'> {
  /** The sign-in menus of every account, this one's too: they hold a new account and `/esc` ends them (`modelProviders.ts`). */
  connectMethodLists: Map<string, ConnectMethodSnapshot>;
  /** The bot's Claude accounts; `isAskedAnew`: every one is asked first whether it is signed in. */
  readClaudeAccounts: (options: { isAskedAnew: boolean }) => Promise<readonly ClaudeProfileUsageView[]>;
  checkIsClaudeInstalled: () => boolean;
  /** ➕'s name step: such an account always has a name of its own. */
  askOpenCodeAccountName: (key: SessionKey, provider: string, providerName: string) => Promise<void>;
  getOpenCodeAccountTitle: (providerId: string, profile: OpenCodeProfile | undefined) => Promise<OpenCodeAccountTitle>;
  checkIsNewOpenCodeLogin: (profileId: string) => boolean;
  /** Remove the accounts a ➕ created whose first sign-in is over without one. */
  releaseAbandonedOpenCodeLogins: () => Promise<void>;
  onOpenCodeAccountSignedIn: (signedIn: { provider: string; account?: string }) => Promise<void>;
  checkIsOpenCodeAccountMissingFromLimitsList: (providerId: string, accountId: string | undefined) => boolean;
}

const pickCallbackRe = /^connca_(\d+)$/;
const backCallback = 'connca_back';

/** `«work» (Max)`; the name alone while the plan is not known. */
function formatClaudeAccount(name: string, plan: string | null | undefined): string {
  return `«${getClaudeProfileLabel(name)}»${plan ? ` (${formatPlan(plan)})` : ''}`;
}

function formatPlan(plan: string): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** @description Build the pick of the Claude account behind an OpenCode account, over its ports. */
export function createClaudeAgentPicker(ports: ClaudeAgentPickerPorts) {
  const { bot, replyToThread, editThreadMessage, deleteThreadMessage, authoriseContext, connectMethodLists, readClaudeAccounts, checkIsClaudeInstalled, askOpenCodeAccountName } = ports;
  const { getOpenCodeAccountTitle, checkIsNewOpenCodeLogin, releaseAbandonedOpenCodeLogins, onOpenCodeAccountSignedIn, checkIsOpenCodeAccountMissingFromLimitsList } = ports;

  /** A line that ends the sign-in; an account a ➕ just created goes with it, which the line says. */
  async function replyEnding(key: SessionKey, profile: OpenCodeProfile, line: string): Promise<void> {
    await replyToThread(key, checkIsNewOpenCodeLogin(profile.id) ? `${line}\n${t('connect.newAccountNotKept')}` : line);
  }

  /** The row that signs the account's Claude account in again, while that one is signed out. */
  function buildSignInAgainRow(profile: OpenCodeProfile, accounts: readonly ClaudeProfileUsageView[]) {
    const linked = accounts.find(({ name }) => name === readLinkedClaudeAccount(profile.dataHome));
    if (linked === undefined || linked.loggedIn !== false || linked.billing === 'api') return [];
    const label = shortenClaudeProfileLabel(getClaudeProfileLabel(linked.name));
    return [[Markup.button.callback(t('connect.claudeAccount_signInAgain', { name: label }), buildAccountSignInCallback(linked.name))]];
  }

  /**
   * @description Ask which Claude account the OpenCode account `profile` runs on. With none given, or one of another provider, the name
   * of a new account is asked first: no other login can hold it.
   */
  async function showClaudeAccountPicker(key: SessionKey, profile: OpenCodeProfile | undefined): Promise<void> {
    if (!checkIsClaudeInstalled()) {
      const line = t('connect.claudeAccount_notInstalled');
      if (profile === undefined) await replyToThread(key, line);
      else await replyEnding(key, profile, line);
      return;
    }
    if (profile === undefined || profile.provider !== claudeAgentProviderId) {
      const { providerName } = await getOpenCodeAccountTitle(claudeAgentProviderId, undefined);
      await askOpenCodeAccountName(key, claudeAgentProviderId, providerName);
      return;
    }
    const accounts = await readClaudeAccounts({ isAskedAnew: true });
    const choices = listClaudeAgentChoices(accounts);
    const signInAgain = buildSignInAgainRow(profile, accounts);
    if (choices.length === 0) {
      const line = t('connect.claudeAccount_none');
      if (signInAgain.length === 0) await replyEnding(key, profile, line);
      else await replyToThread(key, line, Markup.inlineKeyboard(signInAgain));
      return;
    }
    const rows = choices.map((choice, index) => {
      const parts = [shortenClaudeProfileLabel(getClaudeProfileLabel(choice.name)), choice.email, choice.subscriptionType && formatPlan(choice.subscriptionType)];
      return [Markup.button.callback(parts.filter(Boolean).join(' · '), `connca_${index}`)];
    });
    const messageId = await replyToThread(
      key,
      t('connect.claudeAccount_ask', { name: profile.label }),
      Markup.inlineKeyboard([...rows, ...signInAgain, [Markup.button.callback(t('account.backButton'), backCallback)]]),
    );
    if (messageId === null) return;
    const menu: ConnectMethodSnapshot = { providerId: claudeAgentProviderId, methods: [], profile, claudeAccounts: choices.map(({ name }) => name), shownAtMs: Date.now(), topic: keyToString(key), messageId };
    rememberBoundedSnapshot(connectMethodLists, buildMessageSnapshotKey(key, messageId), menu, connectMethodSnapshotLimit);
  }

  /** Put the account on `claudeAccount`; what it ran on before stays when that fails. `null`: the account is gone. */
  async function connectClaudeAccount(asked: OpenCodeProfile, claudeAccount: string): Promise<ClaudeAccountConnectResult | null> {
    const profile = rereadOpenCodeProfile(asked);
    if (profile === undefined) return null;
    const former = readLinkedClaudeAccount(profile.dataHome);
    writeLinkedClaudeAccount(profile.dataHome, claudeAccount);
    const result = (await getOpenCodeProfileAdapter(profile).connectClaudeAccount?.()) ?? { kind: 'failed', reason: null };
    if (rereadOpenCodeProfile(asked) === undefined) return null;
    if (result.kind === 'failed') {
      if (former === null) removeLinkedClaudeAccount(profile.dataHome);
      else writeLinkedClaudeAccount(profile.dataHome, former);
    }
    return result;
  }

  async function handleClaudeAccountPick(key: SessionKey, menu: ConnectMethodSnapshot, profile: OpenCodeProfile, claudeAccount: string, messageId: number): Promise<void> {
    const accounts = await readClaudeAccounts({ isAskedAnew: false });
    const choice = listClaudeAgentChoices(accounts).find(({ name }) => name === claudeAccount);
    if (choice === undefined) {
      // Signed out, removed or put on an API key since the question was asked: asked again with what is left.
      await deleteThreadMessage(key, messageId);
      await showClaudeAccountPicker(key, profile);
      return;
    }
    const claudeAccountTitle = formatClaudeAccount(choice.name, choice.subscriptionType);
    await editThreadMessage(key, messageId, t('connect.claudeAccount_connecting', { name: profile.label, claudeAccount: claudeAccountTitle }));
    const result = await connectClaudeAccount(profile, claudeAccount);
    // `/esc` ended this sign-in of a new account and said so.
    const isEnded = menu.shownAtMs === undefined;
    delete menu.shownAtMs;
    await deleteThreadMessage(key, messageId);
    if (result === null) {
      if (!isEnded) await replyToThread(key, t('connect.accountGone', { name: profile.label }));
      return;
    }
    if (result.kind === 'failed') {
      const account = formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(claudeAgentProviderId, profile));
      await replyEnding(key, profile, t('connect.failed', { account, reason: result.reason ?? t('connect.claudeAccount_noAnswer') }));
      await releaseAbandonedOpenCodeLogins();
      return;
    }
    console.log(`[connect] the OpenCode account ${profile.id} runs on the Claude account ${claudeAccount}`);
    await onOpenCodeAccountSignedIn({ provider: claudeAgentProviderId, account: profile.id });
    const confirmation = t('connect.claudeAccount_ready', { name: profile.label, claudeAccount: claudeAccountTitle });
    await replyToThread(key, appendLimitsListNote(confirmation, profile.label, checkIsOpenCodeAccountMissingFromLimitsList(claudeAgentProviderId, profile.id)));
  }

  function registerClaudeAgentCallbacks(): void {
    bot.action([pickCallbackRe, backCallback], async (ctx) => {
      const key = await authoriseContext(ctx);
      if (!key) { await answerCallbackQuerySafely(ctx, t('cb.access_denied')); return; }
      const messageId = getCallbackMessageId(ctx);
      const snapshotKey = messageId === null ? null : buildMessageSnapshotKey(key, messageId);
      const menu = snapshotKey === null ? undefined : connectMethodLists.get(snapshotKey);
      const claudeAccounts = menu?.claudeAccounts;
      if (messageId === null || snapshotKey === null || menu?.profile === undefined || claudeAccounts === undefined) {
        await answerCallbackQuerySafely(ctx, t('cb.connect_method_expired'));
        return;
      }
      const { profile } = menu;
      const picked = claudeAccounts[Number(ctx.match[1])];
      await answerCallbackQuerySafely(ctx);
      // One answer per question. A pick keeps the menu itself: it holds a new account until the connecting is over.
      delete menu.claudeAccounts;
      if (picked !== undefined) {
        await handleClaudeAccountPick(key, menu, profile, picked, messageId);
        return;
      }
      connectMethodLists.delete(snapshotKey);
      await deleteThreadMessage(key, messageId);
      if (!checkIsNewOpenCodeLogin(profile.id)) return;
      const account = formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(claudeAgentProviderId, profile));
      await replyToThread(key, t('connect.newAccountCancelled', { account }));
      await releaseAbandonedOpenCodeLogins();
    });
  }

  return { showClaudeAccountPicker, registerClaudeAgentCallbacks };
}
