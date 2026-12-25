/**
 * @description General talks to an agent too, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API — which treats General as the real server does: its messages carry no thread
 * id, and a send naming General's id is refused — with the fake `claude` (json-stream) and the fake OpenCode as the agents. General
 * works in the root folder, the one that holds every project. One flow, in order:
 *
 *   boot → a project topic «Deploy» is bound: General got nothing, started nothing and stored nothing (V1)
 *   → a message and a voice in General, no agent yet: the answer names the root folder and the start commands (V2)
 *   → `/claude` in General: the agent starts in the root folder, the pinned status line lands in General and stays, and General's
 *     folder, agent and conversation are stored (V3, V4)
 *   → a message is answered in General (V3); `/bind` in General names its root folder
 *   → taps on a message of «Deploy» Telegram no longer hands over (its update names no topic) are refused with a toast of their own:
 *     General's folder, agent and conversation stay, also while its agent has a question open and in the private chat; the «Update to»
 *     button of an announcement, which is posted in General only, is answered as ever
 *   → the agent asks: the question is pinned in General; left open it is set aside, the agent's reply to it lands in General, and a
 *     tap answers and unpins it (V6)
 *   → `/login` signs Claude in from General: the link, the pasted code and the confirmation stay there, and the agent goes on
 *   → `/claude_mode`, `/new` and `/sessions` work in General (V8)
 *   → a restart mid-answer, `/sleep` then a message, `/quitall` (V10)
 *   → General forgotten, `/sessions` and a pick as the very first start there (V8)
 *   → `/opencode` in General: a conversation in the root folder, answered in General (V3); `/login` there opens the sign-in of the
 *     account its model runs on, and nothing of it reaches the agent
 *   → `/status` and `/list` in General before its first start, after it, and with General as the only conversation (V11)
 *   → the owner's private chat, main thread, with the private chats served: the same no-agent answer, start and pinned line (V14)
 *
 * The talker's case: `topicTalkersE2e.test.ts`. A reply in General with and without a thread id: `inbound` / `threadRouting` tests.
 *
 * Nothing leaves the machine: the Bot API, the speech engine and OpenCode are on loopback, the agents are fakes. Everything the test
 * starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeSpeechEngine } from './telegramE2e/fakeSpeechEngine';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import {
  builtCliPath,
  countJsonStreamTurnEnds,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getFreePort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import {
  assertOnceSaved,
  getSessionLaunches,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import {
  fakeAskQuestion,
  fakeClaudeHoldReleaseFileName,
  fakeClaudeLogFileNames,
  fakeClaudeLoginUrl,
  getFakeClaudeTranscriptPath,
  type FakeClaudePrompt,
} from './jiraE2e/fakeClaudeContract';
import { bindCreateFolderCallback } from '../connectors/telegram/bindPicker';
import { enDict } from '../i18n/en';
import { updateAnnouncementInstallCallbackPrefix } from '../selfUpdate/updateMessages';
import { rootSubdir } from '../validation';
import { threadContextNeighboursLine } from '../threadContextPreamble';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const deployBase = 'Deploy';
/** The isolated instance's work root is the folder `work`: General's folder reads as this. */
const rootLabel = 'work (root)';
const generalKey = `${group.id}:${generalTopicThreadId}`;
/** The pinned status line of a conversation in the root folder: how it starts, and how it reads with each agent up or stopped. */
const statusLineStart = `📁 ${rootLabel} · `;
const claudeRunningLine = /· Claude Code.* · 🟢 running$/;
const claudeIdleLine = /· Claude Code.* · ⚪ idle$/;
const openCodeRunningLine = /· OpenCode.* · 🟢 running$/;
const noAgentText = enDict['thread.no_agent_with_binding'].replace('{subdir}', rootLabel);

const tooOldToast = enDict['cb.messageTooOldToast'];

const openCodeVersion = '1.17.11';
const openCodeModels = ['example/model-one'];
/** A conversation of the root folder started outside the bot, as the real CLI records it: `/sessions` lists it. */
const seededSessionId = '11111111-2222-4333-8444-555555555555';
const seededPrompt = 'GEN-SEED look over the projects';
/** What the operator pastes back after the sign-in page. */
const pastedLoginCode = 'the-pasted-login-code';
const voiceWords = 'what is in here';
const voiceFileBytes = 2048;
const voiceDurationSeconds = 3;
const ownerOnlyFileMode = 0o600;

