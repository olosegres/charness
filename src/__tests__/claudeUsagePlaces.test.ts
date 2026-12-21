/**
 * @description The launch rank with places (plan `2026-12-14-account-load-and-context-caps` S3, `utils/claudeUsage.ts`): full accounts
 * dropped, fewest places first, the own account as the tie-break; `accountsBusy` (no `nextAvailable`) when only places stop a launch;
 * a warm resume whose own account is full waits 10 min after its last run, then is handed over; the asker's workers at their cap pick
 * nothing (`workersBusy`), a hand-over included; no places = today's order exactly, and `sortClaudeProfilesByLaunchRank` is untouched.
 * The busy first lines for an agent and for the CLI, and the hand-over that names the second ask.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountsBusyAgentWords,
  accountsBusyCliWords,
  buildClaudeProfilesReport,
  claudeWarmPlaceWaitMs,
  describeClaudeLaunchOutcome,
  describeClaudeResumeHandOver,
  getClaudeLaunchOrder,
  getClaudeLaunchPick,
  sortClaudeProfilesByLaunchRank,
  type ClaudeLaunchPlaces,
  type ClaudeProfileUsageView,
  type ClaudeUsageSnapshot,
} from '../utils/claudeUsage';

const nowMs = Date.parse('2026-12-21T10:00:00Z');
const inDays = (count: number): string => new Date(nowMs + count * 24 * 3_600_000).toISOString();

function usage(weeklyResetsAt: string, session = 10): ClaudeUsageSnapshot {
  return {
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'api',
    buckets: [
      { kind: 'session', percent: session, resetsAt: inDays(0.1), scopeModel: null },
      { kind: 'weekly_all', percent: 20, resetsAt: weeklyResetsAt, scopeModel: null },
    ],
  };
}

function view(name: string, weeklyResetsAt: string): ClaudeProfileUsageView {
  return { name, configDir: `/data/profiles/${name}`, loggedIn: true, email: null, subscriptionType: 'max', usage: usage(weeklyResetsAt), limitedUntil: null, billing: null, creditExhaustedAt: null };
}

/** A resets first, B second, C last: today's order is A, B, C. */
const profiles = [view('c', inDays(5)), view('a', inDays(1)), view('b', inDays(3))];

function places(inUse: Record<string, number>, maxPerAccount = 3, ownProfile: string | null = null): ClaudeLaunchPlaces {
  return { inUse: new Map(Object.entries(inUse)), maxPerAccount, ownProfile };
}

describe('the launch rank with places', () => {
  it('no places: today\'s order exactly; the shared sort is untouched', () => {
    const order = getClaudeLaunchOrder({ profiles, model: 'sonnet', nowMs }).map((profile) => profile.name);
    assert.deepEqual(order, ['a', 'b', 'c']);
    assert.deepEqual(getClaudeLaunchOrder({ profiles, model: 'sonnet', nowMs, places: null }).map((profile) => profile.name), order);
    assert.deepEqual(sortClaudeProfilesByLaunchRank(profiles, 'sonnet', nowMs).map((profile) => profile.name), order);
  });

  it('cap 3: A has 1 place in use, B 0 → B first; A 1, B 1 → the own account wins the tie; a full account is left out', () => {
    assert.deepEqual(getClaudeLaunchOrder({ profiles, model: 'sonnet', nowMs, places: places({ a: 1, c: 1 }) }).map((profile) => profile.name), ['b', 'a', 'c']);
    assert.equal(getClaudeLaunchPick({ profiles, model: 'sonnet', nowMs, places: places({ a: 1, b: 1, c: 1 }, 3, 'b') }).pick, 'b');
    assert.deepEqual(getClaudeLaunchOrder({ profiles, model: 'sonnet', nowMs, places: places({ a: 3, b: 0, c: 2 }) }).map((profile) => profile.name), ['b', 'c']);
  });

  it('every account that could run it is full → accountsBusy with no nextAvailable; nothing usable stays `none`', () => {
    assert.deepEqual(getClaudeLaunchPick({ profiles, model: 'sonnet', nowMs, places: places({ a: 3, b: 3, c: 4 }) }), { pick: null, reason: 'accountsBusy', nextAvailable: null });
    const signedOut = profiles.map((profile) => ({ ...profile, loggedIn: false }));
    assert.equal(getClaudeLaunchPick({ profiles: signedOut, model: 'sonnet', nowMs, places: places({}) }).reason, 'none');
  });

  it('a warm account with no free place moves the session (movedFromFull); stopped by a limit never stays', () => {
    assert.deepEqual(getClaudeLaunchPick({ profiles, model: 'sonnet', nowMs, currentProfile: 'c', places: places({ c: 3 }) }), { pick: 'a', reason: 'movedFromFull', nextAvailable: null });
    assert.deepEqual(getClaudeLaunchPick({ profiles, model: 'sonnet', nowMs, currentProfile: 'c', places: places({ c: 2 }) }), { pick: 'c', reason: 'warm', nextAvailable: null });
    assert.equal(getClaudeLaunchPick({ profiles, model: 'sonnet', nowMs, currentProfile: 'a', isStoppedByLimit: true, places: places({ b: 3 }) }).pick, 'c');
  });
});

