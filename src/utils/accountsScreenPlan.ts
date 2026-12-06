/**
 * @description Pure plan of the `/accounts` screen (`connectors/telegram/commands/claudeAccounts.ts`): what it says and which
 * buttons it carries, on every page of its one message —
 *
 *   - the MAIN screen: the header (where the topic runs; in General the Claude account for all topics), the «Claude Code» and
 *     «OpenCode» sections — every account one block (its line, the usage lines under it), blocks one blank line apart — and three
 *     hint lines; one full-width button per account (Claude first, then OpenCode in OpenCode's provider order), `⚙️ Manage` and
 *     `➕ Add`, and the «use the account for all topics» row while a topic has its own Claude pick;
 *   - ⚙️ MANAGE: «Which account?» and one button per account, then the ACCOUNT screen: 🔑 sign in again · ✏️ rename · 🗑 remove
 *     (a store login of OpenCode: 🔌 disconnect) · ⬅️ back;
 *   - the REMOVAL question of a named OpenCode login (how many topics run on it and where they go) and of a store login;
 *   - ➕ ADD: the service menu (Claude's two kinds, OpenCode's featured providers in OpenCode's order, `More providers…`, `✍️ Type
 *     a provider id`) and the provider pages (10 per page, by name).
 *
 * A Claude account's button BAKES its id (`claudeAccountPickerPlan.ts`). An OpenCode account and a provider of the add menu are
 * INDEXES into the list the message was drawn with (`openCodeAccounts`, `providers`), which the caller keeps per message: an
 * older keyboard resolves against its own list, never a newer one. Every `callback_data` stays under Telegram's 64 bytes.
 */

import { t } from '../i18n';
import { shortenClaudeProfileLabel } from './claudeProfileLabels';
import {
  accountBackCallback,
  accountAddApiCallback,
  accountAddCallback,
  accountAddProviderCallback,
  accountFollowDefaultCallback,
  buildAccountLoginCallback,
  buildAccountRemoveCallback,
  buildAccountRenameCallback,
  buildAccountUseCallback,
  type AccountPickerRow,
} from './claudeAccountPickerPlan';
import { chatGptProviderId } from './openCodeUsage';
import { modelPickerNoopCallback } from './modelPickerPlan';
import { checkIsFeaturedOpenCodeProvider, compareOpenCodeProviders, type OpenCodeProviderCatalog } from './openCodeProviderCatalog';
import { paginateList } from './paginateList';
import { openCodeStoreAccountId, type OpenCodeAccount } from './openCodeProfiles';

/** A button as the plan draws it; the screen turns it into the platform's own. */
export interface ScreenButton {
  text: string;
  data: string;
}

/** What a message of the screen shows. */
export interface ScreenView {
  text: string;
  rows: ScreenButton[][];
}

// ── callbacks ──

/** The main screen's two buttons under the accounts; ⚙️'s list returns to the main screen through `acct_back`. */
export const accountManageCallback = 'acct_mgl';
export const accountAddMenuCallback = 'acct_addmenu';
/** ⚙️ → a Claude account's own screen (its id baked, like every Claude button). */
export const accountManageClaudeCallbackRe = /^acct_mg_([a-z0-9][a-z0-9_-]{0,31})$/;
/**
 * An OpenCode account by its index in the message's list: a tap on its row (`oc`), its own screen (`ocmg`), sign in again (`ocsi`),
 * rename (`ocrn`), the removal question (`ocrm`) and its «yes» (`ocrmok`).
 */
export const accountOpenCodeTapCallbackRe = /^acct_oc_(\d{1,3})$/;
export const accountOpenCodeManageCallbackRe = /^acct_ocmg_(\d{1,3})$/;
export const accountOpenCodeSignInCallbackRe = /^acct_ocsi_(\d{1,3})$/;
export const accountOpenCodeRenameCallbackRe = /^acct_ocrn_(\d{1,3})$/;
export const accountOpenCodeRemoveCallbackRe = /^acct_ocrm_(\d{1,3})$/;
export const accountOpenCodeRemoveConfirmCallbackRe = /^acct_ocrmok_(\d{1,3})$/;
/** ➕: a provider by its index in the message's provider list, and a page of «More providers…». */
export const accountAddProviderPickCallbackRe = /^acct_addp_(\d{1,3})$/;
export const accountAddProviderPageCallbackRe = /^acct_addpg_(\d{1,3})$/;
/** The one-tap «Name it «<provider id>»» under the name prompt of a new OpenCode account. */
export const accountOpenCodeNameItCallback = 'acct_ocname';
/**
 * Buttons of the screen before the redo: an old message's tap is answered «out of date» and the screen drawn anew. The OpenAI-only
 * account buttons, the provider rows by index, the per-row 🔑 / 🗑 menus and ✏️'s choice.
 */
