/**
 * @description What comes WHILE `/sleep` runs, at PROCESS level: the BUILT charness started the way an isolated instance is
 * (`scripts/run-isolated.sh`) against the fake Bot API, with the fake `claude` (json-stream) as the agent and its compaction slowed to
 * seconds (`fakeClaudeCompactionDelayFileName`; a real one takes up to minutes). `/sleep` compacts first when the context grew, then
 * stops the process; a prompt written into the process meanwhile would take the agent's wake note — and with it the quiet of the
 * watches — and start a turn the stop then cuts off. A text typed in the topic waits in the topic's update queue behind the command
 * anyway; what does reach the conversation meanwhile is a prompt from outside that queue — here a job the person asked for, which
 * `/sleep` keeps, firing during the compaction. The manager's decision (round 2): every prompt that comes during `/sleep` is held from
 * its first step to its last, and the sleep's end replays it — read by a new process, with the whole note. One flow, in order:
 *
 *   boot → the topic «Ops» is bound, its agent started; it arms a watch on a worker that is no agent (a plain script: `/sleep` keeps it
 *   under a quiet watch) and a one-shot the person asked for, due in under a minute; its last turn grows the context past the idle
 *   compaction's threshold
 *   → `/sleep` compacts first; the job fires during that compaction and is held («💤 Putting the agent to sleep — what came meanwhile
 *     waits…»); a message the person types meanwhile waits behind the command; the result says what came meanwhile wakes the agent now
 *   → the job's prompt and the person's message reach a NEW process (the one the sleep stopped read neither), the first of them with
 *     the sleep's whole note — the worker left running included —, and no turn was cut off
 *   → the agent's OWN job (not asked for) fires into a running turn and waits for it; `/sleep` interrupts that turn and removes the job:
 *     its run is dropped before its write — no held notice, no «What came meanwhile», no wake, the prompt never read (mini-review 2)
 *
 * The rest of `/sleep` end to end: `sleepCommandE2e.test.ts`; the hold's text and the result line: `sleepPlan.test.ts`.
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  builtCliPath,
  countJsonStreamTurnEnds,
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
import { assertOnceSaved, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import {
  fakeCheckSpecFileName,
  fakeClaudeCompactionDelayFileName,
  fakeClaudeContextTokensFileName,
  fakeClaudeLogFileNames,
  fakeScheduleAskedToken,
  fakeScheduleOnceToken,
  type FakeCheckSpec,
  type FakeClaudePrompt,
  type FakeClaudeToolCall,
} from './jiraE2e/fakeClaudeContract';
import type { ScheduleRecord } from '../scheduler/types';
import { defaultCompactGrowthTokens } from '../utils/compactOnIdle';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
const topicName = 'Ops';

const replyTimeoutMs = 20 * 1000;
const agentTimeoutMs = 60 * 1000;
/** How long the fake's compaction takes: the job's fire lands well inside it on a loaded machine. */
const compactionDelayMs = 40 * 1000;
/** How far ahead of its fire `/sleep` is sent: the fire lands this far into the compaction (the sweeps take a few seconds). */
const sleepAheadOfFireMs = 15 * 1000;
/** The job the person asked for: due a little later than the flow needs to get to `/sleep`. */
const askedJobSeconds = 45;
const askedLabel = 'renewal';
const postBusyPollMs = 100;
/** The sleep: the slow compaction, then the stop. */
const sleepTimeoutMs = compactionDelayMs + 60 * 1000;
const baselineContextTokens = 40_000;
const grownContextTokens = baselineContextTokens + defaultCompactGrowthTokens + 10_000;
/** The worker outlives the flow: only the test ends it. */
const workerLifetimeMs = 60 * 60 * 1000;
const watchName = 'watch training';
const asleepTitle = '💤 Asleep. Your next message wakes the agent.';
const heldText = '💤 Putting the agent to sleep — what came meanwhile waits and wakes it right after.';
const sleepNoteStart = '[charness] The operator put this topic to sleep with /sleep at ';
/** The agent's own one-shot (not asked for: `/sleep` removes it), due while a long turn runs. */
const driftJobSeconds = 20;
const driftLabel = 'drift';
/** The turn the agent's job fires into: far longer than the flow waits. */
const longTurnWorkMs = 10 * 60 * 1000;
/** How long the removed job's run may take to end (its busy polls, the sleep's stop): it ends in the run ledger either way. */
const runEndTimeoutMs = 60 * 1000;
/** What the run ledger records for a run whose job was removed before its write. */
const removedRunError = 'the job was removed before its run reached the agent';

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let topic: TopicDriver;
let topicThreadId = 0;
let defaultTmuxSessionsBefore: string[] = [];
let worker: ChildProcess | null = null;
/** The process that ran the turns before the sleep: the one `/sleep` stops. */
let sleptPid = 0;
let sleepSentAtMs = 0;

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

