/**
 * @description The idle mark while a question of the agent is open, at PROCESS level: the BUILT charness started the way an isolated
 * instance is (`scripts/run-isolated.sh`) against the fake Bot API of `telegramE2e/fakeTelegram.ts`, with the fake `claude`
 * (`jiraE2e/fakeClaude.ts`, mode `ask`) putting a real `AskUserQuestion` to the topic. The idle window is cut to seconds
 * (`AGENT_IDLE_MINUTES`). One flow, in order:
 *
 *   boot → the topic is bound → `/claude` → one answered turn (so the idle compaction has something to compress)
 *   → a question nobody answers: the agent goes on at once; at the idle mark the conversation is compacted and stopped as any quiet one is —
 *     no interrupt, no question asked again — and the question stays open and pinned through it
 *   → a tap on that question's button while Claude does not start: the topic says why, never that a message was lost — the question keeps
 *     its buttons, so there is nothing to send again (TGC-99)
 *   → a tap on that question's button wakes the sleeping conversation and the answer reaches the resumed process
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  fakeAskQuestion,
  fakeAskWentOnTurnText,
  fakeClaudeLogFileNames,
  type FakeClaudeControlRequest,
  type FakeClaudeControlResponse,
  type FakeClaudePrompt,
} from './jiraE2e/fakeClaudeContract';
import { enDict } from '../i18n/en';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import {
  breakFakeClaude,
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { readPersistedState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { assertShownAsOpen, assertToldToGoOn, firstAskedQuestion } from './e2e/openQuestionFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import type { OpenQuestionRecord } from '../types';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';

/** The idle window of the instance, in minutes (12 s): the fire comes this long after the last activity. */
const idleWindowMinutes = '0.2';
const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
/** The compaction and the stop follow the agent's last turn by the idle window. */
const idleTimeoutMs = 90 * 1000;
/** The line the bot logs once the idle fire has stopped the agent's process (the conversation then sleeps). */
const idleStopLine = 'process stopped; the session sleeps';
const claudeLabel = 'Claude Code (stream)';
/** The reason of a failed start, up to the error itself. */
const claudeNotStartedText = enDict['agent.start_failed'].replace('{label}', claudeLabel).replace('{error}', '').trim();
const messageLostLine = enDict['agent.queued_prompt_dropped'].replace('{label}', claudeLabel);
const answeredNote = (answer: string): string => enDict['agent.question_answered_note'].replace('{answer}', answer);
const topicKey = keyToString(makeTelegramKey(group.id, topicThreadId));

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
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

function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(label));
}

/** The verdicts the bot wrote on the agent's `can_use_tool` requests that the fake read, in order. */
function getControlResponses(): FakeClaudeControlResponse[] {
  return readJsonLines<FakeClaudeControlResponse>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.controlResponses));
}

function getControlRequests(): FakeClaudeControlRequest[] {
  return readJsonLines<FakeClaudeControlRequest>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.controlRequests));
}

/** One record per `/compact` turn the fake agent ran. */
function countCompactions(): number {
  return readJsonLines<{ sessionId: string; pid: number }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.compactions)).length;
}

function countIdleStops(): number {
  return getCharness().output.split(idleStopLine).length - 1;
}

function getOpenQuestions(): OpenQuestionRecord[] {
  return readPersistedState(getLayout()).setAsideQuestions?.[topicKey] ?? [];
}

/** Put the question (`ask` mode): resolves its message once it carries the option buttons. */
async function askQuestion(promptLabel: string): Promise<FakeTelegramMessage> {
  const sentMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `${promptLabel} [fake:ask] ask me something`);
  return topic.waitForMessage(`the question of ${promptLabel}`, (message) =>
    message.message_id > sentMessageId
    && message.text.includes(fakeAskQuestion.question)
    && topic.getKeyboardData(message).flat().some((data) => data.startsWith('qs_')));
}