export const accountRetiredCallbackRe = /^acct_(?:addchatgpt|chatgpt_(?:use|login)_[a-z0-9_-]+|chatgpt_default|dc_\d{1,2}|dcok_\d{1,2}|dcre_\d{1,2}|ocuse_\d{1,2}|renmenu|login_menu|rm_menu)$/;

export function buildAccountManageClaudeCallback(name: string): string {
  return `acct_mg_${name}`;
}

export function buildAccountOpenCodeCallback(verb: 'oc' | 'ocmg' | 'ocsi' | 'ocrn' | 'ocrm' | 'ocrmok', index: number): string {
  return `acct_${verb}_${index}`;
}

export function buildAccountAddProviderPickCallback(index: number): string {
  return `acct_addp_${index}`;
}

export function buildAccountAddProviderPageCallback(page: number): string {
  return `acct_addpg_${page}`;
}

// ── the accounts ──

/** A Claude account as the screen shows it: its row and the usage lines under it. */
export interface ClaudeScreenAccount {
  row: AccountPickerRow;
  usageLines: readonly string[];
}

/** An OpenCode account as the screen shows it. */
export interface OpenCodeScreenAccount {
  account: OpenCodeAccount;
  /** Where the topic runs now (General: never). */
  isActive: boolean;
  /** How many bound topics run on it. */
  topicCount: number;
  usageLines: readonly string[];
}

/** Whether a Claude account's row is a sign-in (it cannot work, a sign-in mends it) rather than a switch. */
function checkIsClaudeRowSignedOut(row: AccountPickerRow): boolean {
  return row.loggedIn === false || (row.loggedIn === undefined && row.email === null && row.billing !== 'api');
}

/** What a signed-in Claude account is: `me@example.com, personal max`; billed to the API `ops@example.com, 💳 API · pay per use`. */
export function formatClaudeAccountDetail(row: AccountPickerRow): string {
  if (checkIsClaudeRowSignedOut(row)) return t('account.row.loggedOut');
  if (row.billing === 'api') return row.email === null ? t('account.kind.apiKey') : `${row.email}, ${t('account.kind.api')}`;
  return `${row.email ?? '?'}, ${t(`account.kind.${row.kind}`, { plan: row.subscriptionType ?? '?' })}`;
}

/**
 * @description How an OpenCode account is signed in, after its provider's name: a ChatGPT subscription's plan and email
 * (`ChatGPT plus, second@example.com`), `subscription`, `API key`, `key from OPENROUTER_API_KEY`, `set in opencode.json`, `no sign-in
 * needed`; a named login without its sign-in `🔑 not signed in`; nothing for a kind there is no word for.
 */
export function formatOpenCodeAccountSignIn(account: OpenCodeAccount): string {
  if (!account.isSignedIn) return t('accounts.oc.notSignedIn');
  if (account.authKind === 'subscription') {
    if (account.provider !== chatGptProviderId) return t('accounts.oc.subscription');
    const parts = [account.plan === undefined ? t('accounts.providerSubscription') : t('connect.chatGptPlan', { plan: account.plan }), account.email];
    return parts.filter((part): part is string => part !== undefined).join(', ');
  }
  if (account.authKind === 'apiKey') return t('accounts.providerApiKey');
  if (account.source === 'env') return account.envVar === undefined ? t('accounts.oc.envKeyUnknown') : t('accounts.oc.envKey', { variable: account.envVar });
  if (account.source === 'config') return t('accounts.oc.config');
  if (account.source === 'none') return t('accounts.oc.noSignIn');
  return '';
}

