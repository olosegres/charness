/**
 * @description Pure plan of the `/accounts` screen (`connectors/telegram/commands/claudeAccounts.ts`): what it says and which
 * buttons it carries, on every page of its one message —
 *
 *   - the MAIN screen: the header (where the topic runs; in General the Claude account for all topics), the «Claude Code» and
 *     «OpenCode» sections — every account one block (its line, the usage lines under it), blocks one blank line apart — three
 *     hint lines, then «Choose active account:»; one full-width button per account (Claude first, then OpenCode in OpenCode's
 *     provider order), `⚙️ Manage` and `➕ Add`, and the «use the account for all topics» row while a topic has its own Claude pick;
 *   - ⚙️ MANAGE: «Which account?» and one button per account, then the ACCOUNT screen, the same for every account: 🔑 sign in
 *     again · ✏️ rename · 🗑 remove (a store login of OpenCode: its question is the disconnect from OpenCode's own store) · ⬅️ back;
 *   - the REMOVAL question of a named OpenCode login (how many topics run on it and where they go) and of a store login;
 *   - ➕ ADD: the service menu (Claude's two kinds, OpenCode's featured providers in OpenCode's order, `More providers…`, `✍️ Type
 *     a provider id`) and the provider pages (10 per page, by name).
 *
 * A Claude account's button BAKES its id (`claudeAccountPickerPlan.ts`). An OpenCode account's button carries the REVISION of the
 * list the message was drawn with and an index into it ({@link OpenCodeButtonRef}): a redraw of the same message stores a new
 * revision, so a button of an older drawing is refused, never resolved against the newer list. A provider of the add menu is an
 * index into the providers kept for the message. Every `callback_data` stays under Telegram's 64 bytes.
 */

import { t } from '../i18n';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { getClaudeProfileLabel, shortenClaudeProfileLabel } from './claudeProfileLabels';
import { measureButtonWidth, phoneButtonWidth } from './phoneButtonWidth';
import { getClaudeAccountKind } from './claudeProfiles';
import type { ClaudeMachineSignIn } from './claudeAccountSettings';
import { describeHomePath } from './describeHomePath';
import {
  accountBackCallback,
  accountAddApiCallback,
  accountAddCallback,
  accountFollowDefaultCallback,
  accountFollowOpenCodeCallback,
  buildAccountLoginCallback,
  buildAccountRemoveCallback,
  buildAccountRenameCallback,
  buildAccountUseCallback,
  type AccountPickerRow,
} from './claudeAccountPickerPlan';
import { chatGptProviderId } from './openCodeUsage';
import { checkIsCallbackDataWithinLimit, modelPickerNoopCallback } from './modelPickerPlan';
import { checkIsFeaturedOpenCodeProvider, compareOpenCodeProviders, featuredOpenCodeProviders, type OpenCodeProviderCatalog } from './openCodeProviderCatalog';
import { paginateList } from './paginateList';
import { formatChatGptIdentity, openCodeStoreAccountId, type OpenCodeAccount } from './openCodeProfiles';
import { appendGeneralValueLine, buildSameAsGeneralButton } from './sameAsGeneralButton';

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

/** Before the label of an account's sign-in row, and before the words of an account a sign-in mends: in `/accounts`, and on the `/limits` board, where the row's tap signs it in again. */
export const signInMark = '🔑 ';
/** Before the button of the account in use, on both screens too. */
export const activeMark = '✓ ';

// ── callbacks ──

/** The main screen's two buttons under the accounts; ⚙️'s list returns to the main screen through `acct_back`. */
export const accountManageCallback = 'acct_mgl';
export const accountAddMenuCallback = 'acct_addmenu';
/** ⚙️ → a Claude account's own screen (its id baked, like every Claude button). */
export const accountManageClaudeCallbackRe = /^acct_mg_([a-z0-9][a-z0-9_-]{0,31})$/;
/**
 * An OpenCode account by the REVISION of the list the message was drawn with and its index there: a tap on its row (`oc`), its own
 * screen (`ocmg`), sign in again (`ocsi`), rename (`ocrn`), the removal question (`ocrm`) and its «yes» (`ocrmok`). A redraw of the
 * same message stores a new revision, so a button of the older drawing — a second tap on «yes» after the first one redrew the screen —
 * is refused instead of acting on whichever account took that place in the newer list.
 */
