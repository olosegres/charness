/**
 * @description `/claude_mode` over its ports (`connectors/telegram/commands/claudeMode.ts`): General's pick is the mode of
 * every topic without a choice of its own and restarts nothing, a pick in a topic is its choice and applies at once, «As in
 * General» hands the topic back, and {@link createClaudeMode}'s `getStartBackend` is what a start or a wake takes. The
 * live switch itself is the bot's (a fake port here); the wake in the new mode over a real session:
 * `topicsFollowGeneralE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeMode } from '../connectors/telegram/commands/claudeMode';
import { setThreadAdapter } from '../adapters/createAdapter';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName, claudeTmuxAdapterName, openCodeAdapterName } from '../adapters/adapterNames';
import { createCommandHarness, harnessGroup, type CommandHarness } from './commandModuleHarness';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';

const json = claudeJsonStreamAdapterName;
const perTurn = claudePerTurnAdapterName;
const tmux = claudeTmuxAdapterName;

let harness: CommandHarness;
let claudeMode: ReturnType<typeof createClaudeMode>;
/** Topics with a running session, topics whose conversation is too old for per-turn, and the live switches the module asked for. */
const activeTopics = new Set<string>();
const oldCliTopics = new Set<string>();
const switches: Array<[string, string]> = [];
let topicCounter = 500;

/** A topic no earlier case chose or ran anything in. */
function createTopic(ran?: string): SessionKey {
  const key = makeTelegramKey(harnessGroup.id, ++topicCounter);
  if (ran !== undefined) setThreadAdapter(key, ran);
  return key;
}

async function inTopic(key: SessionKey, run: () => Promise<void>): Promise<void> {
  harness.foreignChatKey = key;
  try {
    await run();
  } finally {
    harness.foreignChatKey = null;
  }
}

async function pickForAllTopics(mode: string): Promise<void> {
  await harness.asGeneral(() => harness.runCommand('claude_mode', mode === json ? 'json' : mode === perTurn ? 'perturn' : 'tmux'));
}

function getPickerMessageId(): number {
  return harness.fakeTelegram.pushOperatorMessage(harness.key.thread === null ? 0 : Number(harness.key.thread), 'mode picker');
}

