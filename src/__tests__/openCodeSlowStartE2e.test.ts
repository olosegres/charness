/**
 * @description A bot on OpenCode 2 starts while OpenCode cannot, at PROCESS level: neither the start nor a Claude topic waits for it, and
 * nothing of the OpenCode topics is lost. One flow, in order:
 *
 *   every topic has a conversation on OpenCode 2, one of them on Claude
 *   → the program file is lost and its host says nothing: the bot reads messages and Claude answers as ever; the topics with something
 *     waiting hear one line, the one nobody misses hears nothing; one download for all accounts
 *   → the download breaks off: one line more, none for the bot's own next tries; the host answers: all that was kept arrives by itself
 *   → file and servers go while the bot runs: the conversations are kept through the download
 *   → the servers live and answer nothing: the same start; a message leaves the agent's open question open, its answer is kept like the message, a
 *     usage limit of Claude is announced as ever; `/esc` and `/model` say at once why they cannot, `/quit` closes the agent's question;
 *     answer, message and the account picked before the start go on once the servers answer
 *
 * The rules case by case: `openCodeHold.test.ts`, `openCodeReopening.test.ts`, `openCodeProvisionInstall.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { enDict } from '../i18n/en';
import { createScheduleRecord } from '../scheduler/store';
import type { PersistedState } from './e2e/fallbackFlowKit';
import { createSwitchTopic, OpenCodeSwitchFlow, type SwitchTopic } from './openCodeE2e/openCodeSwitchFlowKit';
import { getRung, getTopicKey, type MoveTopic } from './openCodeE2e/openCodeV2MoveKit';
import { flowGroup } from './openCodeE2e/openCodeV2FlowKit';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';

const home = createSwitchTopic(401, 'HOME', 'default');
const second = createSwitchTopic(402, 'SECOND', 'second');
const scheduled = createSwitchTopic(403, 'SCHEDULED', 'default');
/** Nobody misses its agent. */
const idle = createSwitchTopic(404, 'IDLE', 'default');
const claude: MoveTopic = { threadId: 405, folder: 'ocslow-claude' };
const topics = [home, second, scheduled, idle];

const msPerHour = 60 * 60 * 1000;
/** Far below the 60 s a start gives one silent server, and far above what a busy computer needs. */
const startLimitMs = 30_000;
const retryDelayMs = 3000;

const flow = new OpenCodeSwitchFlow('charness-ocslow-', topics, {
  others: [claude], timings: { openCodeServerUpBudgetMs: 60_000, openCodeServerRetryDelayMs: retryDelayMs },
});

const getLine = (key: 'openCodeSwitch.notReady' | 'openCodeSwitch.notReadyMessageKept', reason: string): string => enDict[key].replace('{version}', '2').replace('{reason}', reason);
const downloading = enDict['openCodeSwitch.binaryDownloadingReason'];
const brokenOff = enDict['openCodeSwitch.binaryLostNotice'].replace('{reason}', enDict['openCodeSwitch.screen.downloadReason']).replace(/\.$/, '');
const listTexts = ({ threadId }: MoveTopic): string[] => flow.createDriver(threadId).listMessages().map(({ text }) => text);
const notAnswering = getLine('openCodeSwitch.notReady', enDict['openCodeSwitch.serverDownReason']);
const countLines = (topic: MoveTopic, words: string): number => listTexts(topic).filter((text) => text.includes(words)).length;

/** The bot is stopped, `prepare` runs, and it starts again: fast enough, and Claude answers. */
async function startWith(name: string, prepare: () => void, edit: (state: PersistedState) => void = () => undefined): Promise<void> {
  let begunAt = 0;
  await flow.restart((state) => {
    prepare();
    edit(state);
    begunAt = Date.now();
  });
  const startMs = Date.now() - begunAt;
  await flow.assertClaudeAnswers(claude, `CLAUDE:${name}.`);
  const claudeMs = Date.now() - begunAt;
  console.log(`${name}: ${startMs} ms to the first look for messages, ${claudeMs} ms to Claude's prompt`);
  assert.ok(startMs < startLimitMs && claudeMs < startLimitMs, `${startMs} ms, ${claudeMs} ms`);
}

/** `text` reaches the agent on OpenCode 2 and is answered. */
async function converse(topic: SwitchTopic, text: string): Promise<void> {
  flow.fakeTelegram.pushOperatorMessage(topic.threadId, text);
  await flow.answer(topic, await flow.assertArrived(topic, [text], { isToldBefore: false }), [text]);
}

