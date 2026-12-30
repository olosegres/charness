/**
 * @description The `/fallback` picker (`connectors/telegram/commands/fallbackChain.ts`) wired to ports
 * (`commandModuleHarness.ts`: a real telegraf instance against the fake Bot API, the real state store,
 * recording topic sends) and a canned detection. Pinned:
 *
 *   • WIRING — the command and the buttons it registers, in order;
 *   • the empty picker in General (add / propose, the auto-switch toggle), the read-only picker in a topic;
 *   • «propose» drafts the chain from the detection and persists it; the rows show availability;
 *   • reorder / remove through the buttons, and a stale keyboard (old revision) only re-renders;
 *   • the two-step «add»: a Claude account + model, an OpenCode provider + model off the message's snapshot;
 *   • the auto-switch toggle writes the shared setting; in a topic each setting is ONE full-width button
 *     opening a sub-menu (ON / OFF / As in General + Back) whose choice applies and returns to the screen;
 *   • the SHORT text: the Claude accounts' usage block on top — a heading that says the percentages are USED,
 *     then the `/accounts` renderer's lines (no arrow, Fable only when the account has that window; signed-out
 *     named, never-polled left out) — then what the topic runs on + where its settings come from, then the
 *     list's heading;
 *   • the limit-notice switch button reaches the port with its episode and index and consumes the notice,
 *     a stale tap only answers;
 *   • a rung of a backend the list does not use yet — added, or re-enabled — asks first (✅ Continue / ✖️ Cancel,
 *     the shared hand-over line, the list's revision baked in), a rung of a backend already in use goes at once;
 *     «Fill from connected» adds the same line to its confirmation when its draft holds both backends.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSkipArmedRetryCallbackData } from '../utils/autoContinueOnLimit';
import { createFallbackChain } from '../connectors/telegram/commands/fallbackChain';
import { limitsUsageRefreshBudgetMs } from '../utils/usageRefreshBudget';
import type { SessionKey } from '../sessionKey';
import { getFallbackChainRevision, type FallbackChainEntry, type FallbackDetection } from '../utils/fallbackChain';
import type { ClaudeProfileUsageView } from '../utils/claudeUsage';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';
import type { LimitReminderChoice } from '../limitNotes/reminderChoices';
import type { LimitRemindersPick } from '../utils/limitRemindersScreenPlan';
import { setClaudeProfileLabelReader } from '../utils/claudeProfileLabels';
import { setOpenCodeAccountLabelReader } from '../utils/openCodeProfiles';
import type { OpenCodeProviderCatalog } from '../utils/openCodeProviderCatalog';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAccountLoadSettingsReader, resetInstanceSettingsCache } from '../instanceSettings';

let harness: CommandHarness;
let isGeneralTopic = true;
let topicPosition: FallbackChainEntry | null = null;
const switchTaps: Array<{ key: SessionKey; episodeId: number; index: number }> = [];
let switchOutcome: string | null = null;
let armedFireAt: number | null = null;
const usageRefreshes: Array<{ maxAgeMs?: number }> = [];
/** What the usage refresh port does after recording the call (a test swaps in a slow or never-ending one). */
let runUsageRefresh: () => Promise<void> = async () => {};
/** The stand-in reminders value: General's (`null` = never chosen), the topic's own, and whether a write fails. */
const reminders: { general: LimitReminderChoice | null; own: LimitReminderChoice | undefined; isWriteFailing: boolean } = { general: null, own: undefined, isWriteFailing: false };
const reminderPicks: Array<{ isGeneral: boolean; pick: LimitRemindersPick }> = [];
/** The `settings.json` General's account-load rows write (S3): a file of the test's own. */
const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallback-chain-settings-'));
const settingsPath = path.join(settingsDir, 'settings.json');
const readAccountLoadSettings = createAccountLoadSettingsReader(() => settingsPath, () => undefined);

function buildProfile(name: string, loggedIn: boolean | undefined = true): ClaudeProfileUsageView {
  return { name, configDir: null, loggedIn, email: `${name}@example.com`, subscriptionType: 'max', usage: undefined, limitedUntil: null, billing: null, creditExhaustedAt: null };
}

let detection: FallbackDetection = {
  claudeProfiles: [buildProfile('default'), buildProfile('work'), buildProfile('out', false)],
  openCodeModels: ['openai/gpt-5', 'openai/gpt-5-mini', 'google/gemini-2.5-pro'],
  recentOpenCodeModels: ['openai/gpt-5-mini'],
  openCodeLimits: { 'google/gemini-2.5-pro': '2999-01-01T00:00:00.000Z' },
};
/** The provider catalog «➕ Add» orders providers by; `null` = the server was not running. */
let providerCatalog: OpenCodeProviderCatalog | null = null;

const claude = (profile: string, model: string | null = null): FallbackChainEntry => ({ backend: 'claude', profile, model });
const openCode = (providerId: string, modelId: string): FallbackChainEntry => ({ backend: 'opencode', providerId, modelId });

