/**
 * @description The wake queue at PROCESS level (plan `2026-12-14-account-load-and-context-caps` B): the BUILT charness serving Jira only
 * (`CONNECTORS=jira`) on the per-turn lifecycle (every conversation sleeps between its turns), the fake Jira and the fake `claude`
 * (`jiraE2e/jiraFlowKit.ts`), two Claude accounts on a `/limits` list of both. One flow, in order:
 *
 *   the boot adopts a second account an operator signed in by hand (idle compaction off, so nothing but the steps wakes a conversation);
 *   four issues are handed over and answered, and a fifth answers `progress` with a job armed, its request left open — five conversations
 *   sleep
 *   → the herd after a reset: the bot is stopped, the five conversations are made cold (their last turn two hours ago), the four answered
 *     ones each given a usage-limit wait that is due — what a reset leaves behind — and the fifth's job dropped, so the boot's restart wake
 *     of its open request is a WAKE-UP ENGINE wake; at the boot every wake joins the queue, which admits nothing until they all have, then
 *     lets go ONE per account at a time, the two accounts in parallel, the next on each account only after the spacing; the wakes it put
 *     on the second account are recorded there as the bot's own move (`spread`) and RESUMED there (the same conversation, under that
 *     account's directory); the woken request is answered
 *   → two issues on two accounts: one runs a long turn on the second account while the other hits its usage limit on `default`: only the
 *     limited one moves (onto the second account, recorded as a `limit` move, resumed there); the other's turn goes on in the same process
 *   → a person while a LIMIT wait's kick is queued (automatic switching off, so both kicks wait for their own account): the second kick
 *     waits for the spacing, its requester hands the issue over meanwhile — the hand-over is held into the armed wait (it does not wake the
 *     conversation outside the queue), the kick is not cancelled, and its resume carries the hand-over's prompt
 *   → an account wait's release after a restart, and a person who writes while it waits: two conversations wait for an account (the
 *     older wait first); the older goes first, the other waits for the spacing — and its requester hands the issue over meanwhile: the
 *     hand-over goes at once (a person never waits), the queued release is gone, and no «continue» follows it; the older one got its
 *     «continue»
 *   → a refusal the CLI gave WRONGLY on the instance's only account: the conversation it left waiting for an account stays queued (no
 *     account can take it); a person's hand-over runs on the refused account (nowhere else to go) and works — its process started after
 *     the refusal and answered, with no new sign-in — so the refusal ends and the queued wake is admitted and got its «continue»
 *   → nothing reached a Telegram path.
 *
 * Not here: the 30-minute re-check clearing a limit mark. It needs usage figures read AFTER the mark, and an isolated instance has no
 * sign-in to read them with: every usage poll marks each account's figures stale ahead of the re-check (`claudeUsageRefresher.ts`), and
 * the endpoint has no test seam — so the clear and the waits it fires are unit-tested (`limitRecheck.test.ts`) and their wiring is pinned
 * in `coldWakeCallers.test.ts`.
 *
 * What the unit tests cover instead: the pass (order by priority then age, spacing, candidates, pins, auto-switch OFF —
 * `wakeAdmission.test.ts`), the service (open, join, cancel, waiting line, a failing reading — `wakeQueue.test.ts`), the kick, the post,
 * the wake-up engine, the lost-work note (`apiRetryKick.test.ts`, `postToSession.test.ts`, `wakeUpEngine.test.ts`,
 * `lostWorkResume.test.ts`) and that every bot wake passes the gate (`coldWakeCallers.test.ts`).
 *
 * Nothing leaves the machine: Jira and the bot MCP are on loopback, the agent is the fake. Everything the test starts is stopped in
 * `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { fakeClaudeLoginFileName, fakeClaudeLogFileNames, getLaunchSessionId, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { assertOnceSaved, getAccountConfigDir, getSessionLaunches, getStatePath, readPersistedState, waitForBootAuthProbe, type FakeLaunch, type PersistedState } from './e2e/fallbackFlowKit';
import {
  answerTimeoutMs,
  bootJiraOnly,
  createIssue,
  fakeJira,
  getCharness,
  getCommentTexts,
  getLayout,
  getTurns,
  handIssueToAi,
  handOverAndAwaitAnswer,
  itHoldsIsolationBeforeBoot,
  itReachedNoTelegramPath,
  perTurnStopTimeoutMs,
  readFakeLog,
  registerJiraFlowHooks,
  requester,
  startCharness,
  waitFor,
} from './jiraE2e/jiraFlowKit';

/** The account an operator signed in by hand beside `~/.claude` (`default`). */
const secondAccount = 'second';
const herdIssueKeys = ['PROJ-71', 'PROJ-72', 'PROJ-73', 'PROJ-74'];
/** The issue whose request stays open (`progress` with a job armed): at the herd's boot its restart wake is the wake-up engine's. */
const openRequestIssueKey = 'PROJ-75';
/** The issue that hits its usage limit on `default` while {@link longTurnIssueKey} works on the second account. */
const limitedIssueKey = 'PROJ-76';
const longTurnIssueKey = 'PROJ-77';
/** The gap between two cold wakes on one account, shortened (production: two minutes). */
const spacingMs = 10_000;
/** How long the queue admits nothing after the boot: past the 5 s catch-up of a due limit wait, so every kick has joined. */
const bootSettleMs = 7_000;
/** What the timing of a test box may add to a measured gap (the poll of the output, a slow log write). */
const gapToleranceMs = 1_500;
/** The bot's «continue» (`apiRetry.continueNudge`): what a limit wait's resume and an account wait's release write. */
const continueNudge = 'Continue from where you left off.';
const twoHoursMs = 2 * 60 * 60 * 1000;

