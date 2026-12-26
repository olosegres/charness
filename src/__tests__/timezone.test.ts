/**
 * Test case: N/A — Charness has no Jira tracker
 *
 * @description The instance timezone core: validation, canonicalization, the
 * picker's zone catalog, wall-clock formatting, and the process apply.
 *
 * Load-bearing intent (per `.claude/rules/tests.md`):
 * - `applyProcessTimezone` really RE-BASES `Date`/`Intl` at runtime. The whole
 *   feature rests on that Node behaviour, and the risk register says to assert
 *   it rather than trust it: if assigning `process.env.TZ` stopped taking
 *   effect mid-process, `/timezone` would silently do nothing and only the
 *   next restart would apply a change.
 * - a reset restores the process to EXACTLY its launch environment, which is
 *   what makes `/timezone auto` return to the host zone.
 * - an invalid zone is REJECTED (never persisted), while a fixed `±HH:MM`
 *   offset is ACCEPTED — that asymmetry is a locked decision, not an accident.
 * - formatting reports the zone's OWN clock, not the host's: a formatter that
 *   quietly ignored `timeZone` would render a plausible-looking but wrong
 *   confirmation, which is the one thing the confirmation exists to prevent.
 * - a launch `TZ` that names no zone (empty, a typo) counts as not set, for the
 *   name AND the clock; the bare POSIX offsets Node runs on keep their clock.
 *   `/status` on an instance started so: `telegramCommandsE2e.test.ts`.
 */

import { test, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  applyProcessTimezone,
  checkIsApplicableTimezone,
  checkIsFixedOffsetZone,
  getProcessTimezoneValue,
  checkIsValidTimezone,
  formatZoneNow,
  formatZoneNowWithDate,
  getCanonicalTimezone,
  getEffectiveTimezone,
  getEpochMsOfZonedWallClock,
  getZoneOffsetMsAt,
  getZonedWallClock,
  getHostTimezone,
  getTimezoneRegion,
  getTimezonesForRegion,
  listTimezoneRegions,
} from '../utils/timezone';

/** A fixed instant so every formatting assertion is deterministic. */
const referenceInstantMs = Date.UTC(2026, 8, 14, 15, 42, 7);

afterEach(() => {
  // Never leak a timezone into a sibling test in the same process.
  applyProcessTimezone(null);
});

test('checkIsValidTimezone accepts IANA names and fixed offsets, rejects nonsense', () => {
  assert.equal(checkIsValidTimezone('Europe/Moscow'), true);
  assert.equal(checkIsValidTimezone('America/Argentina/Buenos_Aires'), true);
  assert.equal(checkIsValidTimezone('UTC'), true);
  // Accepted deliberately: Intl treats an offset as a real zone. The DST
  // downside is surfaced as a warning rather than a rejection.
  assert.equal(checkIsValidTimezone('+04:00'), true);

  assert.equal(checkIsValidTimezone('Bogus/Zone'), false);
  assert.equal(checkIsValidTimezone('Europe/Moscowww'), false);
  assert.equal(checkIsValidTimezone(''), false);
  assert.equal(checkIsValidTimezone('   '), false);
});

test('getCanonicalTimezone normalizes spelling so one stable form is stored', () => {
  // What the operator types must not become what is persisted: `europe/moscow`
  // and `Europe/Moscow` are the same zone and have to compare equal later (the
  // picker's ✓ placement is a string comparison against the stored value).
  assert.equal(getCanonicalTimezone('europe/moscow'), 'Europe/Moscow');
  assert.equal(getCanonicalTimezone('Europe/Moscow'), 'Europe/Moscow');
  assert.equal(getCanonicalTimezone('+0400'), '+04:00');
  assert.equal(getCanonicalTimezone('Bogus/Zone'), null);
});

test('checkIsFixedOffsetZone separates offsets from real regions', () => {
  assert.equal(checkIsFixedOffsetZone('+04:00'), true);
  assert.equal(checkIsFixedOffsetZone('-03:30'), true);
  assert.equal(checkIsFixedOffsetZone('+05'), true);
  assert.equal(checkIsFixedOffsetZone('Europe/Moscow'), false);
  assert.equal(checkIsFixedOffsetZone('UTC'), false);
});

test('the zone catalog exposes exactly the IANA regions, sorted', () => {
  const regions = listTimezoneRegions();
  assert.deepEqual(regions, [...regions].sort(), 'regions must be sorted');
  assert.deepEqual(regions, [
    'Africa', 'America', 'Antarctica', 'Arctic', 'Asia',
    'Atlantic', 'Australia', 'Europe', 'Indian', 'Pacific',
  ]);
});

