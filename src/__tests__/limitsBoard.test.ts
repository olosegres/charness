/**
 * The `/limits` switch board (`connectors/telegram/commands/limitsBoard.ts`) over its ports
 * (`commandModuleHarness.ts`: a real telegraf instance against the fake Bot API, the real state store, recording topic
 * sends). Pinned:
 *
 *   • WIRING — the command and the five buttons;
 *   • the screen: the message carries the usage block (the `/accounts` wording; the ChatGPT subscription beside the
 *     accounts), the two settings' state with the link to their screen and the caption «Choose the active model:»; the
 *     buttons are one full-width `[✓ ]<program> · <name>` per account / provider with no figure on them, «skip once» while a
 *     limit wait is armed; General's own caption;
 *   • an account the CLI REFUSED (signed out) stays on the board: its line `<name> — 🔑 sign-in expired` in the message and a `🔑 Claude · <name>` row whose
 *     button is the sign-in callback of `/accounts` (name baked in) — never a switch target, a topic's board and General's alike;
 *   • a tap in a topic: a Claude account goes through the `/accounts` pick (the outcome is the toast, `asked` has none),
 *     the ✓ row and an OpenCode provider open the shared model page (a provider with one model switches at once), a
 *     page pick goes through the switch path, a refusal stays on the page, anything else returns to the board;
 *   • a tap in General: a Claude row sets the default, an OpenCode row opens its models, and one of them — or «Not set» — is for all topics;
 *   • an unbound topic is refused; a tap on a message the board knows nothing about (or another chat's) never acts;
 *   • the old text verbs go to the `/limits_autoswitch` runner.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLimitsBoard } from '../connectors/telegram/commands/limitsBoard';
import type { SessionKey } from '../sessionKey';
import { buildSkipArmedRetryCallbackData } from '../utils/autoContinueOnLimit';
import type { FallbackChainEntry, FallbackDetection } from '../utils/fallbackChain';
import type { ClaudeProfileUsageView, ClaudeUsageSnapshot } from '../utils/claudeUsage';
import type { OperatorSwitchOutcome } from '../utils/operatorSwitchPlan';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

let harness: CommandHarness;
let isGeneralTopic = false;
/** Why General's OpenCode pick is refused; `null`: it is taken. */
let openCodeForAllRefusal: string | null = null;
let position: FallbackChainEntry | null = null;
/** The named OpenCode login the topic runs on. */
let topicOpenCodeLogin: string | undefined;
let armedFireAt: number | null = null;
const usageRefreshes: Array<{ maxAgeMs?: number }> = [];
const claudePicks: Array<{ key: SessionKey; isGeneral: boolean; name: string }> = [];
let claudePickLine: string | null = '✅ Claude account for this topic: work.';
const operatorSwitches: Array<{ key: SessionKey; to: FallbackChainEntry }> = [];
/** The stand-in bot's confirmation line of a switch is long on purpose: the board must answer with its OWN short toast, not with this. */
const longSwitchLine = `Model: stub ${'(the /model reply with the effort note) '.repeat(4)}`;
let operatorOutcome: OperatorSwitchOutcome = { kind: 'switched', text: longSwitchLine, label: 'stub label' };
const autoSwitchRuns: Array<{ verb: string; value: string; usageKey: string }> = [];
/** The topics the stand-in limit-reminders module was asked to open its picker in. */
const openedReminderPickers: SessionKey[] = [];
/** What the stand-in bot does after a successful pick: the topic is now where it was sent. */
let followPicks = true;
/** What the stand-in bot does with a pick in General: the instance default becomes that account (as the real one does, after re-spawning every session). */
let generalPickSetsDefault = false;

const nowMs = Date.now();
const inHours = (hours: number): string => new Date(nowMs + hours * 3_600_000).toISOString();
const snapshot = (session: number, weekly: number, isStale = false): ClaudeUsageSnapshot => ({
  fetchedAt: new Date(nowMs).toISOString(),
  source: 'api',
  buckets: [
    { kind: 'session', percent: session, resetsAt: inHours(3), scopeModel: null },
    { kind: 'weekly_all', percent: weekly, resetsAt: inHours(96), scopeModel: null },
  ],
  ...(isStale ? { isStale: true } : {}),
});

/** The CLI refused the account on a turn (its login expired): `loggedIn` is `false` while that stands, as the usage views build it. */
const signedOutRefusal = { loggedIn: false, authRefusal: { at: new Date(nowMs).toISOString(), reason: 'signedOut' } } satisfies Partial<ClaudeProfileUsageView>;

function buildProfile(name: string, overrides: Partial<ClaudeProfileUsageView> = {}): ClaudeProfileUsageView {
  return { name, configDir: null, loggedIn: true, email: `${name}@example.com`, subscriptionType: 'max', usage: undefined, limitedUntil: null, billing: null, creditExhaustedAt: null, ...overrides };
}

const manyModels = Array.from({ length: 12 }, (_, index) => `openrouter/model-${index + 1}`);

let detection: FallbackDetection;
function resetDetection(): void {
  detection = {
    claudeProfiles: [buildProfile('perf', { usage: snapshot(5, 78) }), buildProfile('default', { limitedUntil: inHours(2) })],
    openCodeModels: ['openai/gpt-5', 'openai/gpt-5-mini', ...manyModels, 'solo/only-model'],
    recentOpenCodeModels: [],
    openCodeLimits: { 'openai/gpt-5-mini': inHours(3) },
  };
}

const claudePerf = (model: string | null = 'opus'): FallbackChainEntry => ({ backend: 'claude', profile: 'perf', model });