const checkIsQuestion = (message: FakeTelegramMessage): boolean => message.text.includes('Which color?');
const checkIsQuestionOf = ({ message_id }: FakeTelegramMessage) => (message: FakeTelegramMessage): boolean => message.message_id === message_id;

const findOpenQuestion = (topic: MoveTopic, { message_id }: FakeTelegramMessage) => flow.readState().setAsideQuestions?.[getTopicKey(topic)]?.find(({ messageId }) => messageId === message_id);

/** The agent's call of its question tool; resolves the form's id. */
const askForm = (topic: SwitchTopic, sessionId: string): string => flow.fake.askForm({
  sessionID: sessionId, title: 'Questions', metadata: { kind: 'question', tool: { messageID: 'msg_q', id: `call_${topic.label}` } },
  fields: [{ key: 'q0', title: 'Color', description: 'Which color?', type: 'string', custom: true, options: [{ value: 'red', label: 'red', description: 'Warm.' }, { value: 'blue', label: 'blue', description: 'Cold.' }] }],
}, path.join(flow.getLayout().workRoot, topic.folder));

/** The agent, at work on `text`, asks a question, is told to go on and ends its turn. */
async function askQuestion(topic: SwitchTopic, text: string): Promise<{ sessionId: string; question: FakeTelegramMessage }> {
  const sessionId = await flow.beginTurn(topic.threadId, text);
  const formId = askForm(topic, sessionId);
  const question = await flow.createDriver(topic.threadId).waitForMessage('the question', checkIsQuestion);
  await flow.waitFor('the question to be saved', () => findOpenQuestion(topic, question) !== undefined);
  await flow.waitFor('the agent to go on', () => flow.fake.formEnds.has(formId));
  await flow.finishTurn(topic, sessionId, 'The fence waits for its color.');
  return { sessionId, question };
}