describe('The idle mark compacts and stops a conversation whose question is open, and the question stays, end to end: built charness, fake Bot API', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-set-aside-idle-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    const apiRoot = await fakeTelegram.start();
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      AGENT_IDLE_MINUTES: idleWindowMinutes,
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  /** The open question, for the steps after the one that asked it. */
  let question: FakeTelegramMessage;
  let record: OpenQuestionRecord;

  it('boots Telegram-only against the fake Bot API, binds the topic, starts the fake agent and gives it one answered turn', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    fakeTelegram.pushOperatorMessage(topicThreadId, 'WARM-1 [fake:answer] hello');
    await getCharness().waitFor('the warm-up turn to reach the agent', agentStartTimeoutMs, () => getAgentPrompts('WARM-1').length > 0);
  });

  it('a question nobody answers: the agent goes on at once, and the idle mark compacts and stops the conversation as it does a quiet one — the question stays open and pinned through it', async () => {
    const compactionsBefore = countCompactions();
    const stopsBefore = countIdleStops();
    const responsesBefore = getControlResponses().length;
    question = await askQuestion('IDLE-1');
    await getCharness().waitFor('the agent to be told to go on', replyTimeoutMs, () => getControlResponses().length > responsesBefore);
    assertToldToGoOn(getControlResponses()[responsesBefore], question.message_id);
    await topic.waitForMessage('the agent\'s turn going on after its question', (message) => message.message_id > question.message_id && message.text.includes(fakeAskWentOnTurnText));
    await getCharness().waitFor('the question to be saved with its message', replyTimeoutMs, () => getOpenQuestions().at(-1)?.messageId === question.message_id);
    [record] = getOpenQuestions();

    await getCharness().waitFor('the idle compaction of the conversation', idleTimeoutMs, () => countCompactions() > compactionsBefore);
    await getCharness().waitFor('the idle stop that follows it', agentStartTimeoutMs, () => countIdleStops() > stopsBefore);

    assert.deepEqual(getOpenQuestions(), [record], 'the record is the one it was');
    assertShownAsOpen(fakeTelegram, topic, question, record, firstAskedQuestion);
    assert.equal(topic.listMessages().filter((message) => message.text.includes(fakeAskQuestion.question)).length, 1, 'nothing asks the question again');
    assert.deepEqual(getControlRequests().filter((request) => request.subtype === 'interrupt'), [], 'no interrupt was sent to the agent');
  });

  it('a tap on the question\'s button while Claude does not start says why, not that a message was lost: the question stays open with its buttons', async () => {
    breakFakeClaude(getLayout());
    const tappedAt = Date.now();
    try {
      assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
      await getCharness().waitFor('the failed start to be told', agentStartTimeoutMs, () => topic.listMessages().some((message) => message.text.includes(claudeNotStartedText)));
      // A command's reply is behind whatever the failed wake had to say.
      await topic.sendAndAwaitReply('/version', 'Charness');
    } finally {
      writeFakeClaudeLauncher(getLayout(), null);
    }
    assert.deepEqual(topic.listMessages().filter((message) => message.text.includes(messageLostLine)).map((message) => message.text), [], 'nothing was lost, so nothing asks to send it again');
    const [{ countedFrom, ...stillOpen }, ...others] = getOpenQuestions();
    const { countedFrom: _before, ...asked } = record;
    assert.deepEqual([stillOpen, ...others], [asked], 'the question is still open');
    assert.ok(countedFrom !== undefined && countedFrom >= tappedAt, 'somebody is there: its time until the withdrawal starts anew');
    assertShownAsOpen(fakeTelegram, topic, question, record, firstAskedQuestion);
  });

  it('a tap on the question\'s button wakes the sleeping conversation: the answer reaches the RESUMED process', async () => {
    const askingPid = getAgentPrompts('IDLE-1')[0]?.pid;
    assert.ok(askingPid !== undefined, 'the process that put the question');
    const answerHeader = '[Answer to your question asked ';
    const promptsBefore = getAgentPrompts(answerHeader).length;

    assert.equal(await topic.tapAndAwaitAnswer(question, `qs_${record.id}_0`), fakeAskQuestion.shortOptionLabel);
    await getCharness().waitFor('the answer to reach the agent', agentStartTimeoutMs, () => getAgentPrompts(answerHeader).length > promptsBefore);
    const prompt = getAgentPrompts(answerHeader)[promptsBefore];
    assert.notEqual(prompt.pid, askingPid, 'it was read by a process started AFTER the one that asked');
    assert.ok(prompt.text.includes(`Answer: ${fakeAskQuestion.shortOptionLabel}\n`), prompt.text);
    await topic.waitForMessageText('the answer under the question', question, (text) => text.endsWith(`\n\n${answeredNote(fakeAskQuestion.shortOptionLabel)}`));
    await getCharness().waitFor('the record to be gone', replyTimeoutMs, () => getOpenQuestions().length === 0);
  });
});
