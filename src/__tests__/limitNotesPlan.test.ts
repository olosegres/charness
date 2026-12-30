/**
 * The accounts note's pure planner (`limitNotes/plan.ts`): the interval a topic is under, which shape of the note a conversation
 * gets at which moment (every skip reason, the dedupe, the floor, the clock that restarts at a `claude_profiles` call), the
 * fingerprint of the limits picture and the two texts.
 *
 * Flow-level scenarios of the feature (a check wake carrying the reminder, the hidden tool-result tail, …) belong to the flows of
 * the later scopes; this file owns what only the pure functions can reach: every branch and edge input.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLimitNoteFingerprint,
  buildLimitNoteText,
  checkHasFreshLimitUsage,
  decideLimitNote,
  getLimitNoteRecordAfterDeliveredNote,
  getLimitNoteRecordAfterNote,
  getLimitNoteRecordAfterProfilesCall,
  getLimitNoteRecordAfterWorkerWatch,
  defaultLimitNoteWindows,
  limitNoteOrchestrationWindowMs,
  limitNoteMinQuietMs,
  limitNoteSkipReasons,
  limitNoteSummaryFloorMs,
  type LimitNoteMoment,
  type LimitNoteRecord,
} from '../limitNotes/plan';
import { limitNoteMarker } from '../limitNotes/noteText';
import type { ClaudeLaunchChainScope, ClaudeProfileUsageView, ClaudeProfilesReport, ClaudeUsageSnapshot } from '../utils/claudeUsage';
import { buildClaudeProfilesCreditReport } from '../utils/claudeProfileUsageViews';
import type { OpenCodeProviderUsageRecord } from '../utils/openCodeUsage';

const minuteMs = 60 * 1000;
const hourMs = 60 * minuteMs;
const nowMs = Date.parse('2026-11-21T14:05:00Z');
const inHours = (hours: number, atMs: number = nowMs): string => new Date(atMs + hours * hourMs).toISOString();

function buildUsage(input: { session: number; weekly: number; weeklyResetHours: number | null; atMs?: number; isStale?: boolean }): ClaudeUsageSnapshot {
  const atMs = input.atMs ?? nowMs;
  return {
    fetchedAt: new Date(atMs).toISOString(),
    source: 'api',
    ...(input.isStale === true ? { isStale: true } : {}),
    buckets: [
      { kind: 'session', percent: input.session, resetsAt: inHours(3, atMs), scopeModel: null },
      { kind: 'weekly_all', percent: input.weekly, resetsAt: input.weeklyResetHours === null ? null : inHours(input.weeklyResetHours, atMs), scopeModel: null },
    ],
  };
}

function buildView(name: string, patch: Partial<ClaudeProfileUsageView> = {}): ClaudeProfileUsageView {
  return {
    name,
    configDir: name === 'default' ? null : `/home/user/.charness/claude-profiles/${name}`,
    loggedIn: true,
    email: `${name}@example.com`,
    subscriptionType: 'max',
    usage: buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120 }),
    limitedUntil: null,
    billing: 'subscription',
    creditExhaustedAt: null,
    ...patch,
  };
}

function buildReport(views: readonly ClaudeProfileUsageView[], options: { atMs?: number; chainScope?: ClaudeLaunchChainScope | null; model?: string | null } = {}): ClaudeProfilesReport {
  return buildClaudeProfilesCreditReport(views, options.model ?? null, options.atMs ?? nowMs, { chainScope: options.chainScope ?? null });
}

function buildChatGptUsage(percent: number, atMs: number = nowMs, isStale = false): Record<string, OpenCodeProviderUsageRecord> {
  return {
    openai: {
      authKind: 'subscription',
      usage: {
        fetchedAt: new Date(atMs).toISOString(),
        source: 'api',
        ...(isStale ? { isStale: true } : {}),
        buckets: [{ kind: 'weekly_all', percent, resetsAt: inHours(72, atMs), scopeModel: null }],
      },
    },
  };
}

/** `work` resets its week first (1 d 19 h) and is the pick; `default` comes after it (5 d). */
const twoAccounts = (workWeekly = 62): ClaudeProfileUsageView[] => [
  buildView('default', { usage: buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120 }) }),
  buildView('work', { usage: buildUsage({ session: 30, weekly: workWeekly, weeklyResetHours: 43 }) }),
];