/** One `[account-load] admitted …` line, with when the test saw it. */
interface ObservedAdmission {
  conversationKey: string;
  account: string;
  seenAt: number;
}

const admissionLinePattern = /\[account-load\] admitted after \d+ s: (\S+) on (\S+?):/g;

/** Watch the instance's output for admission lines from now on, with the moment each was seen (every 100 ms). */
function watchAdmissions(): { list: () => ObservedAdmission[]; stop: () => void } {
  const observed: ObservedAdmission[] = [];
  let scannedLength = getCharness().output.length;
  const scan = (): void => {
    const output = getCharness().output;
    const fresh = output.slice(scannedLength);
    scannedLength = output.length;
    for (const match of fresh.matchAll(admissionLinePattern)) observed.push({ conversationKey: match[1], account: match[2], seenAt: Date.now() });
  };
  const timer = setInterval(scan, 100);
  return { list: () => { scan(); return [...observed]; }, stop: () => clearInterval(timer) };
}

/** Stop the instance, edit its `state.json` the way a persisted one would hold it, start it again. */
async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  await getCharness().stop();
  const persisted = readPersistedState(getLayout());
  edit(persisted);
  fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
  await startCharness();
}

/** The conversation's state key and session id. */
function getConversation(issueKey: string): { k: string; sessionId: string } {
  const k = keyToString(makeJiraKey(issueKey));
  const sessionId = readPersistedState(getLayout()).agents?.[k]?.claudeSessionId ?? '';
  assert.ok(sessionId, `${issueKey} has a conversation`);
  return { k, sessionId };
}

/** Every message the fake read in the conversation `sessionId` since `afterMs`. */
function getPromptsOfSession(sessionId: string, afterMs: number): FakeClaudePrompt[] {
  const launches = getSessionLaunches(getLayout()).filter((launch) => getLaunchSessionId(launch.argv) === sessionId);
  const pids = new Set(launches.map((launch) => launch.pid));
  return readFakeLog<FakeClaudePrompt>(fakeClaudeLogFileNames.prompts).filter((prompt) => pids.has(prompt.pid) && prompt.readAt >= afterMs);
}