describe('claudeMode: the Claude Code mode of a topic and of all topics', () => {
  before(async () => {
    harness = await createCommandHarness();
    claudeMode = createClaudeMode({
      ...harness.core,
      checkIsSessionActive: (key) => activeTopics.has(keyToString(key)),
      applyClaudeBackendSwitch: async (key, target) => {
        if (target === perTurn && oldCliTopics.has(keyToString(key))) return 'refused';
        switches.push([keyToString(key), target]);
        setThreadAdapter(key, target);
        return `switched to ${target}`;
      },
      getPerTurnRefusal: (key) => (oldCliTopics.has(keyToString(key)) ? { version: '2.0.0' } : null),
    });
    claudeMode.registerClaudeModeCommands();
    claudeMode.registerClaudeModeCallbacks();
  });

  beforeEach(async () => {
    await harness.state.setTopicDefault(harness.generalKey, 'claudeMode', null);
    activeTopics.clear();
    oldCliTopics.clear();
    switches.length = 0;
  });

  after(async () => {
    await harness.stop();
  });

  it('General\'s pick is the start mode of a topic without a choice; a topic too old for per-turn keeps its mode; nothing live is switched', async () => {
    const following = createTopic(json);
    const tooOld = createTopic(json);
    const general = harness.generalKey;
    oldCliTopics.add(keyToString(tooOld));
    activeTopics.add(keyToString(general));

    await pickForAllTopics(perTurn);

    assert.equal(harness.state.getTopicDefaults().claudeMode, perTurn);
    assert.match(harness.replies.at(-1)?.text ?? '', /mode for all topics: 🔁 Per-turn/);
    assert.deepEqual(switches, [], 'no running session is restarted, General\'s own included');
    assert.equal(claudeMode.getStartBackend(following, json), perTurn);
    assert.equal(claudeMode.getStartBackend(tooOld, json), json);
    assert.equal(claudeMode.getStartBackend(createTopic(), openCodeAdapterName), openCodeAdapterName, 'an OpenCode topic is left alone');
    assert.equal(claudeMode.getStartBackend({ platform: 'jira', space: 'PROJ', thread: 'PROJ-1' }, json), json, 'Jira takes no value of General\'s');
  });

  it('a pick in a topic is its choice, also of the mode it already runs, and General no longer moves it', async () => {
    const chosen = createTopic(json);
    await inTopic(chosen, () => harness.runCommand('claude_mode', 'json'));
    assert.equal(harness.state.getTopicChoices(chosen).claudeMode, json);
    assert.match(harness.replies.at(-1)?.text ?? '', /^Already/);

    await pickForAllTopics(tmux);
    assert.equal(claudeMode.getStartBackend(chosen, json), json);
  });

  it('General\'s own agent keeps the mode an older state left it until the next pick in General', async () => {
    const general = harness.generalKey;
    await harness.state.setTopicChoice(general, 'claudeMode', tmux);
    await harness.asGeneral(async () => assert.equal(claudeMode.getStartBackend(general, json), tmux));
    assert.equal(claudeMode.getStartBackend(createTopic(json), json), json, 'no topic takes it');

    await pickForAllTopics(perTurn);
    await harness.asGeneral(async () => assert.equal(claudeMode.getStartBackend(general, tmux), perTurn));
  });

  it('a per-turn pick the conversation is too old for chooses nothing', async () => {
    const tooOld = createTopic(json);
    oldCliTopics.add(keyToString(tooOld));
    await inTopic(tooOld, () => harness.runCommand('claude_mode', 'perturn'));
    assert.equal(harness.state.getTopicChoices(tooOld).claudeMode, undefined);
    assert.equal(harness.replies.at(-1)?.text, 'refused');
  });

  it('the topic\'s picker marks the mode its next start takes and offers «As in General», which drops the choice and follows later changes', async () => {
    const topic = createTopic(json);
    await inTopic(topic, () => harness.runCommand('claude_mode', 'tmux'));
    await pickForAllTopics(perTurn);
    activeTopics.add(keyToString(topic));
    switches.length = 0;

    await inTopic(topic, () => harness.runCommand('claude_mode'));
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /Claude Code backend: 🖥 tmux — set for this topic/);
    assert.equal(harness.getKeyboardData(picker).at(-1)?.[0], 'ccmode_same');
    assert.equal(harness.getKeyboardLabels(picker).at(-1)?.[0], 'As in General (🔁 Per-turn)');

    await inTopic(topic, () => harness.tapButton(getPickerMessageId(), 'ccmode_same'));
    assert.equal(harness.state.getTopicChoices(topic).claudeMode, undefined);
    assert.deepEqual(switches, [[keyToString(topic), perTurn]], 'a live session moves to General\'s mode at once');
    assert.match(harness.edits.at(-1)?.text ?? '', /Claude Code backend: 🔁 Per-turn — as in General/);

    await pickForAllTopics(json);
    activeTopics.clear();
    assert.equal(claudeMode.getStartBackend(topic, perTurn), json, 'the topic follows General again');
  });

  it('a sleeping topic\'s picker shows General\'s mode, not the one it last ran', async () => {
    const asleep = createTopic(json);
    await pickForAllTopics(perTurn);
    await inTopic(asleep, () => harness.runCommand('claude_mode'));
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /Claude Code backend: 🔁 Per-turn — as in General/);
    assert.ok(harness.getKeyboardLabels(picker).flat().includes('🔁 Per-turn ✓'));
  });

  it('a topic at work in its old mode shows General\'s new one and the mode it still runs; a tap on that one keeps it as the topic\'s own', async () => {
    const topic = createTopic(json);
    activeTopics.add(keyToString(topic));
    await pickForAllTopics(perTurn);
    await inTopic(topic, () => harness.runCommand('claude_mode'));
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /^⚙️ Claude Code backend: 🔁 Per-turn — as in General \(from the next start; still ⚡ JSON-stream now\)\n/);
    assert.deepEqual(harness.getKeyboardLabels(picker).flat().filter((label) => label.endsWith('✓')), ['🔁 Per-turn ✓']);

    await inTopic(topic, () => harness.tapButton(getPickerMessageId(), `ccmode_${json}`));
    assert.deepEqual(switches, [], 'it runs that mode already');
    assert.equal(harness.state.getTopicChoices(topic).claudeMode, json);
    assert.match(harness.edits.at(-1)?.text ?? '', /^⚙️ Claude Code backend: ⚡ JSON-stream — set for this topic\n/);
  });

  it('«As in General» in a topic that runs OpenCode meanwhile only drops the choice', async () => {
    const topic = createTopic(openCodeAdapterName);
    await harness.state.setTopicChoice(topic, 'claudeMode', tmux);
    activeTopics.add(keyToString(topic));
    await inTopic(topic, () => harness.tapButton(getPickerMessageId(), 'ccmode_same'));
    assert.equal(harness.state.getTopicChoices(topic).claudeMode, undefined);
    assert.deepEqual(switches, []);
  });

  it('General\'s picker has no «As in General» row; a tap there stores the mode, says when it applies and moves the ✓', async () => {
    await harness.asGeneral(() => harness.runCommand('claude_mode'));
    const picker = harness.replies.at(-1);
    assert.match(picker?.text ?? '', /mode for all topics: ⚡ JSON-stream/);
    assert.equal(harness.getKeyboardData(picker).flat().includes('ccmode_same'), false);

    await harness.asGeneral(() => harness.tapButton(getPickerMessageId(), `ccmode_${tmux}`));
    assert.equal(harness.state.getTopicDefaults().claudeMode, tmux);
    assert.match(harness.replies.at(-1)?.text ?? '', /^✅ Claude Code mode for all topics: 🖥 tmux\n.*It applies from each topic's next session start or wake-up/);
    assert.ok(harness.getKeyboardLabels(harness.edits.at(-1)).flat().some((label) => label.includes('tmux') && label.endsWith('✓')));
  });
});
