/**
 * Test case: N/A — Charness has no Jira tracker
 *
 * @description The schedule re-base that runs when the operator changes the
 * instance timezone (`scheduler/timezoneRecompute.ts`).
 *
 * Load-bearing intent (per `.claude/rules/tests.md`):
 * - THE trap: the engine's boot replay (`rearmAll`) arms from the STORED
 *   `nextRunAt` and treats a past one as a MISSED run — it announces, pins and
 *   delivers a catch-up. A zone change routinely leaves stored `nextRunAt`
 *   values in the past, so reusing `rearmAll` would spam bogus "missed at
 *   HH:MM" runs into every topic. The first two tests are a deliberate
 *   CONTRAST: the same state fires a catch-up under `rearmAll` and fires
 *   NOTHING under the recompute. Without the contrast, "no delivery" could
 *   pass vacuously on a state that was never catch-up-eligible.
 * - wall clock is PRESERVED across the change: a 09:00 cron stays 09:00 in the
 *   new zone rather than drifting by the offset delta.
 * - an expired one-shot is DROPPED (it has no future instant, so it cannot be
 *   armed and must not linger as a husk) — the same rule the rebind path uses.
 * - at a boot whose clock is not the one its `TZ` once gave (TGC-137) a job still to come keeps its day and hour on that clock before its
 *   first run (an hour already past is made up once, a day already done does not come twice), while a run missed in the downtime stays
 *   owed; it happens at every such boot, so on the moved schedules nothing is written.
 * - PAUSED jobs are recomputed too but stay disarmed: skipping them would leave
 *   a stale pre-change instant that a later resume would arm.
 *
 * The clock and timer queue are injected fakes, so nothing waits on wall time.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StateStore } from '../state';
import type { SessionKey } from '../sessionKey';
import { createSchedulerEngine } from '../scheduler/engine';
import { createScheduleForThread } from '../scheduler/store';
import { moveFutureRunsToCurrentClock, recomputeSchedulesForTimezoneChange } from '../scheduler/timezoneRecompute';
import type { DeliveryOutcome, FireContext, ScheduleRecord, ScheduleSpec } from '../scheduler/types';
import type { ScheduleRunRecord } from '../scheduler/runLedger';
import { applyProcessTimezone } from '../utils/timezone';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { removeStoreFolder } from './stateStoreTestKit';

const thread: SessionKey = makeTelegramKey(-1001111111111, 11);
const everyMorningAtNine: ScheduleSpec = { kind: 'cron', cronExpr: '0 9 * * *' };

/** How far in the past a stored `nextRunAt` is put to make it catch-up eligible. */
const staleRunOffsetMs = 30 * 60 * 1000;

