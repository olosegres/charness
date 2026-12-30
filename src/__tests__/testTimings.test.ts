/**
 * `CHARNESS_TEST_TIMINGS` (`testTimings.ts`): the one test-only timing seam.
 *
 * Load-bearing facts proven here:
 *   • unset or blank = no overrides, so a production instance keeps every built-in window;
 *   • a valid object is read as is;
 *   • anything else — not JSON, an unknown key, a value that is not a positive whole number of ms — is an error that
 *     names the variable and the key (the boot then stops with it);
 *   • a value may only shorten its window: at most the production value of its key, never past Node's timer limit;
 *   • the boot line names every override in force, and there is none without one.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { formatTestTimingsBootLine, parseTestTimings, testTimingKeys, testTimingsEnvName, type TestTimings } from '../testTimings';
import { tscWatchCheckIntervalMs, tscWatchStaleGraceMs } from '../cli/tscWatchGuard';
import { minFireIntervalMs } from '../scheduler/recurrence';
import { defaultCheckStatusEveryMinutes } from '../scheduler/checkStatus';
import { openCodeServerRestartRetryBudgetMs } from '../adapters/openCodeAdapter';
import { openCodeServerRetryDelayMs } from '../openCodeHold';
import { openCodeSwitchHotRestartLimitMs, openCodeSwitchIdleLimitMs, openCodeSwitchIdlePollMs } from '../opencodeSwitch/switchTiming';
import { unconfirmedLimitProbeDelayMs } from '../apiErrorRetry';
import { jiraPollIntervalMinSeconds } from '../connectors/jira/config';
import { bindPickerClaimLimit } from '../connectors/telegram/bindPickerClaims';
import { globalSendIntervalMs } from '../rateLimiter';
import { restartWakeStaggerMs, unwatchedSweepMs, watchedTurnPollMs } from '../requests/wakeUpEngine';
import { postRetryDelaysMs, progressFollowUpDelayMs } from '../requests/wakeUpRules';
import { DEFAULT_SAVE_DEBOUNCE_MS } from '../state';
import { pendingWorkHoldDefaultMs } from '../utils/jsonStreamPendingWork';
import { basePollIntervalMs } from '../utils/pollBackoff';
import { limitNoteEnginePollMs } from '../limitNotes/engine';
import { limitNoteMinQuietMs, limitNoteSummaryFloorMs } from '../limitNotes/plan';
import { limitReminderDefaultMinutes } from '../limitNotes/reminderChoices';
import { todoReminderDefaultMinutes } from '../todos/nag';
import { todoReminderPollMs } from '../todos/reminderEngine';
import { claudeApiCreditRecheckIntervalMs, claudeApiCreditRecheckPollMs } from '../utils/claudeApiCreditRecheck';
import { remoteRunLeaseMinMs, remoteRunLeaseMs } from '../remoteRun/leaseTiming';
import { probeAllTimeoutMs, probeDeadlineMinMs } from '../remoteRun/probeTiming';
import { lidPollMs } from '../runnerUtility/lidPollTiming';
import { nodeUpkeepIntervalMs } from '../runnerUtility/nodeUpkeepTiming';
import { runnerVersionPollMs } from '../runnerUtility/versionPollTiming';
import { pairingLifetimeMs } from '../runners/pairingTiming';
import { runnerWaitPollMinMs, runnerWaitPollMs } from '../remoteRun/runnerWaitTiming';
import { questionHourMs, questionSweepMs, tellRetryDelayMs, toolRequestLimitMs } from '../utils/questionTiming';
import { busyPollIntervalMs, waitIdleTimeoutMs } from '../postToSession';
import { indicatorBootWaveDelayMs, indicatorMinRenameGapMs, indicatorSettleMs, indicatorSweepIntervalMs } from '../utils/topicIndicatorPlan';
import { maxUserIdleCompactionMinutes, openCodeCompactHoldMs, userIdleSettleMs } from '../utils/compactOnIdle';
import { wakeQueueBootSettleMs, wakeQueueTickMs, wakeSpacingMs, wakeWaitNoticeAfterMs } from '../accountLoad/wakeAdmission';
import { limitMarkRecheckIntervalMs } from '../accountLoad/limitRecheck';

/** Every key with the production window (a count, for `bindPickerClaimLimit`) it may only shorten. */
const productionWindowsMs: Array<[keyof TestTimings, number]> = [
  ['telegramSendIntervalMs', globalSendIntervalMs],
  ['jiraPollIntervalMs', jiraPollIntervalMinSeconds * 1000],
  ['requestTurnPollMs', watchedTurnPollMs],
  ['requestSweepIntervalMs', unwatchedSweepMs],
  ['requestFirstPostRetryDelayMs', postRetryDelaysMs[0]],
  ['requestRestartWakeStaggerMs', restartWakeStaggerMs],
  ['progressFollowUpMs', progressFollowUpDelayMs],
  ['limitProbeDelayMs', unconfirmedLimitProbeDelayMs],
  ['stateSaveDebounceMs', DEFAULT_SAVE_DEBOUNCE_MS],
  ['openCodeServerUpBudgetMs', openCodeServerRestartRetryBudgetMs],
  ['openCodeServerRetryDelayMs', openCodeServerRetryDelayMs],
  ['openCodeSwitchIdlePollMs', openCodeSwitchIdlePollMs],
  ['openCodeSwitchIdleLimitMs', openCodeSwitchIdleLimitMs],
  ['openCodeSwitchHotRestartLimitMs', openCodeSwitchHotRestartLimitMs],
  ['backgroundHoldMaxMs', pendingWorkHoldDefaultMs],
  ['adoptedTailFirstReadMs', basePollIntervalMs],
  ['todoReminderPollMs', todoReminderPollMs],
  ['todoReminderIntervalMs', todoReminderDefaultMinutes * 60 * 1000],
  ['limitReminderIntervalMs', limitReminderDefaultMinutes * 60 * 1000],
  ['limitNoteQuietMs', limitNoteMinQuietMs],
  ['limitNoteSummaryFloorMs', limitNoteSummaryFloorMs],
  ['limitNoteEnginePollMs', limitNoteEnginePollMs],
  ['creditRecheckIntervalMs', claudeApiCreditRecheckIntervalMs],
  ['creditRecheckPollMs', claudeApiCreditRecheckPollMs],
  ['scheduleMinFireIntervalMs', minFireIntervalMs],
  ['topicIndicatorSettleMs', indicatorSettleMs],
  ['topicIndicatorMinRenameGapMs', indicatorMinRenameGapMs],
  ['topicIndicatorSweepMs', indicatorSweepIntervalMs],
  ['topicIndicatorBootWaveDelayMs', indicatorBootWaveDelayMs],
  ['checkStatusIntervalMs', defaultCheckStatusEveryMinutes * 60 * 1000],
  ['remoteRunLeaseMs', remoteRunLeaseMs],
  ['runnerVersionPollMs', runnerVersionPollMs],
  ['runnerLidPollMs', lidPollMs],
  ['runnerNodeUpkeepMs', nodeUpkeepIntervalMs],
  ['pairingLifetimeMs', pairingLifetimeMs],
  ['remoteRunRunnerPollMs', runnerWaitPollMs],
  ['remoteRunProbeDeadlineMs', probeAllTimeoutMs],
  ['bindPickerClaimLimit', bindPickerClaimLimit],
  ['toolRequestLimitMs', toolRequestLimitMs],
  ['questionTellRetryMs', tellRetryDelayMs],
  ['questionHourMs', questionHourMs],
  ['questionSweepMs', questionSweepMs],
  ['postBusyPollMs', busyPollIntervalMs],
  ['postWaitForIdleMs', waitIdleTimeoutMs],
  ['tscWatchCheckIntervalMs', tscWatchCheckIntervalMs],
  ['tscWatchStaleGraceMs', tscWatchStaleGraceMs],
  ['userIdleCompactionMs', maxUserIdleCompactionMinutes * 60 * 1000],
  ['userIdleSettleMs', userIdleSettleMs],
  ['openCodeCompactHoldMs', openCodeCompactHoldMs],
  ['wakeSpacingMs', wakeSpacingMs],
  ['wakeQueueTickMs', wakeQueueTickMs],
  ['wakeWaitNoticeMs', wakeWaitNoticeAfterMs],
  ['wakeQueueBootSettleMs', wakeQueueBootSettleMs],
  ['limitMarkRecheckMs', limitMarkRecheckIntervalMs],
];
/**
 * The keys the hot supervisor (`charness hot`) reads, not the bot: its guard over `tsc -w` (`cli/tscWatchGuard.ts`). That it reads them
 * is proven by the hot update flow, which asserts the guard acted inside the production grace.
 */
