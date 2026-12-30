/**
 * @description A bot moves from OpenCode 1 to OpenCode 2, at PROCESS level (`openCodeE2e/openCodeSwitchFlowKit.ts`: the real job, the
 * built bot, its own servers of both versions as stand-ins). One flow, in order:
 *
 *   boot on OpenCode 1, a conversation in a topic of each account
 *   → the download breaks off, is another file, is another version, there is no space, OpenCode 2 does not start: OpenCode 1 goes on
 *   → an agent works, an agent waits with a question: the switch waits, gives up, is cancelled
 *   → the bot is killed at every step up to the commit, once with a message kept: OpenCode 1 goes on, the message arrives there once
 *   → the last step cannot be written, with a message kept: the same
 *   → it goes through: what was written and fell due meanwhile arrives once, in order, behind what was said before; a Claude topic goes on
 *     all the time; API keys work with no sign-in, the account signed in through the browser asks for one; no key of the machine's own is
 *     handed to the default server; the servers of OpenCode 1 are gone and its files as they were
 *   → a restart after it changes nothing
 *   → at the address of OpenCode 1 listens a server that is not the bot's: the switch goes through, and that server stays
 *
 * After the commit, kills and failures: `openCodeSwitchStartE2e.test.ts`; hot mode: `openCodeSwitchHotE2e.test.ts`; every port failing and
 * killing: `openCodeSwitch.test.ts`; the checks ahead of it: `openCodeSwitchDisk.test.ts`. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { OpenCodeSwitchFailure } from '../opencodeSwitch/switchTypes';
import { createScheduleRecord } from '../scheduler/store';
import { getOpenCodeV1ProfilesRoot } from '../utils/openCodeProfiles';
import { createSwitchTopic, keyOfEnvironment, OpenCodeSwitchFlow, type ArchiveHost, type SwitchFault, type SwitchTopic } from './openCodeE2e/openCodeSwitchFlowKit';
import { flowGroup } from './openCodeE2e/openCodeV2FlowKit';
import { mainModel, otherModel, signInWords, type MoveTopic } from './openCodeE2e/openCodeV2MoveKit';

const home = createSwitchTopic(361, 'HOME', 'default');
/** Goes through every switch that does not happen: its first words are out of what is handed over by then. */
const tried = createSwitchTopic(368, 'TRIED', 'default');
const scheduled = createSwitchTopic(362, 'SCHEDULED', 'default');
const work = createSwitchTopic(363, 'WORK', 'work');
const second = createSwitchTopic(364, 'SECOND', 'second');
/** On an account that has to be signed in too; nobody writes in it. */
const silent = createSwitchTopic(366, 'SILENT', 'work');
/** Its provider has a browser sign-in on OpenCode 1, and a key of the machine's own beside it. */
const chat: SwitchTopic = { ...createSwitchTopic(367, 'CHAT', 'default'), model: { providerID: 'openai', id: mainModel } };
const claude: MoveTopic = { threadId: 365, folder: 'ocmove-claude' };
const foreign = createSwitchTopic(371, 'FOREIGN', 'default');

const idleLimitMs = 4000;
const scheduleDelayMs = 6000;
const msPerHour = 60 * 60 * 1000;
/** Written twice: a message is told from another by its place in the chat, not by its words. */
const twinText = 'yes, do it';

const flow = new OpenCodeSwitchFlow('charness-ocmove-', [home, tried, scheduled, work, silent, chat, second], { others: [claude], timings: { openCodeSwitchIdleLimitMs: idleLimitMs } });

const send = ({ threadId }: MoveTopic, text: string): number => flow.fakeTelegram.pushOperatorMessage(threadId, text);

/** Every file of OpenCode 1 with its content and time. The bot's own record of a server's process is not OpenCode's. */
function readFormerData(): Record<string, string> {
  const { dataDir, instanceHome } = flow.getLayout();
  const roots = [path.join(instanceHome, '.local', 'share', 'opencode'), getOpenCodeV1ProfilesRoot(dataDir)];
  return Object.fromEntries(roots.flatMap((root) => fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => path.basename(name) !== '.server').map((name) => {
    const file = path.join(root, name);
    const stats = fs.statSync(file);
    // A folder's time changes with the bot's record in it.
    return [file, stats.isDirectory() ? 'folder' : `${stats.mtimeMs} ${fs.readFileSync(file, 'base64')}`];
  })));
}

