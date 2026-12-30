/**
 * @description The move of an instance to OpenCode 2, at PROCESS level: the BUILT charness started the way
 * an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API (`telegramE2e/fakeTelegram.ts`), the fake OpenCode 1
 * server and the fake OpenCode 2 server (`openCodeE2e/fakeOpenCodeV2Server.ts`, reached as an operator's own). One flow, in order:
 *
 *   boot with no `ACTIVE.json` → a topic runs an OpenCode 1 session; nothing of OpenCode 2 is made in the data dir
 *   → the instance is moved (`ACTIVE.json` written) and restarted: no OpenCode 1 server is asked for anything
 *   → `/opencode` in a new topic starts a conversation on OpenCode 2 and `/sessions` lists it; a prompt in the old topic
 *     says its OpenCode 1 conversation could not be resumed and reaches a new one
 *   → `/model` lists the OpenCode 2 server's models of the topic's folder
 *   → a topic whose folder alone has a model: after `/quit`, `/model` picks it and the next `/opencode` starts on it; after another
 *     pick the first answer's `Model:` line names what runs
 *   → General picks an OpenCode model for all topics: a topic that chose none goes on in its conversation on that model with its next
 *     message, and one with its own pick stays
 *   → `/version` and `/doctor` speak of the operator's server, not of a binary the bot does not use
 *   → another version behind the server's URL: a start and `/model` tell the topic which one was found, and `/version` and `/doctor` too
 *
 * What the unit tests cover instead: which file selects which backend and the adapter's members (`openCodeV2Selector.test.ts`,
 * `openCodeV2Adapter.test.ts`, `openCodeV2History.test.ts`), the bot's own server with the real binary (`openCodeV2Harness/openCodeV2ServerLive.test.ts`).
 *
 * Nothing leaves the machine. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getFreePort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { openLimitsBoard, readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { enDict } from '../i18n/en';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const oldTopic = { threadId: 171, folder: 'ocv2-old' };
const newTopic = { threadId: 172, folder: 'ocv2-new' };
const laterTopic = { threadId: 173, folder: 'ocv2-later' };
/** Its folder's own OpenCode config names a model no other folder has. */
const configuredTopic = { threadId: 174, folder: 'ocv2-own-model' };
const folderOnlyModel = { providerID: 'project', id: 'own' };
const defaultModel = { providerID: 'openai', id: 'gpt-5.4' };
/** What General picks for all topics. */
const generalModel = { providerID: 'openai', id: 'gpt-5.4-mini' };
const fakeOpenCodeVersion = '1.17.11';
const openCodeModels = ['openai/gpt-5.4'] as const;
const serverPassword = 'fake-password-of-the-loopback-server';
const promptLabel = 'MOVE-1';
const replyTimeoutMs = 20 * 1000;
const resumeFailedStart = enDict['agent.resume_failed_fresh'].split('{')[0];

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let fakeOpenCodeV2: FakeOpenCodeV2Server;
let instanceVariables: Record<string, string> = {};
let defaultTmuxSessionsBefore: string[] = [];
/** The conversation of `configuredTopic` that started on its folder's own model. */
let configuredSessionId = '';

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function createDriver(threadId: number): TopicDriver {
  return new TopicDriver(fakeTelegram, getCharness, threadId, replyTimeoutMs);
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

describe('an instance moved to OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 1 and 2', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-ocv2move-', [oldTopic.folder, newTopic.folder, laterTopic.folder, configuredTopic.folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    const apiRoot = await fakeTelegram.start();
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: openCodeModels[0] });
    const openCodeUrl = await fakeOpenCode.start(await getFreePort());
    fakeOpenCodeV2 = await startFakeOpenCodeV2Server({ password: serverPassword });
    writeFakeOpenCodeBinary(layout.binDir, { version: fakeOpenCodeVersion, models: openCodeModels });
    instanceVariables = {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      OPENCODE_URL: openCodeUrl,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    };
    writeInstanceEnvFile(layout, instanceVariables);
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await fakeOpenCode?.stop();
    await fakeOpenCodeV2?.close();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
    assert.deepEqual(fakeOpenCode.unhandled, [], 'the bot asked the fake OpenCode for nothing it does not model');
    assert.deepEqual(fakeOpenCodeV2.unhandled, [], 'nor the fake OpenCode 2');
  });

  it('without ACTIVE.json a topic runs on OpenCode 1 and nothing of OpenCode 2 is made', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    const topic = createDriver(oldTopic.threadId);
    await topic.sendAndAwaitReply(`/bind ${oldTopic.folder}`, `Bound to \`${oldTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    fakeTelegram.pushOperatorMessage(oldTopic.threadId, `${promptLabel} refactor the parser`);
    await getCharness().waitFor('the prompt to reach the server', replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(promptLabel)));
    assert.equal(fs.existsSync(path.join(getLayout().dataDir, 'opencode2')), false);
    assert.equal(fakeOpenCodeV2.requests.length, 0);
  });

  it('moved and restarted, a new topic starts on OpenCode 2 and the old one gets a new conversation; OpenCode 1 is asked for nothing', async () => {
    await getCharness().stop();
    const activationDirectory = path.join(getLayout().dataDir, 'opencode2');
    fs.mkdirSync(activationDirectory, { recursive: true });
    fs.writeFileSync(path.join(activationDirectory, 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version, externalUrl: fakeOpenCodeV2.url }));
    writeInstanceEnvFile(getLayout(), { ...instanceVariables, OPENCODE_PASSWORD: serverPassword });
    const openCodeRequestsBefore = fakeOpenCode.requests.length;
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);

    const topic = createDriver(newTopic.threadId);
    await topic.sendAndAwaitReply(`/bind ${newTopic.folder}`, `Bound to \`${newTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    // The old topic's OpenCode 1 conversation sleeps now: its prompt tries to resume it, and this server does not have it.
    const old = createDriver(oldTopic.threadId);
    fakeTelegram.pushOperatorMessage(oldTopic.threadId, 'MOVE-2 and the tests');
    await old.waitForMessage('the «could not resume» line', (message) => message.text.startsWith(resumeFailedStart));
    await getCharness().waitFor('the prompt to reach the new conversation', replyTimeoutMs, () =>
      fakeOpenCodeV2.requests.some((request) => request.path.endsWith('/prompt') && JSON.stringify(request.body).includes('MOVE-2')));
    assert.equal(fakeOpenCode.requests.length, openCodeRequestsBefore);
  });

  it('/sessions lists the topic folder\'s conversations of the OpenCode 2 server', async () => {
    const topic = createDriver(newTopic.threadId);
    fakeTelegram.pushOperatorMessage(newTopic.threadId, '/sessions');
    const list = await topic.waitForMessage('the session list', (message) => topic.getKeyboardData(message).flat().includes('resume_0'));
    assert.deepEqual(topic.getKeyboardData(list), [['resume_0']]);
  });

  it('/model lists the models of the OpenCode 2 server for the topic\'s folder', async () => {
    fakeTelegram.pushOperatorMessage(newTopic.threadId, '/model');
    const isListedForTheFolder = () => fakeOpenCodeV2.requests.some((request) => request.path === '/api/model'
      && request.query['location[directory]'] === path.join(getLayout().workRoot, newTopic.folder));
    await getCharness().waitFor('the folder\'s model list to be read', replyTimeoutMs, isListedForTheFolder);
    await createDriver(newTopic.threadId).waitForMessage('the model picker', (message) => JSON.stringify(message).includes('gpt-5.4'));
  });

  it('after /quit a model only the topic\'s folder has is picked, and the next conversation starts on it', async () => {
    const directory = path.join(getLayout().workRoot, configuredTopic.folder);
    fakeOpenCodeV2.setModels([defaultModel, folderOnlyModel], directory);
    const topic = createDriver(configuredTopic.threadId);
    await topic.sendAndAwaitReply(`/bind ${configuredTopic.folder}`, `Bound to \`${configuredTopic.folder}\``);
    // A topic that never chose an agent is on Claude: its first start puts it on OpenCode, and `/quit` leaves it there with no conversation.
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    await topic.sendAndAwaitReply('/quit', 'OpenCode stopped');
    await topic.sendAndAwaitReply('/model project/own', 'Model saved: project/own');
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    const sessions = fakeOpenCodeV2.sessions.filter((session) => session.directory === directory);
    assert.deepEqual(
      sessions.map(({ model }) => (model ? { providerID: model.providerID, id: model.id } : 'left to the server')),
      ['left to the server', folderOnlyModel],
    );
    configuredSessionId = sessions[1].id;
  });

  it('after a /model pick the first answer on it is announced', async () => {
    const topic = createDriver(configuredTopic.threadId);
    await topic.sendAndAwaitReply('/model openai/gpt-5.4', 'Model set to: openai/gpt-5.4');
    fakeTelegram.pushOperatorMessage(configuredTopic.threadId, 'MOVE-3 go on');
    await getCharness().waitFor('the prompt to reach the server', replyTimeoutMs, () => fakeOpenCodeV2.inbox.some((item) => item.text.includes('MOVE-3')));
    const item = fakeOpenCodeV2.inbox.find((candidate) => candidate.text.includes('MOVE-3'));
    assert.equal(item?.sessionID, configuredSessionId, 'the prompt went into the newest conversation');
    const sessionID = configuredSessionId;
    const inboxID = item?.id;
    fakeOpenCodeV2.emit('session.execution.started', { sessionID });
    fakeOpenCodeV2.emit('session.inbox.delivered', { sessionID, inboxID });
    fakeOpenCodeV2.emit('session.step.started', { sessionID, assistantMessageID: 'msg_m1', agent: 'build', model: defaultModel });
    await topic.waitForMessage('the model line', (message) => message.text === 'Model: openai/gpt-5.4');
    fakeOpenCodeV2.emit('session.execution.succeeded', { sessionID });
  });

  it('an OpenCode model picked in General: a topic that chose none goes on in its conversation on it, with its next message; one with its own pick stays', async () => {
    fakeOpenCodeV2.setModels([defaultModel, generalModel]);
    const general = createDriver(generalTopicThreadId);
    const board = await openLimitsBoard(fakeTelegram, general, generalTopicThreadId);
    await general.tapAndAwaitAnswer(board.message, board.rowData('OpenCode'));
    await general.waitForMessageText('the model page for all topics', board.message, (text) => text.includes('pick the model for all topics:'));
    const pickData = general.getKeyboardData(board.message).flat()[general.getKeyboardLabels(board.message).flat().findIndex((label) => label.includes(generalModel.id))];
    await general.tapAndAwaitAnswer(board.message, pickData);
    const topicKey = `${group.id}:${newTopic.threadId}`;
    await getCharness().waitFor('the topic to be owed General\'s change', replyTimeoutMs, () => readPersistedState(getLayout()).openCodeOwed?.includes(topicKey) === true);

    const session = [...fakeOpenCodeV2.sessions].reverse().find(({ directory }) => directory === path.join(getLayout().workRoot, newTopic.folder));
    assert.ok(session);
    const getModel = () => (session.model ? { providerID: session.model.providerID, id: session.model.id } : undefined);
    assert.notDeepEqual(getModel(), generalModel, 'nothing moves at the pick');
    const requestsBefore = fakeOpenCodeV2.requests.length;
    fakeTelegram.pushOperatorMessage(newTopic.threadId, 'MOVE-4 go on');
    await getCharness().waitFor('the prompt to reach the server', replyTimeoutMs, () => fakeOpenCodeV2.inbox.some((item) => item.text.includes('MOVE-4')));
    assert.equal(fakeOpenCodeV2.inbox.find((item) => item.text.includes('MOVE-4'))?.sessionID, session.id, 'the same conversation');
    assert.deepEqual(
      fakeOpenCodeV2.requests.slice(requestsBefore).filter(({ method, path: route }) => method === 'POST' && /\/(?:model|prompt)$/u.test(route)).map(({ path: route }) => route.split('/').at(-1)),
      ['model', 'prompt'],
      'the model is changed ahead of the message',
    );
    assert.deepEqual(getModel(), generalModel);
    await getCharness().waitFor('the topic to be owed nothing', replyTimeoutMs, () => readPersistedState(getLayout()).openCodeOwed?.includes(topicKey) !== true);

    fakeTelegram.pushOperatorMessage(configuredTopic.threadId, 'MOVE-5 go on');
    await getCharness().waitFor('the other topic\'s prompt', replyTimeoutMs, () => fakeOpenCodeV2.inbox.some((item) => item.text.includes('MOVE-5')));
    const own = fakeOpenCodeV2.sessions.find(({ id }) => id === configuredSessionId)?.model;
    assert.deepEqual(own && { providerID: own.providerID, id: own.id }, defaultModel, 'its own pick');
  });

  it('/version and /doctor name the version of the operator\'s server, and /doctor its address', async () => {
    const topic = createDriver(newTopic.threadId);
    await topic.sendAndAwaitReply('/version', `opencode: ${pinnedOpenCodeV2Version}`);
    const doctor = await topic.sendAndAwaitReply('/doctor', `OpenCode ${pinnedOpenCodeV2Version} · `);
    assert.ok(doctor.text.includes(fakeOpenCodeV2.url), doctor.text);
  });

  it('another version behind the URL: the topic is told what was found', async () => {
    fakeOpenCodeV2.setVersion('9.9.9');
    const line = enDict['openCodeServer.wrongVersionNotice'].replace('{version}', pinnedOpenCodeV2Version).replace('{found}', '9.9.9');
    const topic = createDriver(laterTopic.threadId);
    await topic.sendAndAwaitReply(`/bind ${laterTopic.folder}`, `Bound to \`${laterTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', line);
    await topic.sendAndAwaitReply('/model', line);
    await topic.sendAndAwaitReply('/version', 'opencode: 9.9.9');
    const doctor = await topic.sendAndAwaitReply('/doctor', line.replace(' /doctor', ''));
    assert.ok(doctor.text.includes(fakeOpenCodeV2.url), doctor.text);
  });
});
