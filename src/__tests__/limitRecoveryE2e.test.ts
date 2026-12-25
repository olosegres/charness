/**
 * @description The boot recovery of a usage-limit episode (`recoverLimitEpisodesFromDisk`), at PROCESS level: the
 * BUILT charness started the way an isolated instance is (`scripts/run-isolated.sh`) against the fake Bot API of
 * `telegramE2e/fakeTelegram.ts` and the fake `claude` (`jiraE2e/fakeClaude.ts`). One flow, in order:
 *
 *   boot → the instance zone is set to UTC, a topic is bound (the default view: a limit wait is a plain notice,
 *     "🚧 Usage limit reached — will auto-resume after reset (~<time>)")
 *   → the topic's agent stops on a session limit whose wording names a CLOCK reset ("resets 10:20am (UTC)")
 *   → the bot is stopped; the wait it armed is gone (as when the wording was not recognised live) and the error is
 *     an hour old, written BEFORE that clock — so the window reset half an hour before the bot comes back. The stdout
 *     log was written to since (as a background sub-agent's frames do), so only the transcript's API-error entry,
 *     with its own timestamp, still says when the error happened
 *   → the bot starts again and recovers the parked episode: the window is over, so it posts NO "usage limit
 *     reached" notice (the reset used to be read against the boot time — tomorrow's 10:20am — and the topic was
 *     told it waits a day for a limit that had already reset); it resumes at once, says so, and the agent takes the
 *     "continue" nudge
 *   → a LIVE limit error is announced whatever its reset says, a reset already past included (and, the window
 *     being over, the work resumes at once)
 *   → a reset in a NAMED zone (`resets 2:10pm (Europe/Moscow)`, the way Claude Code writes it) is read in that zone:
 *     the notice names it in the instance zone, not the Moscow clock as if it were local
 *   → a weekly reset written with its date (`resets Oct 25, 3pm (Europe/Moscow)`) is waited for until that date —
 *     it used to be unparsed, and the topic was resumed into the limit every hour for six hours
 *   → «⏭ Skip once» on a live wait, then a restart: the dismissed wait stays dismissed — the recovery used to arm it
 *     again, because only the recovery itself marked an episode as handled
 *   → a wait that gave up (every resume hit the limit again) is not armed again by the next restart either
 *   → Anthropic's unconfirmed "would exceed your account's rate limit", while the account's usage reading shows its
 *     session window at 100 %: confirmed by the reading — the limit wait is announced at once, no probe first
 *   → the same with that 100 % window's reset already past: an out-of-date reading proves nothing — the probe first
 *   → and with a 100 % window still ahead but the snapshot stale (the refresher could not re-read it): the probe too
 *   → a restart while that probe is armed: the probe it re-arms is still one, so the same error on its resume
 *     confirms the limit (the wait), instead of a second probe
 *   → a restart AFTER the probe fired, while its resume turn still works: the error that turn ends on reaches the next
 *     bot, and it confirms the limit too — the fired probe used to live only in memory, so it was probed again.
 *
 * What the unit tests cover instead: the decision table (`limitEpisodeRecovery.test.ts`) and the "window is over"
 * predicate (`apiErrorRetry.test.ts`).
 *
 * Nothing leaves the machine: the Bot API is on loopback and the agent is a fake. Everything the test starts is
 * stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { FakeTelegram, generalTopicThreadId } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import {
  assertOnceSaved,
  computeResetsAtIso,
  getAccountConfigDir,
  getAgentTurns,
  getAllAgentTurns,
  getLaunchOfTurn,
  getSessionLaunches,
  readPersistedState,
  restartCharnessWithState,
  startCharnessOnInstance,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { accountFollowDefaultCallback } from '../utils/claudeAccountPickerPlan';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { backdateTranscriptApiError, formatUtcResetClock } from './e2e/limitFlowKit';
import { fakeClaudeAlwaysUsageLimitFileName, fakeClaudeApiErrorDelayFileName, fakeClaudeApiErrorOnceFileName, getFakeClaudeTranscriptPath } from './jiraE2e/fakeClaudeContract';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { getJsonStreamSessionPaths, resolveJsonStreamSessionDir } from '../utils/jsonStreamHost';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 121;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const topicFolder = 'recovery-topic';
/** The topic of the last steps: it picks an account by hand and then taps «↩» while it waits for a limit. */
const followThreadId = 122;
const followFolder = 'recovery-follow';
/** The four topics of the very last step, all in {@link followFolder}: each waits for a usage limit when General picks another account. */
const waitingThreadIds = { follows: 123, ownModel: 124, aimedElsewhere: 125, byHand: 126 };
/** The second and third Claude accounts the last steps seed beside `~/.claude` (`default`). */
const secondAccount = 'work';
const thirdAccount = 'spare';
const limitDaysAhead = 2;
const requestLabel = 'REC-1';

