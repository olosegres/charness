/**
 * @description The compaction flow (`connectors/telegram/commands/compaction.ts`) wired to ports
 * (`commandModuleHarness.ts`: a real telegraf instance against the fake Bot API, the real state store,
 * recording topic sends). The default Claude backend has no running session here, so what is pinned is what
 * needs none:
 *
 *   • WIRING — the four commands, the twelve switch buttons, the growth-threshold buttons and the re-ask buttons the module registers, in order
 *     (the re-asked question itself is `reAskedQuestion.test.ts`);
 *   • the compact-on-idle switch as the General topic uses it — the instance-wide default: the picker, the
 *     typed form, a button tap that persists, answers and re-renders the ✓;
 *   • the idle compaction's growth threshold — the picker's two preset rows and the typed form (`50k`, `50000`), 30 000 until somebody
 *     sets another: General's value is the default of every topic, a topic's own tap wins, and a word that is no number is refused;
 *   • the picker's summary row — the same `/compact_summary` setting, OFF until turned on — and its self-review row — the same
 *     `/compact_self_review` setting, ON until turned off;
 *   • `/compact_self_review` itself: the picker, the typed form, the General default and a topic's own switch, and the flags the
 *     CLI's and OpenCode's own compactions read following each of them;
 *   • a regular topic with no live session — a json-stream topic is asleep most of the time — gets the picker, the threshold and the
 *     toggles all the same; only a raw shell, with no context to compact, is refused; and the hooks the bot's prompt and output paths
 *     call are harmless on such a topic.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { getThreadAdapter, setThreadAdapter } from '../adapters/createAdapter';
import { claudeJsonStreamAdapterName, terminalAdapterName } from '../adapters/adapterNames';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import { keyToString } from '../sessionKey';
import { formatTokenCount } from '../utils/compactOnIdle';
import { createCommandHarness, harnessThreadId, type CommandHarness } from './commandModuleHarness';

const waitStepMs = 25;
const waitTimeoutMs = 10_000;

let harness: CommandHarness;
let compaction: ReturnType<typeof createCompaction>;
/** Whether the topic under test is General — the instance-wide switch — or a regular topic. */
let isGeneralTopic = false;
/** How many button taps the fake Bot API had answered when each topic reply was posted. */
const callbackAnswersAtReply: number[] = [];

/** The last re-render of the idle picker on `messageId`: its text and keyboard rows (the harness records an edit of a message instead of sending it). */
function getRenderedPicker(messageId: number): { text: string; rows: Array<Array<{ text: string }>> } | undefined {
  const edit = harness.edits.filter((candidate) => candidate.messageId === messageId).at(-1);
  if (!edit) return undefined;
  const markup = (edit.extra as { reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> } } | undefined)?.reply_markup;
  return { text: edit.text, rows: markup?.inline_keyboard ?? [] };
}

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, waitStepMs));
  }
}

