/**
 * @description The first messages after the bot changed its OpenCode version while the server of ONE account does not start, at PROCESS
 * level (`openCodeE2e/openCodeV2MoveKit.ts`: a server per account). The change itself is not run: the state is taken over as the start
 * after it does (`openCodeSwitchKit.ts`). Where it matters, once in a topic that shows the agent's work and once in one whose messages
 * are requests (`/verbosity answers`):
 *
 *   boot, a conversation in every topic of the default login and of «Work», then the change
 *   → the default server does not start: its topics keep what is written, and a scheduled run, and say why; the topics of «Work» go on
 *   → it starts: the next message there has everything that was kept handed on, in order, also in the topic nobody wrote in
 *   → the server of «Work» does not start: only its topics wait, one first written in much later too; `/claude` takes the message
 *     and what was said before along; the topics of the default login go on
 *
 * The change under way, a restart, a kill: `openCodeHoldE2e.test.ts`. The rules: `openCodeHold.test.ts`. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { enDict } from '../i18n/en';
import { createScheduleRecord } from '../scheduler/store';
import { backendSwitchContinueCallback } from '../utils/backendSwitchPlan';
import type { PersistedState } from './e2e/fallbackFlowKit';
import { readJsonLines } from './e2e/isolatedCharness';
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { plantOpenCodeSwitch } from './openCodeE2e/openCodeSwitchKit';
import { flowGroup } from './openCodeE2e/openCodeV2FlowKit';
import { getTopicKey, OpenCodeV2MoveFlow, type MoveTopic, type StoreName } from './openCodeE2e/openCodeV2MoveKit';

interface HoldTopic extends MoveTopic {
  label: string;
  store: StoreName;
  /** Its messages are requests. */
  isAnswers: boolean;
}

function createTopic(threadId: number, label: string, store: StoreName, isAnswers = false): HoldTopic {
  return { threadId, folder: `ocholdserver-${label.toLowerCase()}`, label, store, isAnswers };
}

const onDefault = [createTopic(341, 'HOME', 'default'), createTopic(342, 'HOME-ANSWERS', 'default', true)];
const scheduled = createTopic(343, 'SCHEDULED', 'default');
const onWork = [createTopic(344, 'WORK', 'work'), createTopic(345, 'WORK-ANSWERS', 'work', true)];
const toClaude = [createTopic(346, 'MOVED', 'work'), createTopic(347, 'MOVED-ANSWERS', 'work', true)];
const late = createTopic(348, 'LATE', 'work');
const topics = [...onDefault, scheduled, ...onWork, ...toClaude, late];

const msPerHour = 60 * 60 * 1000;
const claudeTimeoutMs = 60 * 1000;
const getLine = (key: 'openCodeSwitch.notReady' | 'openCodeSwitch.notReadyMessageKept'): string => enDict[key].replace('{version}', '2').replace('{reason}', enDict['openCodeSwitch.serverDownReason']);
const notReadyLine = getLine('openCodeSwitch.notReady');
const messageKeptLine = getLine('openCodeSwitch.notReadyMessageKept');

const flow = new OpenCodeV2MoveFlow('charness-ocholdserver-', topics, { openCodeServerUpBudgetMs: 1000 });

const getTurnMark = ({ label }: HoldTopic): string => `${label}:EARLIER.`;
const getText = ({ label }: HoldTopic, name: string): string => `${label}:${name}.`;
const send = ({ threadId }: HoldTopic, text: string): number => flow.fakeTelegram.pushOperatorMessage(threadId, text);
const countLines = ({ threadId }: HoldTopic, line: string): number => flow.createDriver(threadId).listMessages().filter(({ text }) => text === line).length;
const waitForLines = (topic: HoldTopic, line: string, count: number): Promise<void> => flow.waitFor(`«${line}» ${count} times in ${topic.label}`, () => countLines(topic, line) >= count);

/** The prompts that carry `text`, each once: on which store, and what they say. */
function listArrivals({ folder }: HoldTopic): Array<{ store: StoreName; text: string }> {
  const directory = path.join(flow.getLayout().workRoot, folder);
  const seen = new Set<string>();
  return flow.listPrompts().flatMap(({ id, sessionId, text }) => {
    const store = (['default', 'work'] as const).find((name) => flow.getStore(name).sessions.some((session) => session.id === sessionId && session.directory === directory));
    if (store === undefined || seen.has(id)) return [];
    seen.add(id);
    return [{ store, text }];
  });
}

/** Each of `names` reached the topic's agent on its own account once, in this order, the first behind what was said before the change. */
async function assertArrived(topic: HoldTopic, names: readonly string[]): Promise<void> {
  const texts = names.map((name) => getText(topic, name));
  const listCarriers = (): Array<{ store: StoreName; text: string }> => listArrivals(topic).filter(({ text }) => texts.some((one) => text.includes(one)));
  const getAll = (): string => listCarriers().map(({ text }) => text).join('\n');
  await flow.waitFor(`${texts.join(', ')} to arrive`, () => texts.every((text) => getAll().includes(text)));
  const all = getAll();
  const positions = [getTurnMark(topic), ...texts].map((text) => {
    assert.equal(all.split(text).length, 2, `${text} once in: ${all}`);
    return all.indexOf(text);
  });
  assert.deepEqual(positions, [...positions].sort((one, other) => one - other), all);
  assert.deepEqual([...new Set(listCarriers().map(({ store }) => store))], [topic.store]);
}