describe('decideLimitNote: which shape of the note, at which moment', () => {
  const orchestratingRecord: LimitNoteRecord = { lastOrchestratedAt: nowMs - hourMs, lastNoteAt: nowMs - 70 * minuteMs, fingerprint: 'rec=old' };
  const decide = (patch: { moment?: LimitNoteMoment; record?: LimitNoteRecord | undefined; intervalMs?: number | null; fingerprint?: string; hasFreshUsage?: boolean; quietMs?: number | null } = {}) =>
    decideLimitNote({
      moment: 'turnStart',
      record: orchestratingRecord,
      intervalMs: hourMs,
      fingerprint: 'rec=new',
      hasFreshUsage: true,
      quietMs: null,
      nowMs,
      ...patch,
    });

  describe('the gates both shapes share', () => {
    it('a conversation that never orchestrated gets nothing at any moment', () => {
      for (const moment of ['turnStart', 'midTurn', 'sendResult'] as const) {
        assert.deepEqual(decide({ moment, record: undefined, quietMs: 10 * hourMs }), { shape: null, skipReasons: [limitNoteSkipReasons.notOrchestrating] });
        assert.deepEqual(decide({ moment, record: { lastNoteAt: nowMs - 5 * hourMs }, quietMs: 10 * hourMs }), { shape: null, skipReasons: [limitNoteSkipReasons.notOrchestrating] }, 'notes alone never make a conversation orchestrate');
      }
    });

    it('orchestrating lasts 7 days from the last call or watch: the boundary still counts, a second later does not', () => {
      const lastOrchestratedAt = nowMs - limitNoteOrchestrationWindowMs;
      assert.equal(decide({ record: { lastOrchestratedAt } }).shape, 'reminder');
      assert.deepEqual(decide({ record: { lastOrchestratedAt: lastOrchestratedAt - 1000 } }), { shape: null, skipReasons: [limitNoteSkipReasons.notOrchestrating] });
    });

    it('Off (no interval) stops every note, the change summary included', () => {
      assert.deepEqual(decide({ intervalMs: null }), { shape: null, skipReasons: [limitNoteSkipReasons.off] });
      assert.deepEqual(decide({ intervalMs: null, moment: 'sendResult' }), { shape: null, skipReasons: [limitNoteSkipReasons.off] });
      assert.deepEqual(decide({ intervalMs: null, moment: 'turnStart', quietMs: 10 * hourMs }), { shape: null, skipReasons: [limitNoteSkipReasons.off] });
    });

    it('without a fresh figure there is no note', () => {
      assert.deepEqual(decide({ hasFreshUsage: false }), { shape: null, skipReasons: [limitNoteSkipReasons.noFreshUsage] });
      assert.deepEqual(decide({ hasFreshUsage: false, moment: 'sendResult' }), { shape: null, skipReasons: [limitNoteSkipReasons.noFreshUsage] });
    });

    it('every gate that holds is named at once, so one log line says all of them', () => {
      assert.deepEqual(decide({ record: undefined, intervalMs: null, hasFreshUsage: false }).skipReasons, [
        limitNoteSkipReasons.notOrchestrating,
        limitNoteSkipReasons.off,
        limitNoteSkipReasons.noFreshUsage,
      ]);
    });
  });

  describe('the reminder', () => {
    it('comes at a turn start and mid-turn once the interval has passed since the last note', () => {
      assert.deepEqual(decide({ moment: 'turnStart' }), { shape: 'reminder', skipReasons: [] });
      assert.deepEqual(decide({ moment: 'midTurn' }), { shape: 'reminder', skipReasons: [] });
    });

    it('is not due before the interval, and the boundary itself is due', () => {
      const lastNoteAt = nowMs - 59 * minuteMs;
      assert.equal(decide({ record: { ...orchestratingRecord, lastNoteAt }, moment: 'midTurn' }).shape, null);
      assert.deepEqual(decide({ record: { ...orchestratingRecord, lastNoteAt }, moment: 'midTurn' }).skipReasons, [limitNoteSkipReasons.notDue, limitNoteSkipReasons.noSummaryAtMoment]);
      assert.equal(decide({ record: { ...orchestratingRecord, lastNoteAt: nowMs - hourMs }, moment: 'midTurn' }).shape, 'reminder');
    });

    it('follows the chosen interval: 70 min is due at 1 h and not at 2 h or 4 h', () => {
      assert.equal(decide({ intervalMs: hourMs }).shape, 'reminder');
      assert.equal(decide({ intervalMs: 2 * hourMs }).shape, null);
      assert.equal(decide({ intervalMs: 4 * hourMs }).shape, null);
    });

    it('the clock starts at the last note of EITHER shape: a summary 10 min ago holds the reminder back', () => {
      const afterSummary: LimitNoteRecord = { ...orchestratingRecord, lastNoteAt: nowMs - 10 * minuteMs, fingerprint: 'rec=new' };
      assert.equal(decide({ record: afterSummary, moment: 'midTurn' }).shape, null);
      assert.equal(decide({ record: afterSummary, moment: 'turnStart' }).shape, null);
    });

    it('a `claude_profiles` call restarts the clock — looking is what the reminder asks for', () => {
      const recentlyLooked: LimitNoteRecord = { ...orchestratingRecord, lastNoteAt: nowMs - 5 * hourMs, lastProfilesCallAt: nowMs - 10 * minuteMs };
      assert.equal(decide({ record: recentlyLooked, moment: 'midTurn' }).shape, null, 'the call 10 min ago beats the note 5 h ago');
      assert.equal(decide({ record: { ...recentlyLooked, lastProfilesCallAt: nowMs - 61 * minuteMs }, moment: 'midTurn' }).shape, 'reminder');
      const lookedLongAgo: LimitNoteRecord = { ...orchestratingRecord, lastNoteAt: nowMs - 10 * minuteMs, lastProfilesCallAt: nowMs - 3 * hourMs };
      assert.equal(decide({ record: lookedLongAgo, moment: 'midTurn' }).shape, null, 'the note 10 min ago beats the call 3 h ago');
    });

    it('an orchestrator that was never reminded and never looked is due at once', () => {
      assert.deepEqual(decide({ record: { lastOrchestratedAt: nowMs - minuteMs }, moment: 'midTurn' }), { shape: 'reminder', skipReasons: [] });
    });

    it('a send result carries no reminder, however overdue', () => {
      const decision = decide({ moment: 'sendResult', fingerprint: orchestratingRecord.fingerprint });
      assert.deepEqual(decision, { shape: null, skipReasons: [limitNoteSkipReasons.noReminderAtMoment, limitNoteSkipReasons.unchanged] });
    });
  });

  describe('the change summary', () => {
    const justNoted: LimitNoteRecord = { ...orchestratingRecord, lastNoteAt: nowMs - 40 * minuteMs };

    it('rides a send result when the picture changed and the floor has passed', () => {
      assert.deepEqual(decide({ moment: 'sendResult', record: justNoted }), { shape: 'summary', skipReasons: [] });
    });

    it('rides a turn start after 30 min of quiet — the woken session — and not before', () => {
      assert.deepEqual(decide({ moment: 'turnStart', record: justNoted, quietMs: limitNoteMinQuietMs }), { shape: 'summary', skipReasons: [] });
      const notQuiet = decide({ moment: 'turnStart', record: justNoted, quietMs: limitNoteMinQuietMs - 1 });
      assert.deepEqual(notQuiet, { shape: null, skipReasons: [limitNoteSkipReasons.notDue, limitNoteSkipReasons.notQuiet] });
      assert.deepEqual(decide({ moment: 'turnStart', record: justNoted, quietMs: null }).skipReasons, [limitNoteSkipReasons.notDue, limitNoteSkipReasons.notQuiet], 'an unknown quiet period counts as not quiet');
    });

    it('never rides a running turn', () => {
      const decision = decide({ moment: 'midTurn', record: justNoted, quietMs: 10 * hourMs });
      assert.deepEqual(decision, { shape: null, skipReasons: [limitNoteSkipReasons.notDue, limitNoteSkipReasons.noSummaryAtMoment] });
    });

    it('stays silent when nothing changed since the last note — at a send and at a wake', () => {
      const unchanged = { fingerprint: justNoted.fingerprint };
      assert.deepEqual(decide({ moment: 'sendResult', record: justNoted, ...unchanged }).skipReasons, [limitNoteSkipReasons.noReminderAtMoment, limitNoteSkipReasons.unchanged]);
      assert.deepEqual(decide({ moment: 'turnStart', record: justNoted, quietMs: 3 * hourMs, ...unchanged }).skipReasons, [limitNoteSkipReasons.notDue, limitNoteSkipReasons.unchanged]);
    });

    it('a record without a fingerprint (a fresh context) counts as changed', () => {
      const { fingerprint: _forgotten, ...freshContext } = justNoted;
      assert.equal(decide({ moment: 'sendResult', record: freshContext }).shape, 'summary');
    });

    it('two changes 10 min apart give ONE summary: the floor holds the second back, and lifts at 30 min', () => {
      const afterFirst: LimitNoteRecord = { ...orchestratingRecord, lastNoteAt: nowMs - 10 * minuteMs, fingerprint: 'rec=first' };
      assert.deepEqual(decide({ moment: 'sendResult', record: afterFirst, fingerprint: 'rec=second' }), {
        shape: null,
        skipReasons: [limitNoteSkipReasons.noReminderAtMoment, limitNoteSkipReasons.summaryFloor],
      });
      assert.equal(decide({ moment: 'sendResult', record: { ...afterFirst, lastNoteAt: nowMs - limitNoteSummaryFloorMs }, fingerprint: 'rec=second' }).shape, 'summary', 'the floor is a minimum gap: exactly 30 min is allowed');
      assert.equal(decide({ moment: 'sendResult', record: { ...afterFirst, lastNoteAt: nowMs - limitNoteSummaryFloorMs + 1 }, fingerprint: 'rec=second' }).shape, null);
    });

    it('a summary with no note on record at all is not held by the floor', () => {
      assert.equal(decide({ moment: 'sendResult', record: { lastOrchestratedAt: nowMs - hourMs } }).shape, 'summary');
    });
  });

  describe('both due together', () => {
    it('the reminder alone: it carries the figures the summary would, so the summary is dropped, not queued', () => {
      const bothDue = { moment: 'turnStart' as const, quietMs: 2 * hourMs, fingerprint: 'rec=new' };
      assert.deepEqual(decide(bothDue), { shape: 'reminder', skipReasons: [] });
    });
  });

  describe('the windows can be shortened for a test', () => {
    it('the minimum quiet period, the floor and the orchestration window follow the injected ones', () => {
      const windows = { minQuietMs: minuteMs, summaryFloorMs: 2 * minuteMs, orchestrationWindowMs: hourMs };
      const record: LimitNoteRecord = { lastOrchestratedAt: nowMs - 30 * minuteMs, lastNoteAt: nowMs - 10 * minuteMs, fingerprint: 'rec=old' };
      const shortened = (patch: { quietMs?: number | null; record?: LimitNoteRecord; intervalMs?: number } = {}) =>
        decideLimitNote({ moment: 'turnStart', record, intervalMs: 20 * minuteMs, fingerprint: 'rec=new', hasFreshUsage: true, quietMs: minuteMs, nowMs, windows, ...patch });
      assert.equal(shortened().shape, 'summary');
      assert.equal(shortened({ quietMs: minuteMs - 1 }).shape, null);
      assert.equal(shortened({ record: { ...record, lastNoteAt: nowMs - minuteMs } }).shape, null);
      assert.equal(shortened({ record: { ...record, lastOrchestratedAt: nowMs - hourMs - 1 } }).shape, null);
    });

    it('the defaults are 30 min quiet, a 30 min floor and 7 days', () => {
      assert.deepEqual(defaultLimitNoteWindows, { minQuietMs: 30 * minuteMs, summaryFloorMs: 30 * minuteMs, orchestrationWindowMs: 7 * 24 * hourMs });
    });
  });
});