describe('compaction: the compaction flow over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    compaction = createCompaction({
      ...harness.core,
      compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      ...harness.compactionSettingsPorts,
      replyToThread: async (key, text, extra) => {
        callbackAnswersAtReply.push(harness.fakeTelegram.callbackAnswers.length);
        return harness.core.replyToThread(key, text, extra);
      },
      checkIsGeneral: () => isGeneralTopic,
      startTypingLoader: () => {},
      forwardPromptToAgent: async () => {},
      pendingQuestions: new Map(),
      clearPendingQuestion: () => {},
      closeQuestionMessage: async () => true,
      setQuestionAsideAtIdle: async () => false,
      idleWindowMs: 55 * 60 * 1000,
      checkIsLimitWaitArmed: () => false,
      surfaceOpenCodeSignInNeeded: async () => ({ isPosted: true, text: '' }),
      suspendThreadSession: async () => {},
      readSleepingContext: async () => null,
      checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => false,
      getThreadAdapter,
      deliverLabel: async () => 'forwarded',
      resumeSleepingSessionForPrompt: async () => false,
      checkIsStarting: () => false,
      closeOrphanQuestionMessage: async () => true,
      notePersonActivity: () => {},
    });
    compaction.registerCompactionCommands();
    compaction.registerCompactionCallbacks();
  });

  after(async () => {
    await harness.stop();
  });

  it('registers /compact /compact_on_idle /compact_summary /compact_self_review, the twelve switch buttons, the growth, user-idle and cap buttons and the re-ask buttons, in order', () => {
    assert.deepEqual(harness.registeredCommandNames, ['compact', 'compact_on_idle', 'compact_summary', 'compact_self_review']);
    assert.deepEqual(harness.registeredActionPatterns, [
      'coi_on', 'coi_off', String(/^coi_gr_(\d+)$/), String(/^coi_min_(\d+)$/), String(/^coi_cap_(\d+)$/), 'coi_same', 'coi_sum_on', 'coi_sum_off', 'coi_sr_on', 'coi_sr_off', 'coi_st_on', 'coi_st_off', 'csum_on', 'csum_off', 'csr_on', 'csr_off', String(/^reask_(\d+)$/),
    ]);
  });

  it('a regular topic with no live session still gets the picker, the threshold and the toggles; only a shell, with no context to compact, is told it cannot', async () => {
    isGeneralTopic = false;
    assert.equal(getThreadAdapter(harness.key).checkIsActive(harness.key), false, 'precondition: nothing runs in this topic');
    await harness.runCommand('compact_on_idle');
    assert.equal(harness.getKeyboardData(harness.replies.at(-1)).length, 9, 'the picker, all nine rows, for a sleeping topic');
    await harness.runCommand('compact_on_idle', '50k');
    assert.equal(harness.state.getCompactGrowthOverride(harness.key), 50_000, 'the typed threshold is this topic\'s own');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 30_000, 'General\'s default is untouched');
    await harness.runCommand('compact_on_idle', 'on');
    assert.equal(harness.state.checkIsCompactOnIdleEnabled(harness.key), true);
    await harness.runCommand('compact_on_idle', 'off');
    assert.equal(harness.state.checkIsCompactOnIdleEnabled(harness.key), false);

    setThreadAdapter(harness.key, terminalAdapterName);
    try {
      await harness.runCommand('compact_on_idle');
      assert.match(harness.replies.at(-1)?.text ?? '', /plain shell has no context to compact/);
      assert.deepEqual(harness.getKeyboardData(harness.replies.at(-1)), [], 'no picker for a switch that cannot apply');
      await harness.runCommand('compact_on_idle', '10k');
      assert.equal(harness.state.getCompactGrowthOverride(harness.key), 50_000, 'a shell\'s threshold is not taken');
    } finally {
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
    }
  });

  it('in General the bare command shows the instance-wide switch, the growth threshold, the user-idle wait, the context cap, the summary row, the self-review row and the skills-given-twice row', async () => {
    isGeneralTopic = true;
    await harness.runCommand('compact_on_idle');
    const picker = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardData(picker), [
      ['coi_on', 'coi_off'],
      ['coi_min_15', 'coi_min_30', 'coi_min_45'],
      ['coi_min_60', 'coi_min_120', 'coi_min_0'],
      ['coi_gr_10000', 'coi_gr_20000', 'coi_gr_30000', 'coi_gr_50000'],
      ['coi_gr_100000'],
      ['coi_cap_200000', 'coi_cap_400000', 'coi_cap_600000', 'coi_cap_0'],
      ['coi_sum_on', 'coi_sum_off'],
      ['coi_sr_on', 'coi_sr_off'],
      ['coi_st_on', 'coi_st_off'],
    ]);
    assert.deepEqual(harness.getKeyboardLabels(picker).slice(3, 5), [['+10k', '+20k', '+30k ✓', '+50k'], ['+100k']]);
    assert.match(picker?.text ?? '', /^🧹 Auto-compact on idle by default: ON\n\n⏱ Timer: none\n📏 Growth: \+30k\n📐 Cap: 1000k\n📄 Summary: no\n💡 Self-review: yes\n⚠️/);
    assert.match(picker?.text ?? '', /before sleep if the context has grown by at least 30k tokens/);
    assert.match(picker?.text ?? '', /Custom threshold: \/compact_on_idle 45k/);
    assert.ok(picker?.text.includes('/compact_on_idle 45k'));
    assert.deepEqual(harness.getKeyboardLabels(picker).slice(6, 8), [['Summary: yes', 'Summary: no ✓'], ['Self-review: yes ✓', 'Self-review: no']]);
  });

  it('in General a tap on the summary row sets the same switch /compact_summary shows', async () => {
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker');
    await harness.tapButton(picker, 'coi_sum_on');
    assert.equal(harness.state.getCompactSummaryGlobalDefault(), true);
    assert.match(harness.replies.at(-1)?.text ?? '', /Compaction summary: ON for ALL topics/);
    await waitUntil('both picker rows to be re-rendered', () => {
      const rows = getRenderedPicker(picker)?.rows ?? [];
      return rows.length === 9 && (rows[6]?.[0]?.text.endsWith('✓') ?? false);
    });

    await harness.tapButton(picker, 'coi_sum_off');
    assert.equal(harness.state.getCompactSummaryGlobalDefault(), false);
  });

  it('in General the user-idle wait and the context cap are rows of their own: a tap writes settings.json `compaction`, confirms, and the picker re-renders with its lines and its ✓ moved', async () => {
    isGeneralTopic = true;
    harness.writeSettings({ autoUpdate: 'off' });
    await harness.runCommand('compact_on_idle');
    const shown = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardLabels(shown)[1], ['15 min', '30 min ✓', '45 min'], 'the default, 30 min, is checked');
    assert.deepEqual(harness.getKeyboardLabels(shown)[5], ['200k', '400k', '600k', '1000k ✓'], 'no cap: the full window');
    assert.match(shown?.text ?? '', /⏱ Timer: 30 min/);
    assert.match(shown?.text ?? '', /even if the timer is longer/);

    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker');
    await harness.tapButton(picker, 'coi_cap_400000');
    assert.deepEqual(JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')), { autoUpdate: 'off', compaction: { contextCapTokens: 400_000 } }, 'the rest of the file is kept');
    assert.equal(harness.replies.at(-1)?.text, `✅ 📐 Cap: 400k — for all topics without their own choice.`);
    await waitUntil('the cap row to be re-rendered', () => getRenderedPicker(picker)?.rows[5]?.[1]?.text === '400k ✓');
    assert.match(getRenderedPicker(picker)?.text ?? '', new RegExp(`📐 Cap: 400k`));

    await harness.tapButton(picker, 'coi_min_15');
    assert.deepEqual(JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')).compaction, { idleMinutes: 15, contextCapTokens: 400_000 }, 'the cap stays');
    assert.equal(harness.replies.at(-1)?.text, '✅ ⏱ Timer: 15 min — for all topics without their own choice.');
    await harness.tapButton(picker, 'coi_min_0');
    assert.equal(JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')).compaction.idleMinutes, 0, 'Off is stored as 0');
    await waitUntil('the user-idle row to be re-rendered', () => getRenderedPicker(picker)?.rows[2]?.[2]?.text === 'No timer ✓');
    await harness.tapButton(picker, 'coi_cap_0');
    assert.deepEqual(JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')).compaction, { idleMinutes: 0 }, '«Full» drops the cap');

    // A value the picker does not offer changes nothing.
    await harness.tapButton(picker, 'coi_cap_300000');
    await harness.tapButton(picker, 'coi_cap_1000000');
    await harness.tapButton(picker, 'coi_cap_123456');
    await harness.tapButton(picker, 'coi_min_7');
    assert.deepEqual(JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')).compaction, { idleMinutes: 0 });
  });

  it('General off with no cap leaves the decision to Claude', async () => {
    await harness.runCommand('compact_on_idle', 'off');
    await harness.runCommand('compact_on_idle');
    const shown = harness.replies.at(-1);
    assert.match(shown?.text ?? '', /Cap: auto[\s\S]*sleep without compacting[\s\S]*Claude decides/);
    assert.equal(harness.getKeyboardLabels(shown)[5].at(-1), 'Auto ✓');
    await harness.runCommand('compact_on_idle', 'on');
  });

  it('topic choices mark each line, keep a legacy cap readable, and reset even hidden choices', async () => {
    isGeneralTopic = false;
    harness.writeSettings({ compaction: { idleMinutes: 45, contextCapTokens: 300_000 } });
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker');
    await harness.tapButton(picker, 'coi_same');
    assert.equal(getRenderedPicker(picker)?.rows.at(-1)?.[0].text, 'All as in General ✓');
    assert.match(getRenderedPicker(picker)?.text ?? '', /Timer: 45 min[\s\S]*Cap: 300k/);
    assert.ok(!getRenderedPicker(picker)?.rows[5].some(({ text }) => text.includes('✓')));
    const count = harness.replies.length;
    for (const data of ['coi_same', 'coi_cap_0', 'coi_cap_300000', 'coi_min_7']) await harness.tapButton(picker, data);
    assert.equal(harness.replies.length, count);
    for (const data of ['coi_on', 'coi_gr_10000', 'coi_sum_on', 'coi_sr_off', 'coi_cap_1000000', 'coi_min_120']) await harness.tapButton(picker, data);
    assert.equal(harness.replies.at(-1)?.text, '✅ ⏱ Timer: 120 min (only here)');
    const text = getRenderedPicker(picker)?.text ?? '';
    assert.equal(text.match(/\(only here\)/g)?.length, 6);
    assert.match(text, /Cap: 1000k[\s\S]*even if the timer is longer[\s\S]*grown by at least 10k tokens/);
    assert.doesNotMatch(text, /Dev warning/);
    assert.deepEqual(JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')), { compaction: { idleMinutes: 45, contextCapTokens: 300_000 } });
    try {
      for (const [name, timer, cap] of [['opencode', true, false], ['claude-per-turn', false, true], ['claude', false, false]] as const) {
        setThreadAdapter(harness.key, name);
        await harness.runCommand('compact_on_idle');
        const shown = harness.replies.at(-1);
        const buttons = harness.getKeyboardData(shown).flat();
        assert.equal(buttons.includes('coi_min_120'), timer);
        assert.equal(buttons.includes('coi_cap_1000000'), cap);
        assert.equal(shown?.text.includes('⏱'), timer);
        const labels = harness.getKeyboardLabels(shown).flat();
        assert.equal(labels.length, new Set(labels).size);
        if (timer) {
          assert.match(shown?.text ?? '', /Cap: Claude only[\s\S]*when the timer expires or after ~55/);
          await harness.tapButton(picker, 'coi_off');
          assert.match(getRenderedPicker(picker)?.text ?? '', /Auto-compact on idle is off/);
          await harness.tapButton(picker, 'coi_on');
        } else assert.match(shown?.text ?? '', /I compact after ~55/);
      }
      await harness.tapButton(picker, 'coi_same');
      assert.equal(harness.state.getCompactContextCapOverride(harness.key), undefined);
      assert.doesNotMatch(getRenderedPicker(picker)?.text ?? '', /only here/);
    } finally {
      setThreadAdapter(harness.key, claudeJsonStreamAdapterName);
      harness.writeSettings({ compaction: { idleMinutes: 0 } });
      isGeneralTopic = true;
    }
  });

  it('a switch tap is answered before its confirmation waits in the paced send queue', async () => {
    // A late answer (the queue held by a 429) throws, and the keyboard re-render after it never ran.
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker');
    for (const callbackData of ['coi_sum_on', 'coi_sum_off', 'csum_on', 'csum_off', 'coi_sr_off', 'coi_sr_on', 'csr_off', 'csr_on']) {
      const answersBeforeTap = harness.fakeTelegram.callbackAnswers.length;
      await harness.tapButton(picker, callbackData);
      assert.equal(callbackAnswersAtReply.at(-1), answersBeforeTap + 1, `${callbackData} confirmed after its answer`);
    }
    assert.equal(harness.state.getCompactSummaryGlobalDefault(), false);
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), true);
  });

  it('in General the typed form persists the instance-wide default', async () => {
    await harness.runCommand('compact_on_idle', 'off');
    assert.equal(harness.state.getCompactOnIdleGlobalDefault(), false);
    await harness.runCommand('compact_on_idle', 'on');
    assert.equal(harness.state.getCompactOnIdleGlobalDefault(), true);
    await harness.runCommand('compact_on_idle', 'off');
    assert.equal(harness.state.getCompactOnIdleGlobalDefault(), false);
  });

  it('in General a tap on «Enable» persists the default, answers the tap and re-renders the picker', async () => {
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'picker');
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(picker, 'coi_on');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1, 'the tap was answered');
    assert.equal(harness.state.getCompactOnIdleGlobalDefault(), true);
    await waitUntil('the picker keyboard to be re-rendered', () => (getRenderedPicker(picker)?.rows[0] ?? []).length === 2);

    await harness.tapButton(picker, 'coi_off');
    assert.equal(harness.state.getCompactOnIdleGlobalDefault(), false);
  });

  it('in a regular topic a tap sets that topic\'s own switch and leaves the default alone', async () => {
    isGeneralTopic = false;
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'picker 2');
    await harness.tapButton(picker, 'coi_on');
    assert.equal(harness.state.checkIsCompactOnIdleEnabled(harness.key), true, 'this topic\'s override is on');
    assert.equal(harness.state.getCompactOnIdleGlobalDefault(), false, 'the instance-wide default is untouched');
    assert.match(harness.replies.at(-1)?.text ?? '', /this topic/i);

    await harness.tapButton(picker, 'coi_off');
    assert.equal(harness.state.checkIsCompactOnIdleEnabled(harness.key), false);
  });

  it('in General the growth threshold is typed as a number of tokens (`50k`, `50 000`, `0`) and persisted; what is no number, or out of range, is refused and changes nothing', async () => {
    isGeneralTopic = true;
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 30_000, 'precondition: the default');
    await harness.runCommand('compact_on_idle', '50k');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 50_000);
    assert.ok(harness.replies.at(-1)?.text.includes(`waits for ${formatTokenCount(50_000)} tokens of context growth, for ALL topics`));
    await harness.runCommand('compact_on_idle', '45 000');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 45_000, 'a typed value outside the presets is kept as typed');
    await harness.runCommand('compact_on_idle', '0');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 0, '0: a compaction at every idle mark with a new turn');

    for (const typed of ['lots', '-5', '2000000']) {
      await harness.runCommand('compact_on_idle', typed);
      assert.ok(harness.replies.at(-1)?.text.includes(`number of tokens from 0 to ${formatTokenCount(1_000_000)}, for example 30000 or 50k`), typed);
      assert.equal(harness.state.getCompactGrowthGlobalDefault(), 0, `${typed} changed nothing`);
    }
    const refused = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardData(refused), [], 'a refused value is no picker');
    await harness.runCommand('compact_on_idle', '30k');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 30_000);
  });

  it('a tap on a growth preset persists it, answers the tap and moves the ✓; a value that is no preset changes nothing', async () => {
    isGeneralTopic = true;
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'growth picker');
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(picker, 'coi_gr_100000');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1, 'the tap was answered');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 100_000);
    assert.ok(harness.replies.at(-1)?.text.includes(`waits for ${formatTokenCount(100_000)} tokens of context growth, for ALL topics`));
    await waitUntil('the ✓ to move to 100k', () => getRenderedPicker(picker)?.rows[4]?.[0]?.text === '+100k ✓');
    // The text is re-rendered with the keyboard: its threshold line says the new figure, not the one the picker was opened with.
    await waitUntil('the picker text to say 100 000', () => getRenderedPicker(picker)?.text.includes(`Growth: +100k`) ?? false);

    await harness.tapButton(picker, 'coi_gr_12345');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 100_000, 'a forged value is no preset');

    // In a regular topic the tap sets that topic's own value and leaves General's alone; the topic's value wins.
    isGeneralTopic = false;
    await harness.tapButton(picker, 'coi_gr_10000');
    assert.equal(harness.state.getCompactGrowthOverride(harness.key), 10_000);
    assert.equal(harness.state.getCompactGrowthTokens(harness.key), 10_000, 'the topic\'s own value wins');
    assert.equal(harness.state.getCompactGrowthGlobalDefault(), 100_000, 'General\'s value is untouched');
    assert.ok(harness.replies.at(-1)?.text.includes(`waits for ${formatTokenCount(10_000)} tokens of context growth, for this topic`));
    await harness.state.setCompactGrowthGlobalDefault(30_000);
  });

  it('in General /compact_summary shows the instance-wide switch, and its typed form and buttons persist it', async () => {
    isGeneralTopic = true;
    await harness.runCommand('compact_summary');
    const picker = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardData(picker), [['csum_on', 'csum_off']]);
    assert.match(picker?.text ?? '', /\bOFF\b/, 'the summary post is off until somebody turns it on');

    await harness.runCommand('compact_summary', 'on');
    assert.equal(harness.state.getCompactSummaryGlobalDefault(), true);

    const pickerMessage = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'summary picker');
    await harness.tapButton(pickerMessage, 'csum_off');
    assert.equal(harness.state.getCompactSummaryGlobalDefault(), false);
    await waitUntil('the summary picker keyboard to be re-rendered', () => (harness.fakeTelegram.getMessage(pickerMessage)?.reply_markup?.inline_keyboard[0] ?? []).length === 2);
  });

  it('in a regular topic without a session /compact_summary still sets that topic\'s own switch', async () => {
    isGeneralTopic = false;
    await harness.runCommand('compact_summary', 'on');
    assert.equal(harness.state.checkIsCompactSummaryEnabled(harness.key), true, 'this topic\'s override is on');
    assert.equal(harness.state.getCompactSummaryGlobalDefault(), false, 'the instance-wide default is untouched');
  });

  it('in General the self-review row of the idle picker sets the same switch /compact_self_review shows, and re-renders its ✓', async () => {
    isGeneralTopic = true;
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker 2');
    await harness.tapButton(picker, 'coi_sr_off');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), false);
    assert.match(harness.replies.at(-1)?.text ?? '', /Agent self-review on compaction: OFF for ALL topics/);
    await waitUntil('the self-review row to show «Hide self-review» checked', () => {
      const rows = getRenderedPicker(picker)?.rows ?? [];
      return rows.length === 9 && (rows[7]?.[1]?.text.endsWith('✓') ?? false) && !(rows[7]?.[0]?.text.endsWith('✓') ?? true);
    });

    await harness.tapButton(picker, 'coi_sr_on');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), true);
  });

  it('in General /compact_self_review shows the instance-wide switch (ON until turned off), and its typed form and buttons persist it', async () => {
    isGeneralTopic = true;
    await harness.runCommand('compact_self_review');
    const picker = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardData(picker), [['csr_on', 'csr_off']]);
    assert.match(picker?.text ?? '', /default for ALL topics: ON/);
    assert.deepEqual(harness.getKeyboardLabels(picker), [['Enable ✓', 'Disable']]);

    await harness.runCommand('compact_self_review', 'off');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), false);
    assert.match(harness.replies.at(-1)?.text ?? '', /Agent self-review on compaction: OFF for ALL topics/);
    await harness.runCommand('compact_self_review');
    assert.match(harness.replies.at(-1)?.text ?? '', /default for ALL topics: OFF/);
    assert.deepEqual(harness.getKeyboardLabels(harness.replies.at(-1)), [['Enable', 'Disable ✓']]);

    const pickerMessage = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'self-review picker');
    await harness.tapButton(pickerMessage, 'csr_on');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), true);
    await waitUntil('the self-review picker keyboard to be re-rendered', () => (harness.fakeTelegram.getMessage(pickerMessage)?.reply_markup?.inline_keyboard[0] ?? [])[0]?.text.endsWith('✓') ?? false);
    await harness.tapButton(pickerMessage, 'csr_off');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), false);
    await harness.runCommand('compact_self_review', 'on');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), true);
  });

  it('in a regular topic without a session /compact_self_review still sets that topic\'s own switch and leaves the default alone', async () => {
    isGeneralTopic = false;
    await harness.runCommand('compact_self_review');
    assert.match(harness.replies.at(-1)?.text ?? '', /in this topic: ON/);
    await harness.runCommand('compact_self_review', 'off');
    assert.equal(harness.state.checkIsCompactSelfReviewEnabled(harness.key), false, 'this topic\'s override is off');
    assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), true, 'the instance-wide default is untouched');
    assert.match(harness.replies.at(-1)?.text ?? '', /Agent self-review on compaction: OFF for this topic/);
    await harness.runCommand('compact_self_review');
    assert.match(harness.replies.at(-1)?.text ?? '', /in this topic: OFF/);

    const pickerMessage = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'self-review picker 2');
    await harness.tapButton(pickerMessage, 'csr_on');
    assert.equal(harness.state.checkIsCompactSelfReviewEnabled(harness.key), true);
    assert.equal(harness.state.getCompactSelfReviewOverride(harness.key), true, 'an explicit override, not the default showing through');
  });

  it('the flags the CLI\'s and OpenCode\'s own compactions read follow the switch: the topic\'s own sessions, then every topic when General changes the default', async () => {
    const otherKey = { ...harness.key, thread: '222' };
    await harness.state.setAgent(harness.key, { name: 'claude', claudeSessionId: 'claude-session-a' });
    await harness.state.setOpenCodeSessionId(harness.key, 'ses_a');
    await harness.state.setAgent(otherKey, { name: 'claude', claudeSessionId: 'claude-session-b' });
    const { claudeOffDir, openCodeOffDir } = harness.compactSelfReviewFlagDirs;
    const listFlags = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

    isGeneralTopic = false;
    await harness.runCommand('compact_self_review', 'off');
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-a'], 'the topic\'s Claude session is flagged, the other topic\'s is not');
    assert.deepEqual(listFlags(openCodeOffDir), ['ses_a'], 'and so is its OpenCode session');
    await harness.runCommand('compact_self_review', 'on');
    assert.deepEqual([listFlags(claudeOffDir), listFlags(openCodeOffDir)], [[], []], 'switched back on: the flags are gone');

    // General: every topic that follows the default is flagged; a topic with an ON override of its own is not
    // (this topic's override is ON from the step above, the other topic has none).
    isGeneralTopic = true;
    await harness.runCommand('compact_self_review', 'off');
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-b'], 'the topic that follows the default is flagged, the one with its own ON override is not');
    await harness.state.setCompactSelfReviewOverride(harness.key, false);
    compaction.syncAllCompactSelfReviewFlags();
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-a', 'claude-session-b'], 'an explicit OFF override is flagged under any default');
    await harness.runCommand('compact_self_review', 'on');
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-a'], 'the default is ON again: only the explicit OFF override keeps its flag');
    isGeneralTopic = false;

    // A session that starts later (a new id for the topic) is flagged by the per-thread sync the session start calls.
    await harness.state.setClaudeSessionId(harness.key, 'claude-session-new');
    compaction.syncThreadCompactSelfReviewFlags(harness.key);
    assert.ok(listFlags(claudeOffDir).includes('claude-session-new'), 'a topic that is OFF gets its new session flagged at once');
    await harness.runCommand('compact_self_review', 'on');
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-a'], 'switching the topic on clears the flag of its CURRENT session; an id it left stays until the topic meets it again');
  });

  it('the flags follow a topic\'s PARKED sessions too, and the boot sync removes the Claude flags no OFF topic owns any more — the shared OpenCode folder is left alone', async () => {
    isGeneralTopic = false;
    const { claudeOffDir, openCodeOffDir } = harness.compactSelfReviewFlagDirs;
    const listFlags = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
    // The step before left the topic ON with an id it had left; a flag of a topic that no longer exists; one of another instance's OpenCode session.
    fs.writeFileSync(path.join(claudeOffDir, 'claude-of-a-gone-topic'), '');
    fs.mkdirSync(openCodeOffDir, { recursive: true });
    fs.writeFileSync(path.join(openCodeOffDir, 'ses_of_another_instance'), '');
    compaction.syncAllCompactSelfReviewFlags();
    assert.deepEqual(listFlags(claudeOffDir), [], 'every topic is ON: no Claude flag is owned, the stale ones are gone');
    assert.deepEqual(listFlags(openCodeOffDir), ['ses_of_another_instance'], 'the OpenCode folder is shared with other instances: a flag this instance does not know stays');

    // The topic went from OpenCode to Claude and back: the other family's id is parked, and its flag follows the setting.
    await harness.state.setClaudeSessionId(harness.key, 'claude-session-current');
    await harness.state.setOpenCodeSessionId(harness.key, 'ses_current');
    await harness.state.setParkedSession(harness.key, { adapterName: 'opencode', claudeSessionId: 'claude-session-parked', opencodeSessionId: 'ses_parked', parkedAt: '2026-11-09T00:00:00.000Z' });
    await harness.runCommand('compact_self_review', 'off');
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-current', 'claude-session-parked'], 'the parked Claude id is flagged with the current one');
    assert.deepEqual(listFlags(openCodeOffDir), ['ses_current', 'ses_of_another_instance', 'ses_parked']);

    // A boot while the topic is OFF keeps what it owns and drops what it does not.
    fs.writeFileSync(path.join(claudeOffDir, 'claude-left-by-new'), '');
    compaction.syncAllCompactSelfReviewFlags();
    assert.deepEqual(listFlags(claudeOffDir), ['claude-session-current', 'claude-session-parked']);

    await harness.runCommand('compact_self_review', 'on');
    assert.deepEqual(listFlags(claudeOffDir), [], 'switched on: the parked id\'s flag goes with the current one');
    assert.deepEqual(listFlags(openCodeOffDir), ['ses_of_another_instance']);
    await harness.state.setParkedSession(harness.key, null);
  });

  it('the hooks the prompt, output and lifecycle paths call are harmless on a topic with no session', () => {
    assert.equal(compaction.checkIsThreadCompacting(harness.key), false);
    compaction.noteThreadActivity(harness.key);
    compaction.noteThreadTurnContext(harness.key, { isCompletedAgentTurn: true });
    compaction.markThreadTurnProducedOutput(harness.key);
    compaction.clearThreadCompaction(harness.key);
    assert.equal(compaction.threadsCompacting.has(keyToString(harness.key)), false);
  });
});
