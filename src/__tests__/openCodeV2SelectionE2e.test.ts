/**
 * @description The move of an instance to OpenCode 2 as far as it is built, at PROCESS level: the BUILT charness started the way
 * an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API (`telegramE2e/fakeTelegram.ts`), the fake OpenCode 1
 * server and the fake OpenCode 2 server (`openCodeE2e/fakeOpenCodeV2Server.ts`, reached as an operator's own). One flow, in order:
 *
 *   boot with no `ACTIVE.json` → a topic runs an OpenCode 1 session; nothing of OpenCode 2 is made in the data dir
 *   → the instance is moved (`ACTIVE.json` written) and restarted: no OpenCode 1 server is asked for anything
 *   → `/opencode` in a new topic and a prompt in the old one say what is not built yet, `/c` and `/sessions` too; the old
 *     conversation is not taken for lost
 *   → `/model` lists the OpenCode 2 server's models of the topic's folder
 *   → another version behind the server's URL: a start and `/model` tell the topic which one was found
 *
 * What the unit tests cover instead: which file selects which backend and the adapter's members (`openCodeV2Selector.test.ts`,
 * `openCodeV2Adapter.test.ts`), the bot's own server with the real binary (`openCodeV2Harness/openCodeV2ServerLive.test.ts`).
 *
 * Nothing leaves the machine. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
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
import { startCharnessOnInstance } from './e2e/fallbackFlowKit';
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
const fakeOpenCodeVersion = '1.17.11';
const openCodeModels = ['openai/gpt-5.4'] as const;
const serverPassword = 'fake-password-of-the-loopback-server';
const promptLabel = 'MOVE-1';
const replyTimeoutMs = 20 * 1000;
const notBuiltLine = 'OpenCode: not built yet, part 2';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let fakeOpenCodeV2: FakeOpenCodeV2Server;
let instanceVariables: Record<string, string> = {};
let defaultTmuxSessionsBefore: string[] = [];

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
    layout = createIsolatedInstanceLayout('charness-ocv2move-', [oldTopic.folder, newTopic.folder], getFlowDeadlineMs());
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

  it('moved and restarted, a new topic and the old one say what is not built; OpenCode 1 is asked for nothing', async () => {
    await getCharness().stop();
    const activationDirectory = path.join(getLayout().dataDir, 'opencode2');
    fs.mkdirSync(activationDirectory, { recursive: true });
    fs.writeFileSync(path.join(activationDirectory, 'ACTIVE.json'), JSON.stringify({ gen: 'g1', pin: pinnedOpenCodeV2Version, externalUrl: fakeOpenCodeV2.url }));
    writeInstanceEnvFile(getLayout(), { ...instanceVariables, OPENCODE_PASSWORD: serverPassword });
    const openCodeRequestsBefore = fakeOpenCode.requests.length;
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);

    const topic = createDriver(newTopic.threadId);
    await topic.sendAndAwaitReply(`/bind ${newTopic.folder}`, `Bound to \`${newTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', notBuiltLine);
    // The old topic's OpenCode 1 conversation sleeps now: its prompt tries to resume it.
    await createDriver(oldTopic.threadId).sendAndAwaitReply('MOVE-2 and the tests', notBuiltLine);
    assert.ok(fakeOpenCodeV2.requests.some((request) => request.path === '/api/info'), 'the server was checked');
    assert.equal(fakeOpenCode.requests.length, openCodeRequestsBefore);
  });

  it('a command that needs a turn or the session list says the same, never nothing', async () => {
    const topic = createDriver(newTopic.threadId);
    await topic.sendAndAwaitReply('/c', notBuiltLine);
    await topic.sendAndAwaitReply('/sessions', notBuiltLine);
  });

  it('/model lists the models of the OpenCode 2 server for the topic\'s folder', async () => {
    fakeTelegram.pushOperatorMessage(newTopic.threadId, '/model');
    const isListedForTheFolder = () => fakeOpenCodeV2.requests.some((request) => request.path === '/api/model'
      && request.query['location[directory]'] === path.join(getLayout().workRoot, newTopic.folder));
    await getCharness().waitFor('the folder\'s model list to be read', replyTimeoutMs, isListedForTheFolder);
    await createDriver(newTopic.threadId).waitForMessage('the model picker', (message) => JSON.stringify(message).includes('gpt-5.4'));
  });

  it('another version behind the URL: the topic is told what was found', async () => {
    fakeOpenCodeV2.setVersion('9.9.9');
    const line = enDict['openCodeServer.wrongVersionNotice'].replace('{version}', pinnedOpenCodeV2Version).replace('{found}', '9.9.9');
    const topic = createDriver(newTopic.threadId);
    await topic.sendAndAwaitReply('/opencode', line);
    await topic.sendAndAwaitReply('/model', line);
  });
});