const supervisorTimingKeys = ['tscWatchCheckIntervalMs', 'tscWatchStaleGraceMs'];
/**
 * The keys the `charness remote-run` CLI reads, not the bot (`remoteRun/leaseTiming.ts` and `runnerWaitTiming.ts` read them tolerantly: the CLI
 * cannot import this module's graph). That they read them is proven by `remoteRunLease.test.ts` and `remoteRunRunnerWait.test.ts`, and by the
 * flows, whose lease expiry and wait poll are their test windows.
 */
const cliTimingKeys = ['remoteRunLeaseMs', 'runnerVersionPollMs', 'runnerLidPollMs', 'runnerNodeUpkeepMs', 'pairingLifetimeMs', 'remoteRunRunnerPollMs', 'remoteRunProbeDeadlineMs'];
/** One past the longest delay Node's timers keep: a longer one fires after 1 ms. */
const beyondTimerMaxMs = 2_147_483_648;

describe('parseTestTimings', () => {
  it('unset or blank: no overrides', () => {
    assert.deepEqual(parseTestTimings(undefined), { ok: true, timings: {} });
    assert.deepEqual(parseTestTimings('  '), { ok: true, timings: {} });
  });

  it('a valid object is read as is', () => {
    const timings = { telegramSendIntervalMs: 200, jiraPollIntervalMs: 2000, requestSweepIntervalMs: 10_000, requestFirstPostRetryDelayMs: 10_000, limitProbeDelayMs: 30_000, stateSaveDebounceMs: 10 };
    assert.deepEqual(parseTestTimings(JSON.stringify(timings)), { ok: true, timings });
  });

  it('not JSON: one error naming the variable', () => {
    const parsed = parseTestTimings('{sendInterval: 1}');
    assert.equal(parsed.ok, false);
    assert.ok(!parsed.ok && parsed.errors.length === 1 && parsed.errors[0].startsWith(`${testTimingsEnvName} is not JSON:`), JSON.stringify(parsed));
  });

  it('an unknown key is an error naming it — a typo never silently keeps the production window', () => {
    const parsed = parseTestTimings(JSON.stringify({ telegramSendIntervalMS: 200 }));
    assert.equal(parsed.ok, false);
    assert.ok(!parsed.ok && parsed.errors.some((error) => error.startsWith(testTimingsEnvName) && error.includes('telegramSendIntervalMS')), JSON.stringify(parsed));
  });

  it('a value that is not a positive whole number of ms is an error naming its key', () => {
    for (const badValue of [0, -5, 1.5, '200']) {
      const parsed = parseTestTimings(JSON.stringify({ limitProbeDelayMs: badValue }));
      assert.equal(parsed.ok, false, `${JSON.stringify(badValue)} is refused`);
      assert.ok(!parsed.ok && parsed.errors.every((error) => error.startsWith(`${testTimingsEnvName} limitProbeDelayMs:`)), JSON.stringify(parsed));
    }
  });
});

