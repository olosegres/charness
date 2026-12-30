/**
 * `utils/accountsScreenPlan.ts` — the pure plan of `/accounts`: the main screen's blocks, hints and full-width rows, ⚙️'s list and
 * an account's own screen, the removal questions, ➕'s service menu and provider pages, the callbacks (under 64 bytes, never taken
 * by the retired buttons' pattern).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'os';
import * as path from 'path';
import {
  accountRetiredCallbackRe,
  buildAccountsMainView,
  buildAccountsManageView,
  buildAddMenuView,
  buildAddProvidersPageView,
  buildClaudeAccountView,
  buildOpenCodeAccountView,
  buildOpenCodeRemoveView,
  checkIsClaudeAccountNeverProbed,
  formatOpenCodeAccountSignIn,
  listAddMenuProviders,
  type ClaudeScreenAccount,
  type OpenCodeScreenAccount,
  type ScreenView,
} from '../utils/accountsScreenPlan';
import type { AccountPickerRow } from '../utils/claudeAccountPickerPlan';
import type { OpenCodeAccount } from '../utils/openCodeProfiles';
import { localeCodes, runWithLocale, t } from '../i18n';

function buildClaudeRow(extra: Partial<AccountPickerRow> = {}): AccountPickerRow {
  return { name: 'default', label: 'Main', isActive: false, loggedIn: true, email: 'me@example.com', subscriptionType: 'max', kind: 'personal', billing: 'subscription', topicCount: 0, ...extra };
}

function buildAccount(extra: Partial<OpenCodeAccount> = {}): OpenCodeAccount {
  return { id: 'default', provider: 'openai', providerName: 'OpenAI', label: 'openai', source: 'store', isSignedIn: true, authKind: 'apiKey', dataHome: '/nowhere', ...extra };
}

function buildOpenCode(account: OpenCodeAccount, extra: Partial<OpenCodeScreenAccount> = {}): OpenCodeScreenAccount {
  return { account, isActive: false, topicCount: 0, usageLines: [], ...extra };
}

const getData = (view: ScreenView): string[][] => view.rows.map((row) => row.map((button) => button.data));
const getLabels = (view: ScreenView): string[][] => view.rows.map((row) => row.map((button) => button.text));

test('the main screen: the header, «Claude Code» and «OpenCode» with every account a block one blank line apart, the three hints; one full-width row per account, then ⚙️ and ➕', () => {
  const claude: ClaudeScreenAccount[] = [
    { row: buildClaudeRow({ topicCount: 3 }), usageLines: ['    ⏱ 5h 5%', '    ⛔ at its limit until Sun 01:00'] },
    { row: buildClaudeRow({ name: 'console', label: 'Console', email: null, billing: 'api' }), usageLines: [] },
    { row: buildClaudeRow({ name: 'team', label: 'Team', loggedIn: false, email: null }), usageLines: [] },
  ];
  const openCode = [
    buildOpenCode(buildAccount({ authKind: 'subscription', plan: 'pro', email: 'me@example.com' }), { usageLines: ['    ⏱ 5h 12%'] }),
    buildOpenCode(buildAccount({ id: 'second', label: 'Second', source: 'named', authKind: 'subscription', plan: 'plus', email: 'second@example.com' }), { isActive: true, topicCount: 1 }),
    buildOpenCode(buildAccount({ id: 'off', label: 'Off', source: 'named', isSignedIn: false, authKind: null })),
  ];
  const view = buildAccountsMainView({ isGeneral: false, current: 'OpenCode «Second» · openai/gpt-5.5', claude, openCode, openCodeRevision: 7, removedDefaultNote: null, followDefaultName: 'Main' , followOpenCodeName: null, generalOpenCodeName: null});
  assert.equal(view.text, [
    '👤 This topic runs on: OpenCode «Second» · openai/gpt-5.5',
    'Claude Code',
    '• Main — me@example.com, personal max · topics: 3\n    ⏱ 5h 5%\n    ⛔ at its limit until Sun 01:00',
    '• Console — 💳 API key · pay per use',
    '• Team — not signed in',
    'OpenCode',
    '• openai — OpenAI · ChatGPT pro, me@example.com\n    ⏱ 5h 12%',
    '✓ Second — OpenAI · ChatGPT plus, second@example.com · topics: 1',
    '• Off — OpenAI · 🔑 not signed in',
    'Usage: % of each window used, then when it resets (🔄 in 2h = in two hours).\nTap an account to move this topic to it; ⚙️ signs one in again, renames or removes it.\nWhat happens on a usage limit is set in /limits_autoswitch.',
    'Choose active account:',
  ].join('\n\n'));
  assert.deepEqual(getLabels(view), [
    ['Claude · Main · me@example.com'],
    ['Claude · Console 💳'],
    ['🔑 Claude · Team'],
    ['OpenCode · openai'],
    ['✓ OpenCode · Second · openai'],
    ['🔑 OpenCode · Off · openai'],
    ['⚙️ Manage', '➕ Add'],
    ['As in General (Claude · Main)'],
  ]);
  assert.deepEqual(getData(view), [['acct_use_default'], ['acct_use_console'], ['acct_login_team'], ['acct_oc_7_0'], ['acct_oc_7_1'], ['acct_oc_7_2'], ['acct_mgl', 'acct_addmenu'], ['acct_follow']]);
});

test('General: its own header and hint lines; no OpenCode account at all says so; the signed-out ~/.claude note closes the Claude section', () => {
  const view = buildAccountsMainView({ isGeneral: true, current: 'Main', claude: [], openCode: [], openCodeRevision: 7, removedDefaultNote: 'NOTE', followDefaultName: null , followOpenCodeName: null, generalOpenCodeName: null});
  assert.equal(view.text, [
    '👤 Claude account for all topics: Main',
    'Claude Code\n\nNOTE',
    'OpenCode — none yet. ➕ Add connects a provider.',
    'Usage: % of each window used, then when it resets (🔄 in 2h = in two hours).\nTap a Claude account to use it in all topics (topics with their own pick keep it).\nTap an OpenCode account to manage it; for all topics it is chosen in /limits.\nWhat happens on a usage limit is set in /limits_autoswitch.',
    'Choose active account:',
  ].join('\n\n'));
  assert.deepEqual(getData(view), [['acct_mgl', 'acct_addmenu']]);
});

test('how an OpenCode account is signed in: a ChatGPT plan and email, another subscription, a key, a variable, opencode.json, nothing needed, signed out', () => {
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: 'subscription', plan: 'plus', email: 'a@example.com' })), 'ChatGPT plus, a@example.com');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: 'subscription' })), 'ChatGPT subscription', 'no claims read: the kind alone');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ provider: 'github-copilot', authKind: 'subscription' })), 'subscription');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount()), 'API key');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: null, source: 'env', envVar: 'OPENROUTER_API_KEY' })), 'key from OPENROUTER_API_KEY');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: null, source: 'env' })), 'key from the environment');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: null, source: 'config' })), 'set in opencode.json');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: null, source: 'none' })), 'no sign-in needed');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ authKind: 'unknown', source: 'store' })), '', 'a kind with no word: the provider alone');
  assert.equal(formatOpenCodeAccountSignIn(buildAccount({ source: 'named', isSignedIn: false, authKind: null })), '🔑 not signed in');
  assert.equal(runWithLocale('ru', () => formatOpenCodeAccountSignIn(buildAccount({ source: 'named', isSignedIn: false, authKind: null }))), '🔑 вход не выполнен');
  assert.equal(runWithLocale('ru', () => t('account.row.loggedOut')), 'вход не выполнен', 'the Claude rows of the same screen say it in the same words');
});

test('⚙️: «Which account?», one button per account in the screen\'s order (names only), ⬅️ back to the screen; an account\'s own screen and its ⬅️ back to the list', () => {
  const claude: ClaudeScreenAccount[] = [{ row: buildClaudeRow({ topicCount: 2 }), usageLines: ['    ⏱ 5h 5%'] }];
  const openCode = [buildOpenCode(buildAccount()), buildOpenCode(buildAccount({ id: 'second', label: 'Second', source: 'named', authKind: 'subscription', email: 'second@example.com', plan: 'plus' }), { topicCount: 1, usageLines: ['    ⏱ 5h 91%'] })];
  const list = buildAccountsManageView({ claude, openCode, openCodeRevision: 7 });
  assert.equal(list.text, '⚙️ Which account?');
  assert.deepEqual(getLabels(list), [['Claude · Main'], ['OpenCode · openai'], ['OpenCode · Second · openai'], ['⬅️ Back']]);
  assert.deepEqual(getData(list), [['acct_mg_default'], ['acct_ocmg_7_0'], ['acct_ocmg_7_1'], ['acct_back']]);

  const claudeScreen = buildClaudeAccountView(claude[0]);
  assert.equal(claudeScreen.text, '👤 Claude account «Main»\nme@example.com, personal max\nTopics on it: 2.\n    ⏱ 5h 5%');
  assert.deepEqual(getData(claudeScreen), [['acct_login_default'], ['acct_ren_default'], ['acct_rm_default'], ['acct_mgl']]);

  const named = buildOpenCodeAccountView(openCode[1], { revision: 7, index: 1 });
  assert.equal(named.text, '🔌 OpenCode account «Second»\nOpenAI · ChatGPT plus, second@example.com\nTopics on it: 1.\n    ⏱ 5h 91%');
  assert.deepEqual(getLabels(named), [['🔑 Sign in again'], ['✏️ Rename'], ['🗑 Remove'], ['⬅️ Back']]);
  assert.deepEqual(getData(named), [['acct_ocsi_7_1'], ['acct_ocrn_7_1'], ['acct_ocrm_7_1'], ['acct_mgl']]);
  const store = buildOpenCodeAccountView(openCode[0], { revision: 7, index: 0 });
  assert.deepEqual(getLabels(store), [['🔑 Sign in again'], ['✏️ Rename'], ['🗑 Remove'], ['⬅️ Back']], 'a store login is removed from the same 🗑 as every account (its question says what that does)');
  assert.deepEqual(getData(store), [['acct_ocsi_7_0'], ['acct_ocrn_7_0'], ['acct_ocrm_7_0'], ['acct_mgl']]);
});

test('the removal question: a named login names its topics and where they go (the store login, or nowhere: they keep the conversation); a store login\'s asks to remove it from OpenCode\'s own store', () => {
  const second = buildOpenCode(buildAccount({ id: 'second', label: 'Second', source: 'named', email: 'second@example.com' }), { topicCount: 2 });
  const moving = buildOpenCodeRemoveView({ account: second, ref: { revision: 7, index: 3 }, storeLabel: 'openai', isForAllTopics: false });
  assert.equal(moving.text, '🗑 Remove the OpenCode account «Second» (OpenAI · second@example.com)? Its sign-in is deleted. Topics on it: 2 — they move to «openai» with their conversation.');
  assert.deepEqual(getData(moving), [['acct_ocrmok_7_3'], ['acct_ocmg_7_3']]);
  const byChoice = buildOpenCodeRemoveView({ account: second, ref: { revision: 7, index: 3 }, storeLabel: 'openai', isForAllTopics: false, hasOwnStore: true });
  assert.match(byChoice.text, /deleted\. Topics on it: 2 — with their conversation they go to the account chosen for them or for all topics, else to «openai»\.$/, 'OpenCode 2 goes by the choices left');
  assert.deepEqual(getLabels(moving)[0], ['🗑 Yes, remove «Second»']);
  assert.match(buildOpenCodeRemoveView({ account: second, ref: { revision: 7, index: 3 }, storeLabel: null, isForAllTopics: false }).text, /Topics on it: 2 — they keep their conversation, and their next prompt gets the OpenAI sign-in error until you move them\.$/);
  assert.match(buildOpenCodeRemoveView({ account: { ...second, topicCount: 0 }, ref: { revision: 7, index: 3 }, storeLabel: 'openai', isForAllTopics: false }).text, /deleted\. No topic runs on it\.$/);
  const store = buildOpenCodeRemoveView({ account: buildOpenCode(buildAccount()), ref: { revision: 7, index: 0 }, storeLabel: 'openai', isForAllTopics: false });
  // The 🗑 Remove tapped on its screen asks in the words of every account's removal, never «🔌 Disconnect».
  assert.equal(store.text, '🗑 Remove «openai» (OpenAI)? Its sign-in is removed from OpenCode\'s own store (also used by opencode run by hand).');
  assert.deepEqual(getLabels(store), [['🗑 Yes, remove openai'], ['⬅️ Back']]);
  assert.deepEqual(getData(store), [['acct_ocrmok_7_0'], ['acct_ocmg_7_0']]);
  for (const locale of localeCodes) {
    const localised = runWithLocale(locale, () => buildOpenCodeRemoveView({ account: buildOpenCode(buildAccount()), ref: { revision: 7, index: 0 }, storeLabel: 'openai', isForAllTopics: false }));
    assert.ok(localised.text.startsWith('🗑 ') && getLabels(localised)[0][0].startsWith('🗑 '), `${locale}: the store login's question and its «Yes» carry 🗑, as its button did`);
  }
  // One OpenCode enables from an environment variable: the question says it stays active while the variable is set.
  const fromEnv = buildOpenCodeRemoveView({ account: buildOpenCode(buildAccount({ provider: 'openrouter', providerName: 'OpenRouter', label: 'openrouter', source: 'env', authKind: null, envVar: 'OPENROUTER_API_KEY' })), ref: { revision: 7, index: 2 }, storeLabel: 'openrouter', isForAllTopics: false });
  assert.equal(fromEnv.text, '🔌 «openrouter» (OpenRouter) runs on the key in OPENROUTER_API_KEY, and OpenCode stores nothing for it: it stays active while that variable is set. To drop it, unset the variable and restart OpenCode.');
  assert.deepEqual(getData(fromEnv), [['acct_ocmg_7_2']], 'nothing to remove: ⬅️ Back only, no «Yes»');
  const unknownVariable = buildOpenCodeRemoveView({ account: buildOpenCode(buildAccount({ source: 'env', authKind: null })), ref: { revision: 7, index: 0 }, storeLabel: 'openai', isForAllTopics: false });
  assert.match(unknownVariable.text, /runs on the key in an environment variable, and OpenCode stores nothing for it/);
});

test('the removal question of the account chosen for all topics says so, and what removing it does to them', () => {
  const chosen = '⚠️ It is chosen for all topics. Removing it clears that choice: new conversations run OpenCode\'s own default.';
  const second = buildOpenCode(buildAccount({ id: 'second', label: 'Second', source: 'named', email: 'second@example.com' }), { topicCount: 2 });
  assert.equal(
    buildOpenCodeRemoveView({ account: second, ref: { revision: 7, index: 3 }, storeLabel: 'openai', isForAllTopics: true }).text,
    `🗑 Remove the OpenCode account «Second» (OpenAI · second@example.com)? Its sign-in is deleted. Topics on it: 2 — they move to «openai» with their conversation.\n\n${chosen}`,
  );
  assert.equal(
    buildOpenCodeRemoveView({ account: buildOpenCode(buildAccount(), { topicCount: 1 }), ref: { revision: 7, index: 0 }, storeLabel: 'openai', isForAllTopics: true }).text,
    `🗑 Remove «openai» (OpenAI)? Its sign-in is removed from OpenCode's own store (also used by opencode run by hand). Topics on it: 1 — they keep their conversation, and their next prompt gets the OpenAI sign-in error until you move them.\n\n${chosen}`,
  );
});

test('an OpenCode account\'s button fits a phone: a provider there is no room for is left to the message above, and only a name too long by itself is cut', () => {
  const accounts = [
    { label: 'Команда маркетинга', provider: 'openrouter', button: 'Команда маркетинга' },
    { label: 'Команда', provider: 'openrouter', button: 'Команда · openrouter' },
    // The longest that fits with the 🔑, the wider mark: a row never has both.
    { label: 'Claude here', provider: 'claude-agent', button: 'Claude here · claude-agent' },
    { label: '市场团队的账号', provider: 'openrouter', button: '市场团队的账号' },
    { label: 'The marketing team of the north', provider: 'openai', button: 'The marketing team of t…' },
  ];
  const openCode = accounts.flatMap(({ label, provider }, index) => [false, true].map((isSignedIn) =>
    buildOpenCode(buildAccount({ id: `login${index}`, label, provider, providerName: 'Provider', source: 'named', isSignedIn }), { isActive: isSignedIn })));
  const view = buildAccountsMainView({
    isGeneral: true, current: 'Main', claude: [], openCode, openCodeRevision: 7, removedDefaultNote: null, followDefaultName: null, followOpenCodeName: null, generalOpenCodeName: null,
  });
  // The same words with the key and with the ✓: signing in changes the mark only.
  assert.deepEqual(getLabels(view).slice(0, 2 * accounts.length).flat(), accounts.flatMap(({ button }) => [`🔑 OpenCode · ${button}`, `✓ OpenCode · ${button}`]));
  assert.ok(view.text.includes('• Команда маркетинга — Provider · 🔑 not signed in'), view.text);
});

test('the ways back to General\'s accounts: one per program, each named; a long name stands in the message, whole', () => {
  const view = buildAccountsMainView({
    isGeneral: false, current: 'OpenCode «Second» · openai/gpt-5.5', claude: [], openCode: [], openCodeRevision: 7, removedDefaultNote: null,
    followDefaultName: 'The marketing team of the north', followOpenCodeName: 'Team', generalOpenCodeName: null,
  });
  assert.deepEqual(getLabels(view).slice(-2), [['↩ As in General · Claude'], ['As in General (OpenCode · Team)']]);
  assert.deepEqual(getData(view).slice(-2), [['acct_follow'], ['acct_followoc']]);
  assert.ok(view.text.startsWith('👤 This topic runs on: OpenCode «Second» · openai/gpt-5.5\nIn General: Claude · The marketing team of the north\n\n'), view.text);
});

test('➕: the providers in OpenCode\'s order (its featured ones first, the rest by name); the menu shows the featured ones, More providers… only when others exist; pages of 10 by name, clamped, with arrows that stay put at the ends', () => {
  const providers = listAddMenuProviders({
    providers: [
      { id: 'zeta', name: 'Zeta', source: null, env: [] },
      { id: 'openrouter', name: 'OpenRouter', source: null, env: [] },
      { id: 'alpha', name: 'Alpha', source: null, env: [] },
      { id: 'claude-agent', name: 'Claude Agent', source: null, env: [] },
      { id: 'opencode', name: 'OpenCode Zen', source: null, env: [] },
    ],
    connected: [],
  });
  assert.deepEqual(providers.map(({ id, isFeatured }) => `${id}${isFeatured ? '*' : ''}`), ['opencode*', 'openrouter*', 'claude-agent*', 'alpha', 'zeta']);
  assert.deepEqual(listAddMenuProviders(null).map(({ id, isFeatured }) => `${id}${isFeatured ? '*' : ''}`), ['opencode*', 'openai*', 'github-copilot*', 'google*', 'anthropic*', 'openrouter*', 'vercel*'], 'no catalog: the featured providers, without the one only OpenCode 2 has');
  const menu = buildAddMenuView(providers);
  assert.deepEqual(getData(menu), [['acct_add'], ['acct_addapi'], ['acct_addp_0'], ['acct_addp_1'], ['acct_addp_2'], ['acct_addpg_0'], ['acct_octype'], ['acct_back']]);
  assert.deepEqual(getData(buildAddMenuView(providers.slice(0, 2))).flat().includes('acct_addpg_0'), false);

  const many = Array.from({ length: 23 }, (_, index) => ({ id: `p${index}`, name: `P ${String(index).padStart(2, '0')}` }));
  const last = buildAddProvidersPageView(many, 9);
  assert.equal(last.text, '➕ OpenCode providers');
  assert.deepEqual(getLabels(last).slice(0, 3), [['P 20'], ['P 21'], ['P 22']], 'a page past the end is the last one');
  assert.deepEqual(getLabels(last)[3], ['◀', '3 / 3', '▶']);
  assert.deepEqual(getData(last)[3], ['acct_addpg_1', 'mdlnoop', 'mdlnoop']);
  assert.deepEqual(getData(buildAddProvidersPageView(many, 0))[10], ['mdlnoop', 'mdlnoop', 'acct_addpg_1']);
  assert.deepEqual(getData(last)[0], ['acct_addp_20'], 'a button keeps the provider\'s index in the message\'s list');
  assert.deepEqual(getData(buildAddProvidersPageView(many.slice(0, 3), 0)).slice(-2), [['acct_octype'], ['acct_addmenu']], 'one page: no arrows');
});

test('callbacks: every one under Telegram\'s 64 bytes; the retired buttons\' pattern takes the old words only, never a button of the redo', () => {
  const longId = 'a'.repeat(32);
  const view = buildAccountsMainView({
    isGeneral: false,
    current: 'x',
    claude: [{ row: buildClaudeRow({ name: longId, label: 'L' }), usageLines: [] }],
    openCode: Array.from({ length: 120 }, (_, index) => buildOpenCode(buildAccount({ id: `id${index}` }))),
    openCodeRevision: 123456789,
    removedDefaultNote: null,
    followDefaultName: null, followOpenCodeName: null, generalOpenCodeName: null,
  });
  for (const data of getData(view).flat()) assert.ok(Buffer.byteLength(data) <= 64, data);
  for (const data of [...getData(view).flat(), 'acct_ocsi_7_7', 'acct_ocrm_7_7', 'acct_ocrmok_7_7', 'acct_ocmg_7_7', 'acct_ocrn_7_7', 'acct_mgl', 'acct_mg_default', 'acct_addmenu', 'acct_addp_1', 'acct_addpg_1', 'acct_ocname_openrouter', 'acct_octype', 'acct_rm_work', 'acct_login_work']) {
    assert.equal(accountRetiredCallbackRe.test(data), false, data);
  }
  for (const retired of ['acct_addchatgpt', 'acct_chatgpt_use_second', 'acct_chatgpt_login_second', 'acct_chatgpt_default', 'acct_dc_1', 'acct_dcok_1', 'acct_dcre_1', 'acct_ocuse_1', 'acct_renmenu', 'acct_login_menu', 'acct_rm_menu']) {
    assert.equal(accountRetiredCallbackRe.test(retired), true, retired);
  }
});

test('a Claude account is «never probed» only with no sign-in answer and no email, and never when it is billed to the API', () => {
  const neverRead = { loggedIn: undefined, email: null, billing: null, subscriptionType: null };
  assert.equal(checkIsClaudeAccountNeverProbed(neverRead), true);
  assert.equal(checkIsClaudeAccountNeverProbed({ ...neverRead, email: 'me@example.com' }), false, 'an email was read');
  assert.equal(checkIsClaudeAccountNeverProbed({ ...neverRead, loggedIn: false }), false, 'a probe answered: signed out');
  assert.equal(checkIsClaudeAccountNeverProbed({ ...neverRead, loggedIn: true }), false);
  assert.equal(checkIsClaudeAccountNeverProbed({ ...neverRead, billing: 'api' }), false, 'an API key needs no sign-in');
});

test('added accounts that go around the machine\'s address: said ONCE for all of them, under the Claude accounts; an account\'s own screen says it for that one', () => {
  const machineSignIn = { variable: 'ANTHROPIC_BASE_URL', filePath: null, isAddressBypassed: true as const };
  const claude: ClaudeScreenAccount[] = [
    { row: buildClaudeRow(), usageLines: ['    ⏱ 5h 5%'] },
    { row: buildClaudeRow({ name: 'work', label: 'Work' }), machineSignIn, usageLines: ['    ⏱ 5h 7%'] },
    { row: buildClaudeRow({ name: 'team', label: 'Team' }), machineSignIn, usageLines: [] },
  ];
  const input = { isGeneral: false, current: 'Main', openCode: [], openCodeRevision: 1, removedDefaultNote: 'REMOVED', followDefaultName: null, followOpenCodeName: null, generalOpenCodeName: null };
  for (const locale of localeCodes) {
    const text = runWithLocale(locale, () => buildAccountsMainView({ ...input, claude })).text;
    assert.equal(text.split('ANTHROPIC_BASE_URL').length - 1, 1, `${locale}: ${text}`);
    assert.match(text, /Work — [^\n]*\n    ⏱ 5h 7%\n\n• Team — [^\n]*\n\nℹ️ [^\n]*ANTHROPIC_BASE_URL[^\n]*\n\nREMOVED\n/, `${locale}: ${text}`);
  }
  assert.match(runWithLocale('en', () => buildAccountsMainView({ ...input, claude })).text, /\nℹ️ Added accounts go straight to Anthropic, not through the address in ANTHROPIC_BASE_URL\.\n/);
  assert.doesNotMatch(runWithLocale('en', () => buildAccountsMainView({ ...input, claude: claude.slice(0, 1) })).text, /ℹ️/);
});

test('an account a setting of the machine signs in instead of: a line right under it says which one and where, on both screens', () => {
  const account: ClaudeScreenAccount = { row: buildClaudeRow(), machineSignIn: { variable: 'ANTHROPIC_AUTH_TOKEN', filePath: null }, usageLines: ['    ⏱ 5h 5%'] };
  const input = { isGeneral: false, current: 'Main', openCode: [], openCodeRevision: 1, removedDefaultNote: null, followDefaultName: null, followOpenCodeName: null, generalOpenCodeName: null };
  const main = runWithLocale('en', () => buildAccountsMainView({ ...input, claude: [account] })).text;
  assert.match(main, /\n    ⚠️ This machine sets ANTHROPIC_AUTH_TOKEN: Claude runs on it, not on this account's sign-in\.\n    ⏱ 5h 5%/);
  const own = runWithLocale('ru', () => buildClaudeAccountView({ ...account, machineSignIn: { variable: 'apiKeyHelper', filePath: path.join(os.homedir(), 'project', '.claude', 'settings.json') } })).text;
  assert.match(own, /\n    ⚠️ В ~\/project\/\.claude\/settings\.json задано apiKeyHelper: для Claude это важнее входа этого аккаунта\.\n    ⏱ 5h 5%/);
  assert.doesNotMatch(runWithLocale('en', () => buildAccountsMainView({ ...input, claude: [{ ...account, machineSignIn: null }] })).text, /This machine sets/);
  const around = runWithLocale('en', () => buildClaudeAccountView({ ...account, machineSignIn: { variable: 'ANTHROPIC_BASE_URL', filePath: null, isAddressBypassed: true } })).text;
  assert.match(around, /\n    ℹ️ This account goes straight to Anthropic, not through the address in ANTHROPIC_BASE_URL\.\n    ⏱ 5h 5%/);
});