function createFakeClock(startMs: number) {
  let nowMs = startMs;
  let nextId = 1;
  const pending = new Map<number, { callback: () => void; dueAt: number }>();

  return {
    now: () => nowMs,
    setTimeoutFn(callback: () => void, delayMs: number): NodeJS.Timeout {
      const id = nextId;
      nextId += 1;
      pending.set(id, { callback, dueAt: nowMs + delayMs });
      return { unref() {}, [Symbol.toPrimitive]: () => id } as unknown as NodeJS.Timeout;
    },
    clearTimeoutFn(handle: NodeJS.Timeout): void {
      pending.delete(Number(handle as unknown as number));
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

function createCaptures() {
  const deliverCalls: Array<{ job: ScheduleRecord; fireContext: FireContext }> = [];
  const ledgerRecords: ScheduleRunRecord[] = [];
  return {
    deliverCalls,
    ledgerRecords,
    ledger: { append: (record: ScheduleRunRecord) => ledgerRecords.push(record) },
    deliver: (job: ScheduleRecord, fireContext: FireContext): Promise<DeliveryOutcome> => {
      deliverCalls.push({ job: { ...job }, fireContext: { ...fireContext } });
      return Promise.resolve({ status: 'delivered' });
    },
  };
}

describe('the schedules when the zone changes', () => {
  let dataDir: string;
  let fakeHome: string;
  let originalHome: string | undefined;
  let stores: StateStore[] = [];

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-tz-recompute-'));
    dataDir = path.join(fakeHome, '.charness');
    fs.mkdirSync(dataDir, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
  });

  afterEach(async () => {
    applyProcessTimezone(null);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeStoreFolder(fakeHome, stores);
    stores = [];
  });

  async function newStore(): Promise<StateStore> {
    const store = new StateStore(dataDir, { saveDebounceMs: 5 });
    stores.push(store);
    await store.init();
    return store;
  }

  /**
   * Persist one job whose stored `nextRunAt` already lies in the past — the
   * exact state a zone change produces, and the state `rearmAll` reads as a
   * missed run.
   */
  async function seedStaleJob(store: StateStore, nowMs: number, overrides: Partial<ScheduleRecord> = {}) {
    const created = await createScheduleForThread(store, {
      threadKey: thread, name: 'morning digest', spec: everyMorningAtNine,
      prompt: 'digest', createdBy: 'user', nowMs,
    });
    assert.ok(created.ok);
    const stale: ScheduleRecord = {
      ...created.record,
      nextRunAt: nowMs - staleRunOffsetMs,
      ...overrides,
    };
    await store.upsertSchedule(stale);
    await store.flush();
    return stale;
  }

  it('CONTRAST: rearmAll fires a bogus catch-up for the same stale state', async () => {
    // This is the behaviour the recompute exists to avoid. If this ever stops
    // firing, the next test's "no delivery" assertion would become vacuous.
    const store = await newStore();
    const nowMs = Date.UTC(2026, 8, 14, 12, 0, 0);
    await seedStaleJob(store, nowMs);

    const clock = createFakeClock(nowMs);
    const caps = createCaptures();
    const engine = createSchedulerEngine({
      store, ledger: caps.ledger, deliver: caps.deliver,
      now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
    });

    engine.rearmAll();
    await engine.whenIdle();

    assert.equal(caps.deliverCalls.length, 1, 'rearmAll DOES fire on a past nextRunAt');
    assert.equal(caps.deliverCalls[0].fireContext.kind, 'catch-up');
  });

  it('recomputes and re-arms without firing a single catch-up', async () => {
    const store = await newStore();
    const nowMs = Date.UTC(2026, 8, 14, 12, 0, 0);
    const stale = await seedStaleJob(store, nowMs);

    const clock = createFakeClock(nowMs);
    const caps = createCaptures();
    const engine = createSchedulerEngine({
      store, ledger: caps.ledger, deliver: caps.deliver,
      now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
    });

    const result = await recomputeSchedulesForTimezoneChange({ store, engine, now: clock.now });

    assert.equal(caps.deliverCalls.length, 0, 'NO catch-up announcement may reach the topic');
    assert.equal(caps.ledgerRecords.length, 0, 'and nothing is recorded as a run');
    assert.deepEqual(result, { recomputed: 1, removed: 0 });

    const fresh = store.getSchedules()[stale.id];
    assert.ok(fresh.nextRunAt !== null);
    assert.ok(fresh.nextRunAt > nowMs, 'nextRunAt moved strictly into the future');
    assert.notEqual(fresh.nextRunAt, stale.nextRunAt, 'the stale instant was replaced');
    assert.equal(clock.pendingCount, 1, 'the job is armed again');
  });

  it('a boot on another clock: the FIRST run is at 09:00 of that clock already, a run missed in the downtime is still made up, and the next boot changes nothing', async () => {
    const store = await newStore();
    const nowMs = Date.UTC(2026, 8, 14, 3, 0, 0);
    applyProcessTimezone('UTC');
    const missed = await seedStaleJob(store, nowMs);
    const missedOnce = await seedStaleJob(store, nowMs, { spec: { kind: 'once', onceAtIso: new Date(nowMs - staleRunOffsetMs).toISOString() } });
    const created = await createScheduleForThread(store, { threadKey: thread, name: 'daily', spec: everyMorningAtNine, prompt: 'digest', createdBy: 'user', nowMs });
    const appointment = await createScheduleForThread(store, { threadKey: thread, name: 'call', spec: { kind: 'once', onceAtIso: '2026-09-14T12:00:00Z' }, prompt: 'call', createdBy: 'user', nowMs });
    assert.ok(created.ok && appointment.ok);
    assert.equal(created.record.nextRunAt, Date.UTC(2026, 8, 14, 9, 0, 0), 'baseline: 09:00 on the old clock');

    applyProcessTimezone('Asia/Dubai');
    await moveFutureRunsToCurrentClock(store, nowMs);

    const moved = store.getSchedules();
    assert.equal(moved[created.record.id].nextRunAt, Date.UTC(2026, 8, 14, 5, 0, 0), '09:00 at UTC+4, today');
    assert.deepEqual(moved[appointment.record.id], appointment.record, 'an instant is the same on every clock');
    assert.deepEqual(moved[missed.id], missed, 'the boot replay makes this one up');
    assert.deepEqual(moved[missedOnce.id], missedOnce, 'and this one, which a recompute would drop');

    await moveFutureRunsToCurrentClock(store, nowMs + 1000);
    assert.equal(store.getSchedules()[created.record.id], moved[created.record.id], 'the same clock: nothing written');
  });

  /** A daily 09:00 job stored on the UTC clock at `storedAtMs`, then a boot at `bootMs` on the clock of `timezone`: its next run after the boot, and the runs it made. */
  async function bootOnCorrectedClock(timezone: string, storedAtMs: number, bootMs: number) {
    const store = await newStore();
    applyProcessTimezone('UTC');
    const created = await createScheduleForThread(store, { threadKey: thread, name: 'daily', spec: everyMorningAtNine, prompt: 'digest', createdBy: 'user', nowMs: storedAtMs });
    assert.ok(created.ok);
    applyProcessTimezone(timezone);
    const caps = createCaptures();
    for (const nowMs of [bootMs, bootMs + 60_000]) {
      const clock = createFakeClock(nowMs);
      const engine = createSchedulerEngine({
        store, ledger: caps.ledger, deliver: caps.deliver,
        now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
      });
      await moveFutureRunsToCurrentClock(store, nowMs);
      engine.rearmAll();
      await engine.whenIdle();
    }
    return { nextRunAt: store.getSchedules()[created.record.id].nextRunAt, fires: caps.deliverCalls.map(({ fireContext }) => fireContext) };
  }

  it('ahead of UTC, a boot between the day\'s hour and the old clock\'s: the day\'s run is made up once, not skipped, and the next boot does not repeat it', async () => {
    const { nextRunAt, fires } = await bootOnCorrectedClock('Asia/Dubai', Date.UTC(2026, 8, 13, 12, 0, 0), Date.UTC(2026, 8, 14, 8, 0, 0));
    assert.deepEqual(fires, [{ kind: 'catch-up', missedAtMs: Date.UTC(2026, 8, 14, 5, 0, 0) }], '09:00 at UTC+4, three hours before the boot');
    assert.equal(nextRunAt, Date.UTC(2026, 8, 15, 5, 0, 0));
  });

  it('a PAUSED job whose hour is past already on the new clock goes to its next run: resumed later, it makes nothing up', async () => {
    const store = await newStore();
    applyProcessTimezone('UTC');
    const created = await createScheduleForThread(store, { threadKey: thread, name: 'daily', spec: everyMorningAtNine, prompt: 'digest', createdBy: 'user', nowMs: Date.UTC(2026, 8, 13, 12, 0, 0) });
    assert.ok(created.ok);
    await store.upsertSchedule({ ...created.record, isPaused: true });
    applyProcessTimezone('Asia/Dubai');
    await moveFutureRunsToCurrentClock(store, Date.UTC(2026, 8, 14, 8, 0, 0));
    assert.equal(store.getSchedules()[created.record.id].nextRunAt, Date.UTC(2026, 8, 15, 5, 0, 0));
  });

  it('behind UTC, a boot after the day\'s run came at the old hour: it does not come a second time that day', async () => {
    const { nextRunAt, fires } = await bootOnCorrectedClock('Etc/GMT+5', Date.UTC(2026, 8, 14, 9, 0, 1), Date.UTC(2026, 8, 14, 12, 0, 0));
    assert.deepEqual(fires, []);
    assert.equal(nextRunAt, Date.UTC(2026, 8, 15, 14, 0, 0), '09:00 at UTC-5 of the next day');
  });

  it('a job that runs several times a day goes on with its next run from now, with none left out and none made up', async () => {
    const store = await newStore();
    const cases = [
      { cronExpr: '0 */2 * * *', timezone: 'Etc/GMT+5', bootMs: Date.UTC(2026, 8, 14, 10, 30, 0), nextRunAt: Date.UTC(2026, 8, 14, 11, 0, 0) }, // 05:30 there → 06:00
      { cronExpr: '0 * * * *', timezone: 'Asia/Kolkata', bootMs: Date.UTC(2026, 8, 14, 11, 10, 0), nextRunAt: Date.UTC(2026, 8, 14, 11, 30, 0) }, // 16:40 there → 17:00
      { cronExpr: '0 9,18 * * *', timezone: 'Asia/Dubai', bootMs: Date.UTC(2026, 8, 14, 8, 0, 0), nextRunAt: Date.UTC(2026, 8, 14, 14, 0, 0) }, // 12:00 there → 18:00
      // The run stored on the old clock is one of the job's on this one too, but not the next: 12:00 and 18:00 there.
      { cronExpr: '0 9-17 * * 1-5', timezone: 'Europe/Moscow', bootMs: Date.UTC(2026, 8, 14, 5, 0, 0), nextRunAt: Date.UTC(2026, 8, 14, 6, 0, 0) }, // 8:00 there → 9:00
      { cronExpr: '0 9,18 * * *', timezone: 'Asia/Tokyo', bootMs: Date.UTC(2026, 8, 13, 23, 0, 0), nextRunAt: Date.UTC(2026, 8, 14, 0, 0, 0) }, // 8:00 there → 9:00
    ];
    for (const { cronExpr, timezone, bootMs, nextRunAt } of cases) {
      applyProcessTimezone('UTC');
      const created = await createScheduleForThread(store, { threadKey: thread, name: cronExpr, spec: { kind: 'cron', cronExpr }, prompt: 'look', createdBy: 'user', nowMs: bootMs });
      assert.ok(created.ok);
      applyProcessTimezone(timezone);
      await moveFutureRunsToCurrentClock(store, bootMs);
      const moved = store.getSchedules()[created.record.id];
      assert.equal(moved.nextRunAt, nextRunAt, `${cronExpr} in ${timezone}`);
      await moveFutureRunsToCurrentClock(store, bootMs + 1000);
      assert.equal(store.getSchedules()[created.record.id], moved, `${cronExpr} in ${timezone}: the next boot writes nothing`);
      await store.removeSchedule(created.record.id);
    }
  });

  it('preserves wall clock: a 09:00 cron stays 09:00 in the new zone', async () => {
    const store = await newStore();
    const nowMs = Date.UTC(2026, 8, 14, 12, 0, 0);

    applyProcessTimezone('UTC');
    const created = await createScheduleForThread(store, {
      threadKey: thread, name: 'morning digest', spec: everyMorningAtNine,
      prompt: 'digest', createdBy: 'user', nowMs,
    });
    assert.ok(created.ok);
    assert.equal(
      new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', hourCycle: 'h23' })
        .format(new Date(created.record.nextRunAt ?? 0)),
      '09',
      'baseline: 09:00 UTC under the old zone',
    );

    // The operator moves the instance to a zone three hours ahead.
    applyProcessTimezone('Europe/Moscow');

    const clock = createFakeClock(nowMs);
    const caps = createCaptures();
    const engine = createSchedulerEngine({
      store, ledger: caps.ledger, deliver: caps.deliver,
      now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
    });
    await recomputeSchedulesForTimezoneChange({ store, engine, now: clock.now });

    const fresh = store.getSchedules()[created.record.id];
    assert.ok(fresh.nextRunAt !== null);
    assert.equal(
      new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', hourCycle: 'h23' })
        .format(new Date(fresh.nextRunAt)),
      '09',
      'the job still fires at 09:00 — now the operator\'s 09:00, not the host\'s',
    );
    assert.notEqual(fresh.nextRunAt, created.record.nextRunAt, 'the absolute instant moved');
    assert.equal(caps.deliverCalls.length, 0, 'still no catch-up');
  });

  it('drops an expired one-shot instead of leaving an unarmable husk', async () => {
    const store = await newStore();
    const nowMs = Date.UTC(2026, 8, 14, 12, 0, 0);
    const created = await createScheduleForThread(store, {
      threadKey: thread, name: 'one shot',
      spec: { kind: 'once', onceAtIso: new Date(nowMs + 60 * 60 * 1000).toISOString() },
      prompt: 'ping', createdBy: 'user', nowMs,
    });
    assert.ok(created.ok);

    const clock = createFakeClock(nowMs);
    const caps = createCaptures();
    const engine = createSchedulerEngine({
      store, ledger: caps.ledger, deliver: caps.deliver,
      now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
    });
    engine.armJob(created.record);
    assert.equal(clock.pendingCount, 1, 'armed before the change');

    // Recompute from an instant AFTER the one-shot's moment: there is no future
    // occurrence left for it.
    const laterMs = nowMs + 2 * 60 * 60 * 1000;
    const result = await recomputeSchedulesForTimezoneChange({
      store, engine, now: () => laterMs,
    });

    assert.deepEqual(result, { recomputed: 0, removed: 1 });
    assert.equal(store.getSchedules()[created.record.id], undefined, 'the record is gone');
    assert.equal(clock.pendingCount, 0, 'and its timer was disarmed');
    assert.equal(caps.deliverCalls.length, 0, 'an expired one-shot is dropped, never fired');
  });

  it('recomputes a PAUSED job too, but leaves it disarmed', async () => {
    const store = await newStore();
    const nowMs = Date.UTC(2026, 8, 14, 12, 0, 0);
    const stale = await seedStaleJob(store, nowMs, { isPaused: true, pauseReason: 'unbound' });

    const clock = createFakeClock(nowMs);
    const caps = createCaptures();
    const engine = createSchedulerEngine({
      store, ledger: caps.ledger, deliver: caps.deliver,
      now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
    });

    const result = await recomputeSchedulesForTimezoneChange({ store, engine, now: clock.now });
    assert.equal(result.recomputed, 1, 'a paused job is still re-based');

    const fresh = store.getSchedules()[stale.id];
    assert.ok(fresh.nextRunAt !== null && fresh.nextRunAt > nowMs, 'its stale instant was replaced');
    assert.equal(fresh.isPaused, true, 'the pause itself is untouched');
    assert.equal(fresh.pauseReason, 'unbound');
    assert.equal(clock.pendingCount, 0, 'a paused job must NOT be armed');
    assert.equal(caps.deliverCalls.length, 0);
  });

  it('is a no-op with no schedules', async () => {
    const store = await newStore();
    const clock = createFakeClock(Date.UTC(2026, 8, 14, 12, 0, 0));
    const caps = createCaptures();
    const engine = createSchedulerEngine({
      store, ledger: caps.ledger, deliver: caps.deliver,
      now: clock.now, setTimeoutFn: clock.setTimeoutFn, clearTimeoutFn: clock.clearTimeoutFn,
    });
    assert.deepEqual(
      await recomputeSchedulesForTimezoneChange({ store, engine, now: clock.now }),
      { recomputed: 0, removed: 0 },
    );
  });
});