describe('checkHasFreshLimitUsage', () => {
  it('an account whose snapshot was re-read is a fresh figure', () => {
    assert.equal(checkHasFreshLimitUsage(buildReport(twoAccounts())), true);
  });

  it('only stale snapshots, no snapshot, or no account: nothing fresh', () => {
    const stale = buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120, isStale: true });
    assert.equal(checkHasFreshLimitUsage(buildReport([buildView('default', { usage: stale }), buildView('work', { usage: stale })])), false);
    assert.equal(checkHasFreshLimitUsage(buildReport([buildView('default', { usage: undefined })])), false);
    assert.equal(checkHasFreshLimitUsage(buildReport([])), false);
  });

  it('one fresh account among stale ones is enough; a signed-out account\'s figure is not', () => {
    const stale = buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120, isStale: true });
    assert.equal(checkHasFreshLimitUsage(buildReport([buildView('default', { usage: stale }), buildView('work')])), true);
    assert.equal(checkHasFreshLimitUsage(buildReport([buildView('default', { loggedIn: false })])), false);
  });

  it('an account the /limits list keeps off agents does not count', () => {
    const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['default']), disabledNames: new Set() };
    const stale = buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120, isStale: true });
    assert.equal(checkHasFreshLimitUsage(buildReport([buildView('default', { usage: stale }), buildView('work')], { chainScope })), false, 'work is fresh but not offered');
  });

  describe('an API account counts only when a launch would really use it (it is in launchOrder)', () => {
    const stale = buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120, isStale: true });
    const staleWork = buildView('work', { usage: stale });
    const consoleApi = buildView('console', { billing: 'api', usage: undefined });
    const listWithConsole: ClaudeLaunchChainScope = { enabledNames: new Set(['work', 'console']), disabledNames: new Set() };

    it('no /limits list: an API account nobody approved is no figure — with every subscription stale there is nothing fresh', () => {
      const report = buildReport([staleWork, consoleApi]);
      assert.deepEqual(report.launchOrder, ['work']);
      assert.equal(checkHasFreshLimitUsage(report), false);
    });

    it('held off agents (an unproven stop report): the account the list holds is no figure either', () => {
      const report = buildReport([staleWork, { ...consoleApi, agentHoldUntil: inHours(1) }], { chainScope: listWithConsole });
      assert.deepEqual(report.launchOrder, ['work']);
      assert.equal(checkHasFreshLimitUsage(report), false);
    });

    it('credit used up, limited or signed out: no figure', () => {
      for (const patch of [{ creditExhaustedAt: inHours(-1) }, { limitedUntil: inHours(2) }, { loggedIn: false }]) {
        assert.equal(checkHasFreshLimitUsage(buildReport([staleWork, { ...consoleApi, ...patch }], { chainScope: listWithConsole })), false, JSON.stringify(patch));
      }
    });

    it('the list holds it and a launch would use it: a figure, even with every subscription stale', () => {
      const report = buildReport([staleWork, consoleApi], { chainScope: listWithConsole });
      assert.deepEqual(report.launchOrder, ['console', 'work'], 'a stale snapshot still ranks the subscription; only its figure is not fresh');
      assert.equal(checkHasFreshLimitUsage(report), true);
    });
  });

  it('an API-billed account the list holds has no windows by design and counts as a figure', () => {
    const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['console']), disabledNames: new Set() };
    assert.equal(checkHasFreshLimitUsage(buildReport([buildView('console', { billing: 'api', usage: undefined })], { chainScope })), true);
  });
});