const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
/** How long an unanswered question waits before it is set aside: long enough to see it pinned first. */
const questionWaitMs = 6000;
/** A `/sleep` compacts and stops the process before it answers. */
const sleepTimeoutMs = 60 * 1000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let fakeSpeech: FakeSpeechEngine;
let general: TopicDriver;
let deploy: TopicDriver;
let deployThreadId = 0;
let defaultTmuxSessionsBefore: string[] = [];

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

function listPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

/** How many of General's turns this run of the bot has read the end of. */
function countTurnEnds(): number {
  return countJsonStreamTurnEnds(getCharness().output, generalKey);
}

/** Wait until the bot has read the end of a turn past `turnEndsBefore`: the fake runs one turn at a time. */
async function waitForTurnEnd(label: string, turnEndsBefore: number): Promise<void> {
  await getCharness().waitFor(`the end of ${label}'s turn`, agentTimeoutMs, () => countTurnEnds() > turnEndsBefore);
}

/** The operator sends `text` in General; the fake Claude reads it, its answer reaches General and its turn ends. */
async function sendAndAwaitTurn(label: string, text: string): Promise<void> {
  const turnEndsBefore = countTurnEnds();
  fakeTelegram.pushOperatorMessage(generalTopicThreadId, `${label} ${text}`);
  await waitForPrompt(label);
  await waitForAnswer(label);
  await waitForTurnEnd(label, turnEndsBefore);
}

async function waitForPrompt(label: string): Promise<FakeClaudePrompt> {
  let found: FakeClaudePrompt | undefined;
  await getCharness().waitFor(`the agent to read ${label}`, agentTimeoutMs, () => {
    found = listPrompts().find((prompt) => prompt.text.includes(label));
    return found !== undefined;
  });
  if (!found) throw new Error(`no prompt for ${label}`);
  return found;
}

/** Wait for the text the fake's turn about `label` writes, in General. */
async function waitForAnswer(label: string): Promise<void> {
  await general.waitForMessage(`the answer to ${label} in General`, (message) => message.text.includes(`Working on ${label}.`), agentTimeoutMs);
}

/** Wait until the conversation's pinned status line — the newest one, edited in place — reads as `expected`. */
async function waitForStatusLine(expected: RegExp, listMessages: () => FakeTelegramMessage[] = () => general.listMessages()): Promise<void> {
  await getCharness().waitFor(`the pinned status line to read ${expected}`, replyTimeoutMs, () => {
    const statusLine = listMessages().filter((message) => message.text.startsWith(statusLineStart)).at(-1);
    return statusLine !== undefined && expected.test(statusLine.text);
  });
}

async function waitForPinned(description: string, message: FakeTelegramMessage): Promise<void> {
  await getCharness().waitFor(description, replyTimeoutMs, () => fakeTelegram.listPinnedMessageIds().includes(message.message_id));
}

/** General's stored folder and conversation: the agent's name and its Claude or OpenCode session id. */
function readGeneralState(): { subdir: string | undefined; agent: string | undefined; claudeSessionId: string | undefined; openCodeSessionId: string | undefined } {
  const persisted = readPersistedState(getLayout());
  const agent = persisted.agents?.[generalKey];
  return { subdir: persisted.bindings?.[generalKey]?.subdir, agent: agent?.name, claudeSessionId: agent?.claudeSessionId, openCodeSessionId: agent?.opencodeSessionId };
}

/** Remove everything `state.json` holds under General's key: General as an updated bot first sees it. */
function forgetGeneral(persisted: PersistedState): void {
  for (const value of Object.values(persisted)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) delete (value as Record<string, unknown>)[generalKey];
  }
}

function assertNothingElsewhere(): void {
  assert.deepEqual(deploy.listMessages().filter((message) => message.message_id > lastDeployMessageId), [], 'nothing of General\'s reached another topic');
}

/** The project topic's newest message: the one the taps «from another topic» sit on. */
function getLastDeployMessage(): FakeTelegramMessage {
  const message = deploy.listMessages().find((candidate) => candidate.message_id === lastDeployMessageId);
  if (!message) throw new Error('the project topic has no message yet');
  return message;
}

