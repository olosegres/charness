/**
 * @description What a topic sees when the bot or the OpenCode server goes down, at PROCESS level: the BUILT charness started
 * the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API (`telegramE2e/fakeTelegram.ts`)
 * and the fake OpenCode server (`openCodeE2e/fakeOpenCodeServer.ts`). One flow, in order:
 *
 *   boot → the topics bound, each with an OpenCode session
 *   → a change of the OpenCode version is under way and given up, or the bot stops meanwhile (`openCodeHoldViewKit.ts`): a message written then
 *     reaches the same conversation of OpenCode 1 once
 *   → two messages in a row get the same long answer, letter for letter: the topic shows both (TGC-159; every other case:
 *     `identicalOutputGuard.test.ts`)
 *   → the bot goes away while an answer is written (TGC-126) — an ordinary stop and a hot reload with words not sent yet, a crash in the middle of a
 *     code block, an answer that ends (and a next one that comes whole) while it is away: the topic shows every word once
 *   → the bot stops while it has the server move a sub-agent to the background, so that a new message need not wait for it (TGC-121):
 *     the message is not written any more, and its sender is told to send it again
 *   → the bot comes back to two topics of ONE folder, one after the other (TGC-127): what the later one's sub-agent writes, asks and
 *     needs a permission for meanwhile is not shown in the first; the question and the permission reach the later one once it is back
 *   → topic B sends a prompt the "model" never answers, so its turn is in flight; topic A is idle. The `opencode` binary
 *     disappears and the server stops: the bot finds it down and brings it back. The first
 *     attempt finds no binary and its install fails (the fake `npm` refuses once); a retry installs it into
 *     `~/.npm-global/bin`, spawns `opencode serve` (the fake), and the server is up again
 *   → while the bot retries, topic A sends a message: it is held, not posted to the dead server
 *   → the agreed outcome: topic A sees NOTHING (no error, no "restarting", no "restored"), its held message reaches
 *     the SAME session once the server is back; topic B sees exactly one line — its in-flight reply was lost
 *   → the server goes down again and the binary can NOT be installed (every npm call fails): after the retries each
 *     topic gets exactly one short localized line — never the raw error — and once the install works again, the
 *     next message brings the server back up and reaches the same session.
 *
 * What the unit tests cover instead (`openCodeCrashResume.test.ts`): a session gone on the new server, the forced
 * restart of a credential reload, start/resume through the same retries.
 *
 * Nothing leaves the machine: the Bot API and the OpenCode server are on loopback, `npm` is a fake. Everything the
 * test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { FakeOpenCodeServer, writeFakeNpm, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import {
  builtAgentPluginDir,
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getShownAnswerPath, waitForShownAnswerNoted } from './e2e/shownAnswerFile';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { defaultLocale, runWithLocale, t } from '../i18n';
import { renderAgentHtml } from '../connectors/telegram/renderAgentHtml';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { createOpenCodeHoldViewControl, type OpenCodeHoldViewControl } from './openCodeE2e/openCodeHoldViewKit';
import { openCodeNotSwitching } from '../openCodeHold';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';

const idleTopic = { threadId: 131, folder: 'restart-idle' };
const busyTopic = { threadId: 132, folder: 'restart-busy' };
const answerTopic = { threadId: 133, folder: 'restart-answer' };
const answerTopicKey = makeTelegramKey(group.id, answerTopic.threadId);
/** Two topics of one folder, in the order the bot comes back to them. */
const sharedFolder = 'restart-shared';
const firstSharedTopic = { threadId: 134, folder: sharedFolder };
const laterSharedTopic = { threadId: 135, folder: sharedFolder };
const fakeOpenCodeVersion = '1.17.11';
const defaultOpenCodeModel = 'anthropic/claude-sonnet-4-6';
const openCodeModels = [defaultOpenCodeModel] as const;
const heldPromptLabel = 'RST-A';
const inFlightPromptLabel = 'RST-B';

