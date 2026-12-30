/**
 * @description The sign-in of an OpenCode account that runs Claude Code (the provider `claude-agent` of OpenCode 2): instead of ways to
 * sign in, the person picks which of the bot's Claude accounts pays for it. Every «sign in» of such an account ends here (`/connect`,
 * `/login`, `/accounts` ➕ and 🔑, the limits screens), through `showConnectMethodPicker` of `modelProviders.ts`.
 *
 *  - A new account: name → this question → «is ready»; ⬅️ and `/esc` drop the account again.
 *  - Another Claude account for one that works: «is ready» once its messages are paid by that one. While work runs on it the topic is
 *    told that the change waits, and later how it ended, also when the picked Claude account is removed meanwhile.
 *  - The change fails: the account stays as it was, and the line says so and why; a picked Claude account that is signed out can be signed in.
 *  - An account whose Claude account is signed out: that one can be signed in again from here, or another one picked.
 *  - Nothing to pick from, or no Claude Code on the machine: one line that says what to do.
 */

import { Markup } from 'telegraf';
import { appendLimitsListNote, formatOpenCodeAccountTitle, type OpenCodeAccountTitle } from '../../../agentLogin/agentLogin';
import { getOpenCodeProfileAdapter } from '../../../adapters/createAdapter';
import { t } from '../../../i18n';
import { claudeAgentProviderId } from '../../../opencodePlugin/claudeAgentProvider';
import { keyToString, type SessionKey } from '../../../sessionKey';
import type { ClaudeAccountChange, ClaudeAccountConnectResult } from '../../../types';
import { buildAccountSignInCallback } from '../../../utils/claudeAccountPickerPlan';
import { listClaudeAgentChoices, readLinkedClaudeAccount, readWaitingClaudeAccount } from '../../../utils/claudeAgentAccounts';
import { getClaudeProfileLabel, shortenClaudeProfileLabel } from '../../../utils/claudeProfileLabels';
import { cutButtonLabel } from '../../../utils/cutButtonLabel';
import type { ClaudeProfileUsageView } from '../../../utils/claudeUsage';
import { getOpenCodeProfile, rereadOpenCodeProfile, type OpenCodeProfile } from '../../../utils/openCodeProfiles';
import type { BotCore } from './botCore';
import { buildMessageSnapshotKey, getCallbackMessageId, rememberBoundedSnapshot } from './callbackMessage';
import { answerCallbackQuerySafely } from './callbackToast';
import { connectMethodSnapshotLimit, type ConnectMethodSnapshot } from './modelProviders';