describe('buildLimitNoteFingerprint: what counts as a change of the picture', () => {
  const fingerprintOf = (views: readonly ClaudeProfileUsageView[], openCodeUsage: Record<string, OpenCodeProviderUsageRecord> = {}, options: { atMs?: number; chainScope?: ClaudeLaunchChainScope | null } = {}): string =>
    buildLimitNoteFingerprint(buildReport(views, options), openCodeUsage, options.atMs ?? nowMs);

  it('names the recommended account, each offered account in 10-point steps and the ChatGPT step', () => {
    assert.equal(fingerprintOf(twoAccounts(), buildChatGptUsage(40)), 'rec=work|default:2uo|work:6uo|gpt=4');
  });

  it('moves with a 10-point step of an account\'s weekly use — and only then', () => {
    const base = fingerprintOf(twoAccounts(60));
    assert.equal(fingerprintOf(twoAccounts(69)), base, '60 → 69 is the same step');
    assert.notEqual(fingerprintOf(twoAccounts(70)), base, '60 → 70 crosses a step');
    assert.notEqual(fingerprintOf(twoAccounts(59)), base, '60 → 59 crosses a step downwards too');
  });

  it('moves with the account that would be recommended', () => {
    const before = buildReport(twoAccounts());
    const afterViews = [twoAccounts()[0], buildView('work', { usage: buildUsage({ session: 30, weekly: 62, weeklyResetHours: 200 }) })];
    const after = buildReport(afterViews);
    assert.equal(before.recommended, 'work');
    assert.equal(after.recommended, 'default', 'work\'s week now resets after default\'s');
    assert.notEqual(buildLimitNoteFingerprint(before, {}, nowMs), buildLimitNoteFingerprint(after, {}, nowMs));
  });

  it('moves when an account turns limited, and when it turns usable again', () => {
    const [defaultView, workView] = twoAccounts();
    const healthy = fingerprintOf([defaultView, workView]);
    const limited = fingerprintOf([defaultView, { ...workView, limitedUntil: inHours(2) }]);
    assert.notEqual(limited, healthy);
    assert.match(limited, /work:6xo/, 'the account is marked not usable');
    assert.equal(fingerprintOf([defaultView, { ...workView, limitedUntil: inHours(-1) }]), healthy, 'a mark that has run out is no longer a limit');
  });

  it('moves when a five-hour window crosses the 90 % launch ceiling, not below it', () => {
    const withSession = (session: number) => [buildView('default'), buildView('work', { usage: buildUsage({ session, weekly: 62, weeklyResetHours: 43 }) })];
    assert.equal(fingerprintOf(withSession(30)), fingerprintOf(withSession(89)), 'five-hour use below the ceiling is not part of the picture');
    assert.notEqual(fingerprintOf(withSession(89)), fingerprintOf(withSession(90)));
    assert.match(fingerprintOf(withSession(95)), /work:6uf/);
  });

  it('moves with the ChatGPT weekly use in 10-point steps, and when ChatGPT shows up', () => {
    const base = fingerprintOf(twoAccounts(), buildChatGptUsage(40));
    assert.equal(fingerprintOf(twoAccounts(), buildChatGptUsage(49)), base);
    assert.notEqual(fingerprintOf(twoAccounts(), buildChatGptUsage(50)), base);
    assert.notEqual(fingerprintOf(twoAccounts(), {}), base);
    assert.match(fingerprintOf(twoAccounts(), {}), /gpt=-$/);
  });

  it('a stale figure is its own state (`?`), so a refresh after it reads as a change', () => {
    const stale = buildUsage({ session: 30, weekly: 62, weeklyResetHours: 43, isStale: true });
    const withStale = fingerprintOf([buildView('default'), buildView('work', { usage: stale })]);
    assert.match(withStale, /work:\?uo/);
    assert.notEqual(withStale, fingerprintOf(twoAccounts(62)));
    assert.match(fingerprintOf(twoAccounts(), buildChatGptUsage(40, nowMs, true)), /gpt=\?$/);
  });

  it('a window that has reset since it was read reads as 0 %, like the screens', () => {
    const readLongAgo = nowMs - 10 * hourMs;
    const views = [buildView('default', { usage: buildUsage({ session: 10, weekly: 80, weeklyResetHours: 5, atMs: readLongAgo }) })];
    assert.match(fingerprintOf(views), /default:0uo/, 'the weekly window ended 5 h after it was read: 80 % no longer stands');
  });

  it('an API account has no weekly step (`-`) and no account of the /limits list\'s exclusions is named', () => {
    const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['console', 'default']), disabledNames: new Set() };
    const views = [buildView('default'), buildView('work'), buildView('console', { billing: 'api', usage: undefined })];
    const fingerprint = fingerprintOf(views, {}, { chainScope });
    assert.match(fingerprint, /console:-uo/);
    assert.doesNotMatch(fingerprint, /work:/, '`work` is not in the list: agents never go there');
    assert.match(fingerprint, /^rec=console\|/, 'API credit goes first');
  });

  it('nothing usable: `rec=none`', () => {
    const views = [buildView('default', { limitedUntil: inHours(2) })];
    assert.match(fingerprintOf(views), /^rec=none\|default:2xo\|/);
  });
});