const replyTimeoutMs = 20 * 1000;
const agentStartTimeoutMs = 60 * 1000;
const giveUpTimeoutMs = 3 * 60 * 1000;
const msPerMinute = 60 * 1000;
/** The probe of an unconfirmed limit, shortened in this flow (`CHARNESS_TEST_TIMINGS`): 30 s instead of two minutes. */
const limitProbeDelayMs = 30 * 1000;
/** The probe's notice: its delay in whole minutes, as the bot words it. */
const probeNoticeText = `auto-retrying in ${Math.round(limitProbeDelayMs / msPerMinute)} min`;
/** What the bot logs when it arms the probe — and for no other retry. */
const probeArmedLogPhrase = 'an unconfirmed usage limit — probing';
/** The probe's delay, the restart and the resume's round trip, with room to spare. */
const probeResumeTimeoutMs = 4 * 60 * 1000;
/** How long the probe's resume turn works before its error: past the restart the step makes in between (a few seconds), within the 2-minute grace. */
const resumeTurnErrorDelayMs = 20 * 1000;
/** How long before the restart the window reset, and how long before that the error was written. */
const resetAgoMs = 30 * msPerMinute;
const errorAgoMs = 60 * msPerMinute;
const hoursPerHalfDay = 12;
const minutesPadLength = 2;
/** Moscow's offset from UTC (no daylight saving since 2014). */
const moscowOffsetMs = 3 * 60 * 60 * 1000;
/** How far ahead the weekly window resets — more than a day, so Claude Code writes the date. */
const weeklyResetAheadMs = 3 * 24 * 60 * 60 * 1000;
/** The bot's limit wait notice ("🚧 Usage limit reached — …") and its resume notice. */
const limitNoticeMark = '🚧';
const resumedNoticeText = 'The limit window has reset';
const recoveryLogLine = 're-arming a limit wait left over from before the restart';
/** What the fake agent streams as a turn's text (`Working on <issue>.`) before it hits the limit. */
const streamedTextPrefix = `Working on ${requestLabel}`;
/** The adopt line of the json-stream adapter: where the adopted bot starts reading the stdout log, and how long the log is. */
const adoptLogLineRegex = /\[ClaudeJson\] adopt: re-attaching to \S+ in \S+ \(pid=\d+, tail=(\d+)\/(\d+)\)/;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let general: TopicDriver;
let topic: TopicDriver;
let followTopic: TopicDriver;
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

/** A Moscow wall clock the way Claude Code writes a reset: `2:10pm`. */
function formatMoscowClock(atMs: number): string {
  const moscow = new Date(atMs + moscowOffsetMs);
  const hour = moscow.getUTCHours();
  const hour12 = hour % hoursPerHalfDay === 0 ? hoursPerHalfDay : hour % hoursPerHalfDay;
  return `${hour12}:${moscow.getUTCMinutes().toString().padStart(minutesPadLength, '0')}${hour < hoursPerHalfDay ? 'am' : 'pm'}`;
}

/** A dated Moscow reset the way Claude Code writes one more than a day ahead: `Oct 25, 3:10pm` (the year when not this one). */
function formatMoscowDatedReset(atMs: number): string {
  const moscow = new Date(atMs + moscowOffsetMs);
  const month = moscow.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const year = moscow.getUTCFullYear() === new Date(Date.now() + moscowOffsetMs).getUTCFullYear() ? '' : `, ${moscow.getUTCFullYear()}`;
  return `${month} ${moscow.getUTCDate()}${year}, ${formatMoscowClock(atMs)}`;
}

/** The UTC clock the bot names a reset instant with in an instance whose zone is UTC (`HH:MM`, or with the date). */
function formatUtcNoticeClock(atMs: number, nowMs: number): string {
  const at = new Date(atMs).toISOString();
  const isToday = at.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
  return isToday ? at.slice(11, 16) : `${at.slice(0, 10)} ${at.slice(11, 16)}`;
}

/**
 * Every limit notice the bot SENT to the topic — read off the Bot API calls, not the topic's current messages: a
 * notice the resume removes again a moment later still reached the user as a notification.
 */
function listSentLimitNotices(): string[] {
  return fakeTelegram
    .listCalls('sendMessage')
    .filter((call) => call.payload.message_thread_id === topicThreadId)
    .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''))
    .filter((text) => text.startsWith(limitNoticeMark));
}

/**
 * Whether the bot has saved the topic's whole stdout log as handled. A finished turn moves the offset to the end of the
 * log at its end (an error-ended turn too: its text is flushed before the error), but `state.json` is written a moment
 * after the change.
 */
function checkIsStdoutLogHandled(): boolean {
  const key = makeTelegramKey(group.id, topicThreadId);
  const { stdoutFile } = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(getLayout().dataDir, key));
  const logSizeBytes = fs.existsSync(stdoutFile) ? fs.statSync(stdoutFile).size : 0;
  return (readPersistedState(getLayout()).agents?.[keyToString(key)]?.jsonStreamTail?.offsetBytes ?? 0) >= logSizeBytes;
}