async function openBoard(): Promise<{ messageId: number; labels: string[]; data: string[]; text: string }> {
  await harness.runCommand('limits');
  const sent = harness.replies.at(-1);
  return { messageId: sent!.messageId!, labels: harness.getKeyboardLabels(sent).flat(), data: harness.getKeyboardData(sent).flat(), text: sent?.text ?? '' };
}

/**
 * The data of a board row's button on the message's latest drawing (`prefix` `lim_c` / `lim_o`): the highest revision any drawing of the
 * message carried (`0` for a message with none) and the index.
 */
function row(messageId: number, prefix: 'lim_c' | 'lim_o', index: number): string {
  const revisions = [...harness.replies, ...harness.edits]
    .filter((sent) => sent.messageId === messageId)
    .flatMap((sent) => harness.getKeyboardData(sent).flat())
    .map((data) => Number(/^lim_[co]_(\d+)_\d+$/.exec(data)?.[1] ?? 0));
  return `${prefix}_${Math.max(0, ...revisions)}_${index}`;
}

function lastEdit(): { text: string; labels: string[][]; data: string[][] } {
  const edit = harness.edits.at(-1);
  return { text: edit?.text ?? '', labels: harness.getKeyboardLabels(edit), data: harness.getKeyboardData(edit) };
}

/** The stand-in usage of an OpenCode account, keyed `<account or default>/<provider>`. */
const openCodeUsage = new Map<string, ClaudeUsageSnapshot>();
const openCodeSignIns: Array<{ key: SessionKey; account: string }> = [];

