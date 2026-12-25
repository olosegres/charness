/**
 * @description The display-mode commands (`connectors/telegram/commands/displayModes.ts`) wired to
 * ports (`commandModuleHarness.ts`: a real telegraf instance against the fake Bot API, the real state
 * store, recording topic sends). Two things are pinned:
 *
 *   • WIRING — which commands and which buttons the module registers, and in which order (a
 *     telegraf `action` earlier in the chain would shadow a later one with an overlapping pattern);
 *   • BEHAVIOUR through that wiring — a typed mode and a button tap persist per topic, a tap
 *     answers its callback and re-renders the picker, and a view that turns requests off
 *     closes the topic's open request.
 *   • GENERAL — a pick there is the value of every topic without its own, the pickers say where
 *     a value comes from, «All as in General» / `/timestamps same` hand a topic back, and a view
 *     that turns requests off closes the open requests of the topics that follow General only.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDisplayModes, formatTopicView } from '../connectors/telegram/commands/displayModes';
import { createCommandHarness, harnessGroup, harnessThreadId, type CommandHarness } from './commandModuleHarness';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';

const expectedCommandNames = ['thinking', 'tool_results', 'subagent', 'verbosity', 'timestamps'];
const expectedActionPatterns = ['/^think_(.+)$/', '/^toolres_(.+)$/', '/^subag_(.+)$/', '/^verb_(.+)$/', '/^view_(.+)$/', 'verbsame', 'tssame'];
/** A topic nothing was chosen in: what General's picks reach. */
const followingKey = makeTelegramKey(harnessGroup.id, 222);
/** A topic with a view of its own. */
const ownViewKey = makeTelegramKey(harnessGroup.id, 333);
const waitStepMs = 25;
const waitTimeoutMs = 10_000;

let harness: CommandHarness;

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, waitStepMs));
  }
}