/** `OpenAI · ChatGPT plus, second@example.com` — the provider's name and how the account is signed in. */
export function formatOpenCodeAccountDetail(account: OpenCodeAccount): string {
  const signIn = formatOpenCodeAccountSignIn(account);
  return signIn === '' ? account.providerName : `${account.providerName} · ${signIn}`;
}

/** An OpenCode account's button: `OpenCode · Second · openai` — the provider id only when it differs from the name. */
function formatOpenCodeButton(account: OpenCodeAccount, marker: string): string {
  const label = shortenClaudeProfileLabel(account.label);
  const provider = account.label === account.provider ? '' : ` · ${account.provider}`;
  return `${marker}${t('fallback.backendOpenCode')} · ${label}${provider}`;
}

function formatClaudeButton(row: AccountPickerRow, marker: string): string {
  const email = checkIsClaudeRowSignedOut(row) || row.email === null ? '' : ` · ${row.email}`;
  return `${marker}${t('fallback.backendClaude')} · ${shortenClaudeProfileLabel(row.label)}${email}${row.billing === 'api' ? ' 💳' : ''}`;
}

function formatTopicCount(count: number): string {
  return count > 0 ? t('account.row.topics', { count }) : '';
}

function formatBlock(line: string, usageLines: readonly string[]): string {
  return [line, ...usageLines].join('\n');
}

// ── the main screen ──

export interface AccountsMainInput {
  isGeneral: boolean;
  /** A topic: where it runs (`OpenCode «Second» · openai/gpt-5.5`); General: the Claude account for all topics. */
  current: string;
  claude: readonly ClaudeScreenAccount[];
  openCode: readonly OpenCodeScreenAccount[];
  /** The line about the signed-out, hidden `~/.claude` account; `null` when it is listed. */
  removedDefaultNote: string | null;
  /** The account for all topics, while this topic has a Claude pick of its own; `null` otherwise (and in General). */
  followDefaultName: string | null;
}

/**
 * @description The main screen: the header, the two sections (every account a block, blocks one blank line apart), the three
 * hints; one full-width button per account — a Claude account that cannot work is `🔑 Claude · <name>` (its sign-in), a named
 * OpenCode login without its sign-in `🔑 OpenCode · <name>` — then `⚙️ Manage` beside `➕ Add`.
 */
export function buildAccountsMainView(input: AccountsMainInput): ScreenView {
  const claudeBlocks = input.claude.map(({ row, usageLines }) =>
    formatBlock(`${row.isActive ? '✓' : '•'} ${row.label} — ${formatClaudeAccountDetail(row)}${formatTopicCount(row.topicCount)}`, usageLines));
  const openCodeBlocks = input.openCode.map(({ account, isActive, topicCount, usageLines }) =>
    formatBlock(`${isActive ? '✓' : '•'} ${account.label} — ${formatOpenCodeAccountDetail(account)}${formatTopicCount(topicCount)}`, usageLines));
  const header = input.isGeneral ? t('accounts.headerGeneral', { name: input.current }) : t('accounts.header', { current: input.current });
  const claudeSection = [t('accounts.claudeSection'), ...claudeBlocks, ...(input.removedDefaultNote === null ? [] : [input.removedDefaultNote])].join('\n\n');
  const openCodeSection = openCodeBlocks.length === 0 ? t('accounts.openCodeNoneYet') : [t('fallback.backendOpenCode'), ...openCodeBlocks].join('\n\n');
  const hints = [t('account.usageHint'), t(input.isGeneral ? 'accounts.tapHintGeneral' : 'accounts.tapHint'), t('account.autoSwitchHint')].join('\n');
  const text = [header, claudeSection, openCodeSection, hints].join('\n\n');

  const rows: ScreenButton[][] = input.claude.map(({ row }) => [checkIsClaudeRowSignedOut(row)
    ? { text: formatClaudeButton(row, '🔑 '), data: buildAccountLoginCallback(row.name) }
    : { text: formatClaudeButton(row, row.isActive ? '✓ ' : ''), data: buildAccountUseCallback(row.name) }]);
  input.openCode.forEach(({ account, isActive }, index) => {
    rows.push([{ text: formatOpenCodeButton(account, account.isSignedIn ? (isActive ? '✓ ' : '') : '🔑 '), data: buildAccountOpenCodeCallback('oc', index) }]);
  });
  rows.push([
    { text: t('accounts.manageButton'), data: accountManageCallback },
    { text: t('accounts.addButton'), data: accountAddMenuCallback },
  ]);
  if (input.followDefaultName !== null) {
    rows.push([{ text: t('account.followButton', { name: shortenClaudeProfileLabel(input.followDefaultName) }), data: accountFollowDefaultCallback }]);
  }
  return { text, rows };
}