describe('a test timing may only shorten its window', () => {
  for (const [key, productionMs] of productionWindowsMs) {
    it(`${key}: the production ${productionMs} ms is accepted, one ms more and a timer-overflowing value are refused naming it`, () => {
      assert.deepEqual(parseTestTimings(JSON.stringify({ [key]: productionMs })), { ok: true, timings: { [key]: productionMs } });
      for (const tooLongMs of [productionMs + 1, beyondTimerMaxMs]) {
        const parsed = parseTestTimings(JSON.stringify({ [key]: tooLongMs }));
        assert.equal(parsed.ok, false, `${tooLongMs} is refused`);
        assert.ok(!parsed.ok && parsed.errors.every((error) => error.startsWith(`${testTimingsEnvName} ${key}:`)), JSON.stringify(parsed));
      }
    });
  }
});

describe('the remote-run lease window has a floor as well as a ceiling', () => {
  it(`remoteRunLeaseMs: ${remoteRunLeaseMinMs} ms is accepted, one ms less is refused naming the key — a shorter lease would kill a healthy job on one slow second`, () => {
    assert.deepEqual(parseTestTimings(JSON.stringify({ remoteRunLeaseMs: remoteRunLeaseMinMs })), { ok: true, timings: { remoteRunLeaseMs: remoteRunLeaseMinMs } });
    const parsed = parseTestTimings(JSON.stringify({ remoteRunLeaseMs: remoteRunLeaseMinMs - 1 }));
    assert.equal(parsed.ok, false);
    assert.ok(!parsed.ok && parsed.errors.every((error) => error.startsWith(`${testTimingsEnvName} remoteRunLeaseMs:`)), JSON.stringify(parsed));
  });
});