test('getTimezonesForRegion returns that region only, sorted, and never throws', () => {
  const europe = getTimezonesForRegion('Europe');
  assert.ok(europe.includes('Europe/Moscow'));
  assert.ok(europe.includes('Europe/London'));
  assert.ok(europe.every((zone) => zone.startsWith('Europe/')), 'no foreign region leaked in');
  assert.deepEqual(europe, [...europe].sort(), 'zones must be sorted');

  // A stale callback can name a region that no longer resolves — that must be
  // an empty page, not an exception inside a Telegram handler.
  assert.deepEqual(getTimezonesForRegion('Nowhere'), []);
});

test('getTimezoneRegion reads the region off a zone name', () => {
  assert.equal(getTimezoneRegion('Europe/Moscow'), 'Europe');
  assert.equal(getTimezoneRegion('America/Argentina/Buenos_Aires'), 'America');
  // A fixed offset belongs to no region — so no region button gets a ✓.
  assert.equal(getTimezoneRegion('+04:00'), null);
  assert.equal(getTimezoneRegion('UTC'), null);
});

test('formatZoneNow renders the ZONE\'s own wall clock and offset', () => {
  // 15:42 UTC is 18:42 in Moscow (+03:00) and 21:12 in Kolkata (+05:30).
  assert.equal(formatZoneNow('UTC', referenceInstantMs), '15:42 (+00:00)');
  assert.equal(formatZoneNow('Europe/Moscow', referenceInstantMs), '18:42 (+03:00)');
  assert.equal(formatZoneNow('Asia/Kolkata', referenceInstantMs), '21:12 (+05:30)');
  assert.equal(formatZoneNow('+04:00', referenceInstantMs), '19:42 (+04:00)');
});

test('formatZoneNowWithDate carries the calendar day the zone is actually on', () => {
  assert.equal(formatZoneNowWithDate('Europe/Moscow', referenceInstantMs), '2026-09-14 18:42 (+03:00)');
  // Far enough east that the same instant is already the NEXT day — exactly the
  // mistake the picker header's date is there to make visible.
  assert.equal(formatZoneNowWithDate('Pacific/Auckland', referenceInstantMs), '2026-09-15 03:42 (+12:00)');
});

test('getEffectiveTimezone falls back to the host zone when nothing is stored', () => {
  assert.equal(getEffectiveTimezone('Europe/Moscow'), 'Europe/Moscow');
  assert.equal(getEffectiveTimezone(null), getHostTimezone());
});

type TimezoneModule = typeof import('../utils/timezone');

/** Runs `check` with the module as a bot launched with this `TZ` loads it (`undefined`: none), after the boot's apply of `storedTimezone`. */
function runLaunchedWith(launchTimezoneEnv: string | undefined, storedTimezone: string | null, check: (timezone: TimezoneModule) => void): void {
  const modulePath = require.resolve('../utils/timezone');
  const loadedModule = require.cache[modulePath];
  const envBefore = process.env.TZ;
  const setEnv = (value: string | undefined): void => {
    if (value === undefined) delete process.env.TZ;
    else process.env.TZ = value;
  };
  try {
    setEnv(launchTimezoneEnv);
    delete require.cache[modulePath];
    const timezone: TimezoneModule = require('../utils/timezone');
    assert.equal(process.env.TZ, launchTimezoneEnv, 'loading the module changes nothing in the process');
    timezone.applyProcessTimezone(storedTimezone);
    check(timezone);
  } finally {
    require.cache[modulePath] = loadedModule;
    setEnv(envBefore);
  }
}

/** The machine's own zone: what a bot launched without `TZ` runs in. */
function readMachineTimezone(): string {
  let machineTimezone = '';
  runLaunchedWith(undefined, null, (timezone) => {
    machineTimezone = timezone.getHostTimezone();
  });
  return machineTimezone;
}