/** OpenCode 1 runs with nothing of OpenCode 2 left, and `topic` goes on in the same conversation. */
async function assertNothingChanged(topic: SwitchTopic, text: string): Promise<void> {
  await flow.waitFor('the servers of OpenCode 2 to be gone', () => flow.listNewServerPids().length === 0);
  await flow.waitFor('the file of the switch to go', () => !fs.existsSync(flow.getSwitchFilePath()));
  assert.equal(fs.existsSync(flow.getActivationPath()), false);
  const handovers = path.join(flow.getLayout().dataDir, 'opencode2', 'handovers');
  assert.deepEqual(fs.existsSync(handovers) ? fs.readdirSync(handovers) : [], [], 'nothing people said is left');
  await flow.converse(topic, text);
  const sessionIds = [flow.getEarlierMark(topic), text].map((mark) => flow.listFormerPrompts(mark)[0].sessionId);
  assert.equal(sessionIds[1], sessionIds[0], 'the same conversation');
}

describe('A bot moves from OpenCode 1 to OpenCode 2: built charness, fake Bot API, stand-in servers of both', () => {
  before(() => flow.setUpFormer());
  after(() => flow.tearDown());

  it('runs on OpenCode 1, each account on a server of the bot', async () => {
    await flow.openTopics();
    assert.equal(flow.listFormerServerPids().length, 3);
    assert.equal(flow.getStatus().runs, 1);
  });

  it('what fails ahead of the restart leaves OpenCode 1 as it was, and says why', async () => {
    const failures: Array<{ failure: OpenCodeSwitchFailure; host?: ArchiveHost; fault?: SwitchFault; isServerBroken?: boolean }> = [
      { failure: { kind: 'binary', cause: 'download' }, host: 'brokenOff' },
      { failure: { kind: 'binary', cause: 'checksum' }, host: 'otherContent' },
      { failure: { kind: 'binary', cause: 'version' }, host: 'otherVersion' },
      { failure: { kind: 'noSpace' }, fault: { port: 'installBinary', when: 'after', act: 'throw', code: 'ENOSPC' } },
      { failure: { kind: 'trial' }, isServerBroken: true },
    ];
    for (const [index, { failure, host = 'good', fault, isServerBroken = false }] of failures.entries()) {
      flow.setArchiveHost(host);
      flow.setFaults(...(fault ? [fault] : []));
      if (isServerBroken) flow.breakServer();
      await flow.startSwitch();
      const { lastFailure } = await flow.waitUntilGivenUp();
      assert.deepEqual(lastFailure, failure);
      if (isServerBroken) flow.mendServer();
      flow.clearFaults();
      await assertNothingChanged(tried, `TRIED:FAILED-${index}.`);
    }
  });

  it('it waits for an agent at work, and gives up after a while; it waits for an open question, and is cancelled', async () => {
    send(tried, 'TRIED:WORKING.');
    await flow.awaitFormerPrompt(tried, 'TRIED:WORKING.');
    await flow.startSwitch();
    const waiting = await flow.waitForStatus('the switch to wait for the agent', ({ job }) => job?.step === 'idle' && job.busy !== null);
    assert.deepEqual([waiting.job?.busy?.topics.map(({ thread }) => thread), waiting.job?.isCancellable], [[tried.threadId.toString()], true]);
    assert.equal(await flow.command('start', { message: null }), false, 'a second one is not begun');
    const { lastFailure } = await flow.waitUntilGivenUp();
    assert.equal(lastFailure?.kind, 'busy');
    flow.answerFormerPrompt(tried, 'TRIED:WORKING.');
    await assertNothingChanged(tried, 'TRIED:AFTER-WORK.');

    send(second, 'SECOND:ASKING.');
    await flow.awaitFormerPrompt(second, 'SECOND:ASKING.');
    const [{ sessionId }] = flow.listFormerPrompts('SECOND:ASKING.');
    const questions = [{ question: 'Which color?', header: 'Color', options: [{ label: 'red', description: '' }, { label: 'blue', description: '' }] }];
    flow.former.setServedQuestions([{ id: 'que_1', sessionID: sessionId, questions }]);
    flow.former.emitQuestionAsked(sessionId, 'que_1', questions);
    const question = await flow.createDriver(second.threadId).waitForMessage('the question', ({ text }) => text.includes('Which color?'));
    await flow.startSwitch();
    await flow.waitForStatus('the switch to wait for the question', ({ job }) => job?.busy?.topics.some(({ thread }) => thread === second.threadId.toString()) === true);
    assert.equal(await flow.command('cancel'), true);
    const cancelled = await flow.waitUntilGivenUp();
    assert.deepEqual(cancelled.lastFailure, { kind: 'cancelled' });
    assert.equal(await flow.command('cancel'), false, 'there is nothing to cancel any more');
    const driver = flow.createDriver(second.threadId);
    await driver.tapAndAwaitAnswer(question, driver.getKeyboardData(question).flat()[0]);
    await flow.waitFor('the answer to reach the agent', () => flow.former.listRequests('POST', '/question/que_1/reply').length === 1);
    flow.former.setServedQuestions([]);
    flow.answerFormerPrompt(second, 'SECOND:ASKING.');
    await assertNothingChanged(second, 'SECOND:AFTER-QUESTION.');
  });

  it('killed at any step up to the commit, it goes on with OpenCode 1', async () => {
    const kills: Array<Omit<SwitchFault, 'act'>> = [
      { port: 'installBinary', when: 'before' },
      { port: 'startTrialServer', when: 'before' },
      { port: 'startTrialServer', when: 'after' },
      { port: 'readBusy', when: 'after' },
      // The third save is that of the commit.
      { port: 'writeFile', when: 'before', call: 3 },
      { port: 'writeFile', when: 'after', call: 3 },
    ];
    for (const [index, kill] of kills.entries()) {
      flow.setFaults({ ...kill, act: 'kill' });
      await flow.startSwitch();
      await flow.bootAfterKill();
      const { lastFailure } = await flow.waitForStatus('the start to be over', ({ setup, runs }) => runs === 1 && !setup.isRunning);
      assert.deepEqual(lastFailure, { kind: 'interrupted' }, `${kill.when} ${kill.port}`);
      await assertNothingChanged(tried, `TRIED:KILLED-${index}.`);
    }
    // The servers of OpenCode 1 outlived every bot.
    assert.equal(flow.listFormerServerPids().length, 3);
  });

  it('a message kept when the bot is killed, or when the commit fails, arrives on OpenCode 1 once', async () => {
    await flow.startSwitchUpTo('collectConversations');
    await flow.sendKept(tried, 'TRIED:KEPT-KILL.');
    flow.setFaults({ port: 'collectConversations', when: 'after', act: 'kill' });
    await flow.bootAfterKill();
    await flow.awaitFormerPrompt(tried, 'TRIED:KEPT-KILL.');
    flow.answerFormerPrompt(tried, 'TRIED:KEPT-KILL.');
    await assertNothingChanged(tried, 'TRIED:AFTER-KEPT-KILL.');
    assert.equal(flow.listFormerPrompts('TRIED:KEPT-KILL.').length, 1);

    await flow.startSwitchUpTo('collectConversations');
    await flow.sendKept(tried, 'TRIED:KEPT-FAILED.');
    flow.setFaults({ port: 'activate', when: 'before', act: 'throw', code: 'ENOSPC' });
    const { lastFailure } = await flow.waitUntilGivenUp();
    assert.deepEqual(lastFailure, { kind: 'noSpace' });
    flow.clearFaults();
    await flow.awaitFormerPrompt(tried, 'TRIED:KEPT-FAILED.');
    flow.answerFormerPrompt(tried, 'TRIED:KEPT-FAILED.');
    await assertNothingChanged(tried, 'TRIED:AFTER-KEPT-FAILED.');
    assert.equal(flow.listFormerPrompts('TRIED:KEPT-FAILED.').length, 1);
    assert.equal(flow.fake.requests.filter(({ path: requestPath }) => requestPath.endsWith('/prompt')).length, 0, 'nothing was said to OpenCode 2 so far');
  });

  it('it goes through: every message and run arrives once, in order, behind what was said before', async () => {
    await flow.createDriver(claude.threadId).sendAndAwaitReply(`/bind ${claude.folder}`, `Bound to \`${claude.folder}\``);
    await flow.assertClaudeAnswers(claude, 'CLAUDE:BEFORE.', { isMoving: true });
    await flow.restart((state) => {
      const run = createScheduleRecord({
        threadKey: makeTelegramKey(flowGroup.id, scheduled.threadId), name: 'nightly', prompt: 'SCHEDULED:RUN. check the logs', createdBy: 'agent', nowMs: Date.now() - msPerHour,
        spec: { kind: 'cron', cronExpr: '0 0 1 1 *' },
      });
      state.schedules = { [run.id]: { ...run, nextRunAt: Date.now() + scheduleDelayMs } };
    });
    const formerData = readFormerData();
    const { pid } = flow.getCharness();
    await flow.startSwitchUpTo('collectConversations');
    await flow.sendKept(home, 'HOME:ONE.', twinText, twinText);
    await flow.waitFor('the run to be kept', () => flow.countKept(scheduled) === 1);
    await flow.assertClaudeAnswers(claude, 'CLAUDE:MEANWHILE.');
    flow.clearFaults();

    await flow.waitUntilSwitched();
    assert.equal(flow.getCharness().pid, pid, 'restarted in place');
    const sessionId = await flow.assertArrived(home, ['HOME:ONE.']);
    assert.equal(flow.getModel(sessionId), `${otherModel.providerID}/${otherModel.id}`, 'on the model the conversation ran last');
    await flow.waitFor('both twins to arrive', () => flow.listPrompts().filter(({ text }) => text.includes(twinText)).length >= 2);
    const said = [...new Map(flow.listPrompts().filter((prompt) => prompt.sessionId === sessionId).map(({ id, text }) => [id, text])).values()].join('\n');
    assert.equal(said.split(twinText).length, 3, `both, and no third: ${said}`);
    assert.ok(said.indexOf('HOME:ONE.') < said.indexOf(twinText));
    await flow.assertArrived(scheduled, ['SCHEDULED:RUN.']);
    assert.equal(await flow.command('start', { message: null }), false, 'it is done once');

    assert.deepEqual(flow.listFormerServerPids(), [], 'no server of OpenCode 1 is left');
    const { leftover, switchedAtMs } = flow.getStatus();
    assert.deepEqual(leftover, { unprovenEndpoint: null, unreadRecords: [], failedPids: [] });
    assert.ok(switchedAtMs);

    // The account with an API key.
    send(second, 'SECOND:ONE.');
    await flow.assertArrived(second, ['SECOND:ONE.']);
    for (const topic of [home, scheduled, second]) {
      assert.deepEqual(flow.createDriver(topic.threadId).listMessages().filter(({ text }) => text.includes(signInWords)), [], `${topic.label} needs no sign-in`);
    }
    // The one signed in through the browser.
    const notice = await flow.awaitSignInNotice(work, () => send(work, 'WORK:ONE.'));
    assert.ok(notice);
    assert.equal(flow.checkIsTaken('WORK:ONE.'), false);
    await flow.signInByKey(work);
    await flow.assertArrived(work, ['WORK:ONE.']);
    assert.deepEqual(flow.createDriver(silent.threadId).listMessages().filter(({ text }) => text.includes(signInWords)), [], 'only where somebody wrote');
    // Nor is its message charged to the key of the machine, nor to the provider the login has a key for.
    await flow.awaitSignInNotice(chat, () => send(chat, 'CHAT:ONE.'));
    assert.equal(flow.checkIsTaken('CHAT:ONE.'), false);
    await flow.signInByKey(chat);
    const chatSessionId = await flow.assertArrived(chat, ['CHAT:ONE.']);
    assert.equal(flow.getModel(chatSessionId), `openai/${mainModel}`);

    const defaultServerPid = flow.findServerPid();
    assert.ok(defaultServerPid);
    assert.equal(fs.readFileSync(`/proc/${defaultServerPid}/environ`, 'utf8').includes(keyOfEnvironment), false, 'the key of the machine is not in reach of a login that has a sign-in of its own');
    assert.deepEqual(readFormerData(), formerData, 'the files of OpenCode 1 are as they were');
  });

  it('a restart after it changes nothing: the topics go on in their new conversations', async () => {
    const sessionIds = await Promise.all([flow.assertArrived(home, ['HOME:ONE.']), flow.assertArrived(second, ['SECOND:ONE.'])]);
    const loginIds = flow.fake.signIns.listLogins(flow.getDataHome('second')).map(({ id }) => id);
    for (const [index, topic] of [home, second].entries()) await flow.answer(topic, sessionIds[index], [`${topic.label}:ONE.`]);
    flow.forgetStatus();
    await flow.restart();
    await flow.waitUntilSwitched();
    for (const [index, topic] of [home, second].entries()) {
      assert.equal(await flow.sendPrompt(topic.threadId, `${topic.label}:LATER.`), sessionIds[index]);
      const later = flow.listPrompts().find(({ text }) => text.includes(`${topic.label}:LATER.`));
      assert.equal(later?.text.includes(flow.getEarlierMark(topic)), false, 'it is not told again');
    }
    assert.deepEqual(flow.fake.signIns.listLogins(flow.getDataHome('second')).map(({ id }) => id), loginIds, 'no key is stored a second time');
    assert.deepEqual(flow.listFormerServerPids(), []);
  });
});

describe('A server that is not the bot\'s at the address of OpenCode 1', () => {
  const foreignFlow = new OpenCodeSwitchFlow('charness-ocforeign-', [foreign]);

  before(() => foreignFlow.setUpFormer({ isServerForeign: true }));
  after(() => foreignFlow.tearDown());

  it('the switch goes through, and names that server, which runs on', async () => {
    await foreignFlow.openTopics();
    assert.deepEqual(foreignFlow.listFormerServerPids(), [], 'the bot started none');
    await foreignFlow.startSwitch();
    await foreignFlow.waitUntilSwitched();
    foreignFlow.fakeTelegram.pushOperatorMessage(foreign.threadId, 'FOREIGN:ONE.');
    await foreignFlow.assertArrived(foreign, ['FOREIGN:ONE.']);
    const endpoint = /^OPENCODE_URL=(.*)$/m.exec(fs.readFileSync(foreignFlow.getLayout().envFile, 'utf8'))?.[1];
    assert.equal(foreignFlow.getStatus().leftover.unprovenEndpoint, endpoint);
    const health = await fetch(`${endpoint}/global/health`);
    assert.equal(health.status, 200);
  });
});