const replyTimeoutMs = 20 * 1000;
const restartTimeoutMs = 60 * 1000;
/** The retries' budget (60 s; 10 s in this flow), plus the attempts that wait out a spawn and the install calls. */
const allAttemptsFailTimeoutMs = 3 * 60 * 1000;
const afterFailurePromptLabel = 'RST-C';
/** Past the bot's wait for more words of an answer (3 s in a group) and the send. */
const pastDebounceMs = 4_500;
/** The log line of a failed attempt to bring the server up (`openCodeAdapter.ts`). */
const failedAttemptLogLine = 'Attempt 1 to bring the server up failed';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let fakeOpenCode: FakeOpenCodeServer;
let openCodePort = 0;
let idleDriver: TopicDriver;
let busyDriver: TopicDriver;
let answerDriver: TopicDriver;
let firstSharedDriver: TopicDriver;
let laterSharedDriver: TopicDriver;
let defaultTmuxSessionsBefore: string[] = [];
let hold: OpenCodeHoldViewControl;
let servePidFile = '';
let serveEnvFile = '';
let npmCallLogFile = '';
/** While it exists the fake npm cannot install opencode. */
let npmFailFile = '';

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

/** The pids of the `opencode serve` processes the bot spawned (the fake appends its own). */
function listServePids(): number[] {
  if (!fs.existsSync(servePidFile)) return [];
  return fs.readFileSync(servePidFile, 'utf8').split('\n').filter(Boolean).map((line) => Number.parseInt(line, 10));
}

function countNpmCalls(): number {
  return fs.existsSync(npmCallLogFile) ? fs.readFileSync(npmCallLogFile, 'utf8').split('\n').filter(Boolean).length : 0;
}

/** The fake OpenCode session of a topic's folder. */
function getSessionIdOf(folder: string): string {
  const folderPath = path.join(getLayout().workRoot, folder);
  const session = [...fakeOpenCode.sessions.values()].find((candidate) => candidate.directory === folderPath);
  assert.ok(session, `a fake OpenCode session for ${folderPath}`);
  return session.id;
}

/** What the bot SENT to a topic (the Bot API call log), from `afterCallIndex` on. */
function listSentTexts(threadId: number, afterCallIndex: number): string[] {
  return fakeTelegram
    .listCalls('sendMessage')
    .slice(afterCallIndex)
    .filter((call) => call.payload.message_thread_id === threadId)
    .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''));
}

/** What the topic shows of the bot's posts after `afterMessageId`, oldest first. */
function listShownAfter(driver: TopicDriver, afterMessageId: number): string[] {
  return driver.listMessages().filter((message) => message.message_id > afterMessageId).map((message) => message.text);
}

/** The operator asks in the topic and the "model" begins its turn; resolves the session and the id of the operator's message. */
async function beginTurn(topic: { threadId: number }, label: string): Promise<{ sessionId: string; askedMessageId: number }> {
  const askedMessageId = fakeTelegram.pushOperatorMessage(topic.threadId, `${label} go on`);
  await getCharness().waitFor(`${label} to reach the server`, replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(label)));
  const sessionId = fakeOpenCode.prompts.find((prompt) => prompt.text.includes(label))?.sessionId ?? '';
  fakeOpenCode.emitSessionBusy(sessionId);
  return { sessionId, askedMessageId };
}

/** Start the bot again and wait until it listens to the server. */
async function comeBack(launch?: OpenCodeHoldViewControl['launch']): Promise<void> {
  charness = await startCharnessOnInstance(getLayout(), fakeTelegram, launch);
  await getCharness().waitFor('the bot to listen again', replyTimeoutMs, () => fakeOpenCode.countEventStreams() === 1);
}

/** Whatever the bot still has to post in the topic is out: its reply to a command comes after it. */
async function settleTopic(driver: TopicDriver): Promise<void> {
  await sleep(pastDebounceMs);
  await driver.sendAndAwaitReply('/version', 'Charness');
}

