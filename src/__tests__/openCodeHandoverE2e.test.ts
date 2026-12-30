/**
 * @description The first messages after the bot changed its OpenCode version, at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`).
 * The change itself is not run: between two runs the state is taken over as the start after it does
 * (`openCodeE2e/openCodeSwitchKit.ts`). A topic of its own per scenario, all with a conversation from before:
 *
 *   boot, a conversation in every topic, then the change
 *   → two topics of one folder: each agent is told of its own earlier conversation ahead of the first message, once, on the model that
 *     conversation ran; the topic gets one line in place of «ready in»; two messages at once, and a bot killed right after
 *   → the same where the messages are requests (`/verbosity answers`)
 *   → each other thing that wakes an agent: a voice note, a scheduled run, the retry of a usage limit, an open request nobody answered,
 *     a late answer to a question set aside, `/opencode <text>` — never «No agent running»
 *   → a conversation that could not be read: its topic says so, its agent is told that it is missing
 *   → `/quit` and `/new` ahead of the first message: nothing of the old conversation comes back
 *   → a topic moved to Claude first takes it along; one that ran Claude all the time hears nothing, and gets it back on OpenCode,
 *     ahead of the usual hand-over from Claude, in one prompt
 *   → the way back: the earlier conversation goes on and is told what was said since
 *   → a move from OpenCode to Claude with no change of version: the last compaction's summary goes along
 *
 * What the unit tests cover instead: reading, saving, the rules per topic (`openCodeHandover.test.ts`), a pick in `/sessions`, a slash
 * command first, a start that fails (`openCodeHandoverWiring.test.ts`).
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
import { createScheduleRecord } from '../scheduler/store';
import type { ConversationForHandover } from '../types';
import { earlierConversationMarker } from '../utils/earlierConversationBlock';
import { assertOnceSaved, readPersistedState, restartCharnessWithState, type PersistedState } from './e2e/fallbackFlowKit';
import { readJsonLines } from './e2e/isolatedCharness';
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { plantOpenCodeSwitch, type PlantedConversations } from './openCodeE2e/openCodeSwitchKit';
import { flowGroup, OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import { FakeSpeechEngine } from './telegramE2e/fakeSpeechEngine';
import type { TopicDriver } from './telegramE2e/topicDriver';

interface FlowTopic {
  threadId: number;
  folder: string;
  /** Marks what was said in its earlier conversation, and its new messages. */
  label: string;
}

const first: FlowTopic = { threadId: 301, folder: 'ocswitch-shared', label: 'FIRST' };
const second: FlowTopic = { threadId: 302, folder: 'ocswitch-shared', label: 'SECOND' };
const answers: FlowTopic = { threadId: 303, folder: 'ocswitch-answers', label: 'ANSWERS' };
const voice: FlowTopic = { threadId: 304, folder: 'ocswitch-voice', label: 'VOICE' };
const scheduled: FlowTopic = { threadId: 305, folder: 'ocswitch-scheduled', label: 'SCHEDULED' };
const limited: FlowTopic = { threadId: 306, folder: 'ocswitch-limited', label: 'LIMITED' };
const requested: FlowTopic = { threadId: 307, folder: 'ocswitch-requested', label: 'REQUESTED' };
const aside: FlowTopic = { threadId: 308, folder: 'ocswitch-aside', label: 'ASIDE' };
const typed: FlowTopic = { threadId: 309, folder: 'ocswitch-typed', label: 'TYPED' };
const unread: FlowTopic = { threadId: 310, folder: 'ocswitch-unread', label: 'UNREAD' };
const quit: FlowTopic = { threadId: 311, folder: 'ocswitch-quit', label: 'QUIT' };
const renewed: FlowTopic = { threadId: 312, folder: 'ocswitch-renewed', label: 'RENEWED' };
const moved: FlowTopic = { threadId: 313, folder: 'ocswitch-moved', label: 'MOVED' };
const parked: FlowTopic = { threadId: 314, folder: 'ocswitch-parked', label: 'PARKED' };
const compacted: FlowTopic = { threadId: 315, folder: 'ocswitch-compacted', label: 'COMPACTED' };
const openCodeTopics = [first, second, answers, voice, scheduled, limited, requested, aside, typed, unread, quit, renewed, moved, parked, compacted];