describe('the remote-run runner wait poll has a floor as well as a ceiling', () => {
  it(`remoteRunProbeDeadlineMs: ${probeDeadlineMinMs} ms is accepted, one ms less is refused naming the key — a shorter deadline would report a healthy runner as busy for the time its ssh handshake takes`, () => {
    assert.deepEqual(parseTestTimings(JSON.stringify({ remoteRunProbeDeadlineMs: probeDeadlineMinMs })), { ok: true, timings: { remoteRunProbeDeadlineMs: probeDeadlineMinMs } });
    const parsed = parseTestTimings(JSON.stringify({ remoteRunProbeDeadlineMs: probeDeadlineMinMs - 1 }));
    assert.ok(!parsed.ok && parsed.errors.every((error) => error.startsWith(`${testTimingsEnvName} remoteRunProbeDeadlineMs:`)), JSON.stringify(parsed));
  });

  it(`remoteRunRunnerPollMs: ${runnerWaitPollMinMs} ms is accepted, one ms less is refused naming the key — a tighter poll would probe every runner in a loop`, () => {
    assert.deepEqual(parseTestTimings(JSON.stringify({ remoteRunRunnerPollMs: runnerWaitPollMinMs })), { ok: true, timings: { remoteRunRunnerPollMs: runnerWaitPollMinMs } });
    const parsed = parseTestTimings(JSON.stringify({ remoteRunRunnerPollMs: runnerWaitPollMinMs - 1 }));
    assert.equal(parsed.ok, false);
    assert.ok(!parsed.ok && parsed.errors.every((error) => error.startsWith(`${testTimingsEnvName} remoteRunRunnerPollMs:`)), JSON.stringify(parsed));
  });
});

describe('formatTestTimingsBootLine', () => {
  it('no overrides, no line', () => {
    assert.equal(formatTestTimingsBootLine({}), null);
  });

  it('names every override in force with its value', () => {
    assert.equal(
      formatTestTimingsBootLine({ telegramSendIntervalMs: 200, limitProbeDelayMs: 30_000 }),
      `[test-timings] ${testTimingsEnvName} overrides active: telegramSendIntervalMs=200, limitProbeDelayMs=30000`,
    );
  });
});

describe('the composition root hands every key to its consumer', () => {
  it('bot.ts reads each key the seam accepts from the parsed timings — a key parsed but wired nowhere would shorten nothing', () => {
    const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
    assert.ok(testTimingKeys.length >= productionWindowsMs.length, 'the walk is not vacuous');
    assert.deepEqual(testTimingKeys.filter((key) => !supervisorTimingKeys.includes(key) && !cliTimingKeys.includes(key) && !botSource.includes(`ENV.testTimings.${key}`)), []);
  });
});