test('launched with an empty or unknown TZ, the bot runs in the machine\'s own zone, as with none: every screen has a zone it can format in (TGC-137)', () => {
  const machineTimezone = readMachineTimezone();
  for (const launchTimezoneEnv of ['', ' ', ':', 'Europe/Berln', 'XXX', 'UTC-25']) {
    runLaunchedWith(launchTimezoneEnv, null, (timezone) => {
      const label = JSON.stringify(launchTimezoneEnv);
      const zone = timezone.getEffectiveTimezone(null);
      assert.equal(zone, machineTimezone, label);
      assert.equal(timezone.getHostTimezone(), machineTimezone, label);
      assert.equal(new Date(referenceInstantMs).getHours(), timezone.getZonedWallClock(zone, referenceInstantMs).hour, `${label}: the clock the schedules run on is the zone the screens name`);
      assert.match(timezone.formatZoneNow(zone, referenceInstantMs), /^\d{2}:\d{2} \([+-]\d{2}:\d{2}\)$/, label);
      assert.equal(timezone.getIgnoredLaunchTimezone(), launchTimezoneEnv, `${label} is told in the log`);
      assert.equal(timezone.checkIsLaunchClockCorrected(), true, `${label}: the runs still to come were worked out on another clock`);
    });
  }
});

test('a TZ that names a zone in another spelling is taken for that zone: a zone file\'s path, another case, spaces around it', () => {
  for (const launchTimezoneEnv of ['/usr/share/zoneinfo/Europe/Berlin', ':/usr/share/zoneinfo/Europe/Berlin', '/usr/share/zoneinfo/posix/Europe/Berlin', 'europe/berlin', ' Europe/Berlin ', ': europe/berlin']) {
    runLaunchedWith(launchTimezoneEnv, null, (timezone) => {
      const label = JSON.stringify(launchTimezoneEnv);
      assert.equal(timezone.getHostTimezone(), 'Europe/Berlin', label);
      assert.equal(new Date(referenceInstantMs).getHours(), 17, `${label}: the clock`);
      assert.equal(timezone.getIgnoredLaunchTimezone(), null, label);
      assert.equal(timezone.checkIsLaunchClockCorrected(), true, label);
    });
  }
});

test('a zone stored with /timezone wins over an empty TZ, and /timezone auto then comes back to the machine\'s own zone', () => {
  const machineTimezone = readMachineTimezone();
  runLaunchedWith('', 'Asia/Kolkata', (timezone) => {
    assert.equal(new Date(referenceInstantMs).getHours(), 21);
    timezone.applyProcessTimezone(null);
    assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, machineTimezone);
  });
});

test('a TZ that Node understands keeps its clock: a zone\'s name, and a bare POSIX offset, which has no name of its own and is called by its offset', () => {
  const expectations = [
    { launchTimezoneEnv: 'Europe/Moscow', zone: 'Europe/Moscow', hour: 18 },
    { launchTimezoneEnv: 'UTC+3', zone: '-03:00', hour: 12 },
    { launchTimezoneEnv: 'MSK-3', zone: '+03:00', hour: 18 },
    { launchTimezoneEnv: 'UTC0', zone: '+00:00', hour: 15 },
  ];
  for (const { launchTimezoneEnv, zone, hour } of expectations) {
    runLaunchedWith(launchTimezoneEnv, null, (timezone) => {
      assert.equal(timezone.getHostTimezone(), zone);
      assert.equal(new Date(referenceInstantMs).getHours(), hour, launchTimezoneEnv);
      assert.equal(process.env.TZ, launchTimezoneEnv, 'as the operator set it');
      assert.equal(timezone.getIgnoredLaunchTimezone(), null);
      assert.equal(timezone.checkIsLaunchClockCorrected(), false);
    });
  }
});

test('a stored zone this Node does not know counts as not set, for the screens and the clock alike', () => {
  const machineTimezone = readMachineTimezone();
  for (const storedTimezone of ['Etc/Unknown', 'Not/AZone', '+05:30']) {
    runLaunchedWith(undefined, storedTimezone, (timezone) => {
      assert.equal(timezone.getEffectiveTimezone(storedTimezone), machineTimezone, storedTimezone);
      assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, machineTimezone, storedTimezone);
    });
  }
});

test('applyProcessTimezone re-bases Date and Intl immediately, with no restart', () => {
  // THE load-bearing assumption of the whole feature. If this ever regresses,
  // `/timezone` becomes a setting that only takes effect on the next boot.
  applyProcessTimezone('Europe/Moscow');
  const moscow = new Date(referenceInstantMs);
  assert.equal(moscow.getHours(), 18, 'Date must read the newly applied zone');
  assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, 'Europe/Moscow');
  // -180 minutes == UTC+3, the value `formatIsoLocalOffset` derives its offset from.
  assert.equal(moscow.getTimezoneOffset(), -180);

  applyProcessTimezone('Asia/Kolkata');
  assert.equal(new Date(referenceInstantMs).getHours(), 21, 'a second change applies too');
});