describe('An OpenCode server that goes down, end to end: built charness, fake Bot API, fake OpenCode, fake npm', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-ocrestart-', [idleTopic.folder, busyTopic.folder, answerTopic.folder, sharedFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    idleDriver = new TopicDriver(fakeTelegram, getCharness, idleTopic.threadId, replyTimeoutMs);
    busyDriver = new TopicDriver(fakeTelegram, getCharness, busyTopic.threadId, replyTimeoutMs);
    answerDriver = new TopicDriver(fakeTelegram, getCharness, answerTopic.threadId, replyTimeoutMs);
    firstSharedDriver = new TopicDriver(fakeTelegram, getCharness, firstSharedTopic.threadId, replyTimeoutMs);
    laterSharedDriver = new TopicDriver(fakeTelegram, getCharness, laterSharedTopic.threadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();

    servePidFile = path.join(layout.fakeLogDir, 'opencode-serve.pids');
    serveEnvFile = path.join(layout.fakeLogDir, 'opencode-serve.env');
    npmCallLogFile = path.join(layout.fakeLogDir, 'npm-calls.log');
    npmFailFile = path.join(layout.fakeStateDir, 'npm-cannot-install');
    fakeOpenCode = new FakeOpenCodeServer({ version: fakeOpenCodeVersion, models: openCodeModels, defaultModel: defaultOpenCodeModel });
    // Below the ephemeral range: the fake server is stopped and started again on this port, and while it is down an
    // ephemeral one could be handed to any outgoing connection on the host — another flow's, run beside this one.
    openCodePort = await getFreeFixedPort();
    const openCodeUrl = await fakeOpenCode.start(openCodePort);
    const binaryOptions = { version: fakeOpenCodeVersion, models: openCodeModels, servePidFile, serveEnvFile };
    writeFakeOpenCodeBinary(layout.binDir, binaryOptions);
    // What the fake npm installs: the same fake binary, kept outside the PATH.
    const templateDir = path.join(layout.fakeStateDir, 'opencode-package');
    fs.mkdirSync(templateDir, { recursive: true });
    writeFakeNpm(layout.binDir, { callLogFile: npmCallLogFile, failingCalls: 1, installedBinaryTemplate: writeFakeOpenCodeBinary(templateDir, binaryOptions), failWhileFile: npmFailFile });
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
      // The retries that bring the server up: 10 s instead of 60 s, so the step whose every attempt fails gives up sooner.
      ...getTelegramFlowTestTimingsEnv({ openCodeServerUpBudgetMs: 10_000 }),
    });
  });

  after(async () => {
    await charness?.stop();
    for (const pid of listServePids()) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    removeInstanceSync();
    await fakeTelegram?.stop();
    await fakeOpenCode?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
    assert.deepEqual(fakeOpenCode.unhandled, [], 'the bot asked the fake OpenCode for nothing it does not model');
  });

  it('boots against the fake server, binds two topics with an OpenCode session each', async () => {
    hold = createOpenCodeHoldViewControl(getLayout());
    hold.set(openCodeNotSwitching);
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram, hold.launch);
    for (const [driver, topic] of [[idleDriver, idleTopic], [busyDriver, busyTopic], [answerDriver, answerTopic], [firstSharedDriver, firstSharedTopic], [laterSharedDriver, laterSharedTopic]] as const) {
      await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
      await driver.sendAndAwaitReply('/opencode', 'ready in');
    }
  });

  it('written while the OpenCode version changes: it reaches the same conversation once when the change is given up, and when the bot stops meanwhile', async () => {
    const idleTopicKey = keyToString(makeTelegramKey(group.id, idleTopic.threadId));
    const sessionId = getSessionIdOf(idleTopic.folder);
    const listArrived = (label: string): string[] => fakeOpenCode.prompts.filter((prompt) => prompt.text.includes(label)).map((prompt) => prompt.sessionId);
    const answer = 'Gone on.';
    const goOn: Record<string, () => Promise<void>> = {
      'HELD-CANCEL': async () => { hold.set(openCodeNotSwitching); },
      // The server has the message, and the bot stops before it hears so.
      'HELD-UNHEARD': async () => {
        fakeOpenCode.isPromptAnswerWithheld = true;
        hold.set(openCodeNotSwitching);
        await getCharness().waitFor('the message to be on the server', replyTimeoutMs, () => listArrived('HELD-UNHEARD').length > 0);
        fakeOpenCode.isPromptAnswerWithheld = false;
        await getCharness().stop();
        // The next case holds messages as well.
        await comeBack(hold.launch);
        await getCharness().waitFor('the message to be kept no more', replyTimeoutMs, () => readPersistedState(getLayout()).limitHeldPrompts?.[idleTopicKey] === undefined);
      },
      'HELD-STOP': async () => {
        hold.set(openCodeNotSwitching);
        await getCharness().stop();
        await comeBack();
      },
    };
    for (const [label, end] of Object.entries(goOn)) {
      hold.set({ ...openCodeNotSwitching, isSwitching: true });
      await getCharness().waitFor('the bot to be told', replyTimeoutMs, () => hold.checkIsTold(getCharness().output));
      const askedMessageId = fakeTelegram.pushOperatorMessage(idleTopic.threadId, `${label} go on`);
      await getCharness().waitFor(`${label} to be kept`, replyTimeoutMs, () => readPersistedState(getLayout()).limitHeldPrompts?.[idleTopicKey]?.length === 1);
      assert.deepEqual(listArrived(label), []);
      await end();
      await getCharness().waitFor(`${label} to reach the server`, replyTimeoutMs, () => listArrived(label).length > 0);
      // A turn that ends without a word would have the bot send the message again.
      fakeOpenCode.emitSessionBusy(sessionId);
      fakeOpenCode.beginText(sessionId, `msg_${label}`, `prt_${label}`);
      fakeOpenCode.streamText(sessionId, `msg_${label}`, `prt_${label}`, answer);
      fakeOpenCode.endText(sessionId, `msg_${label}`, `prt_${label}`, 'stop');
      fakeOpenCode.emitSessionIdle(sessionId);
      await settleTopic(idleDriver);
      assert.deepEqual(listArrived(label), [sessionId], 'once, in the same conversation');
      assert.deepEqual(readPersistedState(getLayout()).limitHeldPrompts?.[idleTopicKey] ?? [], []);
      assert.deepEqual(listShownAfter(idleDriver, askedMessageId).slice(0, -1), [answer], 'nobody is told to send it again');
    }
  });

  it('two messages in a row get the same long answer, letter for letter: the topic shows it under each (TGC-159)', async () => {
    const answer = Array.from({ length: 12 }, (_, index) => `Step ${index + 1} of the same long answer.`).join('\n');
    const { sessionId, askedMessageId } = await beginTurn(answerTopic, 'SAME-1');
    // Both ask before the first is answered: nothing of the person's comes between the two answers.
    await beginTurn(answerTopic, 'SAME-2');
    const countShown = (words: string): number => listShownAfter(answerDriver, askedMessageId).join('\n').split(words).length - 1;
    for (const [index, id] of ['same_1', 'same_2'].entries()) {
      fakeOpenCode.beginText(sessionId, `msg_${id}`, `prt_${id}`);
      fakeOpenCode.streamText(sessionId, `msg_${id}`, `prt_${id}`, answer);
      fakeOpenCode.endText(sessionId, `msg_${id}`, `prt_${id}`, 'stop');
      fakeOpenCode.emitSessionIdle(sessionId);
      await getCharness().waitFor(`the answer ${id}`, replyTimeoutMs, () => countShown('Step 12 of') > index);
    }
    await settleTopic(answerDriver);
    assert.deepEqual([countShown('Step 1 of'), countShown('Step 12 of')], [2, 2], 'the beginning and the end of each');
  });

  for (const { way, label, id, isSignalledTwice } of [
    { way: 'stopped', label: 'ANSWER-1', id: 'answer_1', isSignalledTwice: false },
    { way: 'hot reloaded (nodemon signals it twice)', label: 'ANSWER-R', id: 'answer_r', isSignalledTwice: true },
  ]) {
    it(`the bot is ${way} while an answer is written: the words it had not sent yet and the rest are all there, once (TGC-126)`, async () => {
      const { sessionId, askedMessageId } = await beginTurn(answerTopic, label);
      fakeOpenCode.beginText(sessionId, `msg_${id}`, `prt_${id}`);
      fakeOpenCode.streamText(sessionId, `msg_${id}`, `prt_${id}`, 'The first words, ');
      // Not stopped before it heard them, nor after it had them sent.
      await sleep(200);
      await getCharness().stop({ isSignalledTwice });
      const shownByTheStop = listShownAfter(answerDriver, askedMessageId);
      await comeBack();
      assert.deepEqual(shownByTheStop, ['The first words, '], 'the stop sends what was written so far');

      fakeOpenCode.streamText(sessionId, `msg_${id}`, `prt_${id}`, 'then the middle, ');
      await sleep(pastDebounceMs);
      fakeOpenCode.streamText(sessionId, `msg_${id}`, `prt_${id}`, 'then the end.');
      fakeOpenCode.endText(sessionId, `msg_${id}`, `prt_${id}`, 'stop');
      fakeOpenCode.emitSessionIdle(sessionId);
      await answerDriver.waitForMessage('the end of the answer', (message) => message.text.includes('then the end.'));
      await settleTopic(answerDriver);

      assert.deepEqual(listShownAfter(answerDriver, askedMessageId).slice(0, -1), ['The first words, then the middle, then the end.'], 'one message, every word once');
    });
  }

  it('the bot is killed in the middle of a code block: the block goes on in the same message (TGC-126)', async () => {
    const { sessionId, askedMessageId } = await beginTurn(answerTopic, 'ANSWER-2');
    const [shown, unsent, rest] = ['The code:\n```js\nconst first = 1;\n', 'const second = 2;\n', 'const third = 3;\n```\nDone.'];
    fakeOpenCode.beginText(sessionId, 'msg_answer_2', 'prt_answer_2');
    fakeOpenCode.streamText(sessionId, 'msg_answer_2', 'prt_answer_2', shown);
    await answerDriver.waitForMessage('the first lines', (message) => message.text.includes('const first'));
    await waitForShownAnswerNoted(getCharness(), getLayout(), answerTopicKey, 'msg_answer_2', shown);
    fakeOpenCode.streamText(sessionId, 'msg_answer_2', 'prt_answer_2', unsent);
    await sleep(200);
    await getCharness().kill();

    await comeBack();
    fakeOpenCode.streamText(sessionId, 'msg_answer_2', 'prt_answer_2', rest);
    fakeOpenCode.endText(sessionId, 'msg_answer_2', 'prt_answer_2', 'stop');
    fakeOpenCode.emitSessionIdle(sessionId);
    await answerDriver.waitForMessage('the end of the answer', (message) => message.text.includes('Done.'));
    await settleTopic(answerDriver);

    assert.deepEqual(listShownAfter(answerDriver, askedMessageId).slice(0, -1), [renderAgentHtml(shown + unsent + rest)]);
  });

  it('the answer ends while the bot is away, and one more comes whole: both are told once, and not again at the next start (TGC-126)', async () => {
    const { sessionId, askedMessageId } = await beginTurn(answerTopic, 'ANSWER-3');
    fakeOpenCode.beginText(sessionId, 'msg_answer_3', 'prt_answer_3');
    const shown = 'Reading the parser ';
    fakeOpenCode.streamText(sessionId, 'msg_answer_3', 'prt_answer_3', shown);
    await answerDriver.waitForMessage('the first words', (message) => message.text.includes(shown));
    await waitForShownAnswerNoted(getCharness(), getLayout(), answerTopicKey, 'msg_answer_3', shown);
    await getCharness().kill();
    // What a kill in the middle of a save leaves (`leftTempFiles.test.ts`).
    const leftCopies = [
      `${getShownAnswerPath(getLayout(), answerTopicKey)}.4242.tmp`,
      path.join(getLayout().dataDir, '.state.json.tmp-4242-1700000000000-a1b2c3'),
      // In the config folder the process in the name must be gone: no system counts this far.
      path.join(path.dirname(getLayout().envFile), 'settings.json.99999999.tmp'),
    ];
    for (const leftCopy of leftCopies) fs.writeFileSync(leftCopy, shown);
    fakeOpenCode.streamText(sessionId, 'msg_answer_3', 'prt_answer_3', 'and the lexer.');
    fakeOpenCode.endText(sessionId, 'msg_answer_3', 'prt_answer_3', 'tool-calls');
    fakeOpenCode.beginText(sessionId, 'msg_answer_3b', 'prt_answer_3b');
    fakeOpenCode.streamText(sessionId, 'msg_answer_3b', 'prt_answer_3b', 'Both are fine.');
    fakeOpenCode.endText(sessionId, 'msg_answer_3b', 'prt_answer_3b', 'stop');
    fakeOpenCode.emitSessionIdle(sessionId);

    await comeBack();
    await answerDriver.waitForMessage('the answer that came whole', (message) => message.text.includes('Both are fine.'));
    assert.deepEqual(leftCopies.filter((leftCopy) => fs.existsSync(leftCopy)), [], 'the start removed them');
    await getCharness().stop();
    await comeBack();
    await settleTopic(answerDriver);

    assert.deepEqual(listShownAfter(answerDriver, askedMessageId).slice(0, -1), ['Reading the parser and the lexer.', 'Both are fine.']);
  });

  it('the bot stops while it frees a conversation, blocked by its sub-agent, for a new message: its sender is told to send it again, and it is not written (TGC-121)', async () => {
    const { sessionId } = await beginTurn(answerTopic, 'ANSWER-4');
    const folderPath = path.join(getLayout().workRoot, answerTopic.folder);
    const childSessionId = fakeOpenCode.addChildSession(sessionId);
    fakeOpenCode.emitChildSession(sessionId, childSessionId);
    fakeOpenCode.emitChildStatus(childSessionId, folderPath, 'busy');
    // Heard before the message comes.
    await sleep(200);
    const backgroundPath = `/experimental/session/${sessionId}/background`;
    let letDetach = (): void => {};
    fakeOpenCode.holdNextRequest('POST', new RegExp(`^${backgroundPath}$`), new Promise<null>((resolve) => { letDetach = () => resolve(null); }));
    const askedMessageId = fakeTelegram.pushOperatorMessage(answerTopic.threadId, 'ANSWER-5 one more thing');
    try {
      await getCharness().waitFor('the bot to ask for the sub-agent to be moved to the background', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', backgroundPath).length === 1);
      await getCharness().stop();
    } finally {
      letDetach();
    }
    const toldByTheStop = listShownAfter(answerDriver, askedMessageId);
    await comeBack();
    assert.deepEqual(toldByTheStop, [runWithLocale(defaultLocale, () => t('message.lostByStop'))]);

    fakeOpenCode.emitChildStatus(childSessionId, folderPath, 'idle');
    fakeOpenCode.emitSessionIdle(sessionId);
    await beginTurn(answerTopic, 'ANSWER-6');
    fakeOpenCode.emitSessionIdle(sessionId);
    await settleTopic(answerDriver);
    assert.ok(!fakeOpenCode.prompts.some((prompt) => prompt.text.includes('ANSWER-5')), 'it never reached the server');
    assert.equal(answerDriver.listMessages().filter((message) => message.text === toldByTheStop[0]).length, 1, 'said once');
  });

  it('two topics of one folder come back one after the other: the later one\'s sub-agent, question and permission never show in the first (TGC-127)', async () => {
    const folderPath = path.join(getLayout().workRoot, sharedFolder);
    const { sessionId: laterSessionId } = await beginTurn(laterSharedTopic, 'SHARED-1');
    const childSessionId = fakeOpenCode.addChildSession(laterSessionId);
    await getCharness().stop();

    const callsBefore = fakeTelegram.calls.length;
    let letLaterComeBack = (_status: number | null): void => {};
    fakeOpenCode.holdNextRequest('GET', new RegExp(`^/session/${laterSessionId}$`), new Promise((resolve) => { letLaterComeBack = resolve; }));
    const lookupsBefore = fakeOpenCode.listRequests('GET', `/session/${laterSessionId}`).length;
    const starting = startCharnessOnInstance(getLayout(), fakeTelegram).then((started) => { charness = started; });
    try {
      const deadline = Date.now() + restartTimeoutMs;
      while (fakeOpenCode.listRequests('GET', `/session/${laterSessionId}`).length === lookupsBefore || fakeOpenCode.countEventStreams() === 0) {
        assert.ok(Date.now() < deadline, 'the bot is at the later topic, the first is back');
        await sleep(50);
      }
      fakeOpenCode.emitChildText(childSessionId, folderPath, 'CHILD-WORDS');
      fakeOpenCode.emitPermissionAsked(childSessionId, 'per_child', folderPath);
      fakeOpenCode.emitQuestionAsked(laterSessionId, 'que_later', [{ question: 'Which way?', options: [{ label: 'Left' }, { label: 'Right' }] }]);
      await sleep(pastDebounceMs);
    } finally {
      letLaterComeBack(null);
    }
    await starting;
    await laterSharedDriver.waitForMessage('the question in its own topic', (message) => message.text.includes('Which way?'));
    await getCharness().waitFor('the permission to be given', replyTimeoutMs, () => fakeOpenCode.listRequests('POST', '/permission/per_child/reply').length === 1);
    fakeOpenCode.emitChildText(childSessionId, folderPath, 'CHILD-WORDS again');
    await settleTopic(firstSharedDriver);

    const shownInFirst = fakeTelegram.calls.slice(callsBefore).filter((call) => call.payload.message_thread_id === firstSharedTopic.threadId && call.method === 'sendMessage');
    assert.deepEqual(shownInFirst.map((call) => call.payload.text).filter((text) => !text?.toString().includes('Charness')), [], 'nothing but the reply to its own command');
    fakeOpenCode.emitSessionIdle(laterSessionId);
  });

  it('the server goes down with its binary gone: retried until the binary is installed and the server is back; the idle topic sees nothing, the busy one one line, a message typed meanwhile is delivered', async () => {
    const idleSessionId = getSessionIdOf(idleTopic.folder);
    const busySessionId = getSessionIdOf(busyTopic.folder);
    const sessionCountBefore = fakeOpenCode.sessions.size;
    fakeTelegram.pushOperatorMessage(busyTopic.threadId, `${inFlightPromptLabel} a long task`);
    await getCharness().waitFor('the in-flight prompt to reach the server', replyTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(inFlightPromptLabel)));
    const callsBefore = fakeTelegram.listCalls('sendMessage').length;
    fs.rmSync(path.join(getLayout().binDir, 'opencode'));
    await fakeOpenCode.stop();

    await getCharness().waitFor('the first attempt to fail (no binary, the install refused)', restartTimeoutMs, () => getCharness().output.includes(failedAttemptLogLine));
    fakeTelegram.pushOperatorMessage(idleTopic.threadId, `${heldPromptLabel} typed while the server is down`);
    await getCharness().waitFor('a retry to install the binary and spawn `opencode serve`', restartTimeoutMs, () => listServePids().length > 0);
    await fakeOpenCode.start(openCodePort);

    await getCharness().waitFor('the held message to reach the SAME session', restartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(heldPromptLabel)));
    const heldPrompt = fakeOpenCode.prompts.find((prompt) => prompt.text.includes(heldPromptLabel));
    assert.equal(heldPrompt?.sessionId, idleSessionId, 'delivered into the restored session, not a new one');
    const restoredNotice = runWithLocale(defaultLocale, () => t('openCodeServer.restartedSessionRestoredNotice'));
    await busyDriver.waitForMessage('the busy topic to hear its reply was lost', (message) => message.text === restoredNotice);

    assert.equal(countNpmCalls(), 2, 'the install was retried once after it failed, then left alone');
    assert.ok(fs.existsSync(path.join(getLayout().instanceHome, '.npm-global', 'bin', 'opencode')), 'installed where installTool installs');
    assert.deepEqual(listSentTexts(idleTopic.threadId, callsBefore), [], 'the idle topic hears nothing: no error, no restart notice');
    assert.deepEqual(listSentTexts(busyTopic.threadId, callsBefore), [restoredNotice], 'the busy topic hears exactly one line');
    assert.ok(fakeOpenCode.listRequests('GET', `/session/${busySessionId}`).length > 0, 'the busy session was restored by its id');
    assert.equal(fakeOpenCode.sessions.size, sessionCountBefore, 'no session was created anew');

    // The server the bot spawns offers the bot's skills: OPENCODE_CONFIG_DIR names the bot's folder in DATA_DIR, whose
    // `skills` links to the package's.
    const configDir = path.join(getLayout().dataDir, 'opencode-config');
    assert.deepEqual(fs.readFileSync(serveEnvFile, 'utf8').split('\n').filter(Boolean), [`OPENCODE_CONFIG_DIR=${configDir}`]);
    assert.equal(fs.readlinkSync(path.join(configDir, 'skills')), path.join(builtAgentPluginDir, 'skills'));
  });

  it('the server goes down and the binary cannot be installed: one localized line per topic, no raw error; the next message brings it back', async () => {
    const callsBefore = fakeTelegram.listCalls('sendMessage').length;
    const idleSessionId = getSessionIdOf(idleTopic.folder);
    const unavailableNotice = runWithLocale(defaultLocale, () => t('agent.serverUnavailableNotice', { label: 'OpenCode' }));
    fs.writeFileSync(npmFailFile, '');
    fs.rmSync(path.join(getLayout().instanceHome, '.npm-global', 'bin', 'opencode'), { force: true });
    await fakeOpenCode.stop();

    await getCharness().waitFor('every attempt to have failed', allAttemptsFailTimeoutMs, () => getCharness().output.includes('The server could not be brought up after'));
    await getCharness().waitFor('the notice in both topics', replyTimeoutMs, () => listSentTexts(idleTopic.threadId, callsBefore).length > 0 && listSentTexts(busyTopic.threadId, callsBefore).length > 0);
    assert.deepEqual(listSentTexts(idleTopic.threadId, callsBefore), [unavailableNotice], 'exactly the localized line');
    assert.deepEqual(listSentTexts(busyTopic.threadId, callsBefore), [unavailableNotice], 'exactly the localized line');
    for (const text of [...listSentTexts(idleTopic.threadId, callsBefore), ...listSentTexts(busyTopic.threadId, callsBefore)]) {
      assert.doesNotMatch(text, /ENOENT|spawn|npm ERR|E404/, 'the raw error stays in the log');
    }

    // The install works again: the next message resumes the conversation and brings the server up.
    fs.rmSync(npmFailFile);
    const servesBefore = listServePids().length;
    fakeTelegram.pushOperatorMessage(idleTopic.threadId, `${afterFailurePromptLabel} the server is back?`);
    await getCharness().waitFor('a new `opencode serve`', restartTimeoutMs, () => listServePids().length > servesBefore);
    await fakeOpenCode.start(openCodePort);
    await getCharness().waitFor('the message to reach the SAME session', restartTimeoutMs, () => fakeOpenCode.prompts.some((prompt) => prompt.text.includes(afterFailurePromptLabel)));
    assert.equal(fakeOpenCode.prompts.find((prompt) => prompt.text.includes(afterFailurePromptLabel))?.sessionId, idleSessionId, 'the conversation is intact, not a fresh one');
  });
});