// ── ⚙️ Manage ──

/** «Which account?»: one button per account, in the main screen's order, then ⬅️ back to the main screen. */
export function buildAccountsManageView(input: { claude: readonly ClaudeScreenAccount[]; openCode: readonly OpenCodeScreenAccount[] }): ScreenView {
  const rows: ScreenButton[][] = [
    ...input.claude.map(({ row }) => [{ text: formatClaudeButton({ ...row, email: null, billing: row.billing }, ''), data: buildAccountManageClaudeCallback(row.name) }]),
    ...input.openCode.map(({ account }, index) => [{ text: formatOpenCodeButton(account, ''), data: buildAccountOpenCodeCallback('ocmg', index) }]),
    [{ text: t('account.backButton'), data: accountBackCallback }],
  ];
  return { text: t('accounts.manageTitle'), rows };
}

function formatTopicsLine(count: number): string {
  return t('accounts.screen.topics', { count });
}

/** A Claude account's own screen: its name, email and plan, the topics on it, its usage; 🔑 · ✏️ · 🗑 · ⬅️ (back to ⚙️'s list). */
export function buildClaudeAccountView(account: ClaudeScreenAccount): ScreenView {
  const { row, usageLines } = account;
  const text = [t('accounts.screen.claudeTitle', { name: row.label }), formatClaudeAccountDetail(row), formatTopicsLine(row.topicCount), ...usageLines].join('\n');
  return {
    text,
    rows: [
      [{ text: t('accounts.signInAgainButton'), data: buildAccountLoginCallback(row.name) }],
      [{ text: t('accounts.renameButton'), data: buildAccountRenameCallback(row.name) }],
      [{ text: t('account.removeButton'), data: buildAccountRemoveCallback(row.name) }],
      [{ text: t('account.backButton'), data: accountManageCallback }],
    ],
  };
}

/**
 * An OpenCode account's own screen (`index`: its place in the message's list): its provider and sign-in, the topics on it, its
 * usage; 🔑 · ✏️ · 🗑 (a store login: 🔌 disconnect) · ⬅️ (back to ⚙️'s list).
 */
export function buildOpenCodeAccountView(account: OpenCodeScreenAccount, index: number): ScreenView {
  const isNamed = account.account.id !== openCodeStoreAccountId;
  const text = [
    t('accounts.screen.openCodeTitle', { name: account.account.label }),
    formatOpenCodeAccountDetail(account.account),
    formatTopicsLine(account.topicCount),
    ...account.usageLines,
  ].join('\n');
  return {
    text,
    rows: [
      [{ text: t('accounts.signInAgainButton'), data: buildAccountOpenCodeCallback('ocsi', index) }],
      [{ text: t('accounts.renameButton'), data: buildAccountOpenCodeCallback('ocrn', index) }],
      [{ text: isNamed ? t('account.removeButton') : t('accounts.disconnectStoreButton'), data: buildAccountOpenCodeCallback('ocrm', index) }],
      [{ text: t('account.backButton'), data: accountManageCallback }],
    ],
  };
}

/**
 * @description The removal question of an OpenCode account. A named login: its sign-in is deleted, and the topics on it move to the
 * provider's login in OpenCode's own store (`storeLabel`) with their conversation — or, with no such login, keep it and meet the
 * provider's sign-in error. A store login: its sign-in leaves OpenCode's own store (`opencode` run by hand uses it too).
 */