test('a fixed offset is applied as its Etc/GMT equivalent, not verbatim', () => {
  // THE reason this mapping exists: ICU parses the `TZ` env itself and resolves
  // `TZ="+04:00"` to UTC instead of rejecting it, so assigning the offset
  // verbatim leaves every clock on UTC while the confirmation — formatted
  // through Intl, which DOES support offset zones — prints `+04:00`.
  assert.equal(getProcessTimezoneValue('+04:00'), 'Etc/GMT-4', 'POSIX sign inversion');
  assert.equal(getProcessTimezoneValue('-03:00'), 'Etc/GMT+3');
  assert.equal(getProcessTimezoneValue('Europe/Moscow'), 'Europe/Moscow', 'IANA names pass through');

  applyProcessTimezone('+04:00');
  assert.equal(new Date(referenceInstantMs).getHours(), 19, '15:42 UTC is 19:42 at +04:00');
  assert.equal(new Date(referenceInstantMs).getTimezoneOffset(), -240);
});

test('an offset that no TZ value can express is refused rather than silently ignored', () => {
  // Half-hour offsets have no `Etc/GMT` equivalent and no other `TZ` spelling
  // that ICU honours, so `/timezone` must reject them at the boundary.
  assert.equal(getProcessTimezoneValue('+05:30'), null);
  assert.equal(checkIsApplicableTimezone('+05:30'), false);
  assert.equal(checkIsApplicableTimezone('-03:30'), false);
  // Beyond the widest Etc/GMT zones tzdata defines (UTC+14 .. UTC−12).
  assert.equal(checkIsApplicableTimezone('+15:00'), false);

  assert.equal(checkIsApplicableTimezone('+04:00'), true);
  assert.equal(checkIsApplicableTimezone('Asia/Kolkata'), true, 'the IANA name for +05:30 works');

  // A stored-but-unapplicable value must not leave the process on UTC while
  // reporting the offset: it falls back to the launch environment.
  applyProcessTimezone('+05:30');
  assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, getHostTimezone());
});

test('applyProcessTimezone(null) restores the launch environment', () => {
  const launchEnv = process.env.TZ;
  applyProcessTimezone('Pacific/Auckland');
  applyProcessTimezone(null);
  assert.equal(process.env.TZ, launchEnv, 'reset must restore TZ exactly as launched');
  assert.equal(
    new Intl.DateTimeFormat().resolvedOptions().timeZone,
    getHostTimezone(),
    '/timezone auto must return to the host zone',
  );
});

test('getZoneOffsetMsAt: a zone\'s offset at an instant, its daylight saving included', () => {
  const hourMs = 60 * 60 * 1000;
  assert.equal(getZoneOffsetMsAt('Europe/Moscow', referenceInstantMs), 3 * hourMs);
  assert.equal(getZoneOffsetMsAt('America/New_York', Date.UTC(2026, 6, 1, 12)), -4 * hourMs);
  assert.equal(getZoneOffsetMsAt('America/New_York', Date.UTC(2026, 0, 15, 12)), -5 * hourMs);
});

test('getEpochMsOfZonedWallClock: the instant a zone reads a wall clock, across a DST change and a month end', () => {
  assert.equal(getEpochMsOfZonedWallClock('Europe/Moscow', { year: 2026, month: 9, day: 14, hour: 18, minute: 42 }), Date.UTC(2026, 8, 14, 15, 42));
  // New York leaves daylight saving on 2026-11-01: 4pm that day is -05:00, 4pm the day before -04:00.
  assert.equal(getEpochMsOfZonedWallClock('America/New_York', { year: 2026, month: 10, day: 31, hour: 16, minute: 0 }), Date.UTC(2026, 9, 31, 20));
  assert.equal(getEpochMsOfZonedWallClock('America/New_York', { year: 2026, month: 11, day: 1, hour: 16, minute: 0 }), Date.UTC(2026, 10, 1, 21));
  // `day: 31` of a 30-day month rolls over to the next month's first — how "the next day" is asked for.
  assert.equal(getEpochMsOfZonedWallClock('Europe/Moscow', { year: 2026, month: 9, day: 31, hour: 0, minute: 0 }), Date.UTC(2026, 8, 30, 21));
  assert.deepEqual(getZonedWallClock('Europe/Moscow', Date.UTC(2026, 8, 30, 21)), { year: 2026, month: 10, day: 1, hour: 0, minute: 0, second: 0 });
});
