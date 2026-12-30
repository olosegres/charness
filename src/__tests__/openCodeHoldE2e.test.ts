/**
 * @description What people write, and what falls due, while the bot changes its OpenCode version, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`). The change itself is not run: where it stands is handed to the bot (`openCodeHoldViewKit.ts`),
 * and between two runs the state is taken over as the start after it does (`openCodeSwitchKit.ts`). Every scenario runs in a topic that
 * shows the agent's work and in one whose messages are requests (`/verbosity answers`):
 *
 *   boot, a conversation in every topic
 *   → the change is given up: what was written meanwhile arrives once, in the same conversation; `/new` meanwhile is refused with the
 *     reason, and a topic on Claude goes on as always
 *   → the bot is killed meanwhile: the same
 *   → the change goes through. A text, the same short text twice and a voice note from before the restart, a text from after it, a
 *     scheduled run and the retry of a usage limit that fell due meanwhile, twelve texts in one topic → each reaches the new
 *     conversation once, in order, behind what was said before; nobody is told to send anything again
 *   → meanwhile a request whose message is kept, and one its agent still owes an answer to, stay open and nobody posts them
 *   → the bot is killed between two of twelve it hands on: each arrives once, in order
 *
 * What the unit tests cover instead: the reasons, a failed save, a failed change (`openCodeHold.test.ts`), every command and button
 * (`openCodeHeldCommands.test.ts`). An account's server that does not start: `openCodeHoldServerE2e.test.ts`; a change given up on
 * OpenCode 1: `openCodeRestartE2e.test.ts` › "written while the OpenCode version changes".
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { enDict } from '../i18n/en';
import { openCodeNotSwitching } from '../openCodeHold';
import type { OpenRequestState } from '../requests/types';
import { createScheduleRecord } from '../scheduler/store';
import { earlierConversationMarker } from '../utils/earlierConversationBlock';
import { readPersistedState, restartCharnessWithState, startCharnessOnInstance, type PersistedState } from './e2e/fallbackFlowKit';
import { readJsonLines } from './e2e/isolatedCharness';
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { createOpenCodeHoldViewControl, type OpenCodeHoldViewControl } from './openCodeE2e/openCodeHoldViewKit';
import { plantOpenCodeSwitch } from './openCodeE2e/openCodeSwitchKit';
import { flowGroup, OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import { FakeSpeechEngine } from './telegramE2e/fakeSpeechEngine';
import type { TopicDriver } from './telegramE2e/topicDriver';

interface FlowTopic {
  threadId: number;
  folder: string;
  label: string;
  /** Its messages are requests. */
  isAnswers: boolean;
}

function createTopicPair(threadId: number, label: string): [FlowTopic, FlowTopic] {
  const folder = `ochold-${label.toLowerCase()}`;
  return [{ threadId, folder, label, isAnswers: false }, { threadId: threadId + 1, folder: `${folder}-answers`, label: `${label}-ANSWERS`, isAnswers: true }];
}

const written = createTopicPair(321, 'WRITTEN');
const scheduled = createTopicPair(323, 'SCHEDULED');
const limited = createTopicPair(325, 'LIMITED');
const many = createTopicPair(327, 'MANY');
const owed: FlowTopic = { threadId: 329, folder: 'ochold-owed', label: 'OWED', isAnswers: true };
const claude: FlowTopic = { threadId: 330, folder: 'ochold-claude', label: 'CLAUDE', isAnswers: false };
const openCodeTopics = [...written, ...scheduled, ...limited, ...many, owed];

const switching = { ...openCodeNotSwitching, isSwitching: true };
const manyCount = 12;
const handedOnBeforeKill = 3;
/** Written twice: a message is told from another by its place in the chat, not by its words. */
const twinText = 'yes, do it';
const voiceText = 'VOICE-1 go on';
const voiceFileId = 'voice-1';
const claudeTimeoutMs = 60 * 1000;
const msPerHour = 60 * 60 * 1000;
const sweepIntervalMs = 200;
/** Many sweeps of the wake-up engine, each of which would post or remind. */
const sweepsWaitMs = 15 * sweepIntervalMs;
const requestReminderMark = '[Reminder · request ';
const refusal = enDict['openCodeSwitch.commandTryAgainSoon'];
const continueNudge = enDict['apiRetry.continueNudge'];
const lostLines = [enDict['message.lostByStop'], enDict['voice.lostByStop'], enDict['agent.no_session']];