describe('buildLimitNoteText', () => {
  const chatGptWeekly40 = buildChatGptUsage(40);

  it('the reminder: the pick with its week and five-hour figures, the next account, the ChatGPT window, the instruction', () => {
    const text = buildLimitNoteText('reminder', buildReport(twoAccounts()), chatGptWeekly40, 'UTC', nowMs);
    assert.equal(text, [
      '[Accounts · 14:05] Next new Claude worker → work (soonest weekly reset): week 62 % used, resets in 1 d 19 h; 5 h 30 %.',
      'Then default (week 20 %, resets in 5 d). ChatGPT: week 40 %, resets in 3 d.',
      'Call claude_profiles right before your next launch or resume you have not asked for yet — the pick moves as limits fill and reset; a worker you already asked for launches from that answer. No reply is needed.',
    ].join('\n'));
    assert.ok(text.startsWith(limitNoteMarker));
  });

  it('the summary: one line of the same figures, marked as a change, with no instruction', () => {
    const laterMs = Date.parse('2026-11-21T16:40:00Z');
    const views = [
      buildView('default', { usage: buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120, atMs: laterMs }) }),
      buildView('work', { usage: buildUsage({ session: 30, weekly: 71, weeklyResetHours: 40, atMs: laterMs }) }),
    ];
    const text = buildLimitNoteText('summary', buildReport(views, { atMs: laterMs }), buildChatGptUsage(55, laterMs), 'UTC', laterMs);
    assert.equal(text, '[Accounts · 16:40 · changed] work 71 % (resets in 1 d 16 h) → next new worker; default 20 % (5 d); ChatGPT 55 % (3 d).');
    assert.equal(text.includes('\n'), false);
    assert.equal(text.includes('claude_profiles'), false, 'the summary leaves the instruction out');
  });

  it('the clock in the header is the instance zone\'s', () => {
    const text = buildLimitNoteText('summary', buildReport(twoAccounts()), {}, 'Asia/Dubai', nowMs);
    assert.ok(text.startsWith('[Accounts · 18:05 · changed]'), text);
  });

  it('names at most three Claude accounts: the pick and the next two in launch rank (the soonest weekly reset first)', () => {
    const views = [
      buildView('default', { usage: buildUsage({ session: 10, weekly: 20, weeklyResetHours: 120 }) }),
      buildView('work', { usage: buildUsage({ session: 30, weekly: 62, weeklyResetHours: 43 }) }),
      buildView('spare', { usage: buildUsage({ session: 5, weekly: 10, weeklyResetHours: 160 }) }),
      buildView('later', { usage: buildUsage({ session: 5, weekly: 10, weeklyResetHours: 20 }) }),
    ];
    const report = buildReport(views);
    assert.equal(report.recommended, 'later');
    const text = buildLimitNoteText('reminder', report, {}, 'UTC', nowMs);
    assert.match(text, /→ later \(soonest weekly reset\):/);
    assert.match(text, /Then work \(week 62 %, resets in 1 d 19 h\), default \(week 20 %, resets in 5 d\)\./, 'work (43 h) before default (120 h); spare (160 h) is the fourth account and is left out');
    assert.doesNotMatch(text, /spare/);
  });

  it('an account without room in its five-hour window is not offered as the next one', () => {
    const views = [
      buildView('default', { usage: buildUsage({ session: 95, weekly: 20, weeklyResetHours: 30 }) }),
      buildView('work', { usage: buildUsage({ session: 30, weekly: 62, weeklyResetHours: 43 }) }),
      buildView('third', { usage: buildUsage({ session: 30, weekly: 10, weeklyResetHours: 100 }) }),
    ];
    const text = buildLimitNoteText('reminder', buildReport(views), {}, 'UTC', nowMs);
    assert.match(text, /→ work \(soonest weekly reset\):/);
    assert.match(text, /Then third \(/);
    assert.doesNotMatch(text, /default/);
  });

  it('a stale figure reads «usage unknown», for the pick, the next account and ChatGPT alike', () => {
    const stale = buildUsage({ session: 30, weekly: 62, weeklyResetHours: 43, isStale: true });
    const views = [buildView('default', { usage: stale }), buildView('work')];
    const reminder = buildLimitNoteText('reminder', buildReport(views), buildChatGptUsage(40, nowMs, true), 'UTC', nowMs);
    assert.match(reminder, /→ default \(soonest weekly reset\): usage unknown\./);
    assert.match(reminder, /Then work \(week 20 %, resets in 5 d\)\. ChatGPT: usage unknown\./);
    const summary = buildLimitNoteText('summary', buildReport(views), buildChatGptUsage(40, nowMs, true), 'UTC', nowMs);
    assert.match(summary, /default usage unknown → next new worker; work 20 % \(5 d\); ChatGPT usage unknown\.$/);
  });

  it('a refused ChatGPT login reads as used up until its reset, not as «usage unknown»; once that passed, its figures count again', () => {
    const stale = buildChatGptUsage(40, nowMs, true);
    const refusedUntil = (until: string) => ({ openai: { ...stale.openai, refusal: { until, loginKey: 'x' } } });
    const refused = refusedUntil(inHours(72));
    assert.match(buildLimitNoteText('reminder', buildReport(twoAccounts()), refused, 'UTC', nowMs), /ChatGPT: at its limit, resets in 3 d\./);
    assert.match(buildLimitNoteText('summary', buildReport(twoAccounts()), refused, 'UTC', nowMs), /; ChatGPT at its limit \(3 d\)\.$/);
    assert.notEqual(buildLimitNoteFingerprint(buildReport(twoAccounts()), refused, nowMs), buildLimitNoteFingerprint(buildReport(twoAccounts()), stale, nowMs));
    assert.match(buildLimitNoteText('reminder', buildReport(twoAccounts()), refusedUntil(inHours(-1)), 'UTC', nowMs), /ChatGPT: usage unknown\./);
  });

  it('no ChatGPT record (or one with no usage) leaves the ChatGPT sentence out', () => {
    const withoutChatGptUsage: Record<string, OpenCodeProviderUsageRecord>[] = [{}, { openai: { authKind: 'apiKey' } }];
    for (const openCodeUsage of withoutChatGptUsage) {
      assert.doesNotMatch(buildLimitNoteText('reminder', buildReport(twoAccounts()), openCodeUsage, 'UTC', nowMs), /ChatGPT/);
      assert.doesNotMatch(buildLimitNoteText('summary', buildReport(twoAccounts()), openCodeUsage, 'UTC', nowMs), /ChatGPT/);
    }
  });

  it('one account and nothing else: no «Then» sentence', () => {
    const text = buildLimitNoteText('reminder', buildReport([buildView('default')]), {}, 'UTC', nowMs);
    assert.equal(text.split('\n').length, 2, 'the pick line and the instruction');
    assert.doesNotMatch(text, /Then/);
  });

  it('a window that has reset since it was read shows 0 % with no countdown', () => {
    const views = [buildView('default', { usage: buildUsage({ session: 10, weekly: 80, weeklyResetHours: 5, atMs: nowMs - 10 * hourMs }) })];
    const text = buildLimitNoteText('reminder', buildReport(views), {}, 'UTC', nowMs);
    assert.match(text, /→ default \(soonest weekly reset\): week 0 % used; 5 h 0 %\./, text);
  });

  it('a weekly window that names no reset shows the percent alone', () => {
    const views = [buildView('default', { usage: buildUsage({ session: 10, weekly: 33, weeklyResetHours: null }) })];
    assert.match(buildLimitNoteText('reminder', buildReport(views), {}, 'UTC', nowMs), /→ default \(soonest weekly reset\): week 33 % used; 5 h 10 %\./);
    assert.match(buildLimitNoteText('summary', buildReport(views), {}, 'UTC', nowMs), / default 33 % → next new worker\.$/);
  });

  it('an API account the list holds goes first and says so, with the credit estimate when the bot has one', () => {
    const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['console', 'default']), disabledNames: new Set() };
    const anchor = { remainingUsd: 61.2, anchoredAt: inHours(-1) };
    const apiView = { ...buildView('console', { billing: 'api', usage: undefined }), creditAnchor: anchor };
    const report = buildReport([buildView('default'), apiView], { chainScope });
    assert.equal(report.recommended, 'console');
    const reminder = buildLimitNoteText('reminder', report, {}, 'UTC', nowMs);
    assert.match(reminder, /→ console \(API credit first, as the \/limits list allows\): ≈ \$61\.20 left\./);
    assert.match(reminder, /Then default \(week 20 %, resets in 5 d\)\./);
    assert.match(buildLimitNoteText('summary', report, {}, 'UTC', nowMs), /console API credit \(≈ \$61\.20 left\) → next new worker; default 20 % \(5 d\)\.$/);
  });

  describe('the accounts after the pick are the launch order — the list `claude_profiles` takes its pick from', () => {
    const consoleApi = buildView('console', { billing: 'api', usage: undefined });
    const second = buildView('console2', { billing: 'api', usage: undefined });

    it('an API account no /limits list holds is never named, though it is signed in', () => {
      const report = buildReport([...twoAccounts(), consoleApi]);
      assert.deepEqual(report.launchOrder, ['work', 'default']);
      const reminder = buildLimitNoteText('reminder', report, {}, 'UTC', nowMs);
      assert.doesNotMatch(reminder, /console/);
      assert.doesNotMatch(buildLimitNoteText('summary', report, {}, 'UTC', nowMs), /console/);
      assert.doesNotMatch(buildLimitNoteText('reminder', buildReport([...twoAccounts().map((view) => ({ ...view, usage: undefined })), consoleApi]), {}, 'UTC', nowMs), /console/);
    });

    it('an API account the list holds but kept off agents is not named', () => {
      const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['work', 'default', 'console']), disabledNames: new Set() };
      const report = buildReport([...twoAccounts(), { ...consoleApi, agentHoldUntil: inHours(1) }], { chainScope });
      assert.doesNotMatch(buildLimitNoteText('reminder', report, {}, 'UTC', nowMs), /console/);
    });

    it('two API accounts the list holds go first in the list\'s order, before the subscriptions — as the pick has them', () => {
      const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['console', 'console2', 'work', 'default']), disabledNames: new Set() };
      const report = buildReport([...twoAccounts(), second, consoleApi], { chainScope });
      assert.deepEqual(report.launchOrder, ['console', 'console2', 'work', 'default']);
      const text = buildLimitNoteText('reminder', report, {}, 'UTC', nowMs);
      assert.match(text, /→ console \(API credit first, as the \/limits list allows\)\.\n/);
      assert.match(text, /\nThen console2 \(API credit\), work \(week 62 %, resets in 1 d 19 h\)\.\n/, 'the second API account, then the soonest reset; default is the fourth account');
      assert.match(buildLimitNoteText('summary', report, {}, 'UTC', nowMs), /console API credit → next new worker; console2 API credit; work 62 % \(1 d 19 h\)\.$/);
    });

    it('a report built for a model names what that model\'s launch would use: an account whose Fable window is full is left out of a Fable report', () => {
      const fableFull = buildView('fableFull', {
        usage: { ...buildUsage({ session: 5, weekly: 10, weeklyResetHours: 20 }), buckets: [
          { kind: 'session', percent: 5, resetsAt: inHours(3), scopeModel: null },
          { kind: 'weekly_all', percent: 10, resetsAt: inHours(20), scopeModel: null },
          { kind: 'weekly_scoped', percent: 100, resetsAt: inHours(30), scopeModel: 'Fable' },
        ] },
      });
      const views = [...twoAccounts(), fableFull];
      assert.match(buildLimitNoteText('reminder', buildReport(views), {}, 'UTC', nowMs), /→ fableFull/, 'any other model may use it, and it resets first');
      const forFable = buildReport(views, { model: 'fable' });
      assert.deepEqual(forFable.launchOrder, ['work', 'default']);
      assert.doesNotMatch(buildLimitNoteText('reminder', forFable, {}, 'UTC', nowMs), /fableFull/);
    });
  });

  it('says why the pick is the pick, in the words `claude_profiles` opens its answer with', () => {
    const reminder = buildLimitNoteText('reminder', buildReport(twoAccounts()), {}, 'UTC', nowMs);
    assert.match(reminder, /→ work \(soonest weekly reset\):/);
    const chainScope: ClaudeLaunchChainScope = { enabledNames: new Set(['console', 'default']), disabledNames: new Set() };
    const withApiCredit = buildLimitNoteText('reminder', buildReport([buildView('default'), buildView('console', { billing: 'api', usage: undefined })], { chainScope }), {}, 'UTC', nowMs);
    assert.match(withApiCredit, /^\[Accounts · 14:05\] Next new Claude worker → console \(API credit first, as the \/limits list allows\)\.\n/, 'no credit figure: the reason is the whole statement');
  });

  describe('the clock in the header (the instance zone through the shared wall-clock helpers)', () => {
    it('a zone with a half-hour offset, and the first minutes after midnight (00:30, never 24:30)', () => {
      const header = (timezone: string, atMs: number) => `${buildLimitNoteText('summary', buildReport(twoAccounts(), { atMs }), {}, timezone, atMs).split(']')[0]}]`;
      assert.equal(header('Asia/Kolkata', nowMs), '[Accounts · 19:35 · changed]');
      assert.equal(header('Asia/Dubai', Date.parse('2026-11-21T20:30:00Z')), '[Accounts · 00:30 · changed]');
      assert.equal(header('UTC', Date.parse('2026-11-21T23:59:40Z')), '[Accounts · 23:59 · changed]', 'seconds are cut, not rounded up into the next minute');
    });
  });

  it('nothing usable: says so and, when an account names a time, what frees up first', () => {
    const views = [buildView('default', { limitedUntil: inHours(3) })];
    const report = buildReport(views);
    assert.equal(report.recommended, null);
    assert.match(buildLimitNoteText('reminder', report, {}, 'UTC', nowMs), /^\[Accounts · 14:05\] No Claude account can take a new worker now; default frees up in 3 h\.\n/);
    assert.match(buildLimitNoteText('summary', report, {}, 'UTC', nowMs), /\] no Claude account can take a new worker now\.$/);
    const noTime = buildReport([buildView('default', { loggedIn: false })]);
    assert.match(buildLimitNoteText('reminder', noTime, {}, 'UTC', nowMs), /No Claude account can take a new worker now\.\n/);
  });

  it('the notes stay short: about 75 tokens for the reminder, 35 for the summary (a word is under 2 tokens)', () => {
    const reminder = buildLimitNoteText('reminder', buildReport(twoAccounts()), chatGptWeekly40, 'UTC', nowMs);
    const summary = buildLimitNoteText('summary', buildReport(twoAccounts()), chatGptWeekly40, 'UTC', nowMs);
    assert.ok(reminder.length < 460, `${reminder.length} characters`);
    assert.ok(summary.length < 160, `${summary.length} characters`);
  });
});