const formerModel = { providerID: 'google', id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' };
const defaultModel = { providerID: 'openai', id: 'gpt-5.4', name: 'GPT-5.4' };
const questionWaitMs = 3000;
const voiceFileId = 'voice-1';
const claudeTimeoutMs = 60 * 1000;
const msPerHour = 60 * 60 * 1000;
const summaryLine = enDict['openCodeSwitch.newConversationWithSummary'].replace('{version}', '2');
const unreadLine = enDict['openCodeSwitch.newConversationUnread'].replace('{version}', '2');
const noAgentLine = enDict['thread.no_agent_with_binding'].split('{subdir}')[0];
const readyWords = 'ready in';
const requestReminderMark = '[Reminder · request ';

const flow = new OpenCodeV2Flow({
  prefix: 'charness-ocswitch-',
  folders: [...new Set(openCodeTopics.map((topic) => topic.folder))],
  models: [defaultModel, formerModel],
  timings: { questionSetAsideWaitMs: questionWaitMs, requestSweepIntervalMs: 500 },
});
let speechEngine: FakeSpeechEngine;
/** The conversations from before the change, by the topic's label. */
const formerSessionIds = new Map<string, string>();

const getTopicKey = ({ threadId }: FlowTopic): string => `${flowGroup.id}:${threadId}`;
const getDriver = ({ threadId }: FlowTopic): TopicDriver => flow.createDriver(threadId);
const getTurnMark = ({ label }: FlowTopic): string => `${label}-EARLIER-TURN`;
const getSummaryMark = ({ label }: FlowTopic): string => `${label}-EARLIER-SUMMARY`;
const listTexts = (topic: FlowTopic): string[] => getDriver(topic).listMessages().map((message) => message.text);
const countIn = (text: string, part: string): number => text.split(part).length - 1;

function buildEarlierConversation(topic: FlowTopic): ConversationForHandover {
  return {
    turns: [{ role: 'user', text: `${getTurnMark(topic)} build the shop` }, { role: 'assistant', text: `${topic.label} the cart is done` }],
    compactionSummary: `${getSummaryMark(topic)}: the shop has a catalogue`,
    model: `${formerModel.providerID}/${formerModel.id}`,
  };
}

/** The prompts the server got in the topic's folder's conversations since the change, oldest first. */
function listNewPrompts(fragment: string): Array<{ sessionId: string; text: string }> {
  const former = new Set(formerSessionIds.values());
  const seen = new Set<string>();
  return flow.listPrompts().filter((prompt) => {
    if (former.has(prompt.sessionId) || !prompt.text.includes(fragment) || seen.has(prompt.id)) return false;
    seen.add(prompt.id);
    return true;
  });
}

/** The prompt with `fragment` reaches a new conversation, once, told of the topic's own earlier one ahead of its words. */
async function assertToldFirst(topic: FlowTopic, fragment: string): Promise<{ sessionId: string; text: string }> {
  await flow.waitFor(`«${fragment}» to reach a new conversation`, () => listNewPrompts(fragment).length > 0);
  const prompts = listNewPrompts(fragment);
  assert.equal(prompts.length, 1, prompts.map((prompt) => prompt.text).join('\n=====\n'));
  const [prompt] = prompts;
  for (const mark of [earlierConversationMarker, getTurnMark(topic), getSummaryMark(topic)]) assert.equal(countIn(prompt.text, mark), 1, `${mark} in: ${prompt.text}`);
  assert.ok(prompt.text.indexOf(getSummaryMark(topic)) < prompt.text.lastIndexOf(fragment), 'ahead of its words');
  for (const other of openCodeTopics) if (other !== topic) assert.ok(!prompt.text.includes(`${other.label}-EARLIER`), `nothing of ${other.label}`);
  assert.equal(flow.fake.sessions.find((session) => session.id === prompt.sessionId)?.model?.id, formerModel.id, 'on the model the earlier conversation ran');
  return prompt;
}

/** The topic says once that its conversation is a new one, and neither «ready in» nor that no agent runs. */
async function assertToldInTopic(topic: FlowTopic, line: string, since: number): Promise<void> {
  const listNew = () => getDriver(topic).listMessages().filter((message) => message.message_id > since).map((message) => message.text);
  await flow.waitFor(`the line in ${topic.label}`, () => listNew().includes(line));
  await getDriver(topic).sendAndAwaitReply('/version', 'Charness');
  const texts = listNew();
  assert.equal(texts.filter((text) => text === line).length, 1, texts.join('\n---\n'));
  assert.deepEqual(texts.filter((text) => text.includes(readyWords) || text.includes(noAgentLine) || text.includes(enDict['agent.no_session'])), []);
}

const getNewestMessageId = (topic: FlowTopic): number => getDriver(topic).listMessages().at(-1)?.message_id ?? 0;

let answerCount = 0;

/** The agent reads what waits with `fragment`, says `words` and is done. */
async function answer(topic: FlowTopic, sessionId: string, fragment: string, words: string): Promise<void> {
  answerCount += 1;
  flow.deliver(sessionId, fragment);
  flow.endText(sessionId, `msg_answer_${answerCount}`, words, 'stop');
  await getDriver(topic).waitForMessage(`the answer «${words}»`, (message) => message.text.includes(words));
  await flow.endTurn(sessionId);
}

const readClaudePrompts = (fragment: string): string[] =>
  readJsonLines<FakeClaudePrompt>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).map((prompt) => prompt.text).filter((text) => text.includes(fragment));

