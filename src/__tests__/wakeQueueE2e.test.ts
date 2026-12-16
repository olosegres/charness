/**
 * @description The wake queue at PROCESS level (plan `2026-12-14-account-load-and-context-caps` B): the BUILT charness serving Jira only
 * (`CONNECTORS=jira`) on the per-turn lifecycle (every conversation sleeps between its turns), the fake Jira and the fake `claude`
 * (`jiraE2e/jiraFlowKit.ts`), two Claude accounts. One flow, in order:
 *
 *   the boot adopts a second account an operator signed in by hand (idle compaction off, so nothing but the steps wakes a conversation);
 *   four issues are handed over and answered, so four conversations sleep
 *   → the herd after a reset: the bot is stopped, the four conversations are made cold (their last turn two hours ago) and each given a
 *     usage-limit wait that is due — what a reset leaves behind; at the boot every kick joins the queue, which admits nothing until they
 *     all have, then lets go ONE per account at a time, the two accounts in parallel, the next on each account only after the spacing;
 *     the wakes it put on the second account are recorded there as the bot's own move (`spread`) and RESUMED there (the same
 *     conversation, under that account's directory)
 *   → an account wait's release after a restart, and a person who writes while it waits: two conversations wait for an account (the
 *     older wait first), automatic switching is off so both wait for their own account; the older goes first, the other waits for the
 *     spacing — and its requester hands the issue over meanwhile: the hand-over goes at once (a person never waits), the queued release
 *     is gone, and no «continue» follows it; the older one got its «continue»
 *   → nothing reached a Telegram path.
 *
 * What the unit tests cover instead: the pass (order by priority then age, spacing, candidates, pins, auto-switch OFF —
 * `wakeAdmission.test.ts`), the service (open, join, cancel, waiting line — `wakeQueue.test.ts`), the kick, the post, the wake-up engine
 * (`apiRetryKick.test.ts`, `postToSession.test.ts`, `wakeUpEngine.test.ts`), the re-check (`limitRecheck.test.ts`) and that every bot
 * wake passes the gate (`coldWakeCallers.test.ts`).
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
import { getAccountConfigDir, getSessionLaunches, getStatePath, readPersistedState, waitForBootAuthProbe, type PersistedState } from './e2e/fallbackFlowKit';
import {
  answerTimeoutMs,
  bootJiraOnly,
  createIssue,
  fakeJira,
  getCharness,
  getLayout,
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
      extraTimings: { wakeSpacingMs: spacingMs, wakeQueueTickMs: 500, wakeQueueBootSettleMs: bootSettleMs },
    },
  });

  itHoldsIsolationBeforeBoot();

  it('the boot adopts the second account; four issues are answered, and their conversations sleep', async () => {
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
    // No idle compaction: its wake of a sleeping per-turn conversation (warm, outside the queue) would race the steps below.
    await restartWithState((persisted) => { persisted.compactOnIdleEnabled = false; });
    for (const issueKey of herdIssueKeys) {
      createIssue(issueKey, 'answer');
      await handOverAndAwaitAnswer(issueKey);
    }
    // Asleep for good before the next step stops the bot: a per-turn process still running then would be adopted LIVE at the boot.
    await waitFor('every conversation asleep and recorded', perTurnStopTimeoutMs + answerTimeoutMs, () => herdIssueKeys.every((issueKey) => checkIsAsleep(issueKey)));
  });

  it('after a reset the herd is let go one per account at a time, the accounts in parallel; a wake put on the second account resumes there', async () => {
    const restartAt = Date.now();
    const watcher = watchAdmissions();
    try {
      await restartWithState((persisted) => {
        for (const issueKey of herdIssueKeys) {
          const k = keyToString(makeJiraKey(issueKey));
          makeCold(persisted, k);
          // A limit wait that fell due: what a five-hour reset leaves behind.
          persisted.apiRetries = { ...persisted.apiRetries, [k]: { kind: 'usageLimit', attempt: 1, fireAt: Date.now() - 1_000 } };
        }
      });
      await waitFor('every wake admitted', 4 * spacingMs + answerTimeoutMs, () => watcher.list().length >= herdIssueKeys.length);
    } finally {
      watcher.stop();
    }
    const admissions = watcher.list();
    const conversationKeys = herdIssueKeys.map((issueKey) => keyToString(makeJiraKey(issueKey)));
    assert.deepEqual(admissions.map((admission) => admission.conversationKey).sort(), [...conversationKeys].sort(), 'each conversation admitted once');
    const byAccount = new Map<string, ObservedAdmission[]>();
    for (const admission of admissions) byAccount.set(admission.account, [...(byAccount.get(admission.account) ?? []), admission]);
    assert.deepEqual([...byAccount.keys()].sort(), ['default', secondAccount], `both accounts took wakes: ${JSON.stringify(admissions)}`);
    for (const [account, onAccount] of byAccount) {
      assert.equal(onAccount.length, 2, `two on ${account}`);
      assert.ok(onAccount[1].seenAt - onAccount[0].seenAt >= spacingMs - gapToleranceMs, `${account}: the second wake only after the spacing (${onAccount[1].seenAt - onAccount[0].seenAt} ms)`);
    }
    const firsts = [...byAccount.values()].map((onAccount) => onAccount[0].seenAt);
    assert.ok(Math.abs(firsts[0] - firsts[1]) < gapToleranceMs, 'the two accounts admitted their first wake together');
    assert.ok(Math.min(...firsts) - restartAt >= bootSettleMs - gapToleranceMs, 'nothing before the boot\'s waits all joined');

    const secondDir = getAccountConfigDir(getLayout(), secondAccount);
    for (const admission of byAccount.get(secondAccount) ?? []) {
      const issueKey = herdIssueKeys[conversationKeys.indexOf(admission.conversationKey)];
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
    assert.match(getCharness().output, /\[account-load\] jira:PROJ:PROJ-7\d: its wake goes on second, not on default \(spread\)/);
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
    assert.equal(readPersistedState(getLayout()).claudeAccountWaits, undefined, 'no wait left');
    const personPrompts = getPromptsOfSession(person.sessionId, restartAt);
    assert.ok(personPrompts.every((prompt) => !prompt.text.includes(continueNudge)), `no «continue» after the person's words: ${personPrompts.map((prompt) => prompt.text.slice(0, 80)).join(' | ')}`);
    assert.match(getCharness().output, new RegExp(`\\[account-load\\] person cold wake: ${person.k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} on default:`), 'the person\'s cold wake is logged, not queued');
    await waitFor(`${olderIssueKey}: its «continue» read`, answerTimeoutMs, () => getPromptsOfSession(older.sessionId, restartAt).some((prompt) => prompt.text.includes(continueNudge)));
  });

  itReachedNoTelegramPath();
});