export const accountOpenCodeTapCallbackRe = /^acct_oc_(\d{1,9})_(\d{1,3})$/;
export const accountOpenCodeManageCallbackRe = /^acct_ocmg_(\d{1,9})_(\d{1,3})$/;
export const accountOpenCodeSignInCallbackRe = /^acct_ocsi_(\d{1,9})_(\d{1,3})$/;
export const accountOpenCodeRenameCallbackRe = /^acct_ocrn_(\d{1,9})_(\d{1,3})$/;
export const accountOpenCodeRemoveCallbackRe = /^acct_ocrm_(\d{1,9})_(\d{1,3})$/;
export const accountOpenCodeRemoveConfirmCallbackRe = /^acct_ocrmok_(\d{1,9})_(\d{1,3})$/;
/** ➕: a provider by its index in the message's provider list, and a page of «More providers…». */
export const accountAddProviderPickCallbackRe = /^acct_addp_(\d{1,3})$/;
export const accountAddProviderPageCallbackRe = /^acct_addpg_(\d{1,3})$/;
/** «✍️ Type a provider id» of ➕: the next plain message is the provider id. */
export const accountTypeProviderCallback = 'acct_octype';
/**
 * The one-tap «Name it «<provider id>»» under the name prompt of a new OpenCode account; the provider is baked in, so the button of an
 * older prompt never names the account of a newer ➕.
 */
export const accountOpenCodeNameItCallbackRe = /^acct_ocname_([a-z0-9][a-z0-9._-]*)$/;
/**
 * Buttons of the screen before the redo: an old message's tap is answered «out of date» and the screen drawn anew. The OpenAI-only
 * account buttons, the provider rows by index, «➕ OpenCode provider», the per-row 🔑 / 🗑 menus and ✏️'s choice.
 */
export const accountRetiredCallbackRe = /^acct_(?:addchatgpt|chatgpt_(?:use|login)_[a-z0-9_-]+|chatgpt_default|dc_\d{1,2}|dcok_\d{1,2}|dcre_\d{1,2}|ocuse_\d{1,2}|ocadd|renmenu|login_menu|rm_menu)$/;

export function buildAccountManageClaudeCallback(name: string): string {
  return `acct_mg_${name}`;
}

/** Where an OpenCode account's button points: the revision of the message's list and the account's index in it. */
export interface OpenCodeButtonRef {
  revision: number;
  index: number;
}

export function buildAccountOpenCodeCallback(verb: 'oc' | 'ocmg' | 'ocsi' | 'ocrn' | 'ocrm' | 'ocrmok', ref: OpenCodeButtonRef): string {
  return `acct_${verb}_${ref.revision}_${ref.index}`;
}

/** «Name it «<provider id>»»'s data; `null` when the provider id is too long for a button (the prompt then has none). */
export function buildAccountOpenCodeNameItCallback(provider: string): string | null {
  const data = `acct_ocname_${provider}`;
  return checkIsCallbackDataWithinLimit(data) ? data : null;
}

export function buildAccountAddProviderPickCallback(index: number): string {
  return `acct_addp_${index}`;
}

export function buildAccountAddProviderPageCallback(page: number): string {
  return `acct_addpg_${page}`;
}

// ── the accounts ──