function removeInstanceSync(): void {
  worker?.kill('SIGKILL');
  removeIsolatedInstanceSync(layout, charness);
}

function getToolCalls(tool: string): FakeClaudeToolCall[] {
  return readJsonLines<FakeClaudeToolCall>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls)).filter((call) => call.tool === tool);
}

function listPrompts(): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts));
}

/** The session launches of the fake so far: a resume of the sleeping conversation is one. */
function countSessionLaunches(): number {
  return readJsonLines<{ isSessionLaunch: boolean }>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.launches)).filter((launch) => launch.isSessionLaunch).length;
}

/** The run ledger's records of `jobId` (`scheduler/runLedger.ts`): a fire's record, then — with `deliveredAt` — its end. */
function listJobRuns(jobId: string): Array<{ jobId: string; deliveredAt?: number; error?: string }> {
  return readJsonLines<{ jobId: string; deliveredAt?: number; error?: string }>(path.join(getLayout().dataDir, 'scheduler-runs.jsonl')).filter((run) => run.jobId === jobId);
}

function countCompactions(): number {
  return readJsonLines(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.compactions)).length;
}

function readState(): { schedules?: Record<string, ScheduleRecord>; compactIdleTracking?: Record<string, { lastContextTokens?: number }> } {
  return JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
}

/** The saved job named `name`: `schedule_create` answers the agent a moment before the job is on the disk. */
async function getJobOnceSaved(name: string): Promise<ScheduleRecord> {
  const findJob = (): ScheduleRecord | undefined => Object.values(readState().schedules ?? {}).find((record) => record.name === name);
  await assertOnceSaved(() => assert.ok(findJob(), `the job «${name}» is saved`));
  const job = findJob();
  assert.ok(job);
  return job;
}

/**
 * Wait until the bot has read the end of the turn `label`'s prompt started. The fake runs one turn at a time, and each — a compaction
 * too — ends with one result, so that end is the one with the prompt's own number. Never by a newer `lastTurnEndAt` in the state file:
 * the end of the turn BEFORE can reach the disk late and pass for this turn's.
 */
async function waitForTurnEnd(label: string): Promise<void> {
  await getCharness().waitFor(`the bot to read the end of ${label}'s turn`, agentTimeoutMs, () => {
    const promptIndex = listPrompts().findIndex((prompt) => prompt.text.includes(label));
    return promptIndex >= 0 && countJsonStreamTurnEnds(getCharness().output, `${group.id}:${topicThreadId}`) > promptIndex + countCompactions();
  });
}

function readTracking(): { lastContextTokens?: number } | undefined {
  return readState().compactIdleTracking?.[`${group.id}:${topicThreadId}`];
}