/**
 * Restart the instance once the previous bot has saved its whole log as handled, and check the adopted bot starts its
 * tail at the end of that log: a finished turn is never replayed, so the recovery under test is the only thing that
 * revisits it — a replayed error would be handled twice. For a restart where the agent process is expected to survive;
 * not for one that is MEANT to replay a turn in flight.
 */
async function restartWithHandledLog(mutatePersisted: (persisted: PersistedState) => void): Promise<IsolatedCharness> {
  await getCharness().waitFor('the bot to save its whole stdout log as handled', replyTimeoutMs, checkIsStdoutLogHandled);
  const restarted = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), mutatePersisted);
  const adoptLine = adoptLogLineRegex.exec(restarted.output);
  // Required, not optional: a restart that does not adopt (or a log line that changed its words) would pass an optional check
  // without testing anything.
  assert.ok(adoptLine, 'the restarted bot adopted the agent process that outlived it');
  assert.equal(adoptLine[1], adoptLine[2], 'the adopted bot starts its tail at the end of the log: a finished turn is not replayed');
  return restarted;
}

describe('The boot recovery of a parked usage limit end to end: built charness, fake Bot API, fake claude', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-limitrec-', [topicFolder, followFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    followTopic = new TopicDriver(fakeTelegram, getCharness, followThreadId, replyTimeoutMs);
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
      ...getTelegramFlowTestTimingsEnv({ limitProbeDelayMs }),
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

  it('boots, sets the instance zone to UTC and binds the topic', async () => {
    charness = await startCharnessOnInstance(getLayout(), fakeTelegram);
    await general.sendAndAwaitReply('/timezone UTC', 'Timezone: UTC');
    await topic.sendAndAwaitReply(`/bind ${topicFolder}`, `Bound to \`${topicFolder}\``);
  });

  it('a session limit with a clock reset stops the agent and the live bot announces the wait', async () => {
    await topic.sendAndAwaitReply('/claude', 'ready in');
    const resetClock = formatUtcResetClock(Date.now() - resetAgoMs);
    fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel} [fake:usage-limit-once] [limit-resets:${resetClock}] please carry on`);
    const liveNotice = await topic.waitForMessage('the live wait notice', (message) => message.text.startsWith(limitNoticeMark));
    assert.match(liveNotice.text, /will auto-resume after reset/, 'the plain wait notice (no request answers it)');
    assert.equal(listSentLimitNotices().length, 1, 'the call log sees the notice the topic shows');
    assert.equal(getAgentTurns(getLayout(), requestLabel).length, 1, 'the agent stopped on its first turn');
    // The turn streamed its text before the limit hit: the text is on the topic, ABOVE the notice (stream order) — it used to
    // wait in the answer batch and come after the notice (or, across a restart, be replayed with the error).
    const streamedText = await topic.waitForMessage('the text the limited turn streamed', (message) => message.text.startsWith(streamedTextPrefix));
    assert.ok(streamedText.message_id < liveNotice.message_id, `the turn's text (${streamedText.message_id}) comes before the notice (${liveNotice.message_id})`);
  });

  it('after a restart with the window already reset, the parked topic resumes at once — no "usage limit reached" for a limit that is over', async () => {
    const limitNoticesBefore = listSentLimitNotices().length;
    const key = makeTelegramKey(group.id, topicThreadId);
    const { stdoutFile } = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(getLayout().dataDir, key));
    // The bot writes state.json a moment after it changed it: wait for the conversation to be on disk.
    await getCharness().waitFor('the topic\'s Claude conversation persisted', replyTimeoutMs, () => Boolean(readPersistedState(getLayout()).agents?.[keyToString(key)]?.claudeSessionId));
    const sessionId = readPersistedState(getLayout()).agents?.[keyToString(key)]?.claudeSessionId ?? '';
    assert.ok(sessionId, 'the topic ran a Claude conversation');
    const transcriptPath = getFakeClaudeTranscriptPath({ homeDir: getLayout().instanceHome, workDir: path.join(getLayout().workRoot, topicFolder), sessionId });
    charness = await restartWithHandledLog((persisted) => {
      // The wait the live bot armed is gone — the case the recovery exists for — and the error is an hour old, while
      // the stdout log was written to just now (after the reset): its mtime would read the reset as tomorrow's.
      delete persisted.apiRetries?.[keyToString(key)];
      backdateTranscriptApiError(transcriptPath, new Date(Date.now() - errorAgoMs));
      const laterFrameAt = new Date();
      fs.utimesSync(stdoutFile, laterFrameAt, laterFrameAt);
    });

    await getCharness().waitFor('the parked episode to be recovered', agentStartTimeoutMs, () => getCharness().output.includes(recoveryLogLine));
    await topic.waitForMessage('the resume notice', (message) => message.text.includes(resumedNoticeText));
    await getCharness().waitFor('the agent to take the "continue" nudge', agentStartTimeoutMs, () => getAllAgentTurns(getLayout()).length === 2);
    assert.deepEqual(listSentLimitNotices().slice(limitNoticesBefore), [], 'a window that is over is not announced as a usage limit');
  });

  it('a LIVE limit error is announced even when the reset it names is already past (only a recovered episode resumes silently)', async () => {
    const limitNoticesBefore = listSentLimitNotices().length;
    const turnsBefore = getAllAgentTurns(getLayout()).length;
    const pastResetIso = new Date(Date.now() - resetAgoMs).toISOString();
    const liveRequestId = fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel}-live [fake:usage-limit-once] [limit-resets:${pastResetIso}] again`);
    await getCharness().waitFor('the live limit notice', agentStartTimeoutMs, () => listSentLimitNotices().length > limitNoticesBefore);
    // The window is over, so the wait is zero: the work resumes at once, which ends the episode. The step is done only
    // then — the next one starts from a quiet topic, not beside a resume still on its way.
    await topic.waitForMessage('the resume notice', (message) => message.message_id > liveRequestId && message.text.includes(resumedNoticeText));
    await getCharness().waitFor('the agent to take the "continue" nudge', agentStartTimeoutMs, () => getAllAgentTurns(getLayout()).length === turnsBefore + 2);
    assert.equal(listSentLimitNotices().length - limitNoticesBefore, 1, 'one limit error, one notice');
  });

  it('a reset in a named zone is read in that zone: the notice names the instant in the instance zone', async () => {
    const limitNoticesBefore = listSentLimitNotices().length;
    // Two hours from now in Moscow (+03:00, no DST), on the whole minute, as Claude Code writes it.
    const resetAtMs = Math.floor((Date.now() + 2 * 60 * 60 * 1000) / msPerMinute) * msPerMinute;
    const moscowClock = `${formatMoscowClock(resetAtMs)} (Europe/Moscow)`;
    fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel}-zone [fake:usage-limit-once] [limit-resets:${moscowClock}] once more`);
    await getCharness().waitFor('the limit notice', agentStartTimeoutMs, () => listSentLimitNotices().length > limitNoticesBefore);
    const newNotices = listSentLimitNotices().slice(limitNoticesBefore);
    assert.equal(newNotices.length, 1, `one notice for the one limit error, got: ${newNotices.join(' | ')}`);
    assert.ok(newNotices[0].includes(`(~${formatUtcNoticeClock(resetAtMs, Date.now())})`), `the reset in UTC, got: ${newNotices[0]}`);
  });

  it('a weekly reset written with its date is waited for until that date', async () => {
    const limitNoticesBefore = listSentLimitNotices().length;
    const resetAtMs = Math.floor((Date.now() + weeklyResetAheadMs) / msPerMinute) * msPerMinute;
    const datedReset = `${formatMoscowDatedReset(resetAtMs)} (Europe/Moscow)`;
    fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel}-weekly [fake:usage-limit-once] [limit-resets:${datedReset}] the weekly window`);
    await getCharness().waitFor('the limit notice', agentStartTimeoutMs, () => listSentLimitNotices().length > limitNoticesBefore);
    const newNotices = listSentLimitNotices().slice(limitNoticesBefore);
    assert.equal(newNotices.length, 1, `one notice for the one limit error, got: ${newNotices.join(' | ')}`);
    assert.ok(newNotices[0].includes(`(~${formatUtcNoticeClock(resetAtMs, Date.now())})`), `the dated reset, got: ${newNotices[0]}`);
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    await getCharness().waitFor('the wait until that date persisted', replyTimeoutMs, () => (readPersistedState(getLayout()).apiRetries?.[key]?.fireAt ?? 0) >= resetAtMs);
  });

  it('a wait dismissed with «Skip once» is not armed again by the next restart', async () => {
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    const armedFireAt = readPersistedState(getLayout()).apiRetries?.[key]?.fireAt;
    assert.ok(armedFireAt, 'the weekly limit left a wait armed');
    const boardRequestId = fakeTelegram.pushOperatorMessage(topicThreadId, '/limits');
    const board = await topic.waitForMessage('the /limits board with «Skip once»', (message) => message.message_id > boardRequestId && topic.getKeyboardData(message).flat().includes(`acl_skip_${armedFireAt}`));
    await topic.tapAndAwaitAnswer(board, `acl_skip_${armedFireAt}`);
    await getCharness().waitFor('the wait to be dropped', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[key] === undefined);
    const limitNoticesBefore = listSentLimitNotices().length;
    const turnsBefore = getAllAgentTurns(getLayout()).length;

    charness = await restartWithHandledLog(() => {});

    // The boot recovery runs before the bot starts polling, which the restart already waited for.
    assert.equal(getCharness().output.includes(recoveryLogLine), false, 'the dismissed wait is not re-armed');
    assert.ok(getCharness().output.includes(`[limitRecovery] ${key}: skipped (alreadyHandled)`), 'the episode is known as handled');
    assert.equal(readPersistedState(getLayout()).apiRetries?.[key], undefined, 'nothing armed');
    assert.deepEqual(listSentLimitNotices().slice(limitNoticesBefore), [], 'no limit notice again');
    assert.equal(getAllAgentTurns(getLayout()).length, turnsBefore, 'the agent is not nudged');
  });

  it('a wait that gave up is not armed again by the next restart', async () => {
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    // Every turn hits a limit whose reset is already past: each resume fires at once and hits it again, until the give-up.
    const alwaysLimitPath = path.join(getLayout().fakeStateDir, fakeClaudeAlwaysUsageLimitFileName);
    fs.writeFileSync(alwaysLimitPath, new Date(Date.now() - resetAgoMs).toISOString());
    let turnsBefore = 0;
    try {
      const giveUpRequestId = fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel}-giveup every resume hits it`);
      // Six resumes, each with its paced notice, before the give-up.
      await getCharness().waitFor('the give-up', giveUpTimeoutMs, () => topic.listMessages().some((message) => message.message_id > giveUpRequestId && message.text.startsWith("⚠️ Couldn't resume")));
      // Counted while every turn still hits the limit: a retry armed after the give-up would fire at once, and its turn would show here.
      turnsBefore = getAllAgentTurns(getLayout()).length;
    } finally {
      fs.rmSync(alwaysLimitPath, { force: true });
    }
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).apiRetries?.[key], undefined, 'nothing armed after the give-up'));
    assert.equal(getAllAgentTurns(getLayout()).length, turnsBefore, 'and no retry ran since the give-up');

    charness = await restartWithHandledLog(() => {});

    assert.equal(getCharness().output.includes(recoveryLogLine), false, 'the given-up wait is not re-armed');
    assert.ok(getCharness().output.includes(`[limitRecovery] ${key}: skipped (alreadyHandled)`), 'the episode is known as handled');
    assert.equal(getAllAgentTurns(getLayout()).length, turnsBefore, 'the agent is not nudged');
  });

  it('the unconfirmed Anthropic wording with the account\'s session window read at 100 %: the wait is announced at once', async () => {
    const limitNoticesBefore = listSentLimitNotices().length;
    const sessionResetsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    charness = await restartWithHandledLog((persisted) => {
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        default: {
          ...persisted.claudeProfiles?.default,
          createdAt: persisted.claudeProfiles?.default?.createdAt ?? new Date().toISOString(),
          usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [
            { kind: 'session', percent: 100, resetsAt: sessionResetsAt, scopeModel: null },
            { kind: 'weekly_all', percent: 30, resetsAt: new Date(Date.now() + weeklyResetAheadMs).toISOString(), scopeModel: null },
          ] },
        },
      };
    });
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), "API Error: 429 This request would exceed your account's rate limit. Please try again later.");
    fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel}-confirmed one more step`);

    await getCharness().waitFor('the limit notice', agentStartTimeoutMs, () => listSentLimitNotices().length > limitNoticesBefore);
    assert.ok(getCharness().output.includes('the account is marked limited or reads a window at 100 %'), 'confirmed by the reading, not by a repeat');
    assert.ok(!getCharness().output.includes(probeArmedLogPhrase), 'no probe first');
  });

  it('the unconfirmed wording with a 100 % reading whose window has reset since: the probe, not the wait', async () => {
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    const limitNoticesBefore = listSentLimitNotices().length;
    const callsBefore = fakeTelegram.listCalls('sendMessage').length;
    charness = await restartWithHandledLog((persisted) => {
      // The wait the step before armed is gone, and so is the limit mark it set on the account; the reading still says
      // 100 %, but of a window that reset 10 minutes ago. The boot recovery hands the parked error — the same
      // unconfirmed wording — to the same decision.
      delete persisted.apiRetries?.[key];
      const { limitedUntil: _settledMark, ...defaultProfile } = persisted.claudeProfiles?.default ?? { createdAt: new Date().toISOString() };
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        default: {
          ...defaultProfile,
          // The refresher polls no profile known to be signed out — and this instance has no sign-in, so a poll would
          // mark the snapshot stale: kept as it is, only its reset decides.
          loggedIn: false,
          usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets: [
            { kind: 'session', percent: 100, resetsAt: new Date(Date.now() - 10 * msPerMinute).toISOString(), scopeModel: null },
            { kind: 'weekly_all', percent: 30, resetsAt: new Date(Date.now() + weeklyResetAheadMs).toISOString(), scopeModel: null },
          ] },
        },
      };
    });

    await getCharness().waitFor('the probe notice', agentStartTimeoutMs, () => fakeTelegram.listCalls('sendMessage').slice(callsBefore).some((call) => typeof call.payload.text === 'string' && call.payload.text.includes(probeNoticeText)));
    assert.ok(getCharness().output.includes(`${key}: an unconfirmed usage limit — probing`), 'decided by the probe rule');
    assert.deepEqual(listSentLimitNotices().slice(limitNoticesBefore), [], 'an out-of-date reading does not confirm the limit');
  });

  it('the unconfirmed wording with a 100 % window still ahead, but in a STALE snapshot: the probe, not the wait', async () => {
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    const limitNoticesBefore = listSentLimitNotices().length;
    charness = await restartWithHandledLog((persisted) => {
      delete persisted.apiRetries?.[key];
      // Neither the previous step's limit mark nor its "signed out" (which keeps the refresher away): this snapshot must be re-polled.
      const { limitedUntil: _settledMark, loggedIn: _signedOut, ...defaultProfile } = persisted.claudeProfiles?.default ?? { createdAt: new Date().toISOString() };
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        default: {
          ...defaultProfile,
          // Read two hours ago: due again, the refresher re-polls it at boot, finds no sign-in and marks it stale.
          usage: { fetchedAt: new Date(Date.now() - 2 * 60 * msPerMinute).toISOString(), source: 'api', buckets: [
            { kind: 'session', percent: 100, resetsAt: new Date(Date.now() + 2 * 60 * msPerMinute).toISOString(), scopeModel: null },
            { kind: 'weekly_all', percent: 30, resetsAt: new Date(Date.now() + weeklyResetAheadMs).toISOString(), scopeModel: null },
          ] },
        },
      };
    });
    // The parked error was handled by the previous step's recovery, and stays so though the log has grown since: the reply to the
    // `mcp_status` each boot sends the adopted session lands after it. Re-armed at this boot, it would be decided at once — on the
    // 100 % reading above, which the boot's usage poll may not have marked stale yet — as a confirmed limit, with no probe.
    assert.ok(getCharness().output.includes(`[limitRecovery] ${key}: skipped (alreadyHandled)`), 'the episode the previous boot armed is known as handled');
    assert.equal(getCharness().output.includes(recoveryLogLine), false, 'and is not armed again');
    await getCharness().waitFor('the snapshot marked stale', agentStartTimeoutMs, () => readPersistedState(getLayout()).claudeProfiles?.default?.usage?.isStale === true);
    // A NEW turn hits the wording.
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), "API Error: 429 This request would exceed your account's rate limit. Please try again later.");
    const callsBefore = fakeTelegram.listCalls('sendMessage').length;
    fakeTelegram.pushOperatorMessage(topicThreadId, `${requestLabel}-stalesnapshot one more step`);

    await getCharness().waitFor('the probe notice', agentStartTimeoutMs, () => fakeTelegram.listCalls('sendMessage').slice(callsBefore).some((call) => typeof call.payload.text === 'string' && call.payload.text.includes(probeNoticeText)));
    assert.deepEqual(listSentLimitNotices().slice(limitNoticesBefore), [], 'a stale reading does not confirm the limit');
  });

  it('a restart while the probe is armed: its resume hits the same error, and that confirms the limit — no second probe', async () => {
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    await getCharness().waitFor('the probe of the step before persisted', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[key] !== undefined);
    assert.equal(readPersistedState(getLayout()).apiRetries?.[key]?.isLimitProbe, true, 'precondition: the probe is armed, and saved as one');
    const limitNoticesBefore = listSentLimitNotices().length;
    const callsBefore = fakeTelegram.listCalls('sendMessage').length;
    // The probe's "continue" turn hits the wording again.
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), "API Error: 429 This request would exceed your account's rate limit. Please try again later.");
    charness = await restartWithHandledLog(() => {});

    await getCharness().waitFor('the limit notice after the restored probe\'s resume', probeResumeTimeoutMs, () => listSentLimitNotices().length > limitNoticesBefore);
    assert.ok(getCharness().output.includes('it came again after the probe'), 'confirmed by the repeat');
    assert.ok(!getCharness().output.includes(probeArmedLogPhrase), 'no second probe');
    assert.equal(fakeTelegram.listCalls('sendMessage').slice(callsBefore).some((call) => typeof call.payload.text === 'string' && call.payload.text.includes(probeNoticeText)), false, 'and no probe notice');
  });

  it('a restart AFTER the probe fired, while its resume turn works: the error it ends on confirms the limit — no second probe', async () => {
    const key = keyToString(makeTelegramKey(group.id, topicThreadId));
    const unconfirmedError = "API Error: 429 This request would exceed your account's rate limit. Please try again later.";
    const callsBefore = fakeTelegram.listCalls('sendMessage').length;
    // The probe's "continue" turn takes the wording again, and only after the restart below.
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), unconfirmedError);
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorDelayFileName), resumeTurnErrorDelayMs.toString());
    charness = await restartWithHandledLog((persisted) => {
      // The wait the step before confirmed is gone, and so is the account's limit mark: the boot recovery hands its
      // parked error — the unconfirmed wording — to the probe again. The reading says 100 % with its window ahead and is not
      // marked stale yet, but it was taken two hours BEFORE that error: it proves nothing about it, whether or not the boot's
      // usage poll has re-read the account by the time the recovery decides.
      delete persisted.apiRetries?.[key];
      const { limitedUntil: _confirmedMark, ...defaultProfile } = persisted.claudeProfiles?.default ?? { createdAt: new Date().toISOString() };
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        default: {
          ...defaultProfile,
          usage: { fetchedAt: new Date(Date.now() - 2 * 60 * msPerMinute).toISOString(), source: 'api', buckets: [
            { kind: 'session', percent: 100, resetsAt: new Date(Date.now() + 2 * 60 * msPerMinute).toISOString(), scopeModel: null },
            { kind: 'weekly_all', percent: 30, resetsAt: new Date(Date.now() + weeklyResetAheadMs).toISOString(), scopeModel: null },
          ] },
        },
      };
    });
    const listProbeNotices = (fromCall: number): string[] => fakeTelegram.listCalls('sendMessage').slice(fromCall)
      .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''))
      .filter((text) => text.includes(probeNoticeText));
    await getCharness().waitFor('the probe notice', agentStartTimeoutMs, () => listProbeNotices(callsBefore).length > 0);
    const turnsBefore = getAllAgentTurns(getLayout()).length;
    await getCharness().waitFor('the probe to fire and its resume turn to start', probeResumeTimeoutMs, () => getAllAgentTurns(getLayout()).length > turnsBefore);
    await getCharness().waitFor('the fired probe\'s record to leave the state file', replyTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[key] === undefined);

    const limitNoticesBefore = listSentLimitNotices().length;
    const callsBeforeRestart = fakeTelegram.listCalls('sendMessage').length;
    // Not `restartWithHandledLog`: the resume turn is in flight, and the adopted bot replaying it is what this step is about.
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), () => {});
    await getCharness().waitFor('the resume turn\'s error to be decided', probeResumeTimeoutMs, () => listSentLimitNotices().length > limitNoticesBefore || getCharness().output.includes(probeArmedLogPhrase));
    fs.rmSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorDelayFileName), { force: true });
    assert.ok(!getCharness().output.includes(probeArmedLogPhrase), 'no second probe');
    assert.deepEqual(listProbeNotices(callsBeforeRestart), [], 'and no probe notice');
    assert.ok(getCharness().output.includes('it came again after the probe'), 'confirmed by the repeat');
  });

  it('«↩ Use the account for all topics» tapped while the topic waits for a limit leaves it following General', async () => {
    const key = keyToString(makeTelegramKey(group.id, followThreadId));
    writeIntoRunningInstance(getLayout(), () => {
      for (const name of [secondAccount, thirdAccount]) {
        createClaudeProfileLayout({ dataDir: getLayout().dataDir, name, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') });
      }
    });
    fs.rmSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), { force: true });
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      // Three signed-in accounts and nothing left of the limits above; with the automatic switch OFF a limit is waited for.
      delete persisted.apiRetries;
      const createdAt = new Date().toISOString();
      persisted.claudeProfiles = {
        default: { createdAt, loggedIn: true },
        [secondAccount]: { createdAt, loggedIn: true },
        [thirdAccount]: { createdAt, loggedIn: true },
      };
      persisted.claudeAutoSwitchOnLimitEnabled = false;
      persisted.fallbackChain = [];
    });
    await followTopic.sendAndAwaitReply(`/bind ${followFolder}`, `Bound to \`${followFolder}\``);
    await followTopic.sendAndAwaitReply('/claude', 'ready in');
    await followTopic.sendAndAwaitReply(`/accounts use ${secondAccount}`, 'Claude account for this topic');
    fakeTelegram.pushOperatorMessage(followThreadId, `FOL-1 [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(limitDaysAhead)}] please carry on`);
    await getCharness().waitFor('the limit wait to be armed', agentStartTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[key] !== undefined);
    assert.equal(getLaunchOfTurn(getLayout(), 'FOL-1', 0).claudeConfigDir, getAccountConfigDir(getLayout(), secondAccount), 'the limit is the hand-picked account\'s');

    const screen = await followTopic.openAccounts((message) => followTopic.getKeyboardData(message).flat().includes(accountFollowDefaultCallback));
    const turnsBefore = getAllAgentTurns(getLayout()).length;
    await followTopic.tapAndAwaitAnswer(screen, accountFollowDefaultCallback);
    await getCharness().waitFor('the work to continue on General\'s account', agentStartTimeoutMs, () => getAllAgentTurns(getLayout()).length > turnsBefore);
    await assertOnceSaved(() => {
      assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[key], undefined, 'no account of its own is left on the topic');
    });

    await general.sendAndAwaitReply(`/accounts use ${thirdAccount}`, 'Claude account for all topics');
    fakeTelegram.pushOperatorMessage(followThreadId, 'FOL-2 please carry on');
    await getCharness().waitFor('the next message to be taken', agentStartTimeoutMs, () => getAgentTurns(getLayout(), 'FOL-2').length === 1);
    assert.equal(getLaunchOfTurn(getLayout(), 'FOL-2', 0).claudeConfigDir, getAccountConfigDir(getLayout(), thirdAccount), 'the topic follows General again');
  });

  it('General\'s account for all topics takes along the topics that wait for a limit and follow it; one whose account was chosen by hand keeps waiting', async () => {
    const getKey = (threadId: number): string => keyToString(makeTelegramKey(group.id, threadId));
    const drivers = Object.values(waitingThreadIds).map((threadId) => ({ threadId, driver: new TopicDriver(fakeTelegram, getCharness, threadId, replyTimeoutMs) }));
    const getDriver = (threadId: number): TopicDriver => drivers.find((entry) => entry.threadId === threadId)!.driver;
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      delete persisted.apiRetries;
      delete persisted.claudeProfileDefault;
      const createdAt = new Date().toISOString();
      persisted.claudeProfiles = {
        default: { createdAt, loggedIn: true },
        [secondAccount]: { createdAt, loggedIn: true },
        [thirdAccount]: { createdAt, loggedIn: true },
      };
    });
    for (const { driver } of drivers) {
      await driver.sendAndAwaitReply(`/bind ${followFolder}`, `Bound to \`${followFolder}\``);
      await driver.sendAndAwaitReply('/claude', 'ready in');
    }
    await getDriver(waitingThreadIds.ownModel).sendAndAwaitReply('/model sonnet', 'Model set to');
    await getDriver(waitingThreadIds.byHand).sendAndAwaitReply(`/accounts use ${secondAccount}`, 'Claude account for this topic');
    const armWait = async (threadId: number, label: string): Promise<void> => {
      fakeTelegram.pushOperatorMessage(threadId, `${label} [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(limitDaysAhead)}] please carry on`);
      await getCharness().waitFor(`the limit wait of ${label}`, agentStartTimeoutMs, () => readPersistedState(getLayout()).apiRetries?.[getKey(threadId)] !== undefined);
    };
    await armWait(waitingThreadIds.follows, 'WAIT-1');
    await armWait(waitingThreadIds.ownModel, 'WAIT-2');
    await armWait(waitingThreadIds.aimedElsewhere, 'WAIT-3');
    await armWait(waitingThreadIds.byHand, 'WAIT-4');
    // A topic that switches by itself from now on still waits where a person put it.
    await getDriver(waitingThreadIds.byHand).sendAndAwaitReply('/limits_autoswitch switch on', 'for this topic');
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      const wait = persisted.apiRetries?.[getKey(waitingThreadIds.aimedElsewhere)];
      assert.ok(wait, 'the wait to aim elsewhere is saved');
      wait.resumeOn = { backend: 'claude', profile: secondAccount, model: null };
    });
    const following = [waitingThreadIds.follows, waitingThreadIds.ownModel, waitingThreadIds.aimedElsewhere];
    const sessionIds = new Map(following.map((threadId) => [threadId, readPersistedState(getLayout()).agents?.[getKey(threadId)]?.claudeSessionId]));
    const byHandWait = readPersistedState(getLayout()).apiRetries?.[getKey(waitingThreadIds.byHand)];
    const listLaunchesOn = (account: string, threadId: number): string[][] => getSessionLaunches(getLayout())
      .filter((launch) => launch.claudeConfigDir === getAccountConfigDir(getLayout(), account) && launch.argv.includes(sessionIds.get(threadId) ?? ''))
      .filter((launch) => getAllAgentTurns(getLayout()).some((turn) => turn.pid === launch.pid))
      .map((launch) => launch.argv);

    await general.sendAndAwaitReply(`/accounts use ${thirdAccount}`, 'Claude account for all topics');

    for (const threadId of following) {
      await getCharness().waitFor(`topic ${threadId} to go on with its conversation on General's account`, agentStartTimeoutMs, () => listLaunchesOn(thirdAccount, threadId).length > 0);
    }
    const [ownModelArgv] = listLaunchesOn(thirdAccount, waitingThreadIds.ownModel);
    assert.equal(ownModelArgv[ownModelArgv.indexOf('--model') + 1], 'sonnet', 'on its own model');
    await assertOnceSaved(() => {
      const persisted = readPersistedState(getLayout());
      for (const threadId of following) {
        assert.equal(persisted.apiRetries?.[getKey(threadId)], undefined, `topic ${threadId} waits no more`);
        assert.equal(persisted.topicChoices?.[getKey(threadId)]?.claudeAccount, undefined, 'and nobody chose an account there');
      }
    });
    assert.equal(readPersistedState(getLayout()).apiRetries?.[getKey(waitingThreadIds.byHand)]?.fireAt, byHandWait?.fireAt, 'the topic with its own account still waits');
    assert.equal(readPersistedState(getLayout()).topicChoices?.[getKey(waitingThreadIds.byHand)]?.claudeAccount, secondAccount);
  });
});
