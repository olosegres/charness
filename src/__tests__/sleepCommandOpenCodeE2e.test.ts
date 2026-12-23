/**
 * @description `/sleep` on an OpenCode topic, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API and the fake OpenCode server (`openCodeE2e/fakeOpenCodeServer.ts`). OpenCode has
 * no idle stop of its own: `/sleep` stops its session the way `/quit` stops it, but KEEPS the conversation, so the next message resumes
 * the SAME session. One flow, in order:
 *
 *   boot → a topic bound to a folder runs an OpenCode session that answered one turn
 *   → `/sleep`: nothing runs, so it sleeps at once — the session's generation is aborted on the server, `/status` says it sleeps
 *   → the next message resumes the SAME session (no new one is created) and its prompt carries the sleep's note
 *   → asleep again, `/opencode <text>` resumes the SAME session too, and the text reaches it once (TGC-55: it was dropped)
 *   → while that turn still runs, `/opencode <text>` sends its text into the session like any message
 *
 * The json-stream backend, the confirmation and what is removed or stopped: `sleepCommandE2e.test.ts`.
 *
 * Nothing leaves the machine: the Bot API and the OpenCode server are on loopback. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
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
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const sleepTopic = { threadId: 181, folder: 'sleep-opencode' };
const fakeOpenCodeVersion = '1.17.11';
const model = 'example/model-one';
const openCodeModels = [model] as const;
const replyTimeoutMs = 20 * 1000;
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';
const sleepNoteStart = '[charness] The operator put this topic to sleep with /sleep at ';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let topic: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
let sessionId = '';

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

function getTopicSessionIds(): string[] {
  const folderPath = path.join(getLayout().workRoot, sleepTopic.folder);
  return [...fakeOpenCode.sessions.values()].filter((candidate) => candidate.directory === folderPath).map((session) => session.id);
}

/** The operator types `text` (behind `command` when given); resolves once the prompt reached the fake server, with the session it reached. */
async function sendPrompt(text: string, command?: string): Promise<{ sessionId: string; text: string }> {
  fakeTelegram.pushOperatorMessage(sleepTopic.threadId, command === undefined ? text : `${command} ${text}`);
  await getCharness().waitFor(`the prompt «${text}» to reach the server`, replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(text)));
  const prompt = fakeOpenCode.prompts.find((candidate) => candidate.text.includes(text));
  if (!prompt) throw new Error(`no prompt for ${text}`);
  return { sessionId: prompt.sessionId, text: prompt.text };
}

describe('/sleep on an OpenCode topic end to end: built charness, fake Bot API, fake OpenCode', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-ocsleep-', [sleepTopic.folder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, sleepTopic.threadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: model });
    const openCodeUrl = await fakeOpenCode.start(await getFreePort());
    writeFakeOpenCodeBinary(layout.binDir, { version: fakeOpenCodeVersion, models: openCodeModels });
    writeInstanceEnvFile(layout, {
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
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await fakeOpenCode?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
    assert.deepEqual(fakeOpenCode.unhandled, [], 'the bot asked the fake OpenCode for nothing it does not model');
  });

  it('boots, binds the topic and starts an OpenCode session that answers one turn', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${sleepTopic.folder}`, `Bound to \`${sleepTopic.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = (await sendPrompt('TASK-1 write the parser')).sessionId;
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a1', 'The parser is written.');
    fakeOpenCode.emitSessionIdle(sessionId);
    await topic.waitForMessage('the answer', (message) => message.text.includes('The parser is written.'));
  });

  it('/sleep: nothing runs, so it sleeps at once — the session is stopped on the server, and /status says it sleeps', async () => {
    const abortsBefore = fakeOpenCode.listRequests('POST', `/session/${sessionId}/abort`).length;
    const result = await topic.sendAndAwaitReply('/sleep', asleepTitle);
    assert.equal(result.text, asleepTitle);
    assert.equal(result.reply_markup, undefined, 'no question: nothing ran');
    assert.equal(fakeOpenCode.listRequests('POST', `/session/${sessionId}/abort`).length, abortsBefore + 1, 'the session was stopped');
    const report = await topic.sendAndAwaitReply('/status', '📊 Status');
    assert.match(report.text, /^💤 .+ · sleeping, resumes on the next message$/m);
  });

  it('the next message resumes the SAME session, and its prompt carries the sleep\'s note', async () => {
    const sessionsBefore = getTopicSessionIds();
    const woken = await sendPrompt('TASK-2 now the lexer');
    assert.equal(woken.sessionId, sessionId, 'the same session id');
    assert.deepEqual(getTopicSessionIds(), sessionsBefore, 'no new session was created');
    assert.ok(woken.text.includes(sleepNoteStart), 'the prompt carries the note of the sleep');
  });

  it('asleep again: `/opencode <text>` resumes the SAME session, and the text reaches it once', async () => {
    fakeOpenCode.emitSessionBusy(sessionId);
    fakeOpenCode.emitAssistantText(sessionId, 'msg_a2', 'The lexer is written.');
    fakeOpenCode.emitSessionIdle(sessionId);
    await topic.waitForMessage('the answer', (message) => message.text.includes('The lexer is written.'));
    await topic.sendAndAwaitReply('/sleep', asleepTitle);

    const sessionsBefore = getTopicSessionIds();
    const startText = 'TASK-3 add the tests';
    const woken = await sendPrompt(startText, '/opencode');
    assert.equal(woken.sessionId, sessionId, 'the same session id');
    assert.deepEqual(getTopicSessionIds(), sessionsBefore, 'no new session was created');
    assert.ok(!woken.text.includes('/opencode'), 'the agent reads the text, not the command');

    // The agent is awake and busy with that text: the next command's text goes into the same session, and nothing says «already running».
    // The topic handles it once the first command is over, so a second copy of the first text would have been sent by then.
    fakeOpenCode.emitSessionBusy(sessionId);
    const sentAfter = topic.listMessages().length;
    const awakeText = 'TASK-4 and the docs';
    const sent = await sendPrompt(awakeText, '/opencode');
    assert.equal(sent.sessionId, sessionId, 'the session that runs');
    assert.deepEqual(getTopicSessionIds(), sessionsBefore, 'no new session was created');
    assert.equal(fakeOpenCode.prompts.filter((prompt) => prompt.text.includes(startText)).length, 1, 'the first text reached the agent once');
    // `/version` waits in the topic's queue (unlike `/status`), so the second command is over once it is answered.
    await topic.sendAndAwaitReply('/version', 'Charness');
    assert.equal(fakeOpenCode.prompts.filter((prompt) => prompt.text.includes(awakeText)).length, 1, 'the second text reached the agent once');
    assert.ok(!topic.listMessages().slice(sentAfter).some((message) => message.text.includes('is already running here')), 'nothing says «already running»');
  });
});