/** Restart with no server left and the one of `broken` not starting. */
async function restartWithBrokenServer(broken: StoreName, edit: (state: PersistedState) => void = () => undefined): Promise<void> {
  await flow.restart((state) => {
    for (const pid of flow.listServerPids()) flow.killServer(pid);
    flow.breakServer(broken === 'default' ? undefined : broken);
    edit(state);
  });
}

describe('The server of one account does not start after a change of the OpenCode version: built charness, fake Bot API, a stand-in server per store', () => {
  before(async () => {
    await flow.setUpAccounts();
    await flow.boot();
  });

  after(() => flow.tearDown());

  it('every topic has a conversation; then the version changes and the default server does not start', async () => {
    for (const topic of topics) {
      const driver = await flow.openTopic(topic);
      if (topic.store === 'work') await driver.sendAndAwaitReply('/accounts use Work', 'OpenCode account for this topic: Work');
      if (topic.isAnswers) await driver.sendAndAwaitReply('/verbosity answers', 'This topic shows:');
    }
    await restartWithBrokenServer('default', (state) => {
      plantOpenCodeSwitch(flow.getLayout(), state, { id: 'switch-1', runs: 2, carriedAccounts: ['work'] }, Object.fromEntries(topics.map((topic) => [getTopicKey(topic), {
        turns: [{ role: 'user' as const, text: `${getTurnMark(topic)} build the shop` }], compactionSummary: null, model: null,
      }])));
      const missedJob = createScheduleRecord({
        threadKey: makeTelegramKey(flowGroup.id, scheduled.threadId), name: 'nightly', prompt: `${getText(scheduled, 'RUN')} check the logs`, createdBy: 'agent', nowMs: Date.now() - msPerHour,
        spec: { kind: 'cron', cronExpr: '0 0 1 1 *' },
      });
      state.schedules = { [missedJob.id]: { ...missedJob, nextRunAt: Date.now() - msPerHour } };
    });
  });

  it('its topics keep what comes and say why at every message; the topics of «Work» go on', async () => {
    for (const topic of onDefault) {
      send(topic, getText(topic, 'ONE'));
      await waitForLines(topic, messageKeptLine, 1);
      send(topic, getText(topic, 'TWO'));
      await waitForLines(topic, messageKeptLine, 2);
    }
    await waitForLines(scheduled, notReadyLine, 1);
    for (const topic of onWork) {
      send(topic, getText(topic, 'ONE'));
      await assertArrived(topic, ['ONE']);
      assert.equal(countLines(topic, messageKeptLine), 0);
    }
    assert.deepEqual([...onDefault, scheduled].flatMap(listArrivals), []);
  });

  it('it starts again: the next message has all that was kept handed on in order, in the other topics too', async () => {
    flow.mendServer();
    const [first, second] = onDefault;
    send(first, getText(first, 'THREE'));
    await assertArrived(first, ['ONE', 'TWO', 'THREE']);
    await assertArrived(second, ['ONE', 'TWO']);
    await assertArrived(scheduled, ['RUN']);
    assert.deepEqual([countLines(first, messageKeptLine), countLines(second, messageKeptLine), countLines(scheduled, notReadyLine)], [2, 2, 1], 'said no more');
  });

  it('the server of «Work» does not start: `/claude` takes the kept message and what was said before along', async () => {
    await restartWithBrokenServer('work');
    for (const topic of toClaude) {
      send(topic, getText(topic, 'ONE'));
      await waitForLines(topic, messageKeptLine, 1);
      const driver = flow.createDriver(topic.threadId);
      const sentAt = send(topic, '/claude');
      const question = await driver.waitForMessage('the hand-over question', (message) => message.message_id > sentAt && driver.getKeyboardData(message).flat().includes(backendSwitchContinueCallback));
      await driver.tapAndAwaitAnswer(question, backendSwitchContinueCallback);
      const listPrompts = (): string[] => readJsonLines<FakeClaudePrompt>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).map(({ text }) => text).filter((text) => text.includes(`${topic.label}:`));
      await flow.getCharness().waitFor('the message to reach Claude', claudeTimeoutMs, () => listPrompts().some((text) => text.includes(getText(topic, 'ONE'))));
      const all = listPrompts().join('\n');
      for (const text of [getTurnMark(topic), getText(topic, 'ONE')]) assert.equal(all.split(text).length, 2, `${text} once in: ${all}`);
      assert.ok(all.indexOf(getTurnMark(topic)) < all.indexOf(getText(topic, 'ONE')), all);
      assert.deepEqual(listArrivals(topic), []);
    }
  });

  it('a topic of «Work» first written in later waits as well, the default login’s go on; its server starts and the next message brings both', async () => {
    const [first] = onDefault;
    await flow.sendPrompt(first.threadId, getText(first, 'FOUR'));
    send(late, getText(late, 'ONE'));
    await waitForLines(late, messageKeptLine, 1);
    flow.mendServer('work');
    send(late, getText(late, 'TWO'));
    await assertArrived(late, ['ONE', 'TWO']);
  });
});