/** A Claude account as the screen shows it: its row and what stands under it. */
export interface ClaudeScreenAccount {
  row: AccountPickerRow;
  /** The machine's setting its sessions sign in with instead of its own sign-in; `null` or absent: they use its sign-in. */
  machineSignIn?: ClaudeMachineSignIn | null;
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

/** What a Claude account's detail and sign-in state are read from: a picker row, or a profile's usage view (`/status`). */
export type ClaudeAccountDetailSource = Pick<AccountPickerRow, 'loggedIn' | 'email' | 'billing' | 'subscriptionType'>;

/**
 * Whether the account's sign-in was never read: no probe answer and no email, and not billed to the API (whose key needs no sign-in).
 * `/accounts` treats it as signed out (its row is a sign-in); `/status` names it alone, never «not signed in» on a guess.
 */
export function checkIsClaudeAccountNeverProbed(source: ClaudeAccountDetailSource): boolean {
  return source.loggedIn === undefined && source.email === null && source.billing !== 'api';
}

/** Whether a Claude account's row is a sign-in (it cannot work, a sign-in mends it) rather than a switch. */
function checkIsClaudeRowSignedOut(row: ClaudeAccountDetailSource): boolean {
  return row.loggedIn === false || checkIsClaudeAccountNeverProbed(row);
}

/** What a signed-in Claude account is: `me@example.com, personal max`; billed to the API `ops@example.com, 💳 API · pay per use`. */
export function formatClaudeAccountDetail(row: ClaudeAccountDetailSource): string {
  if (checkIsClaudeRowSignedOut(row)) return t('account.row.loggedOut');
  if (row.billing === 'api') return row.email === null ? t('account.kind.apiKey') : `${row.email}, ${t('account.kind.api')}`;
  return `${row.email ?? '?'}, ${t(`account.kind.${getClaudeAccountKind(row.subscriptionType)}`, { plan: row.subscriptionType ?? '?' })}`;
}

/** @description That a setting wins over the account's own sign-in, or that the account goes around it, naming it and the file it stands in — never its value. */
export function formatClaudeMachineSignIn({ variable, filePath, isAddressBypassed }: ClaudeMachineSignIn): string {
  if (isAddressBypassed) return t('account.machineSignIn.bypassed', { variable });
  if (filePath === null) return t('account.machineSignIn.environment', { variable });
  return t('account.machineSignIn.settings', { variable, file: describeHomePath(filePath) });
}

/** The indent of a line that hangs under an account's row, as the usage lines have it in every language. */
const underAccountIndent = '    ';

/** The lines under a Claude account: the machine's setting that wins over its sign-in or that it goes around, then its usage. */
function listLinesUnderClaudeAccount({ machineSignIn, usageLines }: ClaudeScreenAccount): string[] {
  return [...formatClaudeMachineSignInLines(machineSignIn), ...usageLines];
}

/**
 * What the main screen says ONCE for the added accounts that go around the machine's address: the same sentence under each of them would
 * hide the lines that differ. None when no account does. The variable is the same for all: one address, that of the machine.
 */
function listAddressBypassNotes(accounts: readonly ClaudeScreenAccount[]): string[] {
  const bypassed = accounts.find(({ machineSignIn }) => machineSignIn?.isAddressBypassed)?.machineSignIn;
  return bypassed == null ? [] : [t('account.machineSignIn.bypassedAdded', { variable: bypassed.variable })];
}

/** {@link formatClaudeMachineSignIn} as a line under the account, indented as its usage is; none when its own sign-in is used. */
function formatClaudeMachineSignInLines(machineSignIn: ClaudeMachineSignIn | null | undefined): string[] {
  return machineSignIn == null ? [] : [`${underAccountIndent}${formatClaudeMachineSignIn(machineSignIn)}`];
}

/** The Claude account a Claude Agent account runs on: `Main, me@example.com, personal max`; its name alone while nothing more is known. */
function formatClaudeAgentSignIn({ claudeAccount, email, plan }: OpenCodeAccount): string {
  const name = claudeAccount === undefined ? [] : [getClaudeProfileLabel(claudeAccount)];
  if (email === undefined) return name[0] ?? t('accounts.oc.subscription');
  return [...name, formatClaudeAccountDetail({ loggedIn: true, email, billing: 'subscription', subscriptionType: plan ?? null })].join(', ');
}

/**
 * @description How an OpenCode account is signed in, after its provider's name: a ChatGPT subscription's plan and email
 * (`ChatGPT plus, second@example.com`), a Claude Agent account's Claude account (`Main, me@example.com, personal max`), `subscription`, `API key`, `key from OPENROUTER_API_KEY`, `set in opencode.json`, `no sign-in
 * needed`; a named login without its sign-in `🔑 not signed in`; nothing for a kind there is no word for.
 */
export function formatOpenCodeAccountSignIn(account: OpenCodeAccount): string {
  if (!account.isSignedIn) return `${signInMark}${t('account.row.loggedOut')}`;
  if (account.authKind === 'subscription') {
    if (account.provider === claudeAgentProviderId) return formatClaudeAgentSignIn(account);
    if (account.provider !== chatGptProviderId) return t('accounts.oc.subscription');
    return formatChatGptIdentity(account, t('accounts.providerSubscription'));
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

/**
 * @description An OpenCode account as a button names it, after `OpenCode · `: `Second · openai` — the provider id only when it differs from
 * the name and a phone has room for both: the name alone tells the accounts apart, and the message above says the provider. A name too long
 * by itself is cut. `/accounts`, the `/limits` board and the fallback list use it; `marks`: what the row shows ahead of it, where that can be
 * more than one mark (`/limits`: an account in use that is signed out).
 */
export function formatOpenCodeAccountButtonName(account: { label: string; provider: string }, marks: string = signInMark): string {
  const nameAndProvider = `${account.label} · ${account.provider}`;
  const words = `${t('fallback.backendOpenCode')} · ${nameAndProvider}`;
  // The room of the wider mark is kept free also without it: the same account reads the same signed in, signed out and in use.
  const isRoomForBoth = Math.max(measureButtonWidth(signInMark), measureButtonWidth(marks)) + measureButtonWidth(words) <= phoneButtonWidth;
  return account.label !== account.provider && isRoomForBoth ? nameAndProvider : shortenClaudeProfileLabel(account.label);
}

/** An OpenCode account's button: `OpenCode · Second · openai`. */
function formatOpenCodeButton(account: OpenCodeAccount, marker: string): string {
  return `${marker}${t('fallback.backendOpenCode')} · ${formatOpenCodeAccountButtonName(account)}`;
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
  /** The revision the message's OpenCode list is stored under: its buttons carry it. */
  openCodeRevision: number;
  /** The line about the signed-out, hidden `~/.claude` account; `null` when it is listed. */
  removedDefaultNote: string | null;
  /** The account for all topics, while this topic has a Claude pick of its own; `null` otherwise (and in General). */
  followDefaultName: string | null;
  /** The OpenCode account for all topics, while this OpenCode topic has a choice of its own; `null` otherwise. */
  followOpenCodeName: string | null;
  /** General: OpenCode's account and model for all topics (`openai · gpt-5.5`); `null` for none, and in a topic. */
  generalOpenCodeName: string | null;
}

/**
 * @description The main screen: the header, the two sections (every account a block, blocks one blank line apart), the three
 * hints and «Choose active account:» (after an empty line, right above the buttons); one full-width button per account — a Claude account that cannot work is `🔑 Claude · <name>` (its sign-in), a named
 * OpenCode login without its sign-in `🔑 OpenCode · <name>` — then `⚙️ Manage` beside `➕ Add`.
 */
export function buildAccountsMainView(input: AccountsMainInput): ScreenView {
  const claudeBlocks = input.claude.map((account) => {
    const { row } = account;
    return formatBlock(`${row.isActive ? '✓' : '•'} ${row.label} — ${formatClaudeAccountDetail(row)}${formatTopicCount(row.topicCount)}`, account.machineSignIn?.isAddressBypassed ? account.usageLines : listLinesUnderClaudeAccount(account));
  });
  const openCodeBlocks = input.openCode.map(({ account, isActive, topicCount, usageLines }) =>
    formatBlock(`${isActive ? '✓' : '•'} ${account.label} — ${formatOpenCodeAccountDetail(account)}${formatTopicCount(topicCount)}`, usageLines));
  const generalOpenCodeLine = input.generalOpenCodeName === null ? [] : [t('accounts.headerGeneralOpenCode', { name: input.generalOpenCodeName })];
  const sameButtons = [
    { program: t('fallback.backendClaude'), name: input.followDefaultName, data: accountFollowDefaultCallback },
    { program: t('fallback.backendOpenCode'), name: input.followOpenCodeName, data: accountFollowOpenCodeCallback },
  ].flatMap(({ program, name, data }) => (name === null ? [] : [{ data, button: buildSameAsGeneralButton({ value: name, program }) }]));
  const header = input.isGeneral
    ? [t('accounts.headerGeneral', { name: input.current }), ...generalOpenCodeLine].join('\n')
    : sameButtons.reduce((text, { button }) => appendGeneralValueLine(text, button), t('accounts.header', { current: input.current }));
  const claudeSection = [t('accounts.claudeSection'), ...claudeBlocks, ...listAddressBypassNotes(input.claude), ...(input.removedDefaultNote === null ? [] : [input.removedDefaultNote])].join('\n\n');
  const openCodeSection = openCodeBlocks.length === 0 ? t('accounts.openCodeNoneYet') : [t('fallback.backendOpenCode'), ...openCodeBlocks].join('\n\n');
  const hints = [t('account.usageHint'), t(input.isGeneral ? 'accounts.tapHintGeneral' : 'accounts.tapHint'), t('account.autoSwitchHint')].join('\n');
  // The last line, on its own after an empty line, sits right above the account buttons it introduces.
  const text = [header, claudeSection, openCodeSection, hints, t('accounts.chooseActive')].join('\n\n');

  const rows: ScreenButton[][] = input.claude.map(({ row }) => [checkIsClaudeRowSignedOut(row)
    ? { text: formatClaudeButton(row, signInMark), data: buildAccountLoginCallback(row.name) }
    : { text: formatClaudeButton(row, row.isActive ? activeMark : ''), data: buildAccountUseCallback(row.name) }]);
  input.openCode.forEach(({ account, isActive }, index) => {
    rows.push([{ text: formatOpenCodeButton(account, account.isSignedIn ? (isActive ? activeMark : '') : signInMark), data: buildAccountOpenCodeCallback('oc', { revision: input.openCodeRevision, index }) }]);
  });
  rows.push([
    { text: t('accounts.manageButton'), data: accountManageCallback },
    { text: t('accounts.addButton'), data: accountAddMenuCallback },
  ]);
  rows.push(...sameButtons.map(({ button, data }) => [{ text: button.label, data }]));
  return { text, rows };
}

// ── ⚙️ Manage ──

/** «Which account?»: one button per account, in the main screen's order, then ⬅️ back to the main screen. */
export function buildAccountsManageView(input: { claude: readonly ClaudeScreenAccount[]; openCode: readonly OpenCodeScreenAccount[]; openCodeRevision: number }): ScreenView {
  const rows: ScreenButton[][] = [
    ...input.claude.map(({ row }) => [{ text: formatClaudeButton({ ...row, email: null, billing: row.billing }, ''), data: buildAccountManageClaudeCallback(row.name) }]),
    ...input.openCode.map(({ account }, index) => [{ text: formatOpenCodeButton(account, ''), data: buildAccountOpenCodeCallback('ocmg', { revision: input.openCodeRevision, index }) }]),
    [{ text: t('account.backButton'), data: accountBackCallback }],
  ];
  return { text: t('accounts.manageTitle'), rows };
}

function formatTopicsLine(count: number): string {
  return count === 0 ? t('accounts.removeNoTopics') : t('accounts.screen.topics', { count });
}

/** A Claude account's own screen: its name, email and plan, the topics on it, its usage; 🔑 · ✏️ · 🗑 · ⬅️ (back to ⚙️'s list). */
export function buildClaudeAccountView(account: ClaudeScreenAccount): ScreenView {
  const { row } = account;
  const text = [t('accounts.screen.claudeTitle', { name: row.label }), formatClaudeAccountDetail(row), formatTopicsLine(row.topicCount), ...listLinesUnderClaudeAccount(account)].join('\n');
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
 * An OpenCode account's own screen (`ref`: its place in the message's list): its provider and sign-in, the topics on it, its
 * usage; 🔑 · ✏️ · 🗑 · ⬅️ (back to ⚙️'s list) — the same buttons as every account. 🗑 of a store login asks to disconnect it from
 * OpenCode's own store ({@link buildOpenCodeRemoveView}).
 */
export function buildOpenCodeAccountView(account: OpenCodeScreenAccount, ref: OpenCodeButtonRef): ScreenView {
  const text = [
    t('accounts.screen.openCodeTitle', { name: account.account.label }),
    formatOpenCodeAccountDetail(account.account),
    formatTopicsLine(account.topicCount),
    ...account.usageLines,
  ].join('\n');
  return {
    text,
    rows: [
      [{ text: t('accounts.signInAgainButton'), data: buildAccountOpenCodeCallback('ocsi', ref) }],
      [{ text: t('accounts.renameButton'), data: buildAccountOpenCodeCallback('ocrn', ref) }],
      [{ text: t('account.removeButton'), data: buildAccountOpenCodeCallback('ocrm', ref) }],
      [{ text: t('account.backButton'), data: accountManageCallback }],
    ],
  };
}

/**
 * @description The removal question of an OpenCode account. A named login: its sign-in is deleted, and the topics on it move to the
 * provider's login in OpenCode's own store (`storeLabel`) with their conversation — on OpenCode 2 (`hasOwnStore`) only where no other
 * account is chosen for them or for all topics — or, with no such login, keep it and meet the provider's sign-in error. A store login: its sign-in leaves OpenCode's own store (`opencode` run by hand uses it too); one OpenCode
 * enables from an environment variable holds nothing to remove — the screen says it stays active while that variable is set, and how to
 * drop it, with ⬅️ Back only. The account chosen for all topics (`isForAllTopics`) is named as such, with what its removal changes.
 */
export function buildOpenCodeRemoveView(input: { account: OpenCodeScreenAccount; ref: OpenCodeButtonRef; storeLabel: string | null; isForAllTopics: boolean; hasOwnStore?: boolean }): ScreenView {
  const { account, topicCount } = input.account;
  const back = { text: t('account.backButton'), data: buildAccountOpenCodeCallback('ocmg', input.ref) };
  const confirm = (text: string) => ({ text, data: buildAccountOpenCodeCallback('ocrmok', input.ref) });
  const buildQuestion = (question: string): string => [question, ...(input.isForAllTopics ? [t('accounts.removeChosenForAll')] : [])].join('\n\n');
  const topicsStay = t('accounts.removeTopicsStay', { count: topicCount, provider: account.providerName });
  if (account.id === openCodeStoreAccountId) {
    // One OpenCode enables from an environment variable holds nothing a removal could take away: the screen says how it is dropped,
    // with no «Yes» that would change nothing (final review 2, nit 4).
    if (account.source === 'env') {
      return { text: t('accounts.envAccountStaysActive', { name: account.label, provider: account.providerName, variable: account.envVar ?? t('accounts.envVariableUnknown') }), rows: [[back]] };
    }
    return {
      text: buildQuestion([t('accounts.confirmRemoveStore', { name: account.label, provider: account.providerName }), ...(topicCount === 0 ? [] : [topicsStay])].join(' ')),
      rows: [[confirm(t('account.confirmRemoveButton', { name: shortenClaudeProfileLabel(account.label) }))], [back]],
    };
  }
  const topics = topicCount === 0
    ? t('accounts.removeNoTopics')
    : input.storeLabel === null
      ? topicsStay
      : t(input.hasOwnStore === true ? 'accounts.removeTopicsMoveToSettings' : 'accounts.removeTopicsMove', { count: topicCount, store: input.storeLabel });
  const detail = [account.providerName, account.email].filter((part): part is string => part !== undefined).join(' · ');
  return {
    text: buildQuestion(t('accounts.confirmRemoveOpenCode', { name: account.label, detail, topics })),
    rows: [[confirm(t('accounts.confirmRemoveOpenCodeButton', { name: shortenClaudeProfileLabel(account.label) }))], [back]],
  };
}

// ── ➕ Add ──

/** How many providers a page of «More providers…» lists. */
export const addProvidersPageSize = 10;

/**
 * @description The providers the add menu offers, in the order its buttons index: OpenCode's featured ones first (its own `auth
 * login` order), then every other provider of the catalog by name. With no catalog known (OpenCode's server is not running), the
 * featured ones alone.
 */
export function listAddMenuProviders(catalog: OpenCodeProviderCatalog | null): { id: string; name: string; isFeatured: boolean }[] {
  if (catalog === null) return featuredOpenCodeProviders.map((provider) => ({ ...provider, isFeatured: true }));
  return [...catalog.providers]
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
  rows.push([{ text: t('accounts.addTypeProvider'), data: accountTypeProviderCallback }]);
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
  rows.push([{ text: t('accounts.addTypeProvider'), data: accountTypeProviderCallback }]);
  rows.push([{ text: t('account.backButton'), data: accountAddMenuCallback }]);
  return { text: t('accounts.addProvidersTitle'), rows };
}