async function waitForClaudePrompt(fragment: string): Promise<string> {
  await flow.getCharness().waitFor(`«${fragment}» to reach Claude`, claudeTimeoutMs, () => readClaudePrompts(fragment).length > 0);
  const prompts = readClaudePrompts(fragment);
  assert.equal(prompts.length, 1, prompts.join('\n=====\n'));
  return prompts[0];
}

/** The operator has the topic taken over by `agent` with `words`, and lets it know what was said before. */
async function moveTo(topic: FlowTopic, agent: 'claude' | 'opencode', words: string): Promise<void> {
  const since = getNewestMessageId(topic);
  const continueData = `bsw_ok_${agent}`;
  const driver = getDriver(topic);
  flow.fakeTelegram.pushOperatorMessage(topic.threadId, `/${agent} ${words}`);
  const question = await driver.waitForMessage('the hand-over question', (message) => message.message_id > since && driver.getKeyboardData(message).flat().includes(continueData));
  await driver.tapAndAwaitAnswer(question, continueData);
}

async function restart(edit: (state: PersistedState) => void = () => undefined): Promise<void> {
  flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), edit));
}

describe('The first messages after a change of the OpenCode version: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    speechEngine = new FakeSpeechEngine(() => ({ status: 200, text: 'VOICE-1 go on' }));
    const speechUrl = await speechEngine.start();
    fs.writeFileSync(path.join(path.dirname(flow.getLayout().envFile), 'stt.json'), JSON.stringify({ engines: [{ id: 'u1', kind: 'url', url: speechUrl }] }));
    flow.fakeTelegram.registerFile(voiceFileId, Buffer.alloc(2000, 7));
  });

  after(async () => {
    await speechEngine?.stop();
    await flow.tearDown();
  });

  it('every topic has a conversation, then the version changes', async () => {
    await flow.boot();
    await Promise.all(openCodeTopics.map(async (topic) => {
      await getDriver(topic).sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
      await getDriver(topic).sendAndAwaitReply('/opencode', readyWords);
    }));
    for (const topic of [answers, requested]) await getDriver(topic).sendAndAwaitReply('/verbosity answers', 'This topic shows:');
    // One request stays unanswered, one question is set aside, one topic runs Claude over its OpenCode conversation.
    const requestedSessionId = await flow.beginTurn(requested.threadId, 'REQUESTED-0 count the boxes');
    const asideSessionId = await flow.beginTurn(aside.threadId, 'ASIDE-0 paint the door');
    flow.fake.askForm(
      {
        sessionID: asideSessionId, title: 'Questions', metadata: { kind: 'question', tool: { messageID: 'msg_q', id: 'call_q' } },
        fields: [{ key: 'q0', title: 'Color', description: 'Which color?', type: 'string', custom: true, options: [{ value: 'red', label: 'red', description: '' }] }],
      },
      path.join(flow.getLayout().workRoot, aside.folder),
    );
    await flow.waitFor('the question to be set aside', () => (readPersistedState(flow.getLayout()).setAsideQuestions?.[getTopicKey(aside)]?.length ?? 0) === 1);
    flow.say(asideSessionId, 'msg_aside', 'Going on without a color.');
    await flow.endTurn(asideSessionId);
    flow.fakeTelegram.pushOperatorMessage(parked.threadId, '/claude PARKED-0 look around');
    await waitForClaudePrompt('PARKED-0');
    // Only then it comes back as a reminder and not as itself. The bot looks every ten seconds.
    await flow.waitFor('the request to count as read', () =>
      Object.values(readPersistedState(flow.getLayout()).openRequests ?? {}).some(({ prompt, isPromptTakenIn }) => prompt?.includes('REQUESTED-0') === true && isPromptTakenIn === true));
    await flow.endTurn(requestedSessionId, 'interrupted');

    await restart((state) => {
      const conversations: PlantedConversations = Object.fromEntries(openCodeTopics.filter((topic) => topic !== unread && topic !== compacted).map((topic) => [getTopicKey(topic), buildEarlierConversation(topic)]));
      for (const topic of openCodeTopics) {
        const key = getTopicKey(topic);
        const sessionId = topic === parked ? state.parkedSessions?.[key]?.opencodeSessionId : state.agents?.[key]?.opencodeSessionId;
        assert.ok(sessionId, `${topic.label} has a conversation`);
        if (topic !== compacted) formerSessionIds.set(topic.label, sessionId);
      }
      const compactedAgent = state.agents?.[getTopicKey(compacted)];
      plantOpenCodeSwitch(flow.getLayout(), state, { id: 'switch-1', runs: 2, carriedAccounts: [] }, conversations);
      // This topic is not part of the change: it moves to Claude the everyday way.
      assert.ok(compactedAgent && state.agents);
      delete state.openCodeHandovers?.[getTopicKey(compacted)];
      state.agents[getTopicKey(compacted)] = { ...compactedAgent, opencodeSessionId: flow.listSessionIds(compacted.folder)[0] };

      const missedJob = createScheduleRecord({
        threadKey: makeTelegramKey(flowGroup.id, scheduled.threadId), name: 'nightly', prompt: 'SCHEDULED-1 check the logs', createdBy: 'agent', nowMs: Date.now() - msPerHour,
        spec: { kind: 'cron', cronExpr: '0 0 1 1 *' },
      });
      state.schedules = { [missedJob.id]: { ...missedJob, nextRunAt: Date.now() - msPerHour } };
      state.apiRetries = { [getTopicKey(limited)]: { kind: 'usageLimit', attempt: 1, fireAt: Date.now() + 1000 } };
      const requests = Object.values(state.openRequests ?? {}).filter((request) => request.prompt?.includes('REQUESTED-0'));
      assert.equal(requests.length, 1, 'the request is open');
      requests[0].nextWakeAt = Date.now();
    });
  });

  it('two topics of one folder, two messages at once: each agent is told of its own conversation, once', async () => {
    const since = getNewestMessageId(first);
    flow.fakeTelegram.pushOperatorMessage(first.threadId, 'FIRST-1 go on');
    flow.fakeTelegram.pushOperatorMessage(first.threadId, 'FIRST-2 and hurry');
    flow.fakeTelegram.pushOperatorMessage(second.threadId, 'SECOND-1 go on');
    const told = await assertToldFirst(first, 'FIRST-1');
    await flow.waitFor('the second message', () => listNewPrompts('FIRST-2').length > 0);
    // The two may have become one prompt.
    if (!told.text.includes('FIRST-2')) assert.ok(!listNewPrompts('FIRST-2')[0].text.includes(earlierConversationMarker), 'only the first is told');
    const secondTold = await assertToldFirst(second, 'SECOND-1');
    assert.notEqual(told.sessionId, secondTold.sessionId);
    await assertToldInTopic(first, summaryLine, since);
  });

  it('the bot dies right after: the same conversation goes on, and nothing is told again', async () => {
    const [{ sessionId }] = listNewPrompts('FIRST-1');
    await restart();
    await flow.waitFor('the event stream', () => flow.fake.countStreams() > 0);
    assert.equal(await flow.sendPrompt(first.threadId, 'FIRST-3 the last one'), sessionId);
    const [prompt] = listNewPrompts('FIRST-3');
    assert.ok(!prompt.text.includes(earlierConversationMarker), prompt.text);
    assert.equal(listTexts(first).filter((text) => text === summaryLine).length, 1);
  });

  it('a topic whose messages are requests', async () => {
    const since = getNewestMessageId(answers);
    flow.fakeTelegram.pushOperatorMessage(answers.threadId, 'ANSWERS-1 go on');
    await assertToldFirst(answers, 'ANSWERS-1');
    await assertToldInTopic(answers, summaryLine, since);
  });

  it('a voice note', async () => {
    flow.fakeTelegram.pushOperatorVoice(voice.threadId, voiceFileId, 3);
    await assertToldFirst(voice, 'VOICE-1');
  });

  it('a scheduled run, the retry of a limit and an open request start the new conversation by themselves', async () => {
    await assertToldFirst(scheduled, 'SCHEDULED-1');
    await assertToldFirst(limited, enDict['apiRetry.continueNudge']);
    // Its agent had read the request itself.
    await assertToldFirst(requested, requestReminderMark);
    for (const topic of [scheduled, limited, requested]) assert.deepEqual(listTexts(topic).filter((text) => text.includes(noAgentLine)), [], topic.label);
  });

  it('a late answer to a question set aside', async () => {
    const question = getDriver(aside).listMessages().find((message) => message.text.includes('Which color?'));
    assert.ok(question);
    const [data] = getDriver(aside).getKeyboardData(question).flat();
    await getDriver(aside).tapAndAwaitAnswer(question, data);
    await assertToldFirst(aside, '[Late answer to your question asked ');
  });

  it('`/opencode <text>`', async () => {
    const since = getNewestMessageId(typed);
    flow.fakeTelegram.pushOperatorMessage(typed.threadId, '/opencode TYPED-1 go on');
    await assertToldFirst(typed, 'TYPED-1');
    await assertToldInTopic(typed, summaryLine, since);
  });

  it('a conversation that could not be read: the topic and the agent are told that it is missing', async () => {
    const since = getNewestMessageId(unread);
    flow.fakeTelegram.pushOperatorMessage(unread.threadId, 'UNREAD-1 go on');
    await flow.waitFor('the prompt', () => listNewPrompts('UNREAD-1').length > 0);
    const [prompt] = listNewPrompts('UNREAD-1');
    assert.ok(prompt.text.includes(`${earlierConversationMarker} `) && prompt.text.includes('It could not be read.'), prompt.text);
    await assertToldInTopic(unread, unreadLine, since);
  });

  it('`/quit` and `/new` ahead of the first message: nothing of the old conversation comes back', async () => {
    const quitDriver = getDriver(quit);
    await quitDriver.sendAndAwaitReply('/quit', '');
    await quitDriver.sendAndAwaitReply('QUIT-1 go on', noAgentLine);
    await quitDriver.sendAndAwaitReply('/opencode', readyWords);
    await getDriver(renewed).sendAndAwaitReply('/new', readyWords);
    for (const [topic, words] of [[quit, 'QUIT-2 go on'], [renewed, 'RENEWED-1 go on']] as const) {
      flow.fakeTelegram.pushOperatorMessage(topic.threadId, words);
      await flow.waitFor(words, () => listNewPrompts(words).length > 0);
      assert.ok(!listNewPrompts(words)[0].text.includes('EARLIER'), words);
      assert.ok(!listTexts(topic).includes(summaryLine));
      await assertOnceSaved(() => {
        const state = readPersistedState(flow.getLayout());
        assert.equal(state.openCodeHandovers?.[getTopicKey(topic)], undefined);
        assert.equal(state.openCodeOrigins?.[getTopicKey(topic)], undefined);
      });
    }
  });

  it('a topic moved to Claude ahead of its first message takes it along', async () => {
    await moveTo(moved, 'claude', 'MOVED-1 go on');
    const prompt = await waitForClaudePrompt('MOVED-1');
    for (const mark of [getTurnMark(moved), getSummaryMark(moved)]) assert.equal(countIn(prompt, mark), 1, prompt);
  });

  it('a Claude topic with an OpenCode conversation behind it: Claude hears nothing of it, OpenCode gets it back with the hand-over', async () => {
    flow.fakeTelegram.pushOperatorMessage(parked.threadId, 'PARKED-1 still Claude');
    assert.ok(!(await waitForClaudePrompt('PARKED-1')).includes('EARLIER'));
    await moveTo(parked, 'opencode', 'PARKED-2 your turn');
    const { text } = await assertToldFirst(parked, 'PARKED-2');
    assert.ok(text.indexOf(getSummaryMark(parked)) < text.indexOf('[Backend switch]'), text);
    assert.equal(countIn(text, 'PARKED-1 still Claude'), 1, 'what Claude was told');
  });

  it('a move to Claude with no change of version: the summary of the last compaction goes along', async () => {
    const [sessionId] = flow.listSessionIds(compacted.folder);
    flow.store(sessionId, { id: 'msg_compaction', type: 'compaction', status: 'completed', summary: 'COMPACTED-SUMMARY: half the shop stands' });
    await flow.beginTurn(compacted.threadId, 'COMPACTED-1 paint the shop');
    flow.store(sessionId, { id: 'msg_user', type: 'user', text: 'COMPACTED-1 paint the shop' });
    flow.endText(sessionId, 'msg_painted', 'The shop is blue.', 'stop');
    await flow.endTurn(sessionId);
    await moveTo(compacted, 'claude', 'COMPACTED-2 go on');
    const prompt = await waitForClaudePrompt('COMPACTED-2');
    assert.equal(countIn(prompt, 'COMPACTED-SUMMARY: half the shop stands'), 1, prompt);
    assert.ok(prompt.includes('The shop is blue.'), prompt);
  });

  it('the way back: the earlier conversation goes on and is told what was said since', async () => {
    const [{ sessionId }] = listNewPrompts('SECOND-1');
    await answer(second, sessionId, 'SECOND-1', 'The till works.');
    const formerSessionId = formerSessionIds.get(second.label);
    await restart((state) => {
      plantOpenCodeSwitch(flow.getLayout(), state, { id: 'switch-2', runs: 1, carriedAccounts: [] }, {
        [getTopicKey(second)]: { turns: [{ role: 'user', text: 'SECOND-SINCE-TURN go on' }, { role: 'assistant', text: 'The till works.' }], compactionSummary: null, model: null },
      });
      assert.equal(state.agents?.[getTopicKey(second)]?.opencodeSessionId, formerSessionId);
    });
    const since = getNewestMessageId(second);
    assert.equal(await flow.sendPrompt(second.threadId, 'SECOND-2 and the door'), formerSessionId);
    const prompt = flow.listPrompts().find((candidate) => candidate.text.includes('SECOND-2'));
    assert.equal(countIn(prompt?.text ?? '', 'SECOND-SINCE-TURN'), 1);
    assert.ok(!prompt?.text.includes(getSummaryMark(second)), 'it knows its own conversation');
    await assertToldInTopic(second, enDict['openCodeSwitch.earlierConversationWithSummary'], since);
  });
});