describe('the record after each thing that can happen to a conversation', () => {
  const before: LimitNoteRecord = { lastNoteAt: 1, fingerprint: 'rec=old', lastOrchestratedAt: 2, lastProfilesCallAt: 3 };

  it('a note: its time and the picture it showed; the orchestration mark and the last call stay', () => {
    assert.deepEqual(getLimitNoteRecordAfterNote(before, { atMs: nowMs, fingerprint: 'rec=new' }), { lastNoteAt: nowMs, fingerprint: 'rec=new', lastOrchestratedAt: 2, lastProfilesCallAt: 3 });
    assert.deepEqual(getLimitNoteRecordAfterNote(undefined, { atMs: nowMs, fingerprint: 'rec=new' }), { lastNoteAt: nowMs, fingerprint: 'rec=new' }, 'a conversation with no record yet');
  });

  it('a note taken earlier and delivered now: recorded like any note — unless a newer look or note was recorded since it was taken, which it must never roll back', () => {
    const takenAtMs = 100;
    const input = { atMs: 500, takenAtMs, fingerprint: 'rec=taken' };
    assert.deepEqual(getLimitNoteRecordAfterDeliveredNote(before, input), { lastNoteAt: 500, fingerprint: 'rec=taken', lastOrchestratedAt: 2, lastProfilesCallAt: 3 }, 'nothing newer since the take: as a note');
    assert.deepEqual(getLimitNoteRecordAfterDeliveredNote(undefined, input), { lastNoteAt: 500, fingerprint: 'rec=taken' });
    const looked: LimitNoteRecord = { ...before, lastProfilesCallAt: 300, fingerprint: 'rec=looked' };
    assert.equal(getLimitNoteRecordAfterDeliveredNote(looked, input), looked, 'the agent called claude_profiles after the take: it holds the newer picture');
    const noted: LimitNoteRecord = { ...before, lastNoteAt: 300, fingerprint: 'rec=noted' };
    assert.equal(getLimitNoteRecordAfterDeliveredNote(noted, input), noted, 'a newer note (a send result\'s summary) was recorded: its picture stands');
    const sameInstant: LimitNoteRecord = { ...before, lastProfilesCallAt: takenAtMs };
    assert.equal(getLimitNoteRecordAfterDeliveredNote(sameInstant, input).fingerprint, 'rec=taken', 'a stamp AT the take is not newer than it');
  });

  it('a `claude_profiles` call: it looked and it orchestrates, and holds the picture of the answer; the last note\'s time stays', () => {
    assert.deepEqual(getLimitNoteRecordAfterProfilesCall(before, { atMs: nowMs, fingerprint: 'rec=new' }), { lastNoteAt: 1, fingerprint: 'rec=new', lastOrchestratedAt: nowMs, lastProfilesCallAt: nowMs });
    assert.deepEqual(getLimitNoteRecordAfterProfilesCall(undefined, { atMs: nowMs, fingerprint: 'x' }), { fingerprint: 'x', lastOrchestratedAt: nowMs, lastProfilesCallAt: nowMs });
  });

  it('a worker watch: only the orchestration mark moves — it was not a look', () => {
    assert.deepEqual(getLimitNoteRecordAfterWorkerWatch(before, nowMs), { ...before, lastOrchestratedAt: nowMs });
    assert.deepEqual(getLimitNoteRecordAfterWorkerWatch(undefined, nowMs), { lastOrchestratedAt: nowMs });
  });
});