describe('the report with places and workers', () => {
  it('a warm resume whose own account is full: accountsBusy within 10 min of its last run, a hand-over after', () => {
    const recent = buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { currentProfile: 'c', lastRunEndedAtMs: nowMs - 60_000, places: places({ c: 3 }) });
    assert.equal(recent.pickReason, 'accountsBusy');
    assert.equal(recent.recommended, null);
    assert.equal(recent.resume, null);
    const later = buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { currentProfile: 'c', lastRunEndedAtMs: nowMs - claudeWarmPlaceWaitMs - 1, places: places({ c: 3 }) });
    assert.equal(later.resume?.verdict, 'handOver');
    assert.equal(later.resume?.profile, 'a');
    assert.deepEqual(later.profiles.map((entry) => entry.placesInUse), [3, 0, 0]);
    assert.equal(later.maxPerAccount, 3);
    const handOver = describeClaudeResumeHandOver(later, 'c') ?? '';
    assert.match(handOver, /^hand over: c is full \(every place in use\) since the worker's last run, 10 min or more \(a is the pick now\) → do not resume it;/, 'busy, never «can no longer run»');
    assert.doesNotMatch(handOver, /can no longer run/);
  });

  it('a warm resume whose own account is full only through the asker\'s own turn (left out by the caller) resumes there', () => {
    const report = buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { currentProfile: 'c', lastRunEndedAtMs: nowMs - 60_000, places: places({ c: 2 }) });
    assert.equal(report.resume?.verdict, 'resume');
    assert.equal(report.resume?.profile, 'c');
  });

  it('the asker\'s workers at their cap: nothing picked, no resume advice (a hand-over too), nextAvailable null', () => {
    const report = buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { currentProfile: 'c', lastRunEndedAtMs: null, workers: { inUse: 3, max: 3 } });
    assert.equal(report.pickReason, 'workersBusy');
    assert.equal(report.recommended, null);
    assert.equal(report.nextAvailable, null);
    assert.equal(report.resume, null);
    assert.equal(report.workersInUse, 3);
    const below = buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { workers: { inUse: 2, max: 3 } });
    assert.equal(below.recommended, 'a');
    assert.equal(buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { workers: { inUse: 5, max: 0 } }).recommended, 'a', 'cap 0 = off');
  });
});

describe('the busy words', () => {
  it('accountsBusy and workersBusy for an agent and for the CLI; the CLI\'s has no scheduler in it', () => {
    assert.equal(describeClaudeLaunchOutcome({ pickReason: 'accountsBusy', nextAvailable: null }, null), accountsBusyAgentWords);
    assert.match(accountsBusyAgentWords, /^all accounts busy \(every place in use\) → launch nothing; `schedule_create` a one-off retry about 5 minutes ahead, then end your turn; no question to the user$/);
    assert.equal(describeClaudeLaunchOutcome({ pickReason: 'accountsBusy', nextAvailable: null }, null, 'cli'), accountsBusyCliWords);
    assert.doesNotMatch(accountsBusyCliWords, /schedule_create/);
    assert.equal(
      describeClaudeLaunchOutcome({ pickReason: 'workersBusy', nextAvailable: null, workersInUse: 3, maxWorkersPerConversation: 3 }, null),
      'your workers are busy (3 of 3 running) → launch nothing, of either CLI; end your turn with a watch armed on one of your running workers and ask again when it wakes you (none of yours running: a one-off retry about 5 minutes ahead)',
    );
    assert.equal(
      describeClaudeLaunchOutcome({ pickReason: 'workersBusy', nextAvailable: null, workersInUse: 3, maxWorkersPerConversation: 3 }, null, 'cli'),
      'this conversation\'s workers are busy (3 of 3 running) → do this part yourself in this process; launch nothing',
    );
  });

  it('the hand-over names the second ask and gives no CLAUDE_CONFIG_DIR to launch on', () => {
    const report = buildClaudeProfilesReport(profiles, 'sonnet', nowMs, { currentProfile: 'c', lastRunEndedAtMs: null });
    const line = describeClaudeResumeHandOver(report, 'c') ?? '';
    assert.match(line, /^hand over: c is cold .* → do not resume it; call claude_profiles again for the NEW worker \(by `role` or `model`, no `currentProfile` \/ `resumeSessionId`\) and launch from that answer;/);
    assert.doesNotMatch(line, /CLAUDE_CONFIG_DIR/);
  });
});