export interface ClaudeAgentPickerPorts extends Pick<BotCore, 'bot' | 'replyToThread' | 'editThreadMessage' | 'deleteThreadMessage' | 'authoriseContext'> {
  getDataDir: () => string;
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
/** What a full-width button shows on a phone 390 px wide, with some room to spare; Telegram cuts the rest off at the end, where the plan is. */
const buttonMaxLength = 40;
/** A shorter piece of an email tells nobody whose it is. */
const emailMinLength = 10;
const partSeparator = ' · ';

/** `«work» (Max)`; the name alone while the plan is not known. */
function formatClaudeAccount(name: string, plan: string | null | undefined): string {
  return `«${getClaudeProfileLabel(name)}»${plan ? ` (${formatPlan(plan)})` : ''}`;
}

function formatPlan(plan: string): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** `work · work@example.com · Max`: a long email gives way to the plan. */
function formatClaudeAccountButton({ name, email, subscriptionType }: ClaudeProfileUsageView): string {
  const label = shortenClaudeProfileLabel(getClaudeProfileLabel(name));
  const others = subscriptionType ? [label, formatPlan(subscriptionType)] : [label];
  if (!email) return others.join(partSeparator);
  const emailLength = buttonMaxLength - others.join(partSeparator).length - partSeparator.length;
  if (email.length > emailLength && emailLength < emailMinLength) return others.join(partSeparator);
  return [label, cutButtonLabel(email, emailLength), ...others.slice(1)].join(partSeparator);
}

/** @description Build the pick of the Claude account behind an OpenCode account, over its ports. */
export function createClaudeAgentPicker(ports: ClaudeAgentPickerPorts) {
  const { getDataDir, bot, replyToThread, editThreadMessage, deleteThreadMessage, authoriseContext, connectMethodLists, readClaudeAccounts, checkIsClaudeInstalled, askOpenCodeAccountName } = ports;
  const { getOpenCodeAccountTitle, checkIsNewOpenCodeLogin, releaseAbandonedOpenCodeLogins, onOpenCodeAccountSignedIn, checkIsOpenCodeAccountMissingFromLimitsList } = ports;

  /**
   * The line of a change that failed, and that the account still has the Claude account it works on, when it has another one: not while an
   * earlier pick waits, for it moves to that one once the work ends.
   */
  function addWhereItStays(line: string, profile: OpenCodeProfile, picked: string): string {
    const former = readLinkedClaudeAccount(profile.dataHome);
    const isStaying = former !== null && former !== picked && readWaitingClaudeAccount(profile.dataHome) === null;
    return isStaying ? `${line}\n${t('connect.claudeAccount_staysOnFormer')}` : line;
  }

  /** A line that ends the sign-in; an account a ➕ just created goes with it, which the line says. */
  async function replyEnding(key: SessionKey, profile: OpenCodeProfile, line: string, keyboard?: ReturnType<typeof Markup.inlineKeyboard>): Promise<void> {
    await replyToThread(key, checkIsNewOpenCodeLogin(profile.id) ? `${line}\n${t('connect.newAccountNotKept')}` : line, keyboard);
  }

  /** The button that signs the Claude account `name` in again. */
  function buildSignInAgainButton(name: string) {
    return Markup.button.callback(t('connect.claudeAccount_signInAgain', { name: shortenClaudeProfileLabel(getClaudeProfileLabel(name)) }), buildAccountSignInCallback(name));
  }

  /** The row that signs the account's Claude account in again, while that one is signed out. */
  function buildSignInAgainRow(profile: OpenCodeProfile, accounts: readonly ClaudeProfileUsageView[]) {
    const linked = accounts.find(({ name }) => name === readLinkedClaudeAccount(profile.dataHome));
    if (linked === undefined || linked.loggedIn !== false || linked.billing === 'api') return [];
    return [[buildSignInAgainButton(linked.name)]];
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
    const rows = choices.map((choice, index) => [Markup.button.callback(formatClaudeAccountButton(choice), `connca_${index}`)]);
    const messageId = await replyToThread(
      key,
      t('connect.claudeAccount_ask', { name: profile.label }),
      Markup.inlineKeyboard([...rows, ...signInAgain, [Markup.button.callback(t('account.backButton'), backCallback)]]),
    );
    if (messageId === null) return;
    const menu: ConnectMethodSnapshot = { providerId: claudeAgentProviderId, methods: [], profile, claudeAccounts: choices.map(({ name }) => name), shownAtMs: Date.now(), topic: keyToString(key), messageId };
    rememberBoundedSnapshot(connectMethodLists, buildMessageSnapshotKey(key, messageId), menu, connectMethodSnapshotLimit);
  }

  /** Put the account on `claudeAccount`. `null`: the account is gone. */
  async function connectClaudeAccount(key: SessionKey, asked: OpenCodeProfile, claudeAccount: string): Promise<ClaudeAccountConnectResult | null> {
    const profile = rereadOpenCodeProfile(asked);
    if (profile === undefined) return null;
    const result = (await getOpenCodeProfileAdapter(profile).connectClaudeAccount?.(key, claudeAccount)) ?? { kind: 'failed', reason: null };
    return rereadOpenCodeProfile(asked) === undefined ? null : result;
  }

  /** Say how the change to `claudeAccount` ended, or that it waits. `title`: how the lines name that Claude account. */
  async function tellResult(key: SessionKey, profile: OpenCodeProfile, claudeAccount: string, title: string, result: ClaudeAccountConnectResult): Promise<void> {
    if (result.kind === 'waiting') {
      await replyToThread(key, t('connect.claudeAccount_waiting', { name: profile.label, claudeAccount: title }));
      return;
    }
    if (result.kind === 'failed') {
      if (result.isRemoved === true) {
        const line = t('connect.claudeAccount_targetRemoved', { name: profile.label, claudeAccount: title });
        await replyEnding(key, profile, addWhereItStays(line, profile, claudeAccount));
      } else if (result.isSignedOut === true) {
        const line = t('connect.claudeAccount_signedOut', { name: profile.label, claudeAccount: title });
        await replyEnding(key, profile, addWhereItStays(line, profile, claudeAccount), Markup.inlineKeyboard([[buildSignInAgainButton(claudeAccount)]]));
      } else {
        const account = formatOpenCodeAccountTitle(await getOpenCodeAccountTitle(claudeAgentProviderId, profile));
        await replyEnding(key, profile, addWhereItStays(t('connect.failed', { account, reason: result.reason ?? t('connect.claudeAccount_noAnswer') }), profile, claudeAccount));
      }
      await releaseAbandonedOpenCodeLogins();
      return;
    }
    console.log(`[connect] the OpenCode account ${profile.id} runs on the Claude account ${claudeAccount}`);
    const confirmation = t('connect.claudeAccount_ready', { name: profile.label, claudeAccount: title });
    await replyToThread(key, appendLimitsListNote(confirmation, profile.label, checkIsOpenCodeAccountMissingFromLimitsList(claudeAgentProviderId, profile.id)));
    // After the confirmation: what goes on by itself is said under it.
    await onOpenCodeAccountSignedIn({ provider: claudeAgentProviderId, account: profile.id });
  }

  /** @description A change that waited for the work on the account to end is over, however long ago it was picked. */
  async function tellClaudeAccountChange(key: SessionKey, { openCodeAccount, claudeAccount, result }: ClaudeAccountChange): Promise<void> {
    const profile = getOpenCodeProfile(getDataDir(), openCodeAccount);
    if (profile === undefined) return;
    if (result.kind === 'failed' && result.isRemoved === true) {
      // Its name goes with its record, in a moment.
      await tellResult(key, profile, claudeAccount, formatClaudeAccount(claudeAccount, null), result);
      return;
    }
    const accounts = await readClaudeAccounts({ isAskedAnew: false });
    await tellResult(key, profile, claudeAccount, formatClaudeAccount(claudeAccount, accounts.find(({ name }) => name === claudeAccount)?.subscriptionType), result);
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
    const result = await connectClaudeAccount(key, profile, claudeAccount);
    // `/esc` ended this sign-in of a new account and said so.
    const isEnded = menu.shownAtMs === undefined;
    delete menu.shownAtMs;
    await deleteThreadMessage(key, messageId);
    if (result === null) {
      if (!isEnded) await replyToThread(key, t('connect.accountGone', { name: profile.label }));
      return;
    }
    await tellResult(key, profile, claudeAccount, claudeAccountTitle, result);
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

  return { showClaudeAccountPicker, tellClaudeAccountChange, registerClaudeAgentCallbacks };
}