describe('displayModes: the display-mode commands over their ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    const displayModes = createDisplayModes(harness.core);
    displayModes.registerDisplayModeCommands();
    displayModes.registerDisplayModeCallbacks();
  });

  after(async () => {
    await harness.stop();
  });

  it('registers its five commands and its seven buttons', () => {
    assert.deepEqual(harness.registeredCommandNames, expectedCommandNames);
    assert.deepEqual(harness.registeredActionPatterns, expectedActionPatterns);
  });

  it('a typed mode persists per topic and is acknowledged; an unknown word is refused', async () => {
    await harness.runCommand('thinking', 'full');
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'full');
    assert.match(harness.replies.at(-1)?.text ?? '', /Thinking mode: full/);

    await harness.runCommand('tool_results', 'short');
    assert.equal(harness.state.getDisplayPrefs(harness.key).toolResults, 'short');
    await harness.runCommand('subagent', 'short');
    assert.equal(harness.state.getDisplayPrefs(harness.key).subagent, 'short');

    const repliesBefore = harness.replies.length;
    await harness.runCommand('thinking', 'loud');
    assert.equal(harness.replies.length, repliesBefore + 1);
    assert.match(harness.replies.at(-1)?.text ?? '', /«loud» is not valid/);
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'full', 'a refused word changes nothing');
  });

  it('/verbosity with a level writes all three preferences; with a view it writes the view', async () => {
    await harness.runCommand('verbosity', 'minimal');
    const prefs = harness.state.getDisplayPrefs(harness.key);
    assert.deepEqual([prefs.thinking, prefs.toolResults, prefs.subagent], ['minimal', 'minimal', 'minimal']);

    await harness.runCommand('verbosity', 'answers');
    assert.equal(harness.state.getDisplayPrefs(harness.key).view, 'answers');
    assert.match(harness.replies.at(-1)?.text ?? '', new RegExp(formatTopicView('answers')));
  });

  it('a tap on a mode button persists it, answers the tap and re-renders the picker with the ✓ moved', async () => {
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'picker');
    const editsBefore = harness.edits.length;
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;

    await harness.tapButton(picker, 'think_short');
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'short');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1, 'the tap was answered');
    await waitUntil('the picker to be re-rendered', () => harness.edits.length > editsBefore);
    assert.match(harness.edits.at(-1)?.text ?? '', /short — set for this topic/);
    assert.deepEqual(harness.getKeyboardLabels(harness.edits.at(-1)), [['minimal', 'short ✓', 'full']]);
  });

  it('a tap with an unknown mode is answered as an error and changes nothing', async () => {
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'picker 2'), 'think_loud');
    assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1);
    assert.match(harness.fakeTelegram.callbackAnswers.at(-1) ?? '', /^Error:/);
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'short');
  });

  it('an unknown mode in the button data is named WHOLE in the error toast — the longest value a button can carry, on every family and on the view row', async () => {
    // callback_data is capped at 64 bytes: 58 characters of value after the 6-character prefix. The toast used to cut at 50.
    const longValue = 'z'.repeat(58);
    for (const prefix of ['think_', 'toolres_', 'subag_', 'verb_', 'view_']) {
      const value = longValue.slice(0, 64 - prefix.length);
      const answersBefore = harness.fakeTelegram.callbackAnswers.length;
      const repliesBefore = harness.replies.length;
      await harness.tapButton(harness.fakeTelegram.pushOperatorMessage(harnessThreadId, `picker ${prefix}`), `${prefix}${value}`);
      assert.equal(harness.fakeTelegram.callbackAnswers.length, answersBefore + 1, `${prefix}: the tap was answered`);
      assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), `Error: ${value}`, `${prefix}: the value whole in the toast`);
      assert.equal(harness.replies.length, repliesBefore, `${prefix}: it fits a toast, so no message beside it`);
    }
  });

  it('switching the view to the full stream closes the topic\'s open request; a view with requests on does not', async () => {
    const message = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'picker 3');

    await harness.tapButton(message, 'view_streamAnswers');
    assert.equal(harness.state.getDisplayPrefs(harness.key).view, 'streamAnswers');
    assert.deepEqual(harness.cancelledRequestKeys, [], 'requests stay on: nothing is cancelled');

    await harness.tapButton(message, 'view_stream');
    assert.equal(harness.state.getDisplayPrefs(harness.key).view, 'stream');
    assert.deepEqual(harness.cancelledRequestKeys, [harness.key]);
  });

  it('/verbosity says where the detail and the view come from; «All as in General» hands the topic back', async () => {
    await harness.asGeneral(() => harness.runCommand('verbosity', 'full'));
    await harness.asGeneral(() => harness.runCommand('verbosity', 'answers'));
    await harness.runCommand('verbosity', 'short');
    await harness.runCommand('verbosity', 'stream_answers');

    await harness.runCommand('verbosity');
    const own = harness.replies.at(-1);
    assert.equal(own?.text, `🔊 Output\nDetail: short — set for this topic\nView: ${formatTopicView('streamAnswers')} — set for this topic`);
    assert.deepEqual(harness.getKeyboardData(own), [['verb_minimal', 'verb_short', 'verb_full'], ['view_stream', 'view_streamAnswers'], ['view_answers'], ['verbsame']]);

    const editsBefore = harness.edits.length;
    await harness.tapButton(harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'verbosity picker'), 'verbsame');
    await waitUntil('the picker to be re-rendered', () => harness.edits.length > editsBefore);
    assert.equal(harness.edits.at(-1)?.text, `🔊 Output\nDetail: full — as in General\nView: ${formatTopicView('answers')} — as in General`);
    assert.equal(harness.state.getDisplayPrefs(harness.key).thinking, 'full');
    assert.equal(harness.state.getDisplayPrefs(harness.key).view, 'answers');
  });

  it('in General the pickers are for all topics and offer no way back', async () => {
    await harness.asGeneral(() => harness.runCommand('verbosity'));
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /^🔊 Output for all topics\nDetail: full\nView: Answers only\nTopics with a choice of their own keep it\.$/);
    assert.equal(harness.getKeyboardData(picker).flat().includes('verbsame'), false);
    await harness.asGeneral(() => harness.tapButton(harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'verbosity picker'), 'view_answers'));
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'For all topics: Answers only');

    await harness.asGeneral(() => harness.runCommand('thinking'));
    assert.match(harness.replies.at(-1)?.text ?? '', /^☁️ Thinking mode for all topics: full\nTopics with a choice of their own keep it\./);
    await harness.asGeneral(() => harness.runCommand('thinking', 'minimal'));
    assert.match(harness.replies.at(-1)?.text ?? '', /Thinking mode: minimal\nFor all topics/);
    assert.equal(harness.state.getDisplayPrefs(followingKey).thinking, 'minimal');
  });

  it('General switching to the stream closes the open requests of the topics that follow it, and keeps a topic\'s with a view of its own', async () => {
    await harness.asGeneral(() => harness.runCommand('verbosity', 'answers'));
    await harness.state.setTopicChoice(harness.key, 'view', null);
    await harness.state.setTopicChoice(ownViewKey, 'view', 'answers');
    for (const conversation of [harness.key, followingKey, ownViewKey]) await openRequest(conversation);
    harness.cancelledRequestKeys.length = 0;

    await harness.asGeneral(() => harness.runCommand('verbosity', 'stream'));

    assert.deepEqual(harness.cancelledRequestKeys.map(keyToString).sort(), [harness.key, followingKey].map(keyToString).sort());
  });

  it('time stamps: General\'s reach the topics without a choice; «As in General» and `/timestamps same` hand one back', async () => {
    await harness.runCommand('timestamps', 'off');
    await harness.asGeneral(() => harness.runCommand('timestamps', 'on'));
    assert.match(harness.replies.at(-1)?.text ?? '', /on for all topics without a choice of their own/);
    assert.equal(harness.state.checkIsTimestampsEnabled(harness.key), false, 'its own «off» holds');
    assert.equal(harness.state.checkIsTimestampsEnabled(followingKey), true);

    await harness.runCommand('timestamps');
    const status = harness.replies.at(-1);
    assert.equal(status?.text, '🕐 Time stamps: off — set for this topic');
    assert.deepEqual(harness.getKeyboardLabels(status), [['As in General (on)']]);
    const editsBefore = harness.edits.length;
    await harness.tapButton(harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'timestamps status'), 'tssame');
    await waitUntil('the status to be re-rendered', () => harness.edits.length > editsBefore);
    assert.equal(harness.edits.at(-1)?.text, '🕐 Time stamps: on — as in General');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), []);
    assert.equal(harness.state.checkIsTimestampsEnabled(harness.key), true);

    await harness.runCommand('timestamps', 'off');
    await harness.runCommand('timestamps', 'same');
    assert.equal(harness.replies.at(-1)?.text, '🕐 Time stamps: on — as in General');
    await harness.asGeneral(() => harness.runCommand('timestamps', 'off'));
    assert.equal(harness.state.checkIsTimestampsEnabled(harness.key), false, 'it follows again');
    await harness.asGeneral(() => harness.runCommand('timestamps', 'same'));
    assert.match(harness.replies.at(-1)?.text ?? '', /^Usage: \/timestamps/, 'General has nothing to be the same as');
  });
});

async function openRequest(conversation: SessionKey): Promise<void> {
  await harness.state.updateOpenRequest({ conversation, requester: '' }, () => ({
    id: `request-${keyToString(conversation)}`,
    origin: { kind: 'message', attributes: {} },
    createdAt: Date.now(),
    progressAnswerCount: 0,
    silentTurnCount: 0,
    wakeCount: 0,
    isWakeStopped: false,
  }));
}