const flow = new OpenCodeV2Flow({
  prefix: 'charness-ochold-',
  folders: [...openCodeTopics, claude].map(({ folder }) => folder),
  timings: { requestSweepIntervalMs: sweepIntervalMs, requestFirstPostRetryDelayMs: sweepIntervalMs, requestRestartWakeStaggerMs: sweepIntervalMs },
});
let speechEngine: FakeSpeechEngine;
let hold: OpenCodeHoldViewControl;

const getTopicKey = ({ threadId }: FlowTopic): string => `${flowGroup.id}:${threadId}`;
const getDriver = ({ threadId }: FlowTopic): TopicDriver => flow.createDriver(threadId);
const getTurnMark = ({ label }: FlowTopic): string => `${label}:EARLIER-TURN`;
const getManyText = ({ label }: FlowTopic, index: number): string => `${label}:M${index.toString().padStart(2, '0')}.`;
const listManyTexts = (topic: FlowTopic): string[] => Array.from({ length: manyCount }, (_, index) => getManyText(topic, index));
const send = ({ threadId }: FlowTopic, text: string): number => flow.fakeTelegram.pushOperatorMessage(threadId, text);
const listOpenRequests = (topic: FlowTopic): OpenRequestState[] => Object.entries(readPersistedState(flow.getLayout()).openRequests ?? {}).flatMap(([key, request]) => (key.startsWith(getTopicKey(topic)) ? [request] : []));