describe('a message sent while /sleep runs is held and answered after it, end to end: built charness, fake Bot API, fake agent', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-sleep-hold-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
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
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      // A scheduled post polls a busy session for its end every 100 ms (production: 5 s), so it meets the gap between the compaction's end
      // and the stop — the moment a post would write into the process the sleep is about to stop.
      ...getTelegramFlowTestTimingsEnv({ postBusyPollMs: postBusyPollMs }),
    });
  });

  after(async () => {
    worker?.kill('SIGKILL');
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots, binds «Ops»; its agent arms a watch on a plain script and a one-shot the person asked for, and its last turn grows the context past the threshold', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    topicThreadId = fakeTelegram.pushTopicCreated(topicName);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    await topic.waitForMessage('the welcome of the new topic', () => true);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
    await topic.sendAndAwaitReply('/claude', 'ready in');
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), `${baselineContextTokens} ${baselineContextTokens}`);
    fakeTelegram.pushOperatorMessage(topicThreadId, 'WARM-1 [fake:answer] hello');
    await getCharness().waitFor('the baseline turn to end', agentTimeoutMs, () => readTracking()?.lastContextTokens === baselineContextTokens);

    const script = path.join(getLayout().testRoot, 'train.js');
    fs.writeFileSync(script, `setTimeout(() => {}, ${workerLifetimeMs});\n`);
    const started = spawn(process.execPath, [script], { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      started.once('spawn', resolve);
      started.once('error', reject);
    });
    worker = started;
    const spec: FakeCheckSpec = { name: watchName, cron: '*/5 * * * *', checkCommand: `kill -0 ${started.pid ?? 0} 2>/dev/null || { echo "worker exited"; exit 1; }` };
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeCheckSpecFileName), JSON.stringify(spec));
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), `${grownContextTokens} ${grownContextTokens}`);
    fakeTelegram.pushOperatorMessage(topicThreadId, 'ARM-1 [fake:arm-check] watch the training you started');
    await getCharness().waitFor('the agent to arm the watch', agentTimeoutMs, () => getToolCalls('schedule_create').length === 1);
    await getCharness().waitFor('the arming turn to end, grown', agentTimeoutMs, () => readTracking()?.lastContextTokens === grownContextTokens);
    fakeTelegram.pushOperatorMessage(topicThreadId, `ASK-1 [fake:answer] remind me about the ${askedLabel} ${fakeScheduleAskedToken(askedJobSeconds, askedLabel)}`);
    await getCharness().waitFor('the agent to arm the job asked for', agentTimeoutMs, () => getToolCalls('schedule_create').length === 2);
    // The turn ends: `/sleep` then finds nothing running and a compaction due.
    await waitForTurnEnd('ASK-1');
    const askingPrompt = listPrompts().find((prompt) => prompt.text.includes('ASK-1'));
    assert.ok(askingPrompt);
    sleptPid = askingPrompt.pid;
  });

  it('/sleep compacts first; the job fires during that compaction and is held; a message typed meanwhile waits behind the command; the result says what came wakes the agent now', async () => {
    const job = await getJobOnceSaved(`asked ${askedLabel}`);
    assert.ok(job.nextRunAt, 'the job the person asked for is armed');
    assert.equal(job.isUserRequested, true);
    const sleepAtMs = job.nextRunAt - sleepAheadOfFireMs;
    assert.ok(sleepAtMs > Date.now(), `precondition: the flow reached /sleep ahead of the fire (${sleepAtMs - Date.now()} ms left)`);
    await new Promise((resolve) => setTimeout(resolve, sleepAtMs - Date.now()));
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeCompactionDelayFileName), compactionDelayMs.toString());
    const compactionsBefore = countCompactions();
    sleepSentAtMs = Date.now();
    const sleepId = fakeTelegram.pushOperatorMessage(topicThreadId, '/sleep');
    await getCharness().waitFor('the compaction before the stop to start', sleepTimeoutMs, () => getCharness().output.includes(`[sleep] ${group.id}:${topicThreadId} compacting before the stop`));
    const messageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'MID-1 [fake:answer] are you still there?');
    let result = '';
    await getCharness().waitFor('the sleep\'s result', sleepTimeoutMs, () => {
      result = topic.listMessages().find((message) => message.message_id > sleepId && message.text.startsWith(asleepTitle))?.text ?? '';
      return result !== '';
    });
    assert.equal(countCompactions(), compactionsBefore + 1, 'it compacted before the stop');
    const fired = topic.listMessages().find((message) => message.message_id > sleepId && message.text.includes(`asked ${askedLabel}`));
    assert.ok(fired && fired.message_id < (topic.listMessages().find((message) => message.text === result)?.message_id ?? 0), 'the job fired during the sleep');
    const toldMeanwhile = topic.listMessages().filter((message) => message.message_id > sleepId && message.from.is_bot).map((message) => message.text);
    assert.ok(toldMeanwhile.includes(heldText), `the held prompt is told in the sleep's words: ${JSON.stringify(toldMeanwhile)}`);
    assert.ok(result.endsWith('\nWhat came meanwhile wakes it now.'), result);
    assert.ok(messageId > sleepId);
    fs.rmSync(path.join(getLayout().fakeStateDir, fakeClaudeCompactionDelayFileName));
  });

  it('the job\'s prompt and the person\'s message reach a NEW process — never the one the sleep stopped —, the first of them with the whole note; no turn was cut off', async () => {
    let jobPrompt: FakeClaudePrompt | undefined;
    await getCharness().waitFor('the agent to read the held job', agentTimeoutMs, () => {
      jobPrompt = listPrompts().find((prompt) => prompt.text.includes(`${askedLabel} [fake:answer] scheduled`));
      return jobPrompt !== undefined;
    });
    assert.ok(jobPrompt);
    assert.notEqual(jobPrompt.pid, sleptPid, 'read by the process the sleep\'s end started, never by the one it stopped');
    assert.ok(jobPrompt.readAt > sleepSentAtMs);
    let messagePrompt: FakeClaudePrompt | undefined;
    await getCharness().waitFor('the agent to read the person\'s message', agentTimeoutMs, () => {
      messagePrompt = listPrompts().find((prompt) => prompt.text.includes('MID-1'));
      return messagePrompt !== undefined;
    });
    assert.ok(messagePrompt);
    assert.notEqual(messagePrompt.pid, sleptPid, 'the person\'s message never met the process the sleep stopped');
    // The note rides whichever of the two reached the agent first — once, and whole.
    const notedPrompts = [jobPrompt, messagePrompt].filter((prompt) => prompt.text.includes(sleepNoteStart));
    assert.equal(notedPrompts.length, 1, 'one note');
    assert.match(notedPrompts[0].text, new RegExp(`Workers left running[^\\n]*\\n- "${watchName.replace(/^watch /, '')}" — PID ${worker?.pid ?? 0}`), 'the whole note: the worker the sleep left running');
    await getCharness().waitFor('the agent to answer both', agentTimeoutMs, () => getCharness().output.includes(`Working on MID-1`));
    assert.deepEqual(listPrompts().filter((prompt) => prompt.readAt > sleepSentAtMs && prompt.pid === sleptPid).map((prompt) => prompt.text.slice(0, 80)), [], 'nothing was written into the process the sleep stopped: no turn there to cut off');
  });

  it('the agent\'s own job fires while a turn runs and waits for it; /sleep interrupts that turn and removes the job: its run is dropped — not held, no wake, never read', async () => {
    fakeTelegram.pushOperatorMessage(topicThreadId, `ARM-2 [fake:answer] ${fakeScheduleOnceToken(driftJobSeconds, driftLabel)}`);
    await getCharness().waitFor('the agent to arm its own one-shot', agentTimeoutMs, () => getToolCalls('schedule_create').length === 3);
    await waitForTurnEnd('ARM-2');
    const job = await getJobOnceSaved(`queued ${driftLabel}`);
    assert.equal(job.isUserRequested, false, 'precondition: the agent\'s own job, which /sleep removes');
    fakeTelegram.pushOperatorMessage(topicThreadId, `BUSY-2 [fake:answer] [work-ms:${longTurnWorkMs}] a long task`);
    await getCharness().waitFor('the long turn to start', agentTimeoutMs, () => listPrompts().some((prompt) => prompt.text.includes('BUSY-2')));
    // The job fires into the running turn: its line is posted, and its run waits for the turn to end.
    await getCharness().waitFor('the job to fire into the running turn', (driftJobSeconds + 60) * 1000, () => topic.listMessages().some((message) => message.text.includes(`Scheduled: queued ${driftLabel}`)));
    const launchesBefore = countSessionLaunches();
    const confirmation = await topic.sendAndAwaitReply('/sleep', '💤 Put this topic to sleep now?');
    assert.ok(confirmation.text.includes('The agent is working now'), confirmation.text);
    await topic.tapAndAwaitAnswer(confirmation, topic.getButtonData(confirmation, '💤 Sleep'));
    await getCharness().waitFor('the confirmation to become the result', sleepTimeoutMs, () => confirmation.text.startsWith(asleepTitle));
    const result = confirmation.text;
    assert.ok(result.includes(`· queued ${driftLabel}`), `the job is listed as removed: ${result}`);
    assert.doesNotMatch(result, /What came meanwhile/, 'nothing was held: the removed job\'s run is no prompt for the agent');
    // The run is over once the ledger has it: nothing can resume for it after that, so absence is checked against an end, not a clock.
    await getCharness().waitFor('the removed job\'s run to end in the ledger', runEndTimeoutMs, () => listJobRuns(job.id).some((run) => run.deliveredAt !== undefined));
    assert.deepEqual(listJobRuns(job.id).filter((run) => run.deliveredAt !== undefined).map((run) => run.error), [removedRunError], 'dropped before its write, and says why');
    assert.ok(!topic.listMessages().some((message) => message.message_id > confirmation.message_id && message.text === heldText), 'no held notice');
    assert.equal(countSessionLaunches(), launchesBefore, 'nothing resumed the conversation');
    assert.ok(!listPrompts().some((prompt) => prompt.text.includes(`${driftLabel} [fake:answer] scheduled`)), 'the removed job\'s prompt never reached the agent');
  });
});