describe('A start of the bot while OpenCode 2 cannot: built charness, fake Bot API, stand-in servers', () => {
  before(async () => {
    await flow.setUpFormer();
    await flow.openTopics();
    await flow.startSwitch();
    await flow.waitUntilSwitched();
    for (const topic of topics) await converse(topic, `${topic.label}:AFTER.`);
    await flow.createDriver(claude.threadId).sendAndAwaitReply(`/bind ${claude.folder}`, `Bound to \`${claude.folder}\``);
    await flow.assertClaudeAnswers(claude, 'CLAUDE:FIRST.', { isMoving: true });
  });
  after(() => flow.tearDown());

  it('all is well: every conversation is back', async () => {
    await startWith('WELL', () => undefined);
    for (const topic of topics) await converse(topic, `${topic.label}:WELL.`);
  });

  it('the program file is lost and its host says nothing: the start and Claude do not wait, who waits hears one line', async () => {
    const requestsBefore = flow.archiveRequestCount;
    await startWith('LOST', () => { flow.setArchiveHost('silent'); flow.loseBinary(); }, (state) => {
      const missedJob = createScheduleRecord({
        threadKey: makeTelegramKey(flowGroup.id, scheduled.threadId), name: 'nightly', prompt: 'SCHEDULED:RUN. check the logs', createdBy: 'agent', nowMs: Date.now() - msPerHour,
        spec: { kind: 'cron', cronExpr: '0 0 1 1 *' },
      });
      state.schedules = { [missedJob.id]: { ...missedJob, nextRunAt: Date.now() - msPerHour } };
    });
    for (const topic of [home, second]) {
      await flow.sendKept(topic, `${topic.label}:LOST.`);
      await flow.waitFor(`the line in ${topic.label}`, () => countLines(topic, getLine('openCodeSwitch.notReadyMessageKept', downloading)) === 1);
      await flow.sendKept(topic, `${topic.label}:LOST-2.`);
    }
    await flow.waitFor('the line of the scheduled run', () => countLines(scheduled, getLine('openCodeSwitch.notReady', downloading)) === 1);
    assert.deepEqual(topics.map((topic) => countLines(topic, downloading)), [1, 1, 1, 0]);
    assert.equal(flow.archiveRequestCount, requestsBefore + 1, 'one download for both accounts');
  });

  it('the download breaks off: one line more, however often the bot tries again; then all that was kept arrives by itself', async () => {
    const requestsBefore = flow.archiveRequestCount;
    flow.setArchiveHost('brokenOff');
    for (const topic of [home, second, scheduled]) await flow.waitFor(`the bad end in ${topic.label}`, () => countLines(topic, brokenOff) === 1);
    await flow.waitFor('two tries of the bot', () => flow.archiveRequestCount >= requestsBefore + 2);
    assert.deepEqual(topics.map((topic) => [countLines(topic, downloading), countLines(topic, brokenOff)]), [[1, 1], [1, 1], [1, 1], [0, 0]]);

    flow.setArchiveHost('good');
    for (const topic of [home, second]) {
      const texts = [`${topic.label}:LOST.`, `${topic.label}:LOST-2.`];
      await flow.answer(topic, await flow.assertArrived(topic, texts, { isToldBefore: false }), texts);
    }
    await flow.answer(scheduled, await flow.assertArrived(scheduled, ['SCHEDULED:RUN.'], { isToldBefore: false }), ['SCHEDULED:RUN.']);
    await converse(idle, 'IDLE:LOST.');
    assert.deepEqual(topics.map((topic) => [countLines(topic, downloading), countLines(topic, brokenOff)]), [[1, 1], [1, 1], [1, 1], [0, 0]]);
  });

  it('the program file and the servers go while the bot runs: the conversations outlive the download, and a message waits for its end', async () => {
    const sessionId = await flow.assertArrived(home, ['HOME:LOST-2.'], { isToldBefore: false });
    const linesBefore = countLines(home, downloading);
    flow.setArchiveHost('silent');
    const requestsBefore = flow.archiveRequestCount;
    flow.loseBinary();
    await flow.waitFor('the download', () => flow.archiveRequestCount > requestsBefore);
    await flow.sendKept(home, 'HOME:CRASHED.');
    await flow.waitFor('the line', () => countLines(home, getLine('openCodeSwitch.notReadyMessageKept', downloading)) === linesBefore + 1);
    flow.setArchiveHost('good');
    assert.equal(await flow.assertArrived(home, ['HOME:CRASHED.'], { isToldBefore: false }), sessionId, 'the same conversation');
    await flow.answer(home, sessionId, ['HOME:CRASHED.']);
    await converse(second, 'SECOND:CRASHED.');
    const unavailable = enDict['agent.serverUnavailableNotice'].split('{label}').at(-1);
    assert.ok(unavailable);
    assert.deepEqual(topics.map((topic) => countLines(topic, unavailable)), [0, 0, 0, 0], 'no conversation was given up');
  });

  it('the servers answer nothing: the start and Claude do not wait, a command is answered at once, an open question takes its answer; all that waits goes on once they answer', async () => {
    const { sessionId, question } = await askQuestion(home, 'HOME:ASKS.');
    const redButton = `qs_${findOpenQuestion(home, question)?.id}_0`;
    const released = await askQuestion(scheduled, 'SCHEDULED:ASKS.');
    const movingSessionId = await flow.beginTurn(idle.threadId, 'IDLE:WORKS.');
    await flow.createDriver(idle.threadId).sendAndAwaitReply('/accounts use Second', 'when the current turn ends');
    await flow.createDriver(second.threadId).sendAndAwaitReply('/timestamps on', 'Timestamps enabled');
    const driver = flow.createDriver(home.threadId);

    const serverPids = flow.listNewServerPids();
    assert.ok(serverPids.length >= 2, 'a server for each account');
    let formAskedAgain = '';
    await startWith('STOPPED', () => {
      // While no bot runs the agent asks the same again, and stands on it.
      formAskedAgain = askForm(home, sessionId);
      for (const pid of serverPids) process.kill(pid, 'SIGSTOP');
    }, (state) => {
      state.fallbackChain = [{ backend: 'claude', profile: 'default', model: null }, getRung('default'), getRung('second')];
    });
    await flow.sendKept(second, 'SECOND:STOPPED.');
    const keptSentAt = flow.readState().limitHeldPrompts?.[getTopicKey(second)]?.[0]?.openCode?.sentAtMs;
    assert.ok(keptSentAt !== undefined);
    // A message is no answer: it is kept as one, and the question beside it stays open.
    await flow.sendKept(home, 'HOME:BESIDE.');
    assert.ok(flow.readState().limitHeldPrompts?.[getTopicKey(home)]?.at(-1)?.openCode?.sentAtMs !== undefined, 'with the time it was written');
    assert.deepEqual(findOpenQuestion(home, question)?.answers, [null]);
    assert.ok(flow.fakeTelegram.getMessage(question.message_id)?.reply_markup, 'its buttons stay');
    const keptBefore = flow.countKept(home);
    assert.equal(await driver.tapAndAwaitAnswer(question, redButton), 'red');
    await flow.waitFor('the answer to be kept', () => flow.countKept(home) === keptBefore + 1);
    await flow.waitFor('the question to show its answer', () => flow.fakeTelegram.getMessage(question.message_id)?.text.includes('✅ Answer: red') === true);
    const answerHeader = '[Answer to your question asked ';
    assert.deepEqual(flow.listPrompts().filter(({ text }) => text.includes(answerHeader)), [], 'no server has it yet');
    for (const command of ['/esc', '/model']) {
      const typedAt = Date.now();
      await driver.sendAndAwaitReply(command, notAnswering);
      assert.ok(Date.now() - typedAt < startLimitMs, `${command}: ${Date.now() - typedAt} ms`);
    }

    // Nobody can answer the question of a conversation that is given up, and its server may stay silent.
    const releasedDriver = flow.createDriver(scheduled.threadId);
    await releasedDriver.sendAndAwaitReply('/quit', enDict['agent.sleeping_released']);
    const getReleasedQuestion = () => releasedDriver.listMessages().find(checkIsQuestionOf(released.question));
    await flow.waitFor('the question of the conversation that is over to be closed', () => getReleasedQuestion()?.text.includes(enDict['agent.question_unanswered_note']) === true);
    await flow.waitFor('its pin to go', () => !flow.fakeTelegram.listPinnedMessageIds().includes(released.question.message_id));
    assert.equal(getReleasedQuestion()?.reply_markup, undefined);
    assert.equal(findOpenQuestion(scheduled, released.question), undefined);

    // Both accounts stand in the list of `/limits_autoswitch`, so the bot asks them for their models.
    const limitedAt = Date.now();
    const resetsAt = new Date(limitedAt + msPerHour).toISOString();
    flow.fakeTelegram.pushOperatorMessage(claude.threadId, `CLAUDE:LIMITED. [fake:usage-limit-once] [limit-resets:${resetsAt}] go on`);
    await flow.getCharness().waitFor('the limit to be announced', startLimitMs, () => listTexts(claude).some((text) => text.startsWith('🚧')));
    console.log(`STOPPED: ${Date.now() - limitedAt} ms to the announcement of a usage limit in the topic on Claude`);

    for (const pid of serverPids) process.kill(pid, 'SIGCONT');
    await flow.answer(second, await flow.assertArrived(second, ['SECOND:STOPPED.'], { isToldBefore: false }), ['SECOND:STOPPED.']);
    const stamp = /\d{4}-\d\d-\d\dT\S+/.exec(flow.listPrompts().find(({ text }) => text.includes('SECOND:STOPPED.'))?.text ?? '')?.[0];
    assert.equal(Date.parse(stamp ?? ''), keptSentAt, 'the agent reads when it was written, not when it got it');
    await flow.waitFor('the agent to go on after the question it stands on', () => flow.fake.formEnds.has(formAskedAgain));
    assert.match(JSON.stringify(flow.fake.formEnds.get(formAskedAgain)), /The user has answered this question/);
    assert.equal(await flow.assertArrived(home, ['HOME:BESIDE.', answerHeader], { isToldBefore: false }), sessionId, 'the conversation that asked');
    assert.equal(new Set(flow.listPrompts().filter(({ text }) => text.includes(answerHeader)).map(({ id }) => id)).size, 1, 'told once');
    await flow.answer(home, sessionId, ['HOME:BESIDE.', answerHeader]);
    assert.equal(driver.listMessages().filter(checkIsQuestion).length, 1, 'not asked a second time');

    assert.deepEqual([flow.listHomes(movingSessionId), flow.countInterrupts(movingSessionId)], [['default'], 0], 'the picked account waits for the turn that outlived the start');
    await flow.finishTurn(idle, movingSessionId, 'The work is done.');
    await flow.waitFor('the conversation to be on the picked account', () => flow.listHomes(movingSessionId)[0] === 'second');
    assert.equal(await flow.ask(idle, 'IDLE:MOVED.', 'second'), movingSessionId);
  });
});