/** The prompts the topic's folder's conversations were given, oldest first, each once. */
function listPrompts({ folder }: FlowTopic): Array<{ sessionId: string; text: string }> {
  const sessionIds = new Set(flow.listSessionIds(folder));
  const seen = new Set<string>();
  return flow.listPrompts().filter(({ sessionId, id }) => {
    if (!sessionIds.has(sessionId) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Which of `marks` the topic's agent was given, every time, in the order it read them. */
function listArrived(topic: FlowTopic, marks: readonly string[]): string[] {
  const anyMark = new RegExp(marks.map((mark) => mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return listPrompts(topic).flatMap(({ text }) => text.match(anyMark) ?? []);
}

async function waitForArrived(topic: FlowTopic, marks: readonly string[], expected: readonly string[]): Promise<void> {
  try {
    await flow.waitFor(`${expected.join(', ')} to reach the agent of ${topic.label}`, () => listArrived(topic, marks).length >= expected.length);
  } catch (error) {
    throw new Error(`the agent of ${topic.label} was given: ${JSON.stringify(listPrompts(topic), null, 2)}`, { cause: error });
  }
  assert.deepEqual(listArrived(topic, marks), expected);
}

const listKept = (topic: FlowTopic): number => readPersistedState(flow.getLayout()).limitHeldPrompts?.[getTopicKey(topic)]?.length ?? 0;

async function waitForKept(topic: FlowTopic, count: number): Promise<void> {
  await flow.waitFor(`${count} kept in ${topic.label}`, () => listKept(topic) >= count);
  assert.equal(listKept(topic), count);
}

/** The bot is told where the change stands, and has taken it in. */
async function tell(view: typeof switching, options?: { handOnAtMost?: number }): Promise<void> {
  hold.set(view, options);
  await flow.waitFor('the bot to be told', () => hold.checkIsTold(flow.getCharness().output));
}

async function restart(edit: (state: PersistedState) => void = () => undefined): Promise<void> {
  flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), edit, hold.launch));
}

async function killAndStart(): Promise<void> {
  await flow.getCharness().kill();
  flow.setCharness(await startCharnessOnInstance(flow.getLayout(), flow.fakeTelegram, hold.launch));
}

function assertNobodyToldToSendAgain(): void {
  for (const topic of openCodeTopics) {
    assert.deepEqual(getDriver(topic).listMessages().filter(({ text }) => lostLines.some((line) => text.includes(line))).map(({ text }) => text), [], topic.label);
  }
}

describe('What is written while the bot changes its OpenCode version: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    hold = createOpenCodeHoldViewControl(flow.getLayout());
    speechEngine = new FakeSpeechEngine(() => ({ status: 200, text: voiceText }));
    const speechUrl = await speechEngine.start();
    fs.writeFileSync(path.join(path.dirname(flow.getLayout().envFile), 'stt.json'), JSON.stringify({ engines: [{ id: 'u1', kind: 'url', url: speechUrl }] }));
    flow.fakeTelegram.registerFile(voiceFileId, Buffer.alloc(2000, 7));
  });

  after(async () => {
    await speechEngine?.stop();
    await flow.tearDown();
  });

  it('every topic has a conversation', async () => {
    hold.set(openCodeNotSwitching);
    await flow.boot(hold.launch);
    await Promise.all([...openCodeTopics, claude].map(async (topic) => getDriver(topic).sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``)));
    await Promise.all(openCodeTopics.map(async (topic) => getDriver(topic).sendAndAwaitReply('/opencode', 'ready in')));
    for (const topic of openCodeTopics.filter(({ isAnswers }) => isAnswers)) await getDriver(topic).sendAndAwaitReply('/verbosity answers', 'This topic shows:');
    // Its agent had read a request, and was at work on it, when the change began.
    const owedSessionId = await flow.beginTurn(owed.threadId, 'OWED:COUNT the boxes');
    await flow.waitFor('the request to count as read', () => listOpenRequests(owed).some(({ isPromptTakenIn }) => isPromptTakenIn === true));
    await flow.endTurn(owedSessionId, 'interrupted');
  });

  it('the change is given up: the message arrives once, in its conversation; `/new` is refused; a Claude topic goes on', async () => {
    await tell(switching);
    for (const topic of written) {
      send(topic, `${topic.label}:CANCEL.`);
      await waitForKept(topic, 1);
      await getDriver(topic).sendAndAwaitReply('/new', refusal);
      await getDriver(topic).sendAndAwaitReply('/version', 'Charness');
      assert.deepEqual(listPrompts(topic), []);
    }
    send(claude, '/claude CLAUDE:ONE.');
    const listClaudePrompts = () => readJsonLines<FakeClaudePrompt>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter(({ text }) => text.includes('CLAUDE:ONE.'));
    await flow.getCharness().waitFor('the message to reach Claude', claudeTimeoutMs, () => listClaudePrompts().length > 0);

    await tell(openCodeNotSwitching);
    for (const topic of written) {
      const [sessionId, ...others] = flow.listSessionIds(topic.folder);
      await waitForArrived(topic, [`${topic.label}:CANCEL.`], [`${topic.label}:CANCEL.`]);
      assert.deepEqual([listPrompts(topic).map((prompt) => prompt.sessionId), others], [[sessionId], []]);
      assert.equal(listPrompts(topic)[0].text.includes(earlierConversationMarker), false);
      flow.deliver(sessionId, `${topic.label}:CANCEL.`);
      await flow.endTurn(sessionId, 'interrupted');
    }
  });

  it('the bot is killed meanwhile: the message arrives once all the same', async () => {
    await tell(switching);
    for (const topic of written) {
      send(topic, `${topic.label}:KILLED.`);
      await waitForKept(topic, 1);
    }
    hold.set(openCodeNotSwitching);
    await killAndStart();
    for (const topic of written) {
      await waitForArrived(topic, [`${topic.label}:KILLED.`], [`${topic.label}:KILLED.`]);
      const [sessionId, ...others] = flow.listSessionIds(topic.folder);
      assert.deepEqual(others, []);
      flow.deliver(sessionId, `${topic.label}:KILLED.`);
      await flow.endTurn(sessionId, 'interrupted');
    }
  });

  it('a text, the same text twice, a voice note and twelve texts wait, over the restart as well', async () => {
    await tell(switching);
    for (const topic of written) {
      send(topic, `${topic.label}:ONE.`);
      send(topic, twinText);
      send(topic, twinText);
      await waitForKept(topic, 3);
      flow.fakeTelegram.pushOperatorVoice(topic.threadId, voiceFileId, 3);
      await waitForKept(topic, 4);
    }
    for (const topic of many) {
      for (const text of listManyTexts(topic)) send(topic, text);
      await waitForKept(topic, manyCount);
    }
    await restart((state) => {
      plantOpenCodeSwitch(flow.getLayout(), state, { id: 'switch-1', runs: 2, carriedAccounts: [] }, Object.fromEntries(openCodeTopics.map((topic) => [getTopicKey(topic), {
        turns: [{ role: 'user' as const, text: `${getTurnMark(topic)} build the shop` }], compactionSummary: null, model: null,
      }])));
      state.schedules = Object.fromEntries(scheduled.map((topic) => {
        const missedJob = createScheduleRecord({
          threadKey: makeTelegramKey(flowGroup.id, topic.threadId), name: 'nightly', prompt: `${topic.label}:RUN. check the logs`, createdBy: 'agent', nowMs: Date.now() - msPerHour,
          spec: { kind: 'cron', cronExpr: '0 0 1 1 *' },
        });
        return [missedJob.id, { ...missedJob, nextRunAt: Date.now() - msPerHour }];
      }));
      state.apiRetries = Object.fromEntries(limited.map((topic) => [getTopicKey(topic), { kind: 'usageLimit', attempt: 1, fireAt: Date.now() + 500 }]));
      // Every open request is due: for a reminder, or for its first post again.
      for (const request of Object.values(state.openRequests ?? {})) request.nextWakeAt = Date.now() - msPerHour;
    });
    for (const topic of written) {
      send(topic, `${topic.label}:TWO.`);
      await waitForKept(topic, 5);
    }
    for (const topic of scheduled) await waitForKept(topic, 1);
    await flow.waitFor('the retries to fall due', () => Object.keys(readPersistedState(flow.getLayout()).apiRetries ?? {}).length === 0 || limited.every((topic) => (readPersistedState(flow.getLayout()).apiRetries?.[getTopicKey(topic)]?.fireAt ?? 0) < Date.now()));
  });

  it('meanwhile the open requests stay open, and nobody posts or reminds of them', async () => {
    const promptCount = flow.listPrompts().length;
    const [before] = listOpenRequests(owed);
    assert.ok(before, 'the request is open');
    await new Promise((resolve) => setTimeout(resolve, sweepsWaitMs));
    assert.equal(flow.listPrompts().length, promptCount);
    const [now, ...others] = listOpenRequests(owed);
    assert.deepEqual([now.id, now.wakeCount, now.isWakeStopped, others], [before.id, before.wakeCount, false, []]);
    const keptRequest = listOpenRequests(written[1]).at(-1);
    assert.ok(keptRequest);
    assert.ok(keptRequest.prompt?.includes(`${written[1].label}:TWO.`), 'the request of the last message is open');
    assert.notEqual(keptRequest.isPromptTakenIn, true);
    assertNobodyToldToSendAgain();
  });

  it('OpenCode is ready: everything reaches the new conversation once, in order, behind what was said before', async () => {
    const formerSessionIds = new Set(openCodeTopics.flatMap(({ folder }) => flow.listSessionIds(folder)));
    await tell(openCodeNotSwitching);
    for (const topic of written) {
      const marks = [getTurnMark(topic), `${topic.label}:ONE.`, twinText, 'VOICE-1', `${topic.label}:TWO.`];
      await waitForArrived(topic, marks, [getTurnMark(topic), `${topic.label}:ONE.`, twinText, twinText, 'VOICE-1', `${topic.label}:TWO.`]);
    }
    for (const topic of scheduled) await waitForArrived(topic, [getTurnMark(topic), `${topic.label}:RUN.`], [getTurnMark(topic), `${topic.label}:RUN.`]);
    for (const topic of limited) await waitForArrived(topic, [getTurnMark(topic), continueNudge], [getTurnMark(topic), continueNudge]);
    await waitForArrived(owed, [getTurnMark(owed), requestReminderMark], [getTurnMark(owed), requestReminderMark]);
    for (const topic of [...written, ...scheduled, ...limited, owed]) {
      const newSessionIds = flow.listSessionIds(topic.folder).filter((id) => !formerSessionIds.has(id));
      assert.equal(newSessionIds.length, 1, `${topic.label}: one new conversation`);
    }
  });

  it('killed between two of the twelve messages it hands on: each arrives once, in order', async () => {
    for (const topic of many) await waitForArrived(topic, listManyTexts(topic), listManyTexts(topic));
    for (const topic of many) await waitForArrived(topic, [getTurnMark(topic)], [getTurnMark(topic)]);
    await tell(switching);
    const [topic] = many;
    const texts = Array.from({ length: manyCount }, (_, index) => `${topic.label}:K${index.toString().padStart(2, '0')}.`);
    for (const text of texts) send(topic, text);
    await waitForKept(topic, manyCount);
    await tell(openCodeNotSwitching, { handOnAtMost: handedOnBeforeKill });
    await flow.waitFor('the first ones to be handed on', () => listKept(topic) === manyCount - handedOnBeforeKill);
    await flow.getCharness().kill();
    hold.set(openCodeNotSwitching);
    flow.setCharness(await startCharnessOnInstance(flow.getLayout(), flow.fakeTelegram, hold.launch));
    await waitForArrived(topic, texts, texts);
    await flow.waitFor('nothing to be kept any more', () => listKept(topic) === 0);
    assert.deepEqual(listArrived(topic, texts), texts);
    assertNobodyToldToSendAgain();
  });
});