export function buildOpenCodeRemoveView(input: { account: OpenCodeScreenAccount; index: number; storeLabel: string | null }): ScreenView {
  const { account, topicCount } = input.account;
  const back = { text: t('account.backButton'), data: buildAccountOpenCodeCallback('ocmg', input.index) };
  const confirm = (text: string) => ({ text, data: buildAccountOpenCodeCallback('ocrmok', input.index) });
  if (account.id === openCodeStoreAccountId) {
    return {
      text: t('accounts.confirmDisconnectStore', { name: account.label, provider: account.providerName }),
      rows: [[confirm(t('accounts.confirmDisconnectButton', { provider: shortenClaudeProfileLabel(account.label) }))], [back]],
    };
  }
  const topics = topicCount === 0
    ? t('accounts.removeNoTopics')
    : input.storeLabel === null
      ? t('accounts.removeTopicsStay', { count: topicCount, provider: account.providerName })
      : t('accounts.removeTopicsMove', { count: topicCount, store: input.storeLabel });
  const detail = [account.providerName, account.email].filter((part): part is string => part !== undefined).join(' · ');
  return {
    text: t('accounts.confirmRemoveOpenCode', { name: account.label, detail, topics }),
    rows: [[confirm(t('accounts.confirmRemoveOpenCodeButton', { name: shortenClaudeProfileLabel(account.label) }))], [back]],
  };
}

// ── ➕ Add ──

/** How many providers a page of «More providers…» lists. */
export const addProvidersPageSize = 10;

/**
 * @description The providers the add menu offers, in the order its buttons index: OpenCode's featured ones first (its own `auth
 * login` order), then every other provider of the catalog by name. Empty when the catalog is not known.
 */
export function listAddMenuProviders(catalog: OpenCodeProviderCatalog | null): { id: string; name: string; isFeatured: boolean }[] {
  return [...(catalog?.providers ?? [])]
    .sort(compareOpenCodeProviders)
    .map((provider) => ({ id: provider.id, name: provider.name, isFeatured: checkIsFeaturedOpenCodeProvider(provider.id) }));
}

/** The service menu: Claude's two kinds, the featured OpenCode providers, `More providers…`, `✍️ Type a provider id`, ⬅️. */
export function buildAddMenuView(providers: readonly { id: string; name: string; isFeatured: boolean }[]): ScreenView {
  const openCode = t('fallback.backendOpenCode');
  const rows: ScreenButton[][] = [
    [{ text: t('accounts.addClaudeSubscription'), data: accountAddCallback }],
    [{ text: t('accounts.addClaudeApi'), data: accountAddApiCallback }],
  ];
  providers.forEach((provider, index) => {
    if (provider.isFeatured) rows.push([{ text: `${openCode} · ${provider.name}`, data: buildAccountAddProviderPickCallback(index) }]);
  });
  if (providers.some((provider) => !provider.isFeatured)) rows.push([{ text: t('accounts.addMoreProviders'), data: buildAccountAddProviderPageCallback(0) }]);
  rows.push([{ text: t('accounts.addTypeProvider'), data: accountAddProviderCallback }]);
  rows.push([{ text: t('account.backButton'), data: accountBackCallback }]);
  return { text: t('accounts.addMenuTitle'), rows };
}

/** A page of every provider by name (10 a page): `◀ 2 / 8 ▶`, `✍️ Type a provider id`, ⬅️ back to the service menu. */
export function buildAddProvidersPageView(providers: readonly { id: string; name: string }[], requestedPage: number): ScreenView {
  const byName = providers.map((provider, index) => ({ ...provider, index })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const { slice, currentPage: page, totalPages: pageCount } = paginateList(byName, requestedPage, addProvidersPageSize);
  const rows: ScreenButton[][] = slice.map((provider) => [{ text: provider.name, data: buildAccountAddProviderPickCallback(provider.index) }]);
  if (pageCount > 1) {
    rows.push([
      { text: '◀', data: page > 0 ? buildAccountAddProviderPageCallback(page - 1) : modelPickerNoopCallback },
      { text: `${page + 1} / ${pageCount}`, data: modelPickerNoopCallback },
      { text: '▶', data: page < pageCount - 1 ? buildAccountAddProviderPageCallback(page + 1) : modelPickerNoopCallback },
    ]);
  }
  rows.push([{ text: t('accounts.addTypeProvider'), data: accountAddProviderCallback }]);
  rows.push([{ text: t('account.backButton'), data: accountAddMenuCallback }]);
  return { text: t('accounts.addProvidersTitle'), rows };
}