/** `/sessions` in General; resolves the list, the seeded conversation on it. */
async function listGeneralSessions(): Promise<FakeTelegramMessage> {
  const list = await general.sendAndAwaitReply('/sessions', enDict['session.list_header'].replace(' ({label}):', ''));
  assert.ok(list.text.includes(seededPrompt), `the conversations of the root folder are listed: ${list.text}`);
  return list;
}

async function waitForPrivateMessage(description: string, isMatch: (message: FakeTelegramMessage) => boolean): Promise<FakeTelegramMessage> {
  let found: FakeTelegramMessage | undefined;
  await getCharness().waitFor(description, agentTimeoutMs, () => {
    found = fakeTelegram.listPrivateBotMessages(operator.id).find(isMatch);
    return found !== undefined;
  });
  if (!found) throw new Error(`no message: ${description}`);
  return found;
}

/** The operator writes `text` in the private chat's main thread; resolves once the bot answers there with `reply`. */
async function sendPrivateAndAwait(text: string, reply: string): Promise<void> {
  const sentMessageId = fakeTelegram.pushPrivateMessage(operator, text);
  await waitForPrivateMessage(`the answer to «${text}» in the private chat`, (message) => message.message_id > sentMessageId && message.text.includes(reply));
}

function seedRootConversation(): void {
  const workDir = getLayout().workRoot;
  const transcriptPath = getFakeClaudeTranscriptPath({ homeDir: getLayout().instanceHome, workDir, sessionId: seededSessionId });
  const base = { cwd: workDir, sessionId: seededSessionId, timestamp: new Date().toISOString() };
  const entries = [
    { type: 'user', ...base, message: { role: 'user', content: seededPrompt } },
    { type: 'assistant', ...base, message: { role: 'assistant', content: [{ type: 'text', text: 'There is one.' }] } },
  ];
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

/** What the instance's env file holds; the private-chat step rewrites it. */
let instanceEnv: Record<string, string> = {};
/** The newest message of the project topic once its bind is done: nothing may be posted there after it. */
let lastDeployMessageId = 0;
let firstClaudeSessionId = '';

describe('General talks to an agent in the root folder, end to end: built charness, fake Bot API, fake agents', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-general-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);
    seedRootConversation();

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    const apiRoot = await fakeTelegram.start();
    fakeOpenCode = new FakeOpenCodeServer({ version: openCodeVersion, models: openCodeModels, defaultModel: openCodeModels[0] });
    const openCodeUrl = await fakeOpenCode.start(await getFreePort());
    writeFakeOpenCodeBinary(layout.binDir, { version: openCodeVersion, models: openCodeModels });
    fakeSpeech = new FakeSpeechEngine(() => ({ status: 200, text: voiceWords }));
    const speechUrl = await fakeSpeech.start();
    const sttConfig = { engines: [{ id: 'u1', kind: 'url', url: speechUrl }] };
    fs.writeFileSync(path.join(path.dirname(layout.envFile), 'stt.json'), `${JSON.stringify(sttConfig)}\n`, { mode: ownerOnlyFileMode });
    instanceEnv = {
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
      ...getTelegramFlowTestTimingsEnv({ questionSetAsideWaitMs: questionWaitMs }),
    };
    writeInstanceEnvFile(layout, instanceEnv);
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeOpenCode?.stop();
    await fakeSpeech?.stop();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots and binds a project topic: General got nothing, started nothing and stored nothing', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    deployThreadId = fakeTelegram.pushTopicCreated(deployBase);
    deploy = new TopicDriver(fakeTelegram, getCharness, deployThreadId, replyTimeoutMs);
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    // The boot's setup notice is the one message General had before.
    const generalMessagesAtBoot = general.listMessages().length;
    await deploy.waitForMessage('the welcome of the new topic', () => true);
    await deploy.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    lastDeployMessageId = Math.max(...deploy.listMessages().map((message) => message.message_id));

    assert.equal(general.listMessages().length, generalMessagesAtBoot, 'nothing was posted in General');
    assert.deepEqual(general.listMessages().filter((message) => fakeTelegram.listPinnedMessageIds().includes(message.message_id)), [], 'nothing was pinned in General');
    assert.deepEqual(readGeneralState(), { subdir: undefined, agent: undefined, claudeSessionId: undefined, openCodeSessionId: undefined });
    assert.equal(getSessionLaunches(getLayout()).length, 0, 'no agent process');
  });

  it('a message and a voice in General before any agent name the root folder and the start commands; nothing starts', async () => {
    await general.sendAndAwaitReply('GEN-0 hello', noAgentText);
    const fileId = 'general-voice-0';
    fakeTelegram.registerFile(fileId, Buffer.alloc(voiceFileBytes, 1));
    const voiceId = fakeTelegram.pushOperatorVoice(generalTopicThreadId, fileId, voiceDurationSeconds);
    await general.waitForMessage('the voice answered with the no-agent message', (message) => message.message_id > voiceId && message.text.includes(noAgentText), agentTimeoutMs);
    assert.equal(getSessionLaunches(getLayout()).length, 0, 'no agent process');
    assert.deepEqual(readGeneralState(), { subdir: undefined, agent: undefined, claudeSessionId: undefined, openCodeSessionId: undefined });
  });

  it('/status in General before it has a folder is the list of the other conversations alone', async () => {
    const sentMessageId = fakeTelegram.pushOperatorMessage(generalTopicThreadId, '/status');
    const list = await general.waitForMessage('the list of conversations', (message) => message.message_id > sentMessageId && message.text.includes(`→ \`${projectFolder}\``) , replyTimeoutMs);
    assert.ok(!list.text.includes(enDict['status.title']), 'no report of General\'s own');
    assert.ok(!list.text.includes(`\`${generalKey}\``), 'General has no row');
  });

  it('/claude in General starts the agent in the root folder: the pinned status line stays in General, folder, agent and conversation are stored', async () => {
    await general.sendAndAwaitReply('/claude', `ready in ${rootLabel}`);
    const banner = await general.waitForMessage('the status line in General', (message) => message.text.includes(rootLabel) && !message.text.includes('ready in'), agentTimeoutMs);
    await waitForPinned('the status line to be pinned', banner);
    await waitForStatusLine(claudeRunningLine);
    await assertOnceSaved(() => {
      const stored = readGeneralState();
      assert.equal(stored.subdir, rootSubdir);
      assert.ok(stored.agent?.startsWith('claude'), `the agent is stored: ${stored.agent}`);
    });
    assert.deepEqual(getCharness().output.match(/thread not found/g), null, 'no send named General\'s thread id');
  });

  it('a message in General reaches the agent in the root folder: the typing sign shows in General, and the answer comes back there', async () => {
    const typingSignsBefore = fakeTelegram.countTypingSigns(generalTopicThreadId);
    await sendAndAwaitTurn('GEN-1', '[fake:answer] list the projects');
    assert.ok(fakeTelegram.countTypingSigns(generalTopicThreadId) > typingSignsBefore, 'General shows that the agent works');
    await waitForStatusLine(claudeRunningLine);
    const prompt = await waitForPrompt('GEN-1');
    assert.ok(prompt.text.includes('topic: "General"'), prompt.text);
    assert.ok(prompt.text.includes('folder: work (the root folder:'), prompt.text);
    assert.ok(prompt.text.includes(threadContextNeighboursLine), prompt.text);
    const stored = readGeneralState();
    assert.ok(stored.claudeSessionId, 'the conversation is stored');
    firstClaudeSessionId = stored.claudeSessionId;
    const transcript = getFakeClaudeTranscriptPath({ homeDir: getLayout().instanceHome, workDir: getLayout().workRoot, sessionId: firstClaudeSessionId });
    assert.ok(fs.existsSync(transcript), `the agent ran in the root folder: ${transcript}`);
    await general.sendAndAwaitReply('/bind', `Currently bound: ${rootLabel}`);
    assertNothingElsewhere();
  });

  it('taps on another topic\'s message that Telegram no longer hands over are refused: General keeps its folder, agent and conversation', async () => {
    const before = readGeneralState();
    const toasts: string[] = [];
    for (const callbackData of ['agent_opencode', `bind_${projectFolder}`, bindCreateFolderCallback]) {
      toasts.push(await deploy.tapInaccessibleAndAwaitAnswer(getLastDeployMessage(), callbackData));
    }
    assert.deepEqual(toasts, [tooOldToast, tooOldToast, tooOldToast]);
    // The next message goes to the same agent: it is neither a new folder's name nor another conversation's.
    await sendAndAwaitTurn('GEN-9', '[fake:answer] still here');
    await assertOnceSaved(() => assert.deepEqual(readGeneralState(), before));
    assertNothingElsewhere();
  });

  it('the button of an update announcement is answered as ever when Telegram no longer hands its message over: it stands in General only', async () => {
    const announcement = general.listMessages().at(-1);
    assert.ok(announcement);
    // A version that is never on offer: nothing is installed.
    const updateCallback = `${updateAnnouncementInstallCallbackPrefix}0.0.0`;
    const answer = await general.tapAndAwaitAnswer(announcement, updateCallback);
    assert.notEqual(answer, tooOldToast);
    assert.equal(await general.tapInaccessibleAndAwaitAnswer(announcement, updateCallback), answer);
  });

  it('the agent asks in General: the question is pinned there; left open it is set aside, the agent\'s reminder replies to it, and a tap answers and unpins it', async () => {
    const turnEndsBefore = countTurnEnds();
    const sentMessageId = fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'GEN-2 [fake:ask] ask me something');
    const question = await general.waitForMessage('the question in General', (message) => message.message_id > sentMessageId
      && message.text.includes(fakeAskQuestion.question)
      && general.getKeyboardData(message).flat().some((data) => data.startsWith('qa_')), agentTimeoutMs);
    await waitForPinned('the question to be pinned', question);
    // The same button of another topic's old message does not answer General's question.
    assert.equal(await deploy.tapInaccessibleAndAwaitAnswer(getLastDeployMessage(), general.getKeyboardData(question).flat()[0]), tooOldToast);
    // Nobody answers: when the wait ends the question is set aside, the agent is told its message id and its turn goes on.
    await waitForTurnEnd('GEN-2', turnEndsBefore);
    assert.ok(fakeTelegram.listPinnedMessageIds().includes(question.message_id), 'a set-aside question keeps its pin');

    const reminderTurnEndsBefore = countTurnEnds();
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, `GEN-3 [fake:send-messages] [reply-to-message:${question.message_id}] remind me`);
    await getCharness().waitFor('the reply to the question, in General', agentTimeoutMs, () => general.listMessages().some((message) => message.replyToMessageId === question.message_id));
    await waitForTurnEnd('GEN-3', reminderTurnEndsBefore);

    const lateTurnEndsBefore = countTurnEnds();
    const setAside = general.listMessages().find((message) => message.message_id === question.message_id);
    assert.ok(setAside);
    await general.tapAndAwaitAnswer(setAside, general.getKeyboardData(setAside).flat()[0]);
    await getCharness().waitFor('the answered question to be unpinned', replyTimeoutMs, () => !fakeTelegram.listPinnedMessageIds().includes(question.message_id));
    await waitForPrompt(fakeAskQuestion.shortOptionLabel);
    await waitForTurnEnd('the late answer', lateTurnEndsBefore);
    assertNothingElsewhere();
  });

  it('/status in General is its own report and then the other conversations; /list names General by its name', async () => {
    const sentMessageId = fakeTelegram.pushOperatorMessage(generalTopicThreadId, '/status');
    const list = await general.waitForMessage('the list after the report', (message) => message.message_id > sentMessageId && message.text.includes(`→ \`${projectFolder}\``), replyTimeoutMs);
    const report = general.listMessages().find((message) => message.message_id > sentMessageId && message.text.startsWith(enDict['status.title']));
    assert.ok(report && report.message_id < list.message_id, 'the report comes first');
    assert.ok(report.text.includes(`${getLayout().workRoot} (root)`), report.text);
    assert.ok(!list.text.includes(`\`${generalKey}\``), 'General has no row in the list: the report is about it');
    await general.sendAndAwaitReply('/list', `General: \`${rootLabel}\``);
  });

  it('/login in General signs Claude in there, and the next message goes on with the same conversation', async () => {
    const sessionId = readGeneralState().claudeSessionId;
    await general.sendAndAwaitReply('/login', fakeClaudeLoginUrl);
    await general.sendAndAwaitReply(pastedLoginCode, 'Signed in to Claude');
    await sendAndAwaitTurn('GEN-10', '[fake:answer] signed in now');
    assert.equal(readGeneralState().claudeSessionId, sessionId, 'the same conversation');
    const promptTexts = listPrompts().map((prompt) => prompt.text);
    assert.ok(!promptTexts.some((text) => text.includes('/login') || text.includes(pastedLoginCode)), 'neither the command nor the code reached the agent');
    assertNothingElsewhere();
  });

  it('/claude_mode, /new and /sessions work in General', async () => {
    await general.sendAndAwaitReply('/claude_mode', 'Claude Code backend — current:');
    await general.sendAndAwaitReply('/new', `ready in ${rootLabel}`);
    await sendAndAwaitTurn('GEN-4', '[fake:answer] a fresh conversation');
    await assertOnceSaved(() => {
      const { claudeSessionId } = readGeneralState();
      assert.ok(claudeSessionId, 'a conversation is stored');
      assert.notEqual(claudeSessionId, firstClaudeSessionId, '/new started another conversation');
    });
    await waitForStatusLine(claudeRunningLine);
    await listGeneralSessions();
  });

  it('a restart mid-answer and /sleep keep General\'s conversation; /quitall ends it', async () => {
    const sessionId = readGeneralState().claudeSessionId;
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'GEN-5 [fake:answer] [closing-hold] a long task');
    await waitForAnswer('GEN-5');
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeHoldReleaseFileName), '');
    await general.waitForMessage('the words the turn writes after the restart', (message) => message.text.includes('closing words for GEN-5'), agentTimeoutMs);
    await waitForTurnEnd('GEN-5', 0);
    assert.equal(readGeneralState().claudeSessionId, sessionId, 'the same conversation');

    const sleepSentAt = fakeTelegram.pushOperatorMessage(generalTopicThreadId, '/sleep');
    await general.waitForMessage('General put to sleep', (message) => message.message_id > sleepSentAt && message.text.startsWith(enDict['sleep.resultTitleText']), sleepTimeoutMs);
    await waitForStatusLine(claudeIdleLine);
    await sendAndAwaitTurn('GEN-6', '[fake:answer] wake up');
    assert.equal(readGeneralState().claudeSessionId, sessionId, 'woken on the same conversation');
    await waitForStatusLine(claudeRunningLine);

    await general.sendAndAwaitReply('/quitall', enDict['quit_all.summary'].replace('{stopped}', '1').replace('{total}', '1'));
    await assertOnceSaved(() => assert.equal(readGeneralState().claudeSessionId, undefined, '/quitall released the conversation'));
    await waitForStatusLine(claudeIdleLine);
    assertNothingElsewhere();
  });

  it('General forgotten: /sessions and a pick are the very first start there', async () => {
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), forgetGeneral);
    assert.deepEqual(readGeneralState(), { subdir: undefined, agent: undefined, claudeSessionId: undefined, openCodeSessionId: undefined });
    const sessions = await listGeneralSessions();
    const label = general.getKeyboardLabels(sessions).flat().find((candidate) => candidate.endsWith(seededPrompt));
    assert.ok(label, 'the seeded conversation has a button that is not cut at the end');
    await general.tapAndAwaitAnswer(sessions, general.getButtonData(sessions, label));
    await assertOnceSaved(() => {
      const stored = readGeneralState();
      assert.equal(stored.subdir, rootSubdir);
      assert.equal(stored.claudeSessionId, seededSessionId, 'the picked conversation is General\'s');
    });
    await waitForStatusLine(claudeRunningLine);
    await sendAndAwaitTurn('GEN-7', '[fake:answer] go on');
    await general.sendAndAwaitReply('/quitall', enDict['quit_all.summary'].replace('{stopped}', '1').replace('{total}', '1'));
  });

  it('OpenCode: /opencode in General starts a conversation in the root folder, and the answer comes back to General', async () => {
    await general.sendAndAwaitReply('/opencode', `ready in ${rootLabel}`);
    await waitForStatusLine(openCodeRunningLine);
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'GEN-8 hello from General');
    await getCharness().waitFor('the prompt to reach OpenCode', agentTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('GEN-8')));
    const prompt = fakeOpenCode.prompts.find((candidate) => candidate.text.includes('GEN-8'));
    assert.ok(prompt);
    assert.equal(fakeOpenCode.sessions.get(prompt.sessionId)?.directory, getLayout().workRoot, 'the conversation is in the root folder');
    fakeOpenCode.emitSessionBusy(prompt.sessionId);
    fakeOpenCode.emitAssistantText(prompt.sessionId, 'msg_general_1', 'GEN-8 is done.');
    fakeOpenCode.emitSessionIdle(prompt.sessionId);
    await general.waitForMessage('the OpenCode answer in General', (message) => message.text.includes('GEN-8 is done.'), agentTimeoutMs);
    await assertOnceSaved(() => assert.equal(readGeneralState().openCodeSessionId, prompt.sessionId, 'the conversation is stored'));
    assertNothingElsewhere();
  });

  it('/login in General on OpenCode opens the sign-in of the account its model runs on; the next message reaches the agent', async () => {
    const promptsBefore = fakeOpenCode.prompts.length;
    // The provider has one way to sign in, so the key is asked for at once.
    await general.sendAndAwaitReply('/login', '🔑 Send the API key for «example»');
    await general.sendAndAwaitReply('/esc', enDict['connect.cancelled']);
    assert.equal(fakeOpenCode.prompts.length, promptsBefore, '/login is not a prompt');
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, 'GEN-11 after the sign-in');
    await getCharness().waitFor('the message to reach OpenCode', agentTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes('GEN-11')));
    const prompt = fakeOpenCode.prompts.find((candidate) => candidate.text.includes('GEN-11'));
    assert.ok(prompt);
    assert.equal(prompt.sessionId, readGeneralState().openCodeSessionId, 'the same conversation');
    fakeOpenCode.emitSessionBusy(prompt.sessionId);
    fakeOpenCode.emitAssistantText(prompt.sessionId, 'msg_general_2', 'GEN-11 is done.');
    fakeOpenCode.emitSessionIdle(prompt.sessionId);
    await general.waitForMessage('the OpenCode answer after the sign-in', (message) => message.text.includes('GEN-11 is done.'), agentTimeoutMs);
    assertNothingElsewhere();
  });

  it('General as the only conversation: /status is its report alone', async () => {
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      delete persisted.bindings?.[`${group.id}:${deployThreadId}`];
    });
    const sentMessageId = fakeTelegram.pushOperatorMessage(generalTopicThreadId, '/status');
    await general.waitForMessage('the report', (message) => message.message_id > sentMessageId && message.text.startsWith(enDict['status.title']), replyTimeoutMs);
    // The next command's answer closes the window: everything `/status` posted is before it.
    const help = await general.sendAndAwaitReply('/help', 'This is a chat with an agent too:');
    assert.ok(help.text.includes(rootLabel), help.text);
    const answers = general.listMessages().filter((message) => message.message_id > sentMessageId && message.message_id < help.message_id);
    assert.deepEqual(answers.filter((message) => message.text.includes('All threads')), [], 'no second message');
    assert.equal(answers.filter((message) => message.text.startsWith(enDict['status.title'])).length, 1);
  });

  it('the main thread of the owner\'s private chat behaves as General does: it names the root folder, starts there and pins its status line', async () => {
    writeInstanceEnvFile(getLayout(), { ...instanceEnv, CHAT_MODE: 'both', OWNER_USER_ID: operator.id.toString() });
    fakeTelegram.openPrivateChat(operator);
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});

    await sendPrivateAndAwait('DM-0 hello', noAgentText);
    await sendPrivateAndAwait('/claude', `ready in ${rootLabel}`);
    const banner = await waitForPrivateMessage('the status line in the private chat', (message) => message.text.includes(rootLabel) && !message.text.includes('ready in') && !message.text.includes(noAgentText));
    await waitForPinned('the private chat\'s status line to be pinned', banner);
    await waitForStatusLine(claudeRunningLine, () => fakeTelegram.listPrivateBotMessages(operator.id));
    const typingSignsBefore = fakeTelegram.countPrivateTypingSigns(operator.id);
    await sendPrivateAndAwait('DM-1 [fake:answer] list the projects', 'Working on DM-1.');
    assert.ok(fakeTelegram.countPrivateTypingSigns(operator.id) > typingSignsBefore, 'the private chat shows that the agent works');
    // A tap in the private chat whose update names no topic is not taken for the main thread's either.
    assert.equal(await deploy.tapInaccessibleAndAwaitAnswer(banner, `bind_${projectFolder}`), tooOldToast);
    await sendPrivateAndAwait('DM-2 [fake:answer] go on', 'Working on DM-2.');
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).bindings?.[`${operator.id}:0`]?.subdir, rootSubdir));
    assert.deepEqual(getCharness().output.match(/thread not found/g), null, 'no send named a thread in the private chat');
  });
});