/** Whether the issue's conversation is recorded with its session id and its last process was stopped (the per-turn stop logged it). */
function checkIsAsleep(issueKey: string): boolean {
  const k = keyToString(makeJiraKey(issueKey));
  if (!fs.existsSync(getStatePath(getLayout())) || !readPersistedState(getLayout()).agents?.[k]?.claudeSessionId) return false;
  const output = getCharness().output;
  return output.lastIndexOf(`[ClaudeJson] session ${k} suspended`) > output.lastIndexOf(`[ClaudeJson] spawn ${k} `);
}

/** Every launch of the conversation `sessionId` (a start or a resume). */
function getLaunchesOfSession(sessionId: string): FakeLaunch[] {
  return getSessionLaunches(getLayout()).filter((launch) => getLaunchSessionId(launch.argv) === sessionId);
}

/** The scheduled jobs of the issue's conversation in the state file. */
function listSchedulesOf(issueKey: string): string[] {
  if (!fs.existsSync(getStatePath(getLayout()))) return [];
  const k = keyToString(makeJiraKey(issueKey));
  return Object.entries(readPersistedState(getLayout()).schedules ?? {}).filter(([, job]) => job.threadKey === k).map(([id]) => id);
}

/** An account's limit mark is over: what its reset leaves. */
function clearLimitMark(persisted: PersistedState, account: string): void {
  const record = persisted.claudeProfiles?.[account];
  if (!record) return;
  delete record.limitedUntil;
  delete record.limitedAt;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Make the conversation cold: its last turn and compaction two hours ago (the prompt cache is gone). */
function makeCold(persisted: PersistedState, k: string): void {
  const tracking = persisted.compactIdleTracking?.[k];
  assert.ok(tracking, `${k} has compact tracking`);
  const longAgo = Date.now() - twoHoursMs;
  persisted.compactIdleTracking = { ...persisted.compactIdleTracking, [k]: { ...tracking, lastTurnEndAt: longAgo, lastCompactionAt: 0, lastActivityAt: longAgo } };
}

describe('The wake queue end to end: built charness serving Jira only, per-turn conversations, two accounts', () => {
  registerJiraFlowHooks({
    layoutPrefix: 'charness-j-wakeq-',
    config: {
      adapter: 'claude-per-turn',
      // The boot's restart wakes come a second after it (production: 30 s apart), well inside the queue's settle.
      extraTimings: { wakeSpacingMs: spacingMs, wakeQueueTickMs: 500, wakeQueueBootSettleMs: bootSettleMs, requestRestartWakeStaggerMs: 1_000 },
    },
  });

  itHoldsIsolationBeforeBoot();

  it('the boot adopts the second account; four issues are answered, a fifth left with an open request, and their conversations sleep', async () => {
    const signedInDir = createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: secondAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') });
    fs.writeFileSync(path.join(signedInDir, fakeClaudeLoginFileName), JSON.stringify({ method: 'claudeai' }));
    await bootJiraOnly();
    await waitForBootAuthProbe({
      description: 'the second account adopted and probed',
      timeoutMs: answerTimeoutMs,
      configDir: getAccountConfigDir(getLayout(), secondAccount),
      getCharness,
      checkIsRecorded: () => fs.existsSync(getStatePath(getLayout())) && readPersistedState(getLayout()).claudeProfiles?.[secondAccount]?.loggedIn === true,
      restart: async () => {
        await getCharness().stop();
        await startCharness();
      },
    });
    await restartWithState((persisted) => {
      // No idle compaction: its wake of a sleeping per-turn conversation (warm, outside the queue) would race the steps below.
      persisted.compactOnIdleEnabled = false;
      // Both accounts on the list: a limit move needs no usage figures to find the second account (none can be read here).
      persisted.fallbackChain = [{ backend: 'claude', profile: 'default', model: null }, { backend: 'claude', profile: secondAccount, model: null }];
    });
    for (const issueKey of herdIssueKeys) {
      createIssue(issueKey, 'answer');
      await handOverAndAwaitAnswer(issueKey);
    }
    createIssue(openRequestIssueKey, 'progress-armed');
    handIssueToAi(openRequestIssueKey, requester);
    await waitFor(`${openRequestIssueKey}: its job armed and its progress answered`, answerTimeoutMs, () => listSchedulesOf(openRequestIssueKey).length >= 1
      && getCommentTexts(fakeJira.getIssue(openRequestIssueKey)).length >= 1);
    // Asleep for good before the next step stops the bot: a per-turn process still running then would be adopted LIVE at the boot.
    await waitFor('every conversation asleep and recorded', perTurnStopTimeoutMs + answerTimeoutMs, () => [...herdIssueKeys, openRequestIssueKey].every((issueKey) => checkIsAsleep(issueKey)));
  });

  it('after a reset the herd — limit waits and a wake-up engine wake — is let go one per account at a time, the accounts in parallel; a wake put on the second account resumes there', async () => {
    const restartAt = Date.now();
    const watcher = watchAdmissions();
    const herdKeys = [...herdIssueKeys, openRequestIssueKey].map((issueKey) => keyToString(makeJiraKey(issueKey)));
    try {
      await restartWithState((persisted) => {
        for (const k of herdKeys) makeCold(persisted, k);
        for (const issueKey of herdIssueKeys) {
          // A limit wait that fell due: what a five-hour reset leaves behind.
          persisted.apiRetries = { ...persisted.apiRetries, [keyToString(makeJiraKey(issueKey))]: { kind: 'usageLimit', attempt: 1, fireAt: Date.now() - 1_000 } };
        }
        // The open request's job gone: nothing holds it, so the boot wakes it — through the wake-up engine's restart wake.
        const openKey = keyToString(makeJiraKey(openRequestIssueKey));
        persisted.schedules = Object.fromEntries(Object.entries(persisted.schedules ?? {}).filter(([, job]) => job.threadKey !== openKey));
      });
      await waitFor('every wake admitted', 5 * spacingMs + answerTimeoutMs, () => watcher.list().length >= herdKeys.length);
    } finally {
      watcher.stop();
    }
    const admissions = watcher.list();
    assert.deepEqual(admissions.map((admission) => admission.conversationKey).sort(), [...herdKeys].sort(), 'each conversation admitted once');
    const byAccount = new Map<string, ObservedAdmission[]>();
    for (const admission of admissions) byAccount.set(admission.account, [...(byAccount.get(admission.account) ?? []), admission]);
    assert.deepEqual([...byAccount.keys()].sort(), ['default', secondAccount], `both accounts took wakes: ${JSON.stringify(admissions)}`);
    for (const [account, onAccount] of byAccount) {
      for (let index = 1; index < onAccount.length; index += 1) {
        const gapMs = onAccount[index].seenAt - onAccount[index - 1].seenAt;
        assert.ok(gapMs >= spacingMs - gapToleranceMs, `${account}: each wake only after the spacing (${gapMs} ms)`);
      }
    }
    const firsts = [...byAccount.values()].map((onAccount) => onAccount[0].seenAt);
    assert.ok(Math.abs(firsts[0] - firsts[1]) < gapToleranceMs, 'the two accounts admitted their first wake together');
    assert.ok(Math.min(...firsts) - restartAt >= bootSettleMs - gapToleranceMs, 'nothing before the boot\'s waits all joined');
    // Its admission came last (it joined after the kicks): the engine's forward follows the resume it brought.
    const restartWokenLine = new RegExp(`\\[requests\\] ${escapeRegExp(keyToString(makeJiraKey(openRequestIssueKey)))}: woken after a restart`);
    await waitFor(`${openRequestIssueKey}: woken by the wake-up engine's restart wake, after its slot`, answerTimeoutMs, () => restartWokenLine.test(getCharness().output));

    const secondDir = getAccountConfigDir(getLayout(), secondAccount);
    for (const admission of byAccount.get(secondAccount) ?? []) {
      const issueKey = admission.conversationKey.split(':').at(-1) ?? '';
      const { sessionId } = getConversation(issueKey);
      await waitFor(`${issueKey}: resumed under the second account`, answerTimeoutMs, () => getSessionLaunches(getLayout())
        .some((launch) => launch.claudeConfigDir === secondDir && getLaunchSessionId(launch.argv) === sessionId && launch.argv.includes('--resume')));
      await waitFor(`${issueKey}: the move recorded as the bot's`, answerTimeoutMs, () => {
        const persisted = readPersistedState(getLayout());
        return persisted.claudeProfileOverrides?.[admission.conversationKey] === secondAccount
          && persisted.claudeProfileOverrideSources?.[admission.conversationKey] === 'spread';
      });
    }
    for (const issueKey of herdIssueKeys) {
      const { sessionId } = getConversation(issueKey);
      await waitFor(`${issueKey}: its «continue» read`, answerTimeoutMs, () => getPromptsOfSession(sessionId, restartAt).some((prompt) => prompt.text.includes(continueNudge)));
    }
    await waitFor(`${openRequestIssueKey}: the woken request answered and handed back`, answerTimeoutMs, () => fakeJira.getIssue(openRequestIssueKey).assignee?.accountId === requester.accountId);
    await waitFor('every conversation asleep again', perTurnStopTimeoutMs + answerTimeoutMs, () => [...herdIssueKeys, openRequestIssueKey].every((issueKey) => checkIsAsleep(issueKey)));
  });

  it('two issues on two accounts: a limit on `default` moves only the issue there; the other\'s turn on the second account goes on in its process', async () => {
    await restartWithState((persisted) => {
      // The long turn runs on the second account (a pick of the bot's own, as a move leaves it).
      persisted.claudeProfileOverrides = { ...persisted.claudeProfileOverrides, [keyToString(makeJiraKey(longTurnIssueKey))]: secondAccount };
      persisted.claudeProfileOverrideSources = { ...persisted.claudeProfileOverrideSources, [keyToString(makeJiraKey(longTurnIssueKey))]: 'spread' };
    });
    const secondDir = getAccountConfigDir(getLayout(), secondAccount);
    createIssue(longTurnIssueKey, 'slow-once');
    handIssueToAi(longTurnIssueKey, requester);
    await waitFor(`${longTurnIssueKey}: its long turn runs`, answerTimeoutMs, () => getTurns(longTurnIssueKey).length >= 1);
    const longTurnPid = getTurns(longTurnIssueKey)[0].pid;
    const longTurnLaunch = getSessionLaunches(getLayout()).filter((launch) => launch.pid === longTurnPid).at(-1);
    assert.equal(longTurnLaunch?.claudeConfigDir, secondDir, 'on the second account');
    const longTurnSessionId = getLaunchSessionId(longTurnLaunch?.argv ?? []) ?? '';
    createIssue(limitedIssueKey, 'usage-limit-once', ` [limit-resets:${new Date(Date.now() + twoHoursMs).toISOString()}]`);
    handIssueToAi(limitedIssueKey, requester);
    const limitedKey = keyToString(makeJiraKey(limitedIssueKey));
    await waitFor(`${limitedIssueKey}: moved to the second account and answered`, answerTimeoutMs * 2, () => fakeJira.getIssue(limitedIssueKey).assignee?.accountId === requester.accountId);
    // The hand-back can come before the state file is written: a save waits for a pause in the changes (`DEFAULT_SAVE_DEBOUNCE_MS`).
    await waitFor(`${limitedIssueKey}: its conversation and its move saved`, answerTimeoutMs, () => {
      const saved = readPersistedState(getLayout());
      return saved.agents?.[limitedKey]?.claudeSessionId !== undefined && saved.claudeProfileOverrideSources?.[limitedKey] !== undefined;
    });
    const limited = getConversation(limitedIssueKey);
    assert.ok(getSessionLaunches(getLayout()).some((launch) => launch.claudeConfigDir === secondDir && getLaunchSessionId(launch.argv) === limited.sessionId && launch.argv.includes('--resume')), 'the same conversation resumed under the second account');
    const persisted = readPersistedState(getLayout());
    assert.equal(persisted.claudeProfileOverrides?.[limitedKey], secondAccount);
    assert.equal(persisted.claudeProfileOverrideSources?.[limitedKey], 'limit', 'recorded as the bot\'s limit move: no pin');
    await waitFor(`${longTurnIssueKey}: answered`, answerTimeoutMs * 2, () => fakeJira.getIssue(longTurnIssueKey).assignee?.accountId === requester.accountId);
    const longTurnLaunches = getLaunchesOfSession(longTurnSessionId);
    assert.equal(longTurnLaunches.length, 1, `its process was never replaced: ${JSON.stringify(longTurnLaunches.map((launch) => launch.pid))}`);
    assert.deepEqual([...new Set(getTurns(longTurnIssueKey).map((turn) => turn.pid))], [longTurnPid], 'every turn of it — the answer included — in the process that ran the long turn');
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrideSources?.[keyToString(makeJiraKey(longTurnIssueKey))], 'spread', 'its pick untouched');
    await waitFor('both asleep', perTurnStopTimeoutMs + answerTimeoutMs, () => [limitedIssueKey, longTurnIssueKey].every((issueKey) => checkIsAsleep(issueKey)));
  });

  it('a person while a LIMIT wait\'s kick is queued: the hand-over is held into the armed wait, the kick is not cancelled, and its resume carries the hand-over\'s prompt', async () => {
    const [firstIssueKey, personIssueKey] = ['PROJ-73', 'PROJ-74'];
    const first = getConversation(firstIssueKey);
    const person = getConversation(personIssueKey);
    const restartAt = Date.now();
    const launchesBefore = getLaunchesOfSession(person.sessionId).length;
    const watcher = watchAdmissions();
    try {
      await restartWithState((persisted) => {
        for (const { k } of [first, person]) {
          makeCold(persisted, k);
          delete persisted.claudeProfileOverrides?.[k];
          delete persisted.claudeProfileOverrideSources?.[k];
        }
        // The last step's limit on `default` is over; switching is off, so both kicks wait for their own account.
        clearLimitMark(persisted, 'default');
        persisted.claudeAutoSwitchOnLimitEnabled = false;
        persisted.apiRetries = {
          [first.k]: { kind: 'usageLimit', attempt: 1, fireAt: Date.now() - 2_000 },
          [person.k]: { kind: 'usageLimit', attempt: 1, fireAt: Date.now() - 1_000 },
        };
      });
      await waitFor('the first kick admitted', bootSettleMs + answerTimeoutMs, () => watcher.list().length >= 1);
      assert.equal(watcher.list()[0].conversationKey, first.k, 'the older wait first');
      // Its requester hands it over while its kick waits for the spacing: held into the armed wait.
      handIssueToAi(personIssueKey, requester);
      await waitFor(`${personIssueKey}: the hand-over held into its armed limit wait`, answerTimeoutMs, () => getCharness().output.includes(`[apiRetry] ${person.k}: request held until the usage-limit wait resumes`));
      assert.equal(watcher.list().length, 1, 'its kick still waits for its slot');
      assert.equal(getLaunchesOfSession(person.sessionId).length, launchesBefore, 'the hand-over did not wake the conversation outside the queue');
      await waitFor('the second kick admitted after the spacing', spacingMs + answerTimeoutMs, () => watcher.list().length >= 2);
    } finally {
      watcher.stop();
    }
    const [firstAdmission, personAdmission] = watcher.list();
    assert.equal(personAdmission.conversationKey, person.k, 'the queued kick was not cancelled by the person\'s hand-over');
    assert.equal(personAdmission.account, 'default', 'its own account: switching is off');
    assert.ok(personAdmission.seenAt - firstAdmission.seenAt >= spacingMs - gapToleranceMs, 'after the spacing');
    await waitFor(`${personIssueKey}: the hand-over answered after the kick`, answerTimeoutMs, () => fakeJira.getIssue(personIssueKey).assignee?.accountId === requester.accountId);
    const [resumePrompt] = getPromptsOfSession(person.sessionId, restartAt);
    assert.ok(resumePrompt !== undefined && resumePrompt.readAt >= personAdmission.seenAt - gapToleranceMs, 'nothing read before its admission');
    assert.ok(resumePrompt.text.includes('[Request req_') && resumePrompt.text.includes(personIssueKey), `the kick's resume carried the held hand-over: ${resumePrompt.text.slice(0, 160)}`);
    await waitFor('both asleep', perTurnStopTimeoutMs + answerTimeoutMs, () => [firstIssueKey, personIssueKey].every((issueKey) => checkIsAsleep(issueKey)));
  });

  it('an account wait\'s release after a restart: the older wait first; a person who writes in the other while it waits goes at once, and no «continue» follows', async () => {
    const [olderIssueKey, personIssueKey] = ['PROJ-72', 'PROJ-71'];
    const older = getConversation(olderIssueKey);
    const person = getConversation(personIssueKey);
    const restartAt = Date.now();
    const watcher = watchAdmissions();
    try {
      await restartWithState((persisted) => {
        for (const { k } of [older, person]) {
          makeCold(persisted, k);
          delete persisted.claudeProfileOverrides?.[k];
          delete persisted.claudeProfileOverrideSources?.[k];
        }
        delete persisted.apiRetries;
        // Both wait for their own account: switching is off.
        persisted.claudeAutoSwitchOnLimitEnabled = false;
        persisted.claudeAccountWaits = [{ key: person.k, sinceMs: Date.now() - 10 * 60_000 }, { key: older.k, sinceMs: Date.now() - 20 * 60_000 }];
      });
      await waitFor('the older wait admitted', bootSettleMs + answerTimeoutMs, () => watcher.list().length >= 1);
      assert.equal(watcher.list()[0].conversationKey, older.k, 'the wait that began first goes first, after a restart too');
      const listWaitingKeys = (): string[] => (readPersistedState(getLayout()).claudeAccountWaits ?? []).map((wait) => (typeof wait === 'string' ? wait : wait.key));
      await waitFor('the admitted wait\'s record cleared, the other kept until it is admitted', answerTimeoutMs, () => listWaitingKeys().join() === person.k);

      // Its requester hands it over while its release waits for the spacing.
      handIssueToAi(personIssueKey, requester);
      await waitFor(`${personIssueKey}: the hand-over answered`, answerTimeoutMs, () => fakeJira.getIssue(personIssueKey).assignee?.accountId === requester.accountId
        && getPromptsOfSession(person.sessionId, restartAt).length >= 1);
      await new Promise((resolve) => setTimeout(resolve, spacingMs + gapToleranceMs));
    } finally {
      watcher.stop();
    }
    assert.deepEqual(watcher.list().map((admission) => admission.conversationKey), [older.k], 'the queued release was gone: never admitted');
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).claudeAccountWaits, undefined, 'no wait left'));
    const personPrompts = getPromptsOfSession(person.sessionId, restartAt);
    assert.ok(personPrompts.every((prompt) => !prompt.text.includes(continueNudge)), `no «continue» after the person's words: ${personPrompts.map((prompt) => prompt.text.slice(0, 80)).join(' | ')}`);
    assert.match(getCharness().output, new RegExp(`\\[account-load\\] person cold wake: ${escapeRegExp(person.k)} on default:`), 'the person\'s cold wake is logged, not queued');
    await waitFor(`${olderIssueKey}: its «continue» read`, answerTimeoutMs, () => getPromptsOfSession(older.sessionId, restartAt).some((prompt) => prompt.text.includes(continueNudge)));
  });

  it('a refusal the CLI gave wrongly on the only account holds a bot wake until a process started after it answers for a person — no sign-in — and the wake is then admitted', async () => {
    const [waitingIssueKey, personIssueKey] = ['PROJ-72', 'PROJ-71'];
    const waiting = getConversation(waitingIssueKey);
    const person = getConversation(personIssueKey);
    const restartAt = Date.now();
    const watcher = watchAdmissions();
    try {
      await restartWithState((persisted) => {
        // One account: the second is gone, as on an instance that never had it, so no other account can take a wake.
        fs.rmSync(getAccountConfigDir(getLayout(), secondAccount), { recursive: true, force: true });
        delete persisted.claudeProfiles?.[secondAccount];
        persisted.fallbackChain = [{ backend: 'claude', profile: 'default', model: null }];
        for (const { k } of [waiting, person]) {
          makeCold(persisted, k);
          delete persisted.claudeProfileOverrides?.[k];
          delete persisted.claudeProfileOverrideSources?.[k];
        }
        delete persisted.apiRetries;
        // One turn the CLI refused as signed out although the login is fine, a minute ago; its conversation was left waiting for an account.
        // The login stamp is not recorded: this folder holds no sign-in file, so it reads the same now.
        persisted.claudeProfiles = {
          ...persisted.claudeProfiles,
          default: {
            createdAt: new Date().toISOString(),
            ...persisted.claudeProfiles?.default,
            authRefusal: { at: new Date(Date.now() - 60_000).toISOString(), reason: 'signedOut', detail: 'Not logged in · Please run /login' },
          },
        };
        persisted.claudeAccountWaits = [{ key: waiting.k, sinceMs: Date.now() - 20 * 60_000 }];
      });
      // The queue admits a wake a moment after the boot's wakes have joined: past that moment, a refused only account takes none.
      await new Promise((resolve) => setTimeout(resolve, bootSettleMs + gapToleranceMs));
      assert.deepEqual(watcher.list(), [], 'the only account is refused: the wait is not admitted');
      assert.equal(readPersistedState(getLayout()).claudeProfiles?.default?.authRefusal?.reason, 'signedOut', 'the refusal still stands');

      // Its requester hands the other issue over: a person never waits, and the only account is where it runs. Nobody signs in.
      handIssueToAi(personIssueKey, requester);
      await waitFor(`${personIssueKey}: the hand-over answered by a process started after the refusal`, answerTimeoutMs, () => fakeJira.getIssue(personIssueKey).assignee?.accountId === requester.accountId
        && getPromptsOfSession(person.sessionId, restartAt).length >= 1);
      await waitFor('the refusal ended by that answer', answerTimeoutMs, () => readPersistedState(getLayout()).claudeProfiles?.default?.authRefusal === undefined);
      await waitFor('the waiting conversation admitted on the only account', answerTimeoutMs, () => watcher.list().length >= 1);
    } finally {
      watcher.stop();
    }
    const [admission] = watcher.list();
    assert.equal(admission.conversationKey, waiting.k, 'the wake that waited');
    assert.equal(admission.account, 'default');
    assert.match(getCharness().output, /\[accounts\] profile default: a process started after the refusal \(signedOut, [^)]+\) answered — the login works, the refusal ends/, 'the end is told as what it was, not as a sign-in');
    await waitFor(`${waitingIssueKey}: its «continue» read`, answerTimeoutMs, () => getPromptsOfSession(waiting.sessionId, restartAt).some((prompt) => prompt.text.includes(continueNudge)));
    await assertOnceSaved(() => assert.equal(readPersistedState(getLayout()).claudeAccountWaits, undefined, 'no wait left'));
  });

  itReachedNoTelegramPath();
});