describe('fallbackChain: /limits over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    const feature = createFallbackChain({
      ...harness.core,
      checkIsGeneral: () => isGeneralTopic,
      getInstanceTimezone: () => 'UTC',
      refreshClaudeUsage: async (options) => {
        usageRefreshes.push(options);
        await runUsageRefresh();
      },
      detectFallbackOptions: async () => detection,
      getTopicPosition: () => topicPosition,
      applyAutoContinue: async (key, isGeneral, enabled) => {
        if (isGeneral) await harness.state.setAutoContinueOnLimitGlobalDefault(enabled ?? true);
        else await harness.state.setAutoContinueOnLimitOverride(key, enabled);
        return '';
      },
      getArmedLimitRetryFireAt: () => armedFireAt,
      takeSwitchOffer: async (key, episodeId, index) => {
        switchTaps.push({ key, episodeId, index });
        return switchOutcome;
      },
      peekOpenCodeProviderCatalog: async () => providerCatalog,
      readAccountLoadSettings,
      getSettingsPath: () => settingsPath,
      // A stand-in of the reminders module: General's value and the topic's own choice in memory, the confirmation worded tersely.
      reminders: {
        readScope: (_key, isGeneral) => ({ isGeneral, generalChoice: reminders.general, ownChoice: reminders.own }),
        applyPickAndWord: async (_key, isGeneral, pick) => {
          reminderPicks.push({ isGeneral, pick });
          if (reminders.isWriteFailing) return { isApplied: false, text: 'could not write settings.json' };
          if (isGeneral) reminders.general = pick === 'general' ? reminders.general : pick;
          else reminders.own = pick === 'general' ? undefined : pick;
          return { isApplied: true, text: `reminders: ${String(pick)}` };
        },
      },
    });
    feature.registerFallbackChainCommands();
    feature.registerFallbackChainCallbacks();
    await harness.state.setFallbackChain([]);
  });

  after(async () => {
    await harness.state.setFallbackChain([]);
    await harness.stop();
    fs.rmSync(settingsDir, { recursive: true, force: true });
    resetInstanceSettingsCache();
  });

  it('registers /limits_autoswitch (+ the hidden /fallback alias) and its buttons', () => {
    assert.deepEqual(harness.registeredCommandNames, ['limits_autoswitch', 'fallback']);
    assert.deepEqual(harness.registeredActionPatterns, [
      String(/^fbk_up_(\d{1,2})_([0-9a-f]{8})$/),
      String(/^fbk_dn_(\d{1,2})_([0-9a-f]{8})$/),
      String(/^fbk_tg_(\d{1,2})_([0-9a-f]{8})$/),
      String(/^fbk_tgok_(\d{1,2})_([0-9a-f]{8})$/),
      String(/^fbk_rm_(\d{1,2})_([0-9a-f]{8})$/),
      String(/^fbk_op_(\d{1,2})_([0-9a-f]{8})$/),
      'fbk_add',
      String(/^fbk_addc_([a-z0-9][a-z0-9_-]{0,31})$/),
      String(/^fbk_addcm_([a-z0-9][a-z0-9_-]{0,31})_(-|[a-z0-9][a-z0-9._-]{0,31})$/),
      String(/^fbk_addp_(\d{1,2})$/),
      String(/^fbk_addpg_(\d{1,3})$/),
      String(/^fbk_addm_(\d{1,3})$/),
      String(/^fbk_addok_([0-9a-f]{8})$/),
      'fbk_prop',
      'fbk_propok',
      'fbk_clear',
      'fbk_back',
      'fbk_set_asw',
      'fbk_set_wait',
      'fbk_asw_on',
      'fbk_asw_off',
      'fbk_asw_same',
      'fbk_wait_on',
      'fbk_wait_off',
      'fbk_wait_same',
      String(/^fbk_(cap|wpc)_(\d{1,2})$/),
      'fbk_rem_open',
      String(/^fbk_rem_(g|0|60|120|240)$/),
      String(/^fbsw_(\d+)_(\d{1,2})$/),
    ]);
  });

  it('the bare command in General renders the empty screen with add / rebuild and the two instance-default toggles', async () => {
    await harness.runCommand('limits_autoswitch');
    const picker = harness.replies.at(-1);
    assert.equal(
      picker?.text,
      '🔁 Automatic switching on a usage limit\nDefaults for all topics.\n\n👥 Per account at once: Off — running turns, workers and held picks on one Claude account; a person\'s message is never held.\n🧩 Workers per conversation: Off — detached workers one topic or issue runs at once.\n\n🔔 Reminders — how often an agent that launches workers is told which account its next worker should use and when the limits reset.\n\n🪜 No fallback models yet — only signed-in Claude accounts are tried. ➕ Add or 🔄 Fill from connected.',
      'the title, the General note, the account-load line, the reminders line, the empty-list note — nothing else',
    );
    assert.doesNotMatch(picker?.text ?? '', /How it works|Auto switch|Wait for/, 'the settings are on the buttons, not repeated in the text');
    assert.deepEqual(usageRefreshes.at(-1), { maxAgeMs: 60_000 }, 'the usage is refreshed on demand (a minute\'s cache) when the screen opens');
    assert.deepEqual(harness.getKeyboardLabels(picker)[0], ['➕ Add', '🔄 Fill from connected']);
    assert.deepEqual(harness.getKeyboardData(picker), [
      ['fbk_add', 'fbk_prop'],
      ['fbk_cap_0', 'fbk_cap_2', 'fbk_cap_3', 'fbk_cap_4', 'fbk_cap_5', 'fbk_cap_8'],
      ['fbk_wpc_0', 'fbk_wpc_2', 'fbk_wpc_3', 'fbk_wpc_5'],
      ['fbk_asw_off'], ['fbk_wait_off'], ['fbk_rem_open'],
    ], 'the two account-load rows under the list\'s actions; auto switch is ON by default (the button flips it off); the reminders open their sub-menu');
    assert.deepEqual(harness.getKeyboardLabels(picker).slice(1, 3), [['👥 Off ✓', '2', '3', '4', '5', '8'], ['🧩 Off ✓', '2', '3', '5']]);
  });

  it('«propose» on an empty chain drafts it from the detection: signed-in profiles, then the recent pick, then each provider\'s best', async () => {
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_prop');
    assert.deepEqual(harness.state.getFallbackChain(), [
      claude('default'), claude('work'), openCode('openai', 'gpt-5-mini'), openCode('openai', 'gpt-5'), openCode('google', 'gemini-2.5-pro'),
    ]);
    const rerender = harness.edits.at(-1);
    assert.equal(rerender?.messageId, pickerId);
    assert.doesNotMatch(rerender?.text ?? '', /^\d\. /m, 'the list is on the buttons, not in the text');
    assert.match(rerender?.text ?? '', /\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/);
    const revision = getFallbackChainRevision(harness.state.getFallbackChain());
    const rows = harness.getKeyboardData(rerender);
    const labels = harness.getKeyboardLabels(rerender);
    assert.deepEqual(rows.slice(0, 5), [0, 1, 2, 3, 4].map((i) => [`fbk_op_${i}_${revision}`]), 'one full-width button per rung');
    assert.equal(labels[0][0], '1. Claude · Main');
    assert.equal(labels[2][0], '3. OpenCode · openai/gpt-5-mini');
    assert.match(labels[4][0], /^5\. OpenCode · google\/gemini-2\.5-pro ⛔ /);
    assert.deepEqual(rows.at(-6), ['fbk_add', 'fbk_prop', 'fbk_clear']);
    assert.deepEqual(rows.slice(-5, -3).map((row) => row[0]), ['fbk_cap_0', 'fbk_wpc_0'], 'General\'s two account-load rows');
    assert.deepEqual(rows.slice(-3), [['fbk_asw_off'], ['fbk_wait_off'], ['fbk_rem_open']]);
    for (const row of rows) for (const data of row) assert.ok(Buffer.byteLength(data) <= 64, data);
  });

  it('a rung opens in its own view in the same message; up / down / toggle stay there, remove goes back to the list; a stale revision only re-renders', async () => {
    const pickerId = harness.replies.at(-1)!.messageId!;
    const revision = getFallbackChainRevision(harness.state.getFallbackChain());
    await harness.tapButton(pickerId, `fbk_op_0_${revision}`);
    let detail = harness.edits.at(-1)!;
    assert.equal(detail.messageId, pickerId);
    assert.equal(detail.text, "🪜 1 of 5: Claude · Main · topic's model\n✅ Ready.");
    assert.deepEqual(harness.getKeyboardData(detail), [
      [`fbk_dn_0_${revision}`], [`fbk_tg_0_${revision}`, `fbk_rm_0_${revision}`], ['fbk_back'],
    ], 'the first rung has no «up»');
    assert.deepEqual(harness.getKeyboardLabels(detail), [['⬇️ Down'], ["🚫 Don't use", '🗑 Remove'], ['⬅️ Back']]);

    await harness.tapButton(pickerId, `fbk_dn_0_${revision}`);
    assert.deepEqual(harness.state.getFallbackChain().slice(0, 2), [claude('work'), claude('default')]);
    detail = harness.edits.at(-1)!;
    assert.match(detail.text ?? '', /^🪜 2 of 5: Claude · Main/, 'the view follows the rung to its new place');
    const fresh = getFallbackChainRevision(harness.state.getFallbackChain());
    assert.deepEqual(harness.getKeyboardData(detail)[0], [`fbk_up_1_${fresh}`, `fbk_dn_1_${fresh}`]);

    const editsBefore = harness.edits.length;
    await harness.tapButton(pickerId, `fbk_rm_0_${revision}`); // the old revision: the chain moved on
    assert.equal(harness.state.getFallbackChain().length, 5, 'a stale keyboard removes nothing');
    assert.equal(harness.edits.length, editsBefore + 1, 'but the picker is re-rendered');
    assert.match(harness.edits.at(-1)?.text ?? '', /\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/, 'as the list');
    await harness.tapButton(pickerId, `fbk_op_0_${revision}`); // a stale open
    assert.match(harness.edits.at(-1)?.text ?? '', /\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/);

    await harness.tapButton(pickerId, `fbk_rm_4_${fresh}`);
    assert.deepEqual(harness.state.getFallbackChain().at(-1), openCode('openai', 'gpt-5'));
    assert.match(harness.edits.at(-1)?.text ?? '', /\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/, 'after a removal: back to the list');
    // The last rung has no «down».
    const last = harness.state.getFallbackChain().length - 1;
    const now = getFallbackChainRevision(harness.state.getFallbackChain());
    await harness.tapButton(pickerId, `fbk_op_${last}_${now}`);
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1))[0], ['⬆️ Up']);
  });

  it('a confirmation longer than a toast is cut for the toast and posted in full as a message; one that fits is the toast', async () => {
    const savedChain = harness.state.getFallbackChain();
    const longEntry = openCode('p'.repeat(120), 'm'.repeat(120));
    try {
      await harness.state.setFallbackChain([claude('default'), longEntry, openCode('openai', 'gpt-5')]);
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;

      let revision = getFallbackChainRevision(harness.state.getFallbackChain());
      let repliesBefore = harness.replies.length;
      await harness.tapButton(pickerId, `fbk_rm_1_${revision}`); // the long rung
      const toast = harness.fakeTelegram.callbackAnswers.at(-1) ?? '';
      assert.ok(toast.length <= 200 && toast.endsWith('…') && toast.startsWith('🗑 Removed: '), `the toast is the start, cut to fit: ${toast.length} characters`);
      const whole = harness.replies[repliesBefore]?.text ?? '';
      assert.ok(whole.startsWith('🗑 Removed: ') && whole.includes('p'.repeat(120)) && whole.includes('m'.repeat(120)), 'the whole confirmation, as a message');

      revision = getFallbackChainRevision(harness.state.getFallbackChain());
      repliesBefore = harness.replies.length;
      await harness.tapButton(pickerId, `fbk_rm_1_${revision}`); // the short one now at that place
      assert.ok(!(harness.fakeTelegram.callbackAnswers.at(-1) ?? '').endsWith('…'));
      assert.match(harness.fakeTelegram.callbackAnswers.at(-1) ?? '', /^🗑 Removed: /);
      assert.equal(harness.replies.length, repliesBefore, 'a toast that fits needs no message');
    } finally {
      await harness.state.setFallbackChain(savedChain);
    }
  });

  it('an account is named by what the operator calls it — on its rung, in «add» and on the model step — while every button keeps its id', async () => {
    setClaudeProfileLabelReader(() => ({ work: { label: 'Alex.Example@work' } }));
    const savedDetection = detection;
    detection = { ...savedDetection, claudeProfiles: savedDetection.claudeProfiles.map((view) => (view.name === 'work' ? { ...view, label: 'Alex.Example@work' } : view)) };
    try {
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_back');
      const list = harness.edits.at(-1);
      const workIndex = harness.state.getFallbackChain().findIndex((entry) => entry.backend === 'claude' && entry.profile === 'work' && entry.model === null);
      assert.ok(workIndex >= 0, 'precondition: the drafted chain holds «work»');
      assert.equal(harness.getKeyboardLabels(list)[workIndex][0], `${workIndex + 1}. Claude · Alex.Example@work`);
      await harness.tapButton(pickerId, `fbk_op_${workIndex}_${getFallbackChainRevision(harness.state.getFallbackChain())}`);
      assert.match(harness.edits.at(-1)?.text ?? '', new RegExp(`^🪜 ${workIndex + 1} of \\d+: Claude · Alex\\.Example@work · topic's model\\n`));
      await harness.tapButton(pickerId, 'fbk_add');
      assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).slice(0, 2), [['Claude · Main'], ['Claude · Alex.Example@work']]);
      assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)).slice(0, 2), [['fbk_addc_default'], ['fbk_addc_work']]);
      await harness.tapButton(pickerId, 'fbk_addc_work');
      assert.equal(harness.edits.at(-1)?.text, '➕ Claude · Alex.Example@work — pick a model:');
      await harness.tapButton(pickerId, 'fbk_back');
    } finally {
      detection = savedDetection;
      setClaudeProfileLabelReader(() => ({}));
    }
  });

  it('«add» → a Claude account → a model: the entry lands with the model; the topic-model choice stores null', async () => {
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_add');
    const step1 = harness.edits.at(-1);
    assert.equal(step1?.text, '➕ Pick an account or provider:');
    assert.deepEqual(harness.getKeyboardData(step1), [
      ['fbk_addc_default'], ['fbk_addc_work'], // `out` is not signed in
      ['fbk_addp_0'], ['fbk_addp_1'],
      ['fbk_back'],
    ]);
    await harness.tapButton(pickerId, 'fbk_addc_work');
    const step2 = harness.edits.at(-1);
    assert.deepEqual(harness.getKeyboardData(step2), [
      ['fbk_addcm_work_-'],
      ['fbk_addcm_work_fable', 'fbk_addcm_work_opus', 'fbk_addcm_work_sonnet', 'fbk_addcm_work_haiku'],
      ['fbk_back'],
    ]);
    assert.deepEqual(harness.getKeyboardLabels(step2)[1], ['Fable', 'Opus', 'Sonnet', 'Haiku']);
    assert.doesNotMatch(step2?.text ?? '', /Current versions/, 'what the short names stand for on that account is not known yet');
    harness.state.setClaudeModels({ accounts: { work: { claudeCodeVersion: null, isOtherProvider: false, versions: { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6' } } }, seen: [] });
    await harness.tapButton(pickerId, 'fbk_addc_work');
    assert.match(harness.edits.at(-1)?.text ?? '', /\nCurrent versions: Fable 5\.2 · Opus 5\.6$/);
    harness.state.setClaudeModels({ accounts: {}, seen: [] });
    await harness.tapButton(pickerId, 'fbk_addcm_work_opus');
    assert.deepEqual(harness.state.getFallbackChain().at(-1), claude('work', 'opus'));
    await harness.tapButton(pickerId, 'fbk_add');
    await harness.tapButton(pickerId, 'fbk_addc_work');
    const lengthBefore = harness.state.getFallbackChain().length;
    await harness.tapButton(pickerId, 'fbk_addcm_work_-');
    assert.equal(harness.state.getFallbackChain().length, lengthBefore, 'already in the chain');
  });

  it('«add» → an OpenCode provider → a model off the message\'s snapshot; a tap without a snapshot only re-renders', async () => {
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_add');
    await harness.tapButton(pickerId, 'fbk_addp_0'); // openai
    const models = harness.edits.at(-1);
    assert.equal(models?.text, '➕ OpenCode · openai — pick a model:');
    assert.deepEqual(harness.getKeyboardData(models), [['fbk_addm_0'], ['fbk_addm_1'], ['fbk_back']]);
    await harness.state.setFallbackChain(harness.state.getFallbackChain().filter((entry) => entry.backend !== 'opencode' || entry.modelId !== 'gpt-5-mini'));
    await harness.tapButton(pickerId, 'fbk_addm_1');
    assert.deepEqual(harness.state.getFallbackChain().at(-1), openCode('openai', 'gpt-5-mini'));
    const lengthBefore = harness.state.getFallbackChain().length;
    await harness.tapButton(pickerId, 'fbk_addm_1'); // the snapshot was consumed by the re-render
    assert.equal(harness.state.getFallbackChain().length, lengthBefore);
  });

  it('«add» lists ACCOUNTS (D26): each provider\'s store login and every signed-in named login with a model, in the /accounts wording; a named login\'s model page is its own and its limit marks, and the rung names the login', async () => {
    const savedDetection = detection;
    const savedChain = harness.state.getFallbackChain();
    detection = {
      ...savedDetection,
      openCodeAccounts: [
        { id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/o3', 'openai/gpt-5'] },
        { id: 'off', provider: 'openai', isSignedIn: false, models: [] },
        { id: 'broken', provider: 'openai', isSignedIn: true, models: [] },
      ],
      openCodeLimits: { ...savedDetection.openCodeLimits, 'second:openai/o3': '2999-01-01T00:00:00.000Z', 'openai/gpt-5': '2999-01-01T00:00:00.000Z' },
    };
    setOpenCodeAccountLabelReader((id) => (id === 'second' ? 'Second' : undefined));
    await harness.state.setFallbackChain([]);
    try {
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_add');
      const step = harness.edits.at(-1);
      assert.deepEqual(harness.getKeyboardLabels(step).map((row) => row[0]).filter((label) => label.startsWith('OpenCode')), ['OpenCode · openai', 'OpenCode · Second · openai', 'OpenCode · google'], 'a signed-out login, and a signed-in one whose models cannot be read, is no rung to add');
      await harness.tapButton(pickerId, 'fbk_addp_1');
      const page = harness.edits.at(-1);
      assert.equal(page?.text, '➕ OpenCode · Second · openai — pick a model:');
      const labels = harness.getKeyboardLabels(page).map((row) => row[0]);
      assert.match(labels[0], /^o3 ⛔ /, 'the login\'s own limit mark');
      assert.equal(labels[1], 'gpt-5', 'the store login\'s limits do not mark another login');
      await harness.tapButton(pickerId, 'fbk_addm_1');
      assert.deepEqual(harness.state.getFallbackChain(), [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'second' }]);
      assert.match(harness.getKeyboardLabels(harness.edits.at(-1))[0][0], /^1\. OpenCode · Second · openai\/gpt-5/);
    } finally {
      detection = savedDetection;
      setOpenCodeAccountLabelReader(() => undefined);
      await harness.state.setFallbackChain(savedChain);
    }
  });

  it('«add» orders providers outside OpenCode\'s featured ones by their catalog name, as /accounts does', async () => {
    const savedDetection = detection;
    detection = { ...savedDetection, openCodeModels: ['aa-prov/x', 'zz-prov/y'], openCodeAccounts: [] };
    const entry = (id: string, name: string) => ({ id, name, source: 'api' as const, env: [] });
    try {
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_add');
      const readOpenCodeLabels = () => harness.getKeyboardLabels(harness.edits.at(-1)).map((row) => row[0]).filter((label) => label.startsWith('OpenCode'));
      assert.deepEqual(readOpenCodeLabels(), ['OpenCode · aa-prov', 'OpenCode · zz-prov'], 'by id while the catalog is unknown');
      providerCatalog = { providers: [entry('aa-prov', 'Zulu'), entry('zz-prov', 'Alpha')], connected: ['aa-prov', 'zz-prov'] };
      await harness.tapButton(pickerId, 'fbk_add');
      assert.deepEqual(readOpenCodeLabels(), ['OpenCode · zz-prov', 'OpenCode · aa-prov'], 'by the catalog\'s names once known');
    } finally {
      detection = savedDetection;
      providerCatalog = null;
    }
  });

  it('a store login the operator named («Team») keeps that name after «add»: the confirmation and its row read `OpenCode · Team · openrouter`', async () => {
    const savedDetection = detection;
    const savedChain = harness.state.getFallbackChain();
    detection = { ...savedDetection, openCodeModels: ['openrouter/gpt-5-mini'], openCodeAccounts: [] };
    await harness.state.setOpenCodeDefaultLabel('openrouter', 'Team');
    await harness.state.setFallbackChain([]);
    try {
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_add');
      assert.ok(harness.getKeyboardLabels(harness.edits.at(-1)).some((row) => row[0] === 'OpenCode · Team · openrouter'));
      const index = harness.getKeyboardLabels(harness.edits.at(-1)).flat().filter((label) => label.startsWith('OpenCode')).indexOf('OpenCode · Team · openrouter');
      await harness.tapButton(pickerId, `fbk_addp_${index}`);
      await harness.tapButton(pickerId, 'fbk_addm_0');
      assert.deepEqual(harness.state.getFallbackChain(), [openCode('openrouter', 'gpt-5-mini')]);
      const after = harness.edits.at(-1);
      assert.match(harness.getKeyboardLabels(after)[0][0], /^1\. OpenCode · Team · openrouter\/gpt-5-mini/);
      assert.ok([...harness.fakeTelegram.callbackAnswers, ...harness.replies.map((reply) => reply.text ?? ''), after?.text ?? ''].some((text) => text?.includes('OpenCode · Team · openrouter/gpt-5-mini')), 'the confirmation names the login too');
    } finally {
      detection = savedDetection;
      await harness.state.setOpenCodeDefaultLabel('openrouter', null);
      await harness.state.setFallbackChain(savedChain);
    }
  });

  it('🔔 opens the reminders\' sub-menu in the same message (D25): a topic\'s choice applies, says so and returns to the screen, whose button and source line follow; «As in General» drops it; a write that fails says why and stays', async () => {
    isGeneralTopic = false;
    reminders.general = 240;
    reminders.own = undefined;
    reminderPicks.length = 0;
    try {
      await harness.runCommand('limits_autoswitch');
      const screen = harness.replies.at(-1)!;
      assert.equal(harness.getKeyboardLabels(screen).at(-1)?.[0], '🔔 Reminders: every 4 h', 'the value in force: General\'s');
      assert.match(screen.text ?? '', /\n🔁 as in General · ⏳ as in General · 🔔 as in General\n/);
      await harness.tapButton(screen.messageId!, 'fbk_rem_open');
      const menu = harness.edits.at(-1)!;
      assert.equal(menu.messageId, screen.messageId);
      assert.deepEqual(harness.getKeyboardLabels(menu).map((row) => row[0]), ['every 1 h', 'every 2 h', 'every 4 h', 'Off', 'As in General (every 4 h) ✓', '⬅️ Back']);
      await harness.tapButton(screen.messageId!, 'fbk_rem_120');
      assert.deepEqual(reminderPicks, [{ isGeneral: false, pick: 120 }]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'reminders: 120');
      const back = harness.edits.at(-1)!;
      assert.match(back.text ?? '', /^🔁 Automatic switching on a usage limit\n/, 'back on the screen');
      assert.equal(harness.getKeyboardLabels(back).at(-1)?.[0], '🔔 Reminders: every 2 h');
      assert.match(back.text ?? '', /🔔 set for this topic\n/);
      await harness.tapButton(screen.messageId!, 'fbk_rem_open');
      await harness.tapButton(screen.messageId!, 'fbk_rem_g');
      assert.equal(reminders.own, undefined, '«As in General» drops the topic\'s own choice');

      reminders.isWriteFailing = true;
      await harness.tapButton(screen.messageId!, 'fbk_rem_open');
      const editsBefore = harness.edits.length;
      await harness.tapButton(screen.messageId!, 'fbk_rem_0');
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'could not write settings.json');
      assert.equal(harness.edits.length, editsBefore, 'the sub-menu stays');
    } finally {
      reminders.isWriteFailing = false;
      reminders.general = null;
      reminders.own = undefined;
      isGeneralTopic = true;
    }
  });

  it('General\'s 🔔 opens the sub-menu too (four choices, no flip), with no «As in General»; that choice tapped there changes nothing', async () => {
    isGeneralTopic = true;
    reminderPicks.length = 0;
    await harness.runCommand('limits_autoswitch');
    const screen = harness.replies.at(-1)!;
    await harness.tapButton(screen.messageId!, 'fbk_rem_open');
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).map((row) => row[0]), ['every 1 h ✓', 'every 2 h', 'every 4 h', 'Off', '⬅️ Back']);
    await harness.tapButton(screen.messageId!, 'fbk_rem_g');
    assert.deepEqual(reminderPicks, [], 'nothing applied');
    await harness.tapButton(screen.messageId!, 'fbk_rem_240');
    assert.deepEqual(reminderPicks, [{ isGeneral: true, pick: 240 }]);
    assert.equal(harness.getKeyboardLabels(harness.edits.at(-1)).at(-1)?.[0], '🔔 Reminders: every 4 h');
    reminders.general = null;
  });

  it('General\'s account-load rows (S3): a tap writes settings.json and re-renders in place with its ✓; Off takes the field out; a hand-edited value gets a ✓ button of its own; a topic shows no rows and an old tap there changes nothing', async () => {
    isGeneralTopic = true;
    await harness.runCommand('limits_autoswitch');
    const screen = harness.replies.at(-1)!;
    await harness.tapButton(screen.messageId!, 'fbk_cap_3');
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { accountLoad: { maxPerAccount: 3 } });
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).find((row) => row[0].startsWith('👥')), ['👥 Off', '2', '3 ✓', '4', '5', '8']);
    assert.match(harness.edits.at(-1)?.text ?? '', /👥 Per account at once: 3 —/);
    await harness.tapButton(screen.messageId!, 'fbk_wpc_2');
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { accountLoad: { maxPerAccount: 3, maxWorkersPerConversation: 2 } });
    await harness.tapButton(screen.messageId!, 'fbk_cap_0');
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { accountLoad: { maxWorkersPerConversation: 2 } }, 'Off: the field leaves the file');
    fs.writeFileSync(settingsPath, JSON.stringify({ accountLoad: { maxPerAccount: 6 } }));
    await harness.runCommand('limits_autoswitch');
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).find((row) => row[0].startsWith('👥')), ['👥 Off', '2', '3', '4', '5', '6 ✓', '8'], 'the file\'s 6 has a button of its own');
    isGeneralTopic = false;
    await harness.runCommand('limits_autoswitch');
    const topicScreen = harness.replies.at(-1)!;
    assert.ok(!harness.getKeyboardData(topicScreen).flat().some((data) => /^fbk_(cap|wpc)_/.test(data)), 'a topic has no account-load rows');
    await harness.tapButton(topicScreen.messageId!, 'fbk_cap_2');
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { accountLoad: { maxPerAccount: 6 } }, 'an old tap in a topic writes nothing');
    fs.rmSync(settingsPath);
    isGeneralTopic = true;
  });

  it('the add step\'s model list is the shared model page: ten to a page with the page pill, a limited model carries its ⛔ mark', async () => {
    const savedDetection = detection;
    const manyModels = Array.from({ length: 12 }, (_, index) => `openai/model-${index + 1}`);
    detection = { ...savedDetection, openCodeModels: manyModels, openCodeLimits: { 'openai/model-2': '2999-01-01T00:00:00.000Z' } };
    try {
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_add');
      await harness.tapButton(pickerId, 'fbk_addp_0');
      const firstPage = harness.edits.at(-1);
      const labels = harness.getKeyboardLabels(firstPage);
      assert.equal(labels.length, 10 + 2, 'ten models, the pager, the back row');
      assert.match(labels[1][0], /^model-2 ⛔ /, 'the limited model carries the limit mark and its reset');
      assert.deepEqual(labels[10], ['1/2', 'Next ➡️'], 'the page pill and «next» (no «previous» on page one)');
      assert.deepEqual(harness.getKeyboardData(firstPage)[10], ['mdlnoop', 'fbk_addpg_1']);
      await harness.tapButton(pickerId, 'fbk_addpg_1');
      const secondPage = harness.edits.at(-1);
      assert.deepEqual(harness.getKeyboardData(secondPage), [['fbk_addm_10'], ['fbk_addm_11'], ['fbk_addpg_0', 'mdlnoop'], ['fbk_back']], 'the pick index is the place in the whole list');
      await harness.tapButton(pickerId, 'fbk_back');
    } finally {
      detection = savedDetection;
    }
  });

  it('the add snapshot belongs to its CHAT: a tap from another chat on the same message id resolves nothing, this chat\'s snapshot survives', async () => {
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_add');
    const lengthBefore = harness.state.getFallbackChain().length;
    await harness.asForeignChat(() => harness.tapButton(pickerId, 'fbk_addp_0'));
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'The list changed since this keyboard was posted — it is re-rendered.');
    assert.equal(harness.state.getFallbackChain().length, lengthBefore);
    await harness.tapButton(pickerId, 'fbk_addp_0'); // no second «add»: it resolves against the snapshot the other chat's tap left alone
    assert.equal(harness.edits.at(-1)?.text, '➕ OpenCode · openai — pick a model:', 'this chat\'s own snapshot survived the other chat\'s tap');
    await harness.tapButton(pickerId, 'fbk_back');
  });

  it('«propose» over an existing chain asks first; «clear» empties it; the text verbs mirror the buttons', async () => {
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_prop');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['fbk_propok'], ['fbk_back']]);
    await harness.tapButton(pickerId, 'fbk_propok');
    assert.equal(harness.state.getFallbackChain().length, 5);
    await harness.tapButton(pickerId, 'fbk_clear');
    assert.deepEqual(harness.state.getFallbackChain(), []);
    await harness.runCommand('fallback', 'propose');
    assert.equal(harness.state.getFallbackChain().length, 5);
    await harness.runCommand('fallback', 'clear');
    assert.deepEqual(harness.state.getFallbackChain(), []);
  });

  it('the text verbs work under /limits_autoswitch and its alias alike; a bad verb answers with the /limits_autoswitch usage; a button of an old message re-renders it as this screen', async () => {
    isGeneralTopic = true;
    for (const name of ['limits_autoswitch', 'fallback']) {
      await harness.runCommand(name, 'propose');
      assert.equal(harness.state.getFallbackChain().length, 5, `/${name} propose`);
      assert.match(harness.replies.at(-1)?.text ?? '', /^🔁 Automatic switching on a usage limit\n/, `/${name} propose then opens the screen`);
      await harness.runCommand(name, 'clear');
      assert.deepEqual(harness.state.getFallbackChain(), [], `/${name} clear`);
    }
    await harness.runCommand('limits_autoswitch', 'bogus');
    assert.match(harness.replies.at(-1)?.text ?? '', /^Usage: \/limits_autoswitch — the screen; \/limits_autoswitch rebuild;/);
    await harness.runCommand('limits_autoswitch', 'wait maybe');
    assert.match(harness.replies.at(-1)?.text ?? '', /^Usage: \/limits_autoswitch /);
    // A keyboard posted by the screen before it moved (the `fbk_*` data is unchanged) acts, then re-renders that message as this screen.
    await harness.runCommand('limits_autoswitch');
    const oldMessageId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(oldMessageId, 'fbk_prop');
    assert.equal(harness.state.getFallbackChain().length, 5);
    assert.equal(harness.edits.at(-1)?.messageId, oldMessageId);
    assert.match(harness.edits.at(-1)?.text ?? '', /^🔁 Automatic switching on a usage limit\nDefaults for all topics\./);
    await harness.state.setFallbackChain([]);
  });

  it('the switch toggle writes the shared setting (General: the instance default; a topic: its override)', async () => {
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), true, 'ON before anyone chose');
    await harness.tapButton(pickerId, 'fbk_asw_off');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), false);
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)).at(-3), ['fbk_asw_on']);
    await harness.runCommand('fallback', 'autoswitch on'); // the old alias and verb
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), true);
    await harness.runCommand('fallback', 'autoswitch off');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), false);
    isGeneralTopic = false;
    await harness.runCommand('limits_autoswitch', 'switch on');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), true);
    await harness.runCommand('limits_autoswitch', 'switch same');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), undefined);
    isGeneralTopic = true;
  });

  it('the wait toggle writes the auto-continue setting through its port (General: the default; "same" is refused there)', async () => {
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_wait_off');
    assert.equal(harness.state.getAutoContinueOnLimitGlobalDefault(), false);
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)).at(-2), ['fbk_wait_on']);
    await harness.tapButton(pickerId, 'fbk_wait_same'); // meaningless in General: nothing changes
    assert.equal(harness.state.getAutoContinueOnLimitGlobalDefault(), false);
    await harness.runCommand('limits_autoswitch', 'wait same');
    assert.match(harness.replies.at(-1)?.text ?? '', /^Usage: /);
    await harness.runCommand('limits_autoswitch', 'wait on');
    assert.equal(harness.state.getAutoContinueOnLimitGlobalDefault(), true);
  });

  it('in a regular topic the list is editable too and the topic\'s position is named', async () => {
    await harness.state.setFallbackChain([claude('work', 'opus'), openCode('openai', 'gpt-5')]);
    isGeneralTopic = false;
    topicPosition = claude('work', 'claude-opus-4-1');
    await harness.runCommand('fallback');
    const picker = harness.replies.at(-1);
    assert.equal(harness.getKeyboardLabels(picker)[0][0], '✓ 1. Claude · work · Opus', 'the ✓ opens the label of the rung the topic runs on');
    assert.equal(harness.getKeyboardLabels(picker)[1][0], '2. OpenCode · openai/gpt-5');
    assert.match(picker?.text ?? '', /^🔁 Automatic switching on a usage limit\nRuns on: Claude · work · Opus 4.1\n🔁 as in General · ⏳ as in General · 🔔 as in General\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/);
    const revision = getFallbackChainRevision(harness.state.getFallbackChain());
    assert.deepEqual(harness.getKeyboardData(picker), [
      [`fbk_op_0_${revision}`],
      [`fbk_op_1_${revision}`],
      ['fbk_add', 'fbk_prop', 'fbk_clear'],
      ['fbk_set_asw'],
      ['fbk_set_wait'],
      ['fbk_rem_open'],
    ], 'the same list and actions as in General, then one full-width button per setting (its sub-menu)');
    await harness.tapButton(picker!.messageId!, `fbk_op_1_${revision}`);
    await harness.tapButton(picker!.messageId!, `fbk_tg_1_${revision}`);
    assert.equal(harness.state.getFallbackChain()[1].disabled, true, 'a topic edits the one instance-wide list');
    await harness.tapButton(picker!.messageId!, 'fbk_clear');
    assert.deepEqual(harness.state.getFallbackChain(), [], 'clear works from a topic');
    await harness.runCommand('fallback', 'propose');
    assert.equal(harness.state.getFallbackChain().length > 0, true, 'so does the text verb');
    await harness.state.setFallbackChain([]);
    isGeneralTopic = true;
  });

  it('a topic\'s setting buttons: one SHORT full-width button each with the effective value (its source is one line of text, a phone would cut it on the button); General keeps its single flip button', async () => {
    isGeneralTopic = false;
    await harness.state.setClaudeAutoSwitchOnLimitGlobalDefault(false);
    await harness.state.setAutoContinueOnLimitGlobalDefault(true);
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, null);
    await harness.state.setAutoContinueOnLimitOverride(harness.key, null);
    await harness.runCommand('limits_autoswitch');
    const screen = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardLabels(screen).slice(-3, -1), [
      ['🔁 Auto switch: OFF'],
      ['⏳ Wait for reset: ON'],
    ]);
    for (const [label] of harness.getKeyboardLabels(screen).slice(-3, -1)) assert.ok(label.length <= 30, `${label} fits a phone button`);
    assert.match(screen?.text ?? '', /\n🔁 as in General · ⏳ as in General · 🔔 as in General\n/, 'only the source is in the text: the buttons already say name and value');
    assert.deepEqual(harness.getKeyboardData(screen).slice(-3, -1), [['fbk_set_asw'], ['fbk_set_wait']]);
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, true);
    await harness.runCommand('limits_autoswitch');
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).at(-3), ['🔁 Auto switch: ON']);
    assert.match(harness.replies.at(-1)?.text ?? '', /\n🔁 set for this topic · ⏳ as in General · 🔔 as in General\n/);
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, null);
    isGeneralTopic = true;
    await harness.runCommand('limits_autoswitch');
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)).slice(-3, -1), [
      ['🔁 Auto switch: OFF'],
      ['⏳ Wait for reset: ON'],
    ], 'General: the same shape');
    assert.deepEqual(harness.getKeyboardData(harness.replies.at(-1)).slice(-3, -1), [['fbk_asw_on'], ['fbk_wait_off']], 'General: a tap flips');
  });

  it('a topic\'s setting sub-menu: opens in the same message with ON / OFF / As in General and Back; a choice applies and returns to the screen', async () => {
    isGeneralTopic = false;
    await harness.state.setClaudeAutoSwitchOnLimitGlobalDefault(false);
    await harness.state.setAutoContinueOnLimitGlobalDefault(true);
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, null);
    await harness.state.setAutoContinueOnLimitOverride(harness.key, null);
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;

    await harness.tapButton(pickerId, 'fbk_set_asw');
    const menu = harness.edits.at(-1);
    assert.equal(menu?.messageId, pickerId, 'the sub-menu replaces the screen in the same message');
    assert.equal(menu?.text, '🔁 Auto switch to a fallback model', 'the setting\'s name only: the ✓ below is the value\'s source');
    assert.deepEqual(harness.getKeyboardLabels(menu), [['ON'], ['OFF'], ['As in General (OFF) ✓'], ['⬅️ Back']]);
    assert.deepEqual(harness.getKeyboardData(menu), [['fbk_asw_on'], ['fbk_asw_off'], ['fbk_asw_same'], ['fbk_back']]);
    for (const data of harness.getKeyboardData(menu).flat()) assert.ok(Buffer.byteLength(data) <= 64, `${data} fits callback_data`);
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), undefined, 'opening the menu changes nothing');

    await harness.tapButton(pickerId, 'fbk_asw_on');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), true);
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), false, 'a topic choice never touches the instance default');
    const backOnScreen = harness.edits.at(-1);
    assert.match(backOnScreen?.text ?? '', /🪜 /, 'the choice returns to the main screen');
    assert.match(backOnScreen?.text ?? '', /\n🔁 set for this topic · ⏳ as in General · 🔔 as in General\n/);
    assert.deepEqual(harness.getKeyboardLabels(backOnScreen).at(-3), ['🔁 Auto switch: ON']);

    await harness.tapButton(pickerId, 'fbk_set_asw');
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)), [['ON ✓'], ['OFF'], ['As in General (OFF)'], ['⬅️ Back']], 'the topic\'s own choice is marked');
    await harness.tapButton(pickerId, 'fbk_asw_off');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), false);
    await harness.tapButton(pickerId, 'fbk_set_asw');
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)), [['ON'], ['OFF ✓'], ['As in General (OFF)'], ['⬅️ Back']]);
    await harness.tapButton(pickerId, 'fbk_asw_same');
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), undefined, '«as in General» drops the override');

    await harness.tapButton(pickerId, 'fbk_set_wait');
    assert.equal(harness.edits.at(-1)?.text, '⏳ Wait for the reset and continue');
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)), [['ON'], ['OFF'], ['As in General (ON) ✓'], ['⬅️ Back']]);
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['fbk_wait_on'], ['fbk_wait_off'], ['fbk_wait_same'], ['fbk_back']]);
    await harness.tapButton(pickerId, 'fbk_wait_off');
    assert.equal(harness.state.getAutoContinueOnLimitOverride(harness.key), false);
    assert.equal(harness.state.checkIsAutoContinueOnLimitEnabled(harness.key), false);
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)).at(-2), ['⏳ Wait for reset: OFF']);
    await harness.tapButton(pickerId, 'fbk_set_wait');
    await harness.tapButton(pickerId, 'fbk_wait_same');
    assert.equal(harness.state.getAutoContinueOnLimitOverride(harness.key), undefined);
    assert.equal(harness.state.checkIsAutoContinueOnLimitEnabled(harness.key), true, 'back to the General value');
    isGeneralTopic = true;
  });

  it('the sub-menu\'s «as in General» names the General value it would give; Back returns to the screen without changing anything', async () => {
    isGeneralTopic = false;
    await harness.state.setClaudeAutoSwitchOnLimitGlobalDefault(true);
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, false);
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_set_asw');
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)), [['ON'], ['OFF ✓'], ['As in General (ON)'], ['⬅️ Back']]);
    await harness.tapButton(pickerId, 'fbk_back');
    assert.match(harness.edits.at(-1)?.text ?? '', /🪜 /);
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)).slice(-3, -1), [['fbk_set_asw'], ['fbk_set_wait']]);
    assert.equal(harness.state.getClaudeAutoSwitchOnLimitOverride(harness.key), false, 'Back applies nothing');
    await harness.state.setClaudeAutoSwitchOnLimitOverride(harness.key, null);
    await harness.state.setClaudeAutoSwitchOnLimitGlobalDefault(false);
    isGeneralTopic = true;
  });

  it('a sub-menu tap that reaches General only re-renders the screen (General has no «as in General»)', async () => {
    isGeneralTopic = true;
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_set_wait');
    const rerender = harness.edits.at(-1);
    assert.match(rerender?.text ?? '', /^Defaults for all topics\./m);
    assert.deepEqual(harness.getKeyboardData(rerender).slice(-3, -1), [['fbk_asw_on'], ['fbk_wait_off']]);
  });

  it('the screen has no usage block (that is the /limits board\'s): the rows still tell a limited account by its ⛔ mark, and the usage is refreshed when the screen opens', async () => {
    const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
    const limited: ClaudeProfileUsageView = {
      ...buildProfile('work'),
      usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [{ kind: 'session', percent: 100, resetsAt: inHours(1), scopeModel: null }] },
      limitedUntil: inHours(1),
    };
    const savedDetection = detection;
    const savedChain = harness.state.getFallbackChain();
    detection = { ...savedDetection, claudeProfiles: [buildProfile('personal'), limited, buildProfile('out', false)] };
    await harness.state.setFallbackChain([claude('personal'), claude('work', 'opus'), claude('out')]);
    const refreshesBefore = usageRefreshes.length;
    isGeneralTopic = true;
    try {
      await harness.runCommand('limits_autoswitch');
      const picker = harness.replies.at(-1);
      assert.equal(picker?.text, '🔁 Automatic switching on a usage limit\nDefaults for all topics.\n\n👥 Per account at once: Off — running turns, workers and held picks on one Claude account; a person\'s message is never held.\n🧩 Workers per conversation: Off — detached workers one topic or issue runs at once.\n\n🔔 Reminders — how often an agent that launches workers is told which account its next worker should use and when the limits reset.\n\n🪜 Fallback models, top first:', 'a title, the General note, the account-load line, the reminders line, the list heading — no usage block');
      assert.doesNotMatch(picker?.text ?? '', /% used|⏱|5h/);
      const labels = harness.getKeyboardLabels(picker);
      assert.equal(labels[0][0], '1. Claude · personal');
      // The reset is an hour away: `23:16` today, but `Sat 00:16` when that hour crosses midnight — the shape holds either way.
      assert.match(labels[1][0], /^2\. Claude · work · Opus ⛔ (?:[A-Z][a-z]{2} )?\d{2}:\d{2}$/, 'the model is named when the rung pins one; the limit mark carries its reset');
      assert.equal(labels[2][0], '3. Claude · out 🔒');
      assert.equal(usageRefreshes.length, refreshesBefore + 1, 'the usage is refreshed when the screen opens');
    } finally {
      detection = savedDetection;
      isGeneralTopic = true;
      await harness.state.setFallbackChain(savedChain);
    }
  });

  it('the usage refresh runs when the screen opens and is bounded: a tap re-renders off the cache, a refresh that hangs never holds the screen', async () => {
    isGeneralTopic = true;
    const refreshesBefore = usageRefreshes.length;
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;
    await harness.tapButton(pickerId, 'fbk_back');
    await harness.tapButton(pickerId, 'fbk_wait_off');
    await harness.tapButton(pickerId, 'fbk_wait_on');
    assert.equal(usageRefreshes.length, refreshesBefore + 1, 'only the open refreshed: a tap never waits on the usage endpoint');

    runUsageRefresh = () => new Promise<void>(() => {}); // a usage endpoint that never answers
    const startedAt = Date.now();
    const repliesBefore = harness.replies.length;
    await harness.runCommand('limits_autoswitch');
    const elapsedMs = Date.now() - startedAt;
    runUsageRefresh = async () => {};
    assert.equal(harness.replies.length, repliesBefore + 1, 'the screen is posted anyway');
    assert.match(harness.replies.at(-1)?.text ?? '', /🪜 /);
    assert.ok(elapsedMs >= limitsUsageRefreshBudgetMs - 50 && elapsedMs < limitsUsageRefreshBudgetMs + 1_000, `held for the budget only (${elapsedMs} ms)`);
  });

  it('the topic screen offers «skip once» only while a limit wait is armed', async () => {
    isGeneralTopic = false;
    armedFireAt = 1_800_000_000_000;
    await harness.runCommand('limits_autoswitch');
    assert.deepEqual(harness.getKeyboardData(harness.replies.at(-1)).at(-1), [buildSkipArmedRetryCallbackData(1_800_000_000_000)]);
    armedFireAt = null;
    await harness.runCommand('limits_autoswitch');
    assert.equal(harness.getKeyboardData(harness.replies.at(-1)).at(-1)?.[0], 'fbk_rem_open', 'without an armed wait the reminders\' setting button is last');
    isGeneralTopic = true;
  });

  it('the per-rung switch excludes an entry from automatic switching (revision-baked; a stale tap only re-renders); rebuild keeps the exclusion', async () => {
    await harness.state.setFallbackChain([claude('default'), openCode('openai', 'gpt-5')]);
    await harness.runCommand('limits_autoswitch');
    const pickerId = harness.replies.at(-1)!.messageId!;
    const stale = getFallbackChainRevision(harness.state.getFallbackChain());
    await harness.tapButton(pickerId, `fbk_tg_1_${stale}`);
    assert.deepEqual(harness.state.getFallbackChain()[1], { ...openCode('openai', 'gpt-5'), disabled: true });
    assert.match(harness.edits.at(-1)?.text ?? '', /🚫 Left out of automatic switching/);
    const detailRows = harness.getKeyboardData(harness.edits.at(-1));
    assert.equal(detailRows[1][0], `fbk_tg_1_${getFallbackChainRevision(harness.state.getFallbackChain())}`);
    assert.equal(harness.getKeyboardLabels(harness.edits.at(-1))[1][0], '✅ Use', 'the view stays and flips its button');
    await harness.tapButton(pickerId, `fbk_tg_1_${stale}`); // the revision moved on with the exclusion
    assert.deepEqual(harness.state.getFallbackChain()[1], { ...openCode('openai', 'gpt-5'), disabled: true }, 'a stale keyboard changes nothing');
    await harness.tapButton(pickerId, 'fbk_prop');
    await harness.tapButton(pickerId, 'fbk_propok');
    const rebuilt = harness.state.getFallbackChain();
    assert.ok(rebuilt.filter((entry) => entry.backend === 'opencode' && entry.providerId === 'openai').every((entry) => entry.disabled === true), 'openai stays excluded');
    assert.ok(rebuilt.filter((entry) => entry.backend === 'claude').every((entry) => entry.disabled !== true));
    await harness.state.setFallbackChain([]);
  });

  it('a «switch to …» tap on a limit notice reaches the port with its episode and index and consumes the notice; a stale tap only answers', async () => {
    const noticeId = (await harness.core.replyToThread(harness.key, 'limit notice'))!;
    switchOutcome = 'switched to work';
    await harness.tapButton(noticeId, 'fbsw_1760000000000_1');
    assert.deepEqual(switchTaps.at(-1), { key: harness.key, episodeId: 1760000000000, index: 1 });
    const consumed = harness.edits.at(-1);
    assert.equal(consumed?.messageId, noticeId);
    assert.equal(consumed?.text, 'switched to work');
    assert.deepEqual(harness.getKeyboardData(consumed), [], 'the keyboard is dropped with the confirmation');

    const editsBefore = harness.edits.length;
    switchOutcome = null;
    await harness.tapButton(noticeId, 'fbsw_1750000000000_0');
    assert.equal(switchTaps.at(-1)?.episodeId, 1750000000000);
    assert.equal(harness.edits.length, editsBefore, 'a stale tap edits nothing');
  });
  it('a toast that comes too late (a slow switch: the re-spawn waits for the old process) never skips what the tap still does: the notice is still turned into its confirmation, a screen is still re-rendered', async () => {
    harness.fakeTelegram.isCallbackAnswerExpired = true;
    try {
      // The limit notice's «switch to …» button: the switch happened, the notice must still become the confirmation.
      const noticeId = (await harness.core.replyToThread(harness.key, 'limit notice'))!;
      switchOutcome = 'switched to work';
      await harness.tapButton(noticeId, 'fbsw_1760000000000_1');
      assert.equal(harness.edits.at(-1)?.messageId, noticeId);
      assert.equal(harness.edits.at(-1)?.text, 'switched to work');
      assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [], 'the keyboard is dropped with the confirmation');

      // A screen's taps: the setting toggle writes, its confirmation is a message, the screen is re-rendered; Back re-renders.
      isGeneralTopic = true;
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      let repliesBefore = harness.replies.length;
      let editsBefore = harness.edits.length;
      await harness.tapButton(pickerId, 'fbk_asw_on');
      assert.equal(harness.state.getClaudeAutoSwitchOnLimitGlobalDefault(), true);
      assert.equal(harness.edits.length, editsBefore + 1, 'the screen was re-rendered');
      assert.match(harness.replies[repliesBefore]?.text ?? '', /ON/, 'the confirmation is a message: its toast was refused');
      editsBefore = harness.edits.length;
      await harness.tapButton(pickerId, 'fbk_back');
      assert.equal(harness.edits.length, editsBefore + 1, 'Back re-rendered the screen');
      // The same with a stale tap: the «out of date» answer is followed by the re-render.
      editsBefore = harness.edits.length;
      repliesBefore = harness.replies.length;
      await harness.tapButton(pickerId, 'fbk_asw_off');
      assert.equal(harness.edits.length, editsBefore + 1);
    } finally {
      harness.fakeTelegram.isCallbackAnswerExpired = false;
      switchOutcome = null;
      await harness.state.setClaudeAutoSwitchOnLimitGlobalDefault(false);
    }
  });

  describe('a rung of a NEW backend asks before it joins automatic switching', () => {
    const handoverLine = 'The conversation context will be handed over in compacted form.';

    /** The «add» steps down to the OpenCode model `index` of provider `openai` (index 0 = gpt-5), on a fresh screen. */
    async function pickOpenAiModel(index: number): Promise<number> {
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_add');
      await harness.tapButton(pickerId, 'fbk_addp_0');
      await harness.tapButton(pickerId, `fbk_addm_${index}`);
      return pickerId;
    }

    it('a list with only Claude rungs, an OpenCode model picked: the question names it and the hand-over, and nothing is added yet', async () => {
      await harness.state.setFallbackChain([claude('default')]);
      const revision = getFallbackChainRevision(harness.state.getFallbackChain());
      const pickerId = await pickOpenAiModel(0);
      const question = harness.edits.at(-1);
      assert.equal(question?.text, `➕ Add OpenCode · openai/gpt-5 to the fallback list?\n${handoverLine}`);
      assert.deepEqual(harness.getKeyboardLabels(question), [['✅ Continue', '✖️ Cancel']]);
      assert.deepEqual(harness.getKeyboardData(question), [[`fbk_addok_${revision}`, 'fbk_back']]);
      assert.deepEqual(harness.state.getFallbackChain(), [claude('default')], 'nothing is added before the answer');

      await harness.tapButton(pickerId, 'fbk_back'); // ✖️ Cancel
      assert.match(harness.edits.at(-1)?.text ?? '', /\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/, 'the list is back');
      assert.deepEqual(harness.state.getFallbackChain(), [claude('default')]);
      await harness.tapButton(pickerId, `fbk_addok_${revision}`);
      assert.deepEqual(harness.state.getFallbackChain(), [claude('default')], 'the cancelled question cannot be continued');
    });

    it('✅ Continue adds the rung and returns to the list; one-shot — a second tap adds nothing', async () => {
      await harness.state.setFallbackChain([claude('default')]);
      const revision = getFallbackChainRevision(harness.state.getFallbackChain());
      const pickerId = await pickOpenAiModel(0);
      await harness.tapButton(pickerId, `fbk_addok_${revision}`);
      assert.deepEqual(harness.state.getFallbackChain(), [claude('default'), openCode('openai', 'gpt-5')]);
      assert.match(harness.edits.at(-1)?.text ?? '', /\n\n🔔 Reminders — [^\n]*\n\n🪜 Fallback models, top first:$/);
      await harness.tapButton(pickerId, `fbk_addok_${revision}`);
      assert.equal(harness.state.getFallbackChain().length, 2);
    });

    it('a question left in the history after the list changed is stale: it adds nothing and re-renders the list', async () => {
      await harness.state.setFallbackChain([claude('default')]);
      const askedRevision = getFallbackChainRevision(harness.state.getFallbackChain());
      const pickerId = await pickOpenAiModel(0);
      await harness.state.setFallbackChain([claude('default'), claude('work')]);
      await harness.tapButton(pickerId, `fbk_addok_${askedRevision}`);
      assert.deepEqual(harness.state.getFallbackChain(), [claude('default'), claude('work')]);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'The list changed since this keyboard was posted — it is re-rendered.');
    });

    it('a rung of a backend already in use, an empty list, and a list with nothing in automatic switching go at once', async () => {
      await harness.state.setFallbackChain([claude('default')]);
      const pickerId = await harness.runCommand('limits_autoswitch').then(() => harness.replies.at(-1)!.messageId!);
      await harness.tapButton(pickerId, 'fbk_add');
      await harness.tapButton(pickerId, 'fbk_addc_work');
      await harness.tapButton(pickerId, 'fbk_addcm_work_opus');
      assert.deepEqual(harness.state.getFallbackChain(), [claude('default'), claude('work', 'opus')], 'Claude into a Claude list: no question');

      await harness.state.setFallbackChain([]);
      await pickOpenAiModel(0);
      assert.deepEqual(harness.state.getFallbackChain(), [openCode('openai', 'gpt-5')], 'an empty list has no backend to differ from');

      await harness.state.setFallbackChain([{ ...claude('default'), disabled: true }]);
      await pickOpenAiModel(1);
      assert.deepEqual(harness.state.getFallbackChain(), [{ ...claude('default'), disabled: true }, openCode('openai', 'gpt-5-mini')], 'a rung left out is not in automatic switching');
    });

    it('a rung left out of a backend that is not in use asks before it is used again; one of a backend in use does not', async () => {
      await harness.state.setFallbackChain([claude('default'), { ...openCode('openai', 'gpt-5'), disabled: true }]);
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      const revision = getFallbackChainRevision(harness.state.getFallbackChain());
      await harness.tapButton(pickerId, `fbk_op_1_${revision}`);
      await harness.tapButton(pickerId, `fbk_tg_1_${revision}`);
      const question = harness.edits.at(-1);
      assert.equal(question?.text, `➕ Include OpenCode · openai/gpt-5 in automatic switching?\n${handoverLine}`);
      assert.deepEqual(harness.getKeyboardLabels(question), [['✅ Continue', '✖️ Cancel']]);
      assert.deepEqual(harness.getKeyboardData(question), [[`fbk_tgok_1_${revision}`, `fbk_op_1_${revision}`]]);
      assert.equal(harness.state.getFallbackChain()[1].disabled, true, 'still left out');

      await harness.tapButton(pickerId, `fbk_op_1_${revision}`); // ✖️ Cancel: back to the rung
      assert.equal(harness.edits.at(-1)?.text, '🪜 2 of 2: OpenCode · openai/gpt-5\n✅ Ready.\n🚫 Left out of automatic switching.', 'back to the rung\'s view, still left out');
      assert.equal(harness.state.getFallbackChain()[1].disabled, true);
      await harness.tapButton(pickerId, `fbk_tgok_1_${revision}`); // ✅ Continue
      assert.equal(harness.state.getFallbackChain()[1].disabled, undefined, 'used again');

      await harness.state.setFallbackChain([claude('default'), { ...claude('work'), disabled: true }]);
      const next = getFallbackChainRevision(harness.state.getFallbackChain());
      await harness.tapButton(pickerId, `fbk_tg_1_${next}`);
      assert.equal(harness.state.getFallbackChain()[1].disabled, undefined, 'Claude into Claude: no question');
    });

    it('a stale «Continue» of the re-enable question changes nothing', async () => {
      await harness.state.setFallbackChain([claude('default'), { ...openCode('openai', 'gpt-5'), disabled: true }]);
      const askedRevision = getFallbackChainRevision(harness.state.getFallbackChain());
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.state.setFallbackChain([claude('default'), claude('work'), { ...openCode('openai', 'gpt-5'), disabled: true }]);
      await harness.tapButton(pickerId, `fbk_tgok_1_${askedRevision}`);
      assert.equal(harness.state.getFallbackChain()[2].disabled, true);
    });

    it('«Fill from connected» confirms as before and adds the hand-over line only when its draft holds both backends', async () => {
      await harness.state.setFallbackChain([claude('default')]);
      await harness.runCommand('limits_autoswitch');
      const pickerId = harness.replies.at(-1)!.messageId!;
      await harness.tapButton(pickerId, 'fbk_prop');
      assert.equal(harness.edits.at(-1)?.text, `🔄 Replace the list with one built from what is connected? Models marked 🚫 stay left out.\n${handoverLine}`);
      assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['fbk_propok'], ['fbk_back']]);

      const connected = detection;
      detection = { ...detection, openCodeModels: [], recentOpenCodeModels: [], openCodeLimits: {} };
      try {
        await harness.tapButton(pickerId, 'fbk_back');
        await harness.tapButton(pickerId, 'fbk_prop');
        assert.equal(harness.edits.at(-1)?.text, '🔄 Replace the list with one built from what is connected? Models marked 🚫 stay left out.', 'Claude only: no hand-over');
      } finally {
        detection = connected;
      }
      await harness.state.setFallbackChain([]);
    });
  });
});