describe('limitsBoard: /limits over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    resetDetection();
    const board = createLimitsBoard({
      ...harness.core,
      checkIsGeneral: () => isGeneralTopic,
      getInstanceTimezone: () => 'UTC',
      refreshUsage: async (options) => { usageRefreshes.push(options); },
      detectFallbackOptions: async () => detection,
      getTopicPosition: () => position,
      getTopicOpenCodeLogin: () => topicOpenCodeLogin,
      pickClaudeAccount: async (key, isGeneral, name) => {
        claudePicks.push({ key, isGeneral, name });
        if (followPicks && !isGeneral) position = { backend: 'claude', profile: name, model: null };
        if (generalPickSetsDefault && isGeneral) await harness.state.setClaudeProfileGlobalDefault(name);
        return claudePickLine;
      },
      setOpenCodeForAllTopics: async (generalKey, choice) => {
        if (openCodeForAllRefusal !== null) return openCodeForAllRefusal;
        await harness.state.setOpenCodeForAllTopics(generalKey, choice, []);
        return null;
      },
      switchTopicByOperator: async (key, to) => {
        operatorSwitches.push({ key, to });
        if (operatorOutcome.kind === 'switched') position = to;
        return operatorOutcome;
      },
      listClaudeModels: async () => ['fable', 'opus', 'sonnet', 'haiku'],
      runAutoSwitchCommand: async (_key, verb, value, usageKey) => { autoSwitchRuns.push({ verb, value, usageKey }); },
      getArmedLimitRetryFireAt: () => armedFireAt,
      openRemindersPicker: async (key) => { openedReminderPickers.push(key); },
      getOpenCodeAccountUsage: ({ provider, account }) => ({ usage: openCodeUsage.get(`${account ?? 'default'}/${provider}`) }),
      startOpenCodeAccountSignIn: async (key, account) => { openCodeSignIns.push({ key, account }); },
      peekOpenCodeProviderCatalog: async () => null,
      // No per-account cap here: the S3 line is `limitsBoardPlan.test.ts`'s.
      getAccountPlaces: () => null,
    });
    board.registerLimitsBoardCommands();
    board.registerLimitsBoardCallbacks();
    await harness.state.setBinding(harness.key, 'folder');
  });

  after(async () => {
    await harness.stop();
  });

  it('registers /limits and its eight buttons', () => {
    assert.deepEqual(harness.registeredCommandNames, ['limits']);
    assert.deepEqual(harness.registeredActionPatterns, [
      String(/^lim_c_(\d{1,9})_(\d{1,3})$/),
      String(/^lim_o_(\d{1,9})_(\d{1,3})$/),
      String(/^lim_[co]_\d{1,3}$/),
      String(/^lim_pg_(\d{1,3})$/),
      String(/^lim_m_(\d{1,3})$/),
      'lim_unset',
      'lim_back',
      'lim_rem',
    ]);
  });

  it('a topic\'s board: the usage block, the settings with the link to their screen, the caption; one full-width name-only button per account and provider, the ✓ on the row the topic runs on', async () => {
    position = claudePerf();
    const board = await openBoard();
    const [heading, perfLine, defaultLine, settingsLine, caption] = board.text.split('\n\n');
    assert.equal(heading, 'Usage (% used)');
    assert.equal(perfLine, 'perf — ⏱ 5h 5% 🔄 in 3h · week 78% 🔄 in 4d');
    assert.match(defaultLine, /^default — ⛔ at its limit until (?:[A-Z][a-z]{2} )?\d{2}:\d{2}$/);
    assert.equal(settingsLine, '🔁 Auto switch: ON (as in General) · ⏳ Wait for reset: ON (as in General) — /limits_autoswitch');
    assert.equal(caption, 'Choose the active model:');
    assert.equal(board.text.split('\n\n').length, 5, 'nothing else: no legend, no ⚠️ line; each entry one blank line from the next');
    assert.equal(board.text.split('\n').length, 9);
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).map((row) => row.length), [1, 1, 1, 1, 1], 'one button per row');
    assert.deepEqual(board.labels, ['✓ Claude · perf', 'Claude · default', 'OpenCode · openai', 'OpenCode · openrouter', 'OpenCode · solo'], 'the name only: no figure, no reset, no ⛔, no model — and no reminders row');
    assert.deepEqual(board.data, [row(board.messageId, 'lim_c', 0), row(board.messageId, 'lim_c', 1), row(board.messageId, 'lim_o', 2), row(board.messageId, 'lim_o', 3), row(board.messageId, 'lim_o', 4)]);
    assert.deepEqual(usageRefreshes.at(-1), { maxAgeMs: 60_000 }, 'the usage is refreshed on demand when the screen opens');
  });

  it('a signed-out account stays on the board: its line `<name> — 🔑 sign-in expired` in the message and a 🔑 row that carries the /accounts sign-in callback with its name — in a topic and in General', async () => {
    detection = { ...detection, claudeProfiles: [buildProfile('perf', { usage: snapshot(5, 78) }), buildProfile('out', signedOutRefusal), buildProfile('default')] };
    position = claudePerf();
    try {
      const topicBoard = await openBoard();
      assert.deepEqual(topicBoard.text.split('\n\n').slice(0, 3), ['Usage (% used)', 'perf — ⏱ 5h 5% 🔄 in 3h · week 78% 🔄 in 4d', 'out — 🔑 sign-in expired']);
      assert.deepEqual(topicBoard.labels.slice(0, 3), ['✓ Claude · perf', '🔑 Claude · out', 'Claude · default']);
      assert.deepEqual(topicBoard.data.slice(0, 3), [row(topicBoard.messageId, 'lim_c', 0), 'acct_signin_out', row(topicBoard.messageId, 'lim_c', 2)], 'the signed-out row bakes the name into the sign-in callback; the others keep indexing the snapshot');
      assert.equal(topicBoard.data.every((callbackData) => Buffer.byteLength(callbackData) <= 64), true);

      isGeneralTopic = true;
      const generalBoard = await openBoard();
      assert.deepEqual(generalBoard.labels.slice(0, 3), ['Claude · perf', '🔑 Claude · out', '✓ Claude · default'], 'General lists it too (the ✓ is the default account)');
      assert.equal(generalBoard.text.split('\n\n')[2], 'out — 🔑 sign-in expired');
    } finally {
      isGeneralTopic = false;
      resetDetection();
    }
  });

  it('a signed-out account alone is still a board: its line under the heading and its row — it never vanishes', async () => {
    detection = { ...detection, claudeProfiles: [buildProfile('out', signedOutRefusal)], openCodeModels: [] };
    try {
      const board = await openBoard();
      assert.equal(board.text.split('\n\n').slice(0, 2).join('\n\n'), 'Usage (% used)\n\nout — 🔑 sign-in expired');
      assert.deepEqual(board.labels, ['🔑 Claude · out']);
    } finally {
      resetDetection();
    }
  });

  it('an account its organization turned off is told in the message with no row — a sign-in does not mend it, so there is no button to tap; one refused by the API keeps its 🔑 row', async () => {
    const refusedFor = (reason: 'orgDisabled' | 'rejected') => ({ loggedIn: false, authRefusal: { at: new Date(nowMs).toISOString(), reason } }) satisfies Partial<ClaudeProfileUsageView>;
    detection = { ...detection, claudeProfiles: [buildProfile('perf'), buildProfile('org', refusedFor('orgDisabled')), buildProfile('bare', refusedFor('rejected'))], openCodeModels: [] };
    position = claudePerf();
    try {
      const board = await openBoard();
      assert.deepEqual(board.text.split('\n\n').slice(0, 3), ['Usage (% used)', 'org — 🚫 its organization turned it off', 'bare — 🔑 refused by the API (401/403)']);
      assert.deepEqual(board.labels, ['✓ Claude · perf', '🔑 Claude · bare'], 'the organization\'s account has no row at all');
      assert.deepEqual(board.data, [row(board.messageId, 'lim_c', 0), 'acct_signin_bare']);
    } finally {
      resetDetection();
    }
  });

  // The detection here is already the degraded one (no named logins, no plans); the catch that degrades an unreadable profiles directory
  // into it lives in `bot.ts`, which this test does not reach.
  it('a detection with no named logins and no plans still shows Claude usage and the store login\'s brand-only ChatGPT usage', async () => {
    detection = { ...detection, openCodeAccounts: [], openCodePlans: new Map() };
    openCodeUsage.set('default/openai', snapshot(12, 40));
    try {
      const { text } = await openBoard();
      assert.match(text, /perf — ⏱ 5h 5%/);
      assert.match(text, /openai \(ChatGPT\) — ⏱ 5h 12%/);
    } finally {
      openCodeUsage.clear();
      resetDetection();
    }
  });

  it('every ChatGPT login\'s usage follows the accounts\' in the message, the store login and a named one each its own entry; an account the pollers recorded no usage for has none', async () => {
    position = claudePerf();
    detection = { ...detection, openCodeAccounts: [{ id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/gpt-5'] }] };
    openCodeUsage.set('default/openai', snapshot(12, 40));
    const weekly = snapshot(0, 1);
    openCodeUsage.set('second/openai', { ...weekly, buckets: weekly.buckets.slice(1) });
    const openCodePlans = new Map([['opencode:default/openai', 'team'], ['opencode:second/openai', 'Pro']]);
    detection = { ...detection, openCodePlans };
    try {
      const board = await openBoard();
      const entries = board.text.split('\n\n');
      assert.deepEqual(entries.slice(3, 5), ['openai (ChatGPT team) — ⏱ 5h 12% 🔄 in 3h · week 40% 🔄 in 4d', 'second (ChatGPT Pro) — ⏱ 5h — · week 1% 🔄 in 4d']);
      openCodePlans.clear();
      assert.match((await openBoard()).text, /second \(ChatGPT\) — ⏱ 5h — · week 1%/);
      assert.equal(entries.some((entry) => entry.startsWith('openrouter')), false);
      assert.deepEqual(board.labels.slice(2, 6), ['OpenCode · openai', 'OpenCode · second · openai', 'OpenCode · openrouter', 'OpenCode · solo'], 'the buttons carry none of it');
    } finally {
      openCodeUsage.clear();
      resetDetection();
    }
  });

  it('a tap queued from an older drawing of the board is out of date once the board was redrawn on a changed list: it never opens or moves onto the account that took that place', async () => {
    position = claudePerf();
    operatorSwitches.length = 0;
    const board = await openBoard();
    const oldOpenAi = row(board.messageId, 'lim_o', 2);
    // Another topic removes the account «default»: in the next drawing openrouter takes openai's place (index 2).
    detection = { ...detection, claudeProfiles: detection.claudeProfiles.filter(({ name }) => name !== 'default') };
    try {
      await harness.tapButton(board.messageId, 'lim_back');
      assert.equal(lastEdit().labels[2][0], 'OpenCode · openrouter', 'the redrawn board has another account at that place');
      await harness.tapButton(board.messageId, oldOpenAi);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.equal(operatorSwitches.length, 0, 'nothing moved');
      assert.equal(lastEdit().text.includes('pick the model'), false, 'no model page opened');
    } finally {
      resetDetection();
    }
  });

  it('a signed-in named login whose models cannot be read has no row (a tap could only answer «out of date»); a store provider without models has none either', async () => {
    detection = { ...detection, openCodeAccounts: [{ id: 'broken', provider: 'openai', isSignedIn: true, models: [] }] };
    try {
      const board = await openBoard();
      assert.equal(board.labels.some((label) => label.includes('broken')), false);
    } finally {
      resetDetection();
    }
  });

  it('a named login\'s row opens ITS model page (its own catalog), and the pick moves the topic onto that login; a named login without its sign-in is a 🔑 row whose tap signs it in', async () => {
    position = claudePerf();
    detection = {
      ...detection,
      openCodeAccounts: [
        { id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/gpt-5', 'openai/o3'] },
        { id: 'off', provider: 'openai', isSignedIn: false, models: [] },
      ],
    };
    operatorSwitches.length = 0;
    openCodeSignIns.length = 0;
    try {
      const board = await openBoard();
      assert.deepEqual(board.labels.slice(2, 5), ['OpenCode · openai', '🔑 OpenCode · off · openai', 'OpenCode · second · openai']);
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 3));
      assert.deepEqual(openCodeSignIns, [{ key: harness.key, account: 'off' }]);
      assert.equal(operatorSwitches.length, 0, 'a sign-in row never moves the topic');
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 4));
      assert.deepEqual(lastEdit().labels.slice(0, 2).map((row) => row[0]), ['gpt-5', 'o3'], 'the login\'s own models');
      await harness.tapButton(board.messageId, 'lim_m_1');
      assert.deepEqual(operatorSwitches.at(-1)?.to, { backend: 'opencode', providerId: 'openai', modelId: 'o3', account: 'second' });
    } finally {
      resetDetection();
    }
  });

  it('with no figure and no limit anywhere there is no usage block and no heading: the message is the settings and the caption', async () => {
    detection = { ...detection, claudeProfiles: [buildProfile('perf'), buildProfile('default')] };
    position = claudePerf();
    try {
      const board = await openBoard();
      assert.equal(board.text, '🔁 Auto switch: ON (as in General) · ⏳ Wait for reset: ON (as in General) — /limits_autoswitch\n\nChoose the active model:');
    } finally {
      resetDetection();
    }
  });

  it('the settings line says where each value comes from: nothing after the topic\'s own value', async () => {
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, false);
    await harness.state.setAutoContinueOnLimitOverride(harness.key, false);
    try {
      assert.match((await openBoard()).text, /\n🔁 Auto switch: OFF · ⏳ Wait for reset: OFF — \/limits_autoswitch\n/);
      await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, null);
      assert.match((await openBoard()).text, /\n🔁 Auto switch: ON \(as in General\) · ⏳ Wait for reset: OFF — \/limits_autoswitch\n/);
    } finally {
      await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, null);
      await harness.state.setAutoContinueOnLimitOverride(harness.key, null);
    }
  });

  it('usage that is out of date carries the `/accounts` stale marker in the message and nothing on its button; «skip once» only while a limit wait is armed', async () => {
    detection = { ...detection, claudeProfiles: [buildProfile('perf', { usage: snapshot(5, 78, true) }), buildProfile('default')] };
    const unarmed = await openBoard();
    assert.equal(unarmed.text.split('\n\n')[1], 'perf — ⏱ 5h 5% 🔄 in 3h · week 78% 🔄 in 4d (stale)');
    assert.equal(unarmed.data.some((data) => data.startsWith('acl_skip_')), false, 'no skip button while no wait is armed');
    armedFireAt = nowMs + 3_600_000;
    try {
      const board = await openBoard();
      assert.equal(board.labels[0], '✓ Claude · perf', 'no ⚠️ on the button');
      assert.equal(board.data.at(-1), buildSkipArmedRetryCallbackData(armedFireAt), 'the skip button is the last row');
      assert.equal(board.labels.at(-1), '⏭ Skip once');
      assert.equal(board.labels.at(-2), 'OpenCode · solo', 'it sits right under the accounts: no reminders row');
    } finally {
      armedFireAt = null;
      resetDetection();
    }
  });

  it('the reminders row left the board (its setting lives on /limits_autoswitch); an older board\'s reminders row still opens the picker in the topic and touches nothing else', async () => {
    position = claudePerf();
    claudePicks.length = 0;
    operatorSwitches.length = 0;
    openedReminderPickers.length = 0;
    const board = await openBoard();
    assert.equal(board.data.includes('lim_rem'), false);
    const messagesBefore = harness.replies.length;
    await harness.tapButton(board.messageId, 'lim_rem');
    assert.deepEqual(openedReminderPickers, [harness.key]);
    assert.equal(harness.replies.length, messagesBefore, 'the module opens the picker; the board sends nothing of its own');
    assert.deepEqual([claudePicks, operatorSwitches], [[], []], 'no account was touched');
  });

  it('a tap on another Claude account is the `/accounts` pick: its line is the toast and the board re-renders with the ✓ moved', async () => {
    position = claudePerf();
    claudePicks.length = 0;
    const board = await openBoard();
    claudePickLine = '✅ Claude account for this topic: default. The running session was restarted under it — same conversation.';
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_c', 1));
    assert.deepEqual(claudePicks, [{ key: harness.key, isGeneral: false, name: 'default' }]);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), claudePickLine);
    const rerender = lastEdit();
    assert.equal(harness.edits.at(-1)?.messageId, board.messageId);
    assert.equal(rerender.labels[0][0], 'Claude · perf', 'the old row lost its ✓');
    assert.match(rerender.labels[1][0], /^✓ Claude · default/);
    claudePickLine = '✅ Claude account for this topic: work.';
  });

  it('a pick that asked the hand-over question answers with no toast', async () => {
    position = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' };
    const board = await openBoard();
    claudePickLine = null;
    followPicks = false;
    try {
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_c', 0));
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '');
    } finally {
      claudePickLine = '✅ Claude account for this topic: work.';
      followPicks = true;
    }
  });

  it('the ✓ Claude row opens the model page of the topic\'s account: the CLI aliases on one page, ✓ on the running one, the pick goes through the switch path and returns to the board', async () => {
    position = claudePerf('claude-opus-4-1');
    operatorSwitches.length = 0;
    claudePicks.length = 0;
    const board = await openBoard();
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_c', 0));
    assert.deepEqual(claudePicks, [], 'the ✓ row is not a switch');
    const page = lastEdit();
    assert.equal(page.text, 'Claude · perf — pick the model for this topic:');
    assert.deepEqual(page.labels, [['Fable'], ['Opus ✓'], ['Sonnet'], ['Haiku'], ['⬅️ Back']]);
    assert.deepEqual(page.data, [['lim_m_0'], ['lim_m_1'], ['lim_m_2'], ['lim_m_3'], ['lim_back']]);
    await harness.tapButton(board.messageId, 'lim_m_2');
    assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'claude', profile: 'perf', model: 'sonnet' } }]);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '✅ This topic runs on stub label.', 'the short locked toast, not the route\'s long line');
    assert.match(lastEdit().text, /Choose the active model:$/, 'back on the board');
  });

  it('a topic held on an exact version sees that version on the model page, with the ✓, and what the short names stand for now', async () => {
    position = claudePerf('claude-opus-5-5');
    await harness.state.setClaudeModelChoice(harness.key, 'claude-opus-5-5');
    harness.state.setClaudeModels({ accounts: { perf: { claudeCodeVersion: null, isOtherProvider: false, versions: { opus: 'claude-opus-5-6', haiku: 'claude-haiku-5-5' } } }, seen: [] });
    try {
      const board = await openBoard();
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_c', 0));
      const page = lastEdit();
      assert.equal(page.text, 'Claude · perf — pick the model for this topic:\nCurrent versions: Opus 5.6 · Haiku 5.5');
      assert.deepEqual(page.labels, [['Fable'], ['Opus'], ['Sonnet'], ['Haiku'], ['Opus 5.5 ✓'], ['⬅️ Back']]);
    } finally {
      await harness.state.setClaudeModelChoice(harness.key, null);
      harness.state.setClaudeModels({ accounts: {}, seen: [] });
    }
  });

  it('an OpenCode provider opens the shared model page: its models, the ⛔ mark on a limited one, ✓ on the topic\'s model; a pick switches and returns to the board', async () => {
    position = claudePerf();
    operatorSwitches.length = 0;
    const board = await openBoard();
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2)); // openai
    const page = lastEdit();
    assert.equal(page.text, 'OpenCode · openai — pick the model for this topic:');
    assert.equal(page.labels[0][0], 'gpt-5');
    assert.match(page.labels[1][0], /^gpt-5-mini ⛔ \d{2}:\d{2}$|^gpt-5-mini ⛔ [A-Z][a-z]{2} \d{2}:\d{2}$/, 'the limited model carries its reset');
    assert.deepEqual(page.data, [['lim_m_0'], ['lim_m_1'], ['lim_back']]);
    await harness.tapButton(board.messageId, 'lim_m_1');
    assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5-mini' } }]);
    assert.equal(lastEdit().labels[2][0], '✓ OpenCode · openai', 'back on the board, the ✓ moved (the model is not on the button)');
  });

  it('a long provider list pages ten to a page, and a pick on page two is the model of the WHOLE list', async () => {
    position = claudePerf();
    operatorSwitches.length = 0;
    const board = await openBoard();
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 3)); // openrouter
    const first = lastEdit();
    assert.equal(first.labels.length, 10 + 2);
    assert.deepEqual(first.data[10], ['mdlnoop', 'lim_pg_1']);
    await harness.tapButton(board.messageId, 'lim_pg_1');
    const second = lastEdit();
    assert.deepEqual(second.labels, [['model-11'], ['model-12'], ['⬅️ Prev', '2/2'], ['⬅️ Back']]);
    assert.deepEqual(second.data.slice(2), [['lim_pg_0', 'mdlnoop'], ['lim_back']]);
    assert.deepEqual(second.data[0], ['lim_m_10']);
    await harness.tapButton(board.messageId, 'lim_m_11');
    assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'openrouter', modelId: 'model-12' } }]);
  });

  it('a refusal stays on the page with its error as the toast; an asked question (no toast) returns to the board', async () => {
    position = claudePerf();
    const board = await openBoard();
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2));
    operatorOutcome = { kind: 'refused', text: '⚠️ Model change failed: nope' };
    try {
      const editsBefore = harness.edits.length;
      await harness.tapButton(board.messageId, 'lim_m_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '⚠️ Model change failed: nope');
      assert.equal(harness.edits.length, editsBefore, 'the page stays');
      operatorOutcome = { kind: 'asked' };
      await harness.tapButton(board.messageId, 'lim_m_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '');
      assert.match(lastEdit().text, /Choose the active model:$/);
    } finally {
      operatorOutcome = { kind: 'switched', text: longSwitchLine, label: 'stub label' };
    }
  });

  it('the ✓ OpenCode row opens its provider\'s page with the topic\'s model marked; a provider with ONE model switches at once, unless the topic is on it', async () => {
    position = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' };
    operatorSwitches.length = 0;
    const board = await openBoard();
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2));
    assert.equal(lastEdit().labels[0][0], 'gpt-5 ✓');
    assert.deepEqual(operatorSwitches, []);

    position = claudePerf();
    const again = await openBoard();
    await harness.tapButton(again.messageId, row(again.messageId, 'lim_o', 4)); // solo: one model
    assert.deepEqual(operatorSwitches, [{ key: harness.key, to: { backend: 'opencode', providerId: 'solo', modelId: 'only-model' } }]);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '✅ This topic runs on stub label.', 'the short locked toast, not the route\'s long line');

    position = { backend: 'opencode', providerId: 'solo', modelId: 'only-model' };
    operatorSwitches.length = 0;
    const here = await openBoard();
    await harness.tapButton(here.messageId, row(here.messageId, 'lim_o', 4));
    assert.deepEqual(operatorSwitches, []);
    assert.equal(lastEdit().labels[0][0], 'only-model ✓');
  });

  it('General: the board says its rows are for all topics, a Claude row sets that account, an OpenCode row opens the models to pick one for all topics', async () => {
    isGeneralTopic = true;
    claudePicks.length = 0;
    operatorSwitches.length = 0;
    try {
      const board = await openBoard();
      const [heading, , , settingsLine, caption] = board.text.split('\n\n');
      assert.equal(heading, 'Usage (% used)', 'the usage block is on the General board too');
      assert.equal(settingsLine, 'Defaults for all topics: 🔁 Auto switch: ON · ⏳ Wait for reset: ON — /limits_autoswitch');
      assert.equal(caption, 'Accounts for all topics, Claude and OpenCode separately:');
      assert.deepEqual(board.labels, ['Claude · perf', '✓ Claude · default', 'OpenCode · openai', 'OpenCode · openrouter', 'OpenCode · solo'], 'General has no reminders row either');
      assert.equal(board.labels[1].startsWith('✓ Claude · default'), true, 'the default account carries the ✓');
      claudePickLine = '✅ Claude account for all topics: perf.';
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_c', 0));
      assert.deepEqual(claudePicks, [{ key: harness.key, isGeneral: true, name: 'perf' }]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), claudePickLine);
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2)); // openai: two models, a page
      assert.equal(lastEdit().text, 'OpenCode · openai — pick the model for all topics:');
      assert.deepEqual(lastEdit().data, [['lim_m_0'], ['lim_m_1'], ['lim_back']], 'nothing chosen yet: no «Not set»');
      openCodeForAllRefusal = '«Work» is being removed.';
      await harness.tapButton(board.messageId, 'lim_m_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), openCodeForAllRefusal, 'an account on its way out is no pick');
      assert.equal(harness.state.getTopicDefaults().openCode, undefined);
      openCodeForAllRefusal = null;
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2));
      await harness.tapButton(board.messageId, 'lim_m_0');
      assert.deepEqual(harness.state.getTopicDefaults().openCode, { model: 'openai/gpt-5' });
      assert.equal(
        harness.fakeTelegram.callbackAnswers.at(-1),
        '✅ OpenCode for all topics: openai · gpt-5\nTopics with a choice of their own keep it, the others move with their next message.',
      );
      assert.equal(lastEdit().labels[2][0], '✓ OpenCode · openai', 'back on the board, with a ✓ of its own');
      assert.match(lastEdit().labels[1][0], /^✓ Claude · default/, 'the Claude ✓ stays beside it');
      assert.ok(lastEdit().text.endsWith('\n\nOpenCode for all topics: openai · gpt-5\nAccounts for all topics, Claude and OpenCode separately:'), 'the chosen model is on the screen');

      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2));
      assert.deepEqual(lastEdit().labels.map(([label]) => label), ['gpt-5 ✓', 'gpt-5-mini ⛔ ' + lastEdit().labels[1][0].split('⛔ ')[1], 'Not set', '⬅️ Back']);
      await harness.tapButton(board.messageId, 'lim_unset');
      assert.equal(harness.state.getTopicDefaults().openCode, undefined);
      assert.equal(
        harness.fakeTelegram.callbackAnswers.at(-1),
        '✅ OpenCode for all topics: not set. New conversations run its own default, started ones keep what they run.',
      );
      assert.equal(lastEdit().labels[2][0], 'OpenCode · openai', 'the ✓ is gone');
      assert.ok(!lastEdit().text.includes('OpenCode for all topics'), 'and so is the line');

      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 4)); // one model only: chosen at once
      assert.deepEqual(harness.state.getTopicDefaults().openCode, { model: 'solo/only-model' });
      assert.equal(lastEdit().labels[4][0], '✓ OpenCode · solo');
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 4)); // ticked: its page, where «Not set» is
      assert.deepEqual(lastEdit().data, [['lim_m_0'], ['lim_unset'], ['lim_back']]);
      assert.deepEqual(operatorSwitches, [], 'General moves no conversation of its own to OpenCode');
    } finally {
      await harness.state.setOpenCodeForAllTopics(harness.key, null, []);
      isGeneralTopic = false;
      claudePickLine = '✅ Claude account for this topic: work.';
    }
  });

  it('an account signed out since the board was drawn is never chosen for all topics', async () => {
    isGeneralTopic = true;
    detection = { ...detection, openCodeAccounts: [{ id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/o3'] }] };
    try {
      const board = await openBoard();
      const secondRow = board.labels.indexOf('OpenCode · second · openai') - 2;
      assert.ok(secondRow >= 0, 'precondition: the account has its row');
      detection = { ...detection, openCodeAccounts: [{ id: 'second', provider: 'openai', isSignedIn: false, models: ['openai/o3'] }] };
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', secondRow + 2));
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.equal(harness.state.getTopicDefaults().openCode, undefined);
      assert.ok(lastEdit().labels.flat().includes('🔑 OpenCode · second · openai'), 'it is redrawn as a sign-in');
      await harness.state.setOpenCodeForAllTopics(harness.key, { account: 'second' }, []);
      const generalBoard = await openBoard();
      assert.ok(generalBoard.labels.includes('✓ 🔑 OpenCode · second · openai'), 'the account for all topics, no model chosen there yet');
      await harness.state.setOpenCodeForAllTopics(harness.key, null, []);
      isGeneralTopic = false;
      position = null;
      topicOpenCodeLogin = 'second';
      const topicBoard = await openBoard();
      assert.ok(topicBoard.labels.includes('✓ 🔑 OpenCode · second · openai'), 'the account the topic was moved to');
      assert.match(topicBoard.text, /second — 🔑 not signed in/);
    } finally {
      resetDetection();
      isGeneralTopic = false;
      topicOpenCodeLogin = undefined;
    }
  });

  it('a toast that comes too late (a slow pick: the default change re-spawns every live topic) never skips the re-render: the ✓ moves and the confirmation is posted in the topic instead', async () => {
    harness.fakeTelegram.isCallbackAnswerExpired = true;
    await harness.state.upsertClaudeProfileRecord('perf', { loggedIn: true }); // the default can only be a profile the state knows
    try {
      // General: the board must show the NEW default, not the one it was drawn with.
      isGeneralTopic = true;
      generalPickSetsDefault = true;
      claudePickLine = '✅ Claude account for all topics: perf.';
      const general = await openBoard();
      assert.match(general.labels[1], /^✓ Claude · default/, 'precondition: the board was drawn with the old default');
      let repliesBefore = harness.replies.length;
      await harness.tapButton(general.messageId, row(general.messageId, 'lim_c', 0)); // perf
      assert.equal(harness.state.getClaudeProfileGlobalDefault(), 'perf');
      assert.match(lastEdit().labels[0][0], /^✓ Claude · perf/, 'the board was re-rendered with the new default');
      assert.equal(harness.edits.at(-1)?.messageId, general.messageId);
      assert.equal(harness.replies[repliesBefore]?.text, claudePickLine, 'the toast could not be shown: the confirmation is a message');
      await harness.state.setClaudeProfileGlobalDefault('default');
      generalPickSetsDefault = false;
      isGeneralTopic = false;

      // A topic: the switch lands, the board re-renders with the ✓ moved.
      position = claudePerf();
      claudePickLine = '✅ Claude account for this topic: default.';
      const topic = await openBoard();
      repliesBefore = harness.replies.length;
      await harness.tapButton(topic.messageId, row(topic.messageId, 'lim_c', 1)); // default
      assert.match(lastEdit().labels[1][0], /^✓ Claude · default/);
      assert.equal(harness.replies[repliesBefore]?.text, claudePickLine);

      // A model pick on a page (the shared model page): the switch lands, the board returns.
      position = claudePerf();
      operatorSwitches.length = 0;
      const page = await openBoard();
      await harness.tapButton(page.messageId, row(page.messageId, 'lim_c', 0)); // the ✓ row opens its model page
      assert.equal(lastEdit().text, 'Claude · perf — pick the model for this topic:');
      await harness.tapButton(page.messageId, 'lim_m_2'); // sonnet
      assert.equal(operatorSwitches.length, 1);
      assert.match(lastEdit().text, /Choose the active model:$/, 'back on the board');

      // The «out of date» answer, the page arrows and Back re-render although their toast is refused.
      const editsBefore = harness.edits.length;
      await harness.tapButton(page.messageId + 9_000, row(page.messageId + 9_000, 'lim_c', 1));
      assert.equal(harness.edits.length, editsBefore + 1, 'a tap on an unknown message re-rendered it');
      await harness.tapButton(page.messageId, 'lim_back');
      assert.equal(harness.edits.length, editsBefore + 2, 'Back re-rendered the board');
    } finally {
      harness.fakeTelegram.isCallbackAnswerExpired = false;
      generalPickSetsDefault = false;
      isGeneralTopic = false;
      claudePickLine = '✅ Claude account for this topic: work.';
      await harness.state.setClaudeProfileGlobalDefault('default');
      await harness.state.removeClaudeProfileRecord('perf');
    }
  });

  it('an unbound topic is told to bind a folder first and nothing is switched', async () => {
    position = claudePerf();
    const board = await openBoard();
    await harness.state.removeBinding(harness.key);
    claudePicks.length = 0;
    operatorSwitches.length = 0;
    try {
      for (const data of [row(board.messageId, 'lim_c', 1), row(board.messageId, 'lim_o', 2)]) {
        await harness.tapButton(board.messageId, data);
        assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), '📁 Bind a folder first: /bind <subdir>. The agent only ever runs inside the bound folder.', data);
      }
      assert.deepEqual([claudePicks, operatorSwitches], [[], []]);
    } finally {
      await harness.state.setBinding(harness.key, 'folder');
    }
  });

  it('a tap on a message the board knows nothing about (a restart, an older screen, ANOTHER chat) says it is out of date, re-renders and never acts', async () => {
    position = claudePerf();
    claudePicks.length = 0;
    operatorSwitches.length = 0;
    const board = await openBoard();
    const editsBefore = harness.edits.length;
    await harness.tapButton(board.messageId + 9_000, row(board.messageId + 9_000, 'lim_c', 1)); // a message id the board never posted
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    await harness.asForeignChat(() => harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 2)));
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    assert.deepEqual([claudePicks, operatorSwitches], [[], []]);
    assert.equal(harness.edits.length, editsBefore + 2, 'each stale tap re-rendered its message');
    // A model button on a message that holds the board (not a page) is stale too, and a row button on a page.
    await harness.tapButton(board.messageId, 'lim_m_0');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    await harness.tapButton(board.messageId, 'lim_pg_1');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    assert.deepEqual(operatorSwitches, []);
  });

  it('a row of a board drawn before rows carried a revision (`lim_c_<i>`, `lim_o_<i>`) is out of date: the toast, a fresh drawing, no pick and no switch', async () => {
    position = claudePerf();
    claudePicks.length = 0;
    operatorSwitches.length = 0;
    const board = await openBoard();
    const editsBefore = harness.edits.length;
    await harness.tapButton(board.messageId, 'lim_c_0');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    await harness.tapButton(board.messageId, 'lim_o_2');
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
    assert.deepEqual([claudePicks, operatorSwitches], [[], []]);
    assert.equal(harness.edits.length, editsBefore + 2, 'each tap redrew the board');
    assert.match(harness.getKeyboardData(harness.edits.at(-1)).flat()[0], /^lim_c_\d+_0$/, 'the fresh drawing carries revised rows');
  });

  it('the board\'s own row callbacks never reach a signed-out account: a lim_c_ tap that lands on its row (an old keyboard) is a stale tap — no pick, no switch', async () => {
    detection = { ...detection, claudeProfiles: [buildProfile('perf'), buildProfile('out', signedOutRefusal)] };
    position = claudePerf();
    claudePicks.length = 0;
    operatorSwitches.length = 0;
    try {
      const board = await openBoard();
      assert.deepEqual(board.data.slice(0, 2), [row(board.messageId, 'lim_c', 0), 'acct_signin_out']);
      await harness.tapButton(board.messageId, row(board.messageId, 'lim_c', 1)); // the index the signed-out row holds in the message's snapshot
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This screen is out of date — it is re-rendered.');
      assert.deepEqual([claudePicks, operatorSwitches], [[], []]);
    } finally {
      resetDetection();
    }
  });

  it('every callback the board and its pages carry fits Telegram\'s 64 bytes', async () => {
    position = claudePerf();
    const board = await openBoard();
    await harness.tapButton(board.messageId, row(board.messageId, 'lim_o', 3));
    for (const data of [...board.data, ...lastEdit().data.flat()]) assert.ok(Buffer.byteLength(data) <= 64, data);
  });

  it('the old text verbs go to the /limits_autoswitch runner with the board\'s own usage; a bare /limits opens the board', async () => {
    autoSwitchRuns.length = 0;
    await harness.runCommand('limits', 'rebuild');
    await harness.runCommand('limits', 'wait same');
    await harness.runCommand('limits', 'bogus');
    assert.deepEqual(autoSwitchRuns, [
      { verb: 'rebuild', value: '', usageKey: 'limits.usage' },
      { verb: 'wait', value: 'same', usageKey: 'limits.usage' },
      { verb: 'bogus', value: '', usageKey: 'limits.usage' },
    ]);
    const repliesBefore = harness.replies.length;
    await harness.runCommand('limits');
    assert.equal(harness.replies.length, repliesBefore + 1);
    assert.match(harness.replies.at(-1)?.text ?? '', /Choose the active model:$/);
  });
});
