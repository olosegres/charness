/**
 * @description The pure decisions of `/sleep` (`utils/sleepPlan.ts`): which schedules go, which workers are stopped and which keep a
 * quiet watch (the owner's decisions of 2026-12-08), when it asks first, the confirmation and result texts, the `slp_*` codec and the
 * note the agent reads when it wakes. The sleep itself, end to end: `sleepCommandE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSleepCallbackData,
  buildSleepConfirmText,
  buildSleepNote,
  buildSleepResultText,
  checkIsAgentWorkerCommandLine,
  checkIsStoppableWorker,
  getSleepEntry,
  checkIsKeptAgentJob,
  checkIsSleepQuestionCurrent,
  getSleepJob,
  getSleepQuestionContent,
  getSleepSchedulePlan,
  getWorkerStopTarget,
  mergeSleepNotes,
  parseSleepCallbackData,
  type SleepNoteRecord,
  type SleepOutcome,
  type SleepSchedulePlan,
  type SleepTopicReading,
  type WorkerProcess,
  type WorkerProcessReading,
} from '../utils/sleepPlan';
import { workerWatchCheckCommand } from '../scheduler/workerWatch';
import type { ScheduleRecord } from '../scheduler/types';
import { getKeyInLang, localeCodes, runWithLocale } from '../i18n';
import { enDict } from '../i18n/en';

const threadKey = '-1001111111111:42';
const armedAtMs = Date.parse('2026-12-08T10:00:00.000Z');
const nowMs = armedAtMs + 80 * 60_000;
const callbackDataMaxBytes = 64;

function createRecord(id: string, overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id,
    threadKey,
    name: id,
    spec: { kind: 'cron', cronExpr: '0 * * * *' },
    prompt: `prompt of ${id}`,
    createdBy: 'agent',
    createdAt: new Date(armedAtMs).toISOString(),
    updatedAt: new Date(armedAtMs).toISOString(),
    nextRunAt: armedAtMs + 60 * 60_000,
    ...overrides,
  };
}

function createWatch(id: string, pid: number, overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  const runDir = `/home/user/runs/${id}`;
  return createRecord(`watch ${id}`, {
    deliveryKind: 'check',
    spec: { kind: 'cron', cronExpr: '*/5 * * * *' },
    checkCommand: workerWatchCheckCommand.replaceAll('<pid>', pid.toString()).replaceAll('<run-dir>', runDir),
    statusWorkerRunDir: runDir,
    ...overrides,
  });
}

function createProcess(pid: number, overrides: Partial<WorkerProcess> = {}): WorkerProcess {
  return { pid, commandLine: 'claude -p --session-id abc --output-format stream-json', processGroupId: pid, startedAtMs: armedAtMs - 5_000, workDir: '/home/user/project/worktrees/s2', ...overrides };
}

function getIds(records: readonly ScheduleRecord[]): string[] {
  return records.map((record) => record.id);
}

describe('which processes /sleep may stop', () => {
  it('an agent worker as the delegate skills launch one: `claude -p` or `opencode run`, by any path, or an interpreter running their script', () => {
    for (const commandLine of [
      'claude -p --session-id abc --model opus',
      '/home/user/.local/bin/claude --print --resume abc',
      'opencode run --auto --dir /repo --model openai/gpt',
      'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -p --resume abc',
      'bun /home/user/.bun/bin/opencode run --auto',
    ]) {
      assert.equal(checkIsAgentWorkerCommandLine(commandLine), true, commandLine);
    }
  });

  it('a topic\'s OWN agent is never taken for a worker: the bot\'s json-stream Claude and its OpenCode server', () => {
    for (const commandLine of [
      'claude -p --input-format stream-json --output-format stream-json --verbose',
      'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -p --input-format=stream-json',
      'opencode serve --port 4096',
      'claude',
    ]) {
      assert.equal(checkIsAgentWorkerCommandLine(commandLine), false, commandLine);
    }
  });

  it('anything else is never stopped: a shell, a build, a test run, a look-alike name', () => {
    for (const commandLine of ['bash -c claude -p', 'sleep 3600', 'node build.js', 'yarn test', '/usr/bin/claudex -p', 'node', '']) {
      assert.equal(checkIsAgentWorkerCommandLine(commandLine), false, commandLine);
    }
  });

  it('a pid that names a process started AFTER its watch was armed is recycled: never stopped', () => {
    assert.equal(checkIsStoppableWorker(createProcess(7), armedAtMs), true);
    assert.equal(checkIsStoppableWorker(createProcess(7, { startedAtMs: armedAtMs + 1_000 }), armedAtMs), true, 'within the second ps rounds to');
    assert.equal(checkIsStoppableWorker(createProcess(7, { startedAtMs: armedAtMs + 60_000 }), armedAtMs), false, 'recycled');
    assert.equal(checkIsStoppableWorker(createProcess(7, { commandLine: 'vim notes.md' }), armedAtMs), false, 'not an agent');
  });

  it('the signal goes to the worker\'s whole process group only when it leads one', () => {
    assert.equal(getWorkerStopTarget({ pid: 300, processGroupId: 300 }), -300);
    assert.equal(getWorkerStopTarget({ pid: 300, processGroupId: 12 }), 300, 'a group another process leads (the agent\'s, the bot\'s) is never signalled');
  });
});

describe('what /sleep does with the topic\'s schedules (the owner\'s decisions: only what the person asked for survives)', () => {
  const inThreeMonths = { spec: { kind: 'once', onceAtIso: '2027-03-08T09:00:00.000Z' }, nextRunAt: Date.parse('2027-03-08T09:00:00.000Z') } as const;
  const inTwoHours = { spec: { kind: 'once', onceAtIso: new Date(nowMs + 2 * 60 * 60_000).toISOString() }, nextRunAt: nowMs + 2 * 60 * 60_000 } as const;
  const disk = { deliveryKind: 'check', checkCommand: 'test $(df --output=pcent / | tail -1 | tr -dc 0-9) -lt 90' } as const;
  const reminder = createRecord('reminder', { deliveryKind: 'reminder', createdBy: 'user' });
  const hourlyJob = createRecord('hourly job', { isUserRequested: false });
  const laterJob = createRecord('in three months', { ...inThreeMonths, isUserRequested: false });
  const askedJob = createRecord('nightly run the owner asked for', { spec: { kind: 'cron', cronExpr: '0 5 * * *' }, isUserRequested: true });
  const askedCheck = createRecord('watchdog the owner asked for', { ...disk, isUserRequested: true });
  const legacyLaterJob = createRecord('old reminder in three months', inThreeMonths);
  const legacySoonJob = createRecord('old continuation in two hours', inTwoHours);
  const legacyCronJob = createRecord('old daily job', { createdBy: 'user', spec: { kind: 'cron', cronExpr: '0 5 * * *' } });
  const legacyLaterCheck = createRecord('old check in three months', { ...disk, ...inThreeMonths });
  const pausedJob = createRecord('paused job', { isPaused: true, pauseReason: 'unbound', isUserRequested: false });
  const watchdog = createRecord('disk space', { ...disk, isUserRequested: false });
  const stoppableWatch = createWatch('builder S2', 101);
  const failedWatch = createWatch('reviewer', 102, { isCheckFailing: true });
  const goneWatch = createWatch('gone', 103);
  const recycledWatch = createWatch('recycled', 104);
  const unprovenWatch = createWatch('script', 105);
  const pidlessWatch = createWatch('no pid', 106, { checkCommand: 'test -n "$(find /home/user/runs/x -mmin -45 -print -quit)"' });
  const quietWatch = createWatch('already quiet', 107, { isWakeQuiet: true });
  const askedWatch = createWatch('asked', 108, { isUserRequested: true, isCheckFailing: true });
  const unreadableWatch = createWatch('ps timed out', 109);
  /** A pid `ps` could not answer for (it timed out on a loaded machine): the worker may run on. */
  const unreadablePids = new Set([109]);
  const processes = new Map<number, WorkerProcess>([
    [101, createProcess(101)],
    [104, createProcess(104, { startedAtMs: armedAtMs + 30 * 60_000 })],
    [105, createProcess(105, { commandLine: 'python3 train.py' })],
    [107, createProcess(107, { commandLine: 'python3 train.py' })],
  ]);
  const plan = getSleepSchedulePlan(
    [
      reminder, hourlyJob, laterJob, askedJob, askedCheck, legacyLaterJob, legacySoonJob, legacyCronJob, legacyLaterCheck, pausedJob, watchdog,
      stoppableWatch, failedWatch, goneWatch, recycledWatch, unprovenWatch, pidlessWatch, quietWatch, askedWatch, unreadableWatch,
    ],
    (pid): WorkerProcessReading => {
      if (unreadablePids.has(pid)) return { kind: 'unreadable' };
      const workerProcess = processes.get(pid);
      return workerProcess ? { kind: 'alive', process: workerProcess } : { kind: 'gone' };
    },
    nowMs,
  );

  it('kept: the jobs the person asked for, a check included; of the jobs made before that mark, a one-shot more than a day ahead', () => {
    assert.deepEqual(getIds(plan.kept), [askedJob.id, askedCheck.id, legacyLaterJob.id]);
  });

  it('removed: every other prompt job (frequent or months ahead, paused too), every watchdog, every watch whose worker ended', () => {
    assert.deepEqual(getIds(plan.removed), [
      hourlyJob.id, laterJob.id, legacySoonJob.id, legacyCronJob.id, legacyLaterCheck.id, pausedJob.id, watchdog.id,
      failedWatch.id, goneWatch.id, recycledWatch.id, askedWatch.id,
    ]);
  });

  it('stopped: the worker a watch can prove is an agent worker — its processes, name, run directory and folder', () => {
    assert.equal(plan.workerStops.length, 1);
    const [workerStop] = plan.workerStops;
    assert.equal(workerStop.watch.id, stoppableWatch.id);
    assert.deepEqual(workerStop.processes.map((workerProcess) => workerProcess.pid), [101]);
    assert.deepEqual(workerStop.worker, { name: 'builder S2', pids: [101], runDir: '/home/user/runs/builder S2', workDir: '/home/user/project/worktrees/s2', armedAtMs });
  });

  it('made quiet: a live worker it cannot prove, a watch with no pid to read, and one whose pid `ps` could not read (never taken for gone); one already quiet is left as it is', () => {
    assert.deepEqual(getIds(plan.quietWatches), [unprovenWatch.id, pidlessWatch.id, unreadableWatch.id]);
  });

  it('the `/reminders` reminders stay, counted', () => {
    assert.equal(plan.reminderCount, 1);
  });

  it('the day-ahead rule of the jobs made before the mark is measured from now: the same one-shot goes once it is due within a day', () => {
    assert.equal(checkIsKeptAgentJob(legacyLaterJob, nowMs), true);
    assert.equal(checkIsKeptAgentJob(legacyLaterJob, inThreeMonths.nextRunAt - 60 * 60_000), false);
  });
});

describe('what /sleep answers', () => {
  const emptySchedules: SleepSchedulePlan = { kept: [createRecord('asked', { isUserRequested: true })], removed: [], workerStops: [], quietWatches: [], reminderCount: 2 };
  const awake: SleepTopicReading = { agent: 'sleepable', isProcessActive: true, hasConversation: true, isTurnRunning: false, isRetryArmed: false, isIdleWorkArmed: false, schedules: emptySchedules };
  const workerStop = { watch: createWatch('w', 1), worker: { name: 'w', pids: [1], runDir: null, workDir: null, armedAtMs }, processes: [createProcess(1)] };

  it('no agent, a shell and the frozen tmux backend: a line, nothing done', () => {
    assert.equal(getSleepEntry({ ...awake, agent: 'none' }), 'nothingHere');
    assert.equal(getSleepEntry({ ...awake, agent: 'terminal' }), 'nothingHere');
    assert.equal(getSleepEntry({ ...awake, agent: 'tmuxClaude' }), 'tmuxRefused');
  });

  it('asks first only when something RUNS that it stops: a turn, or workers', () => {
    assert.equal(getSleepEntry(awake), 'sleepNow', 'an idle process: at once');
    assert.equal(getSleepEntry({ ...awake, isTurnRunning: true }), 'confirm');
    assert.equal(getSleepEntry({ ...awake, schedules: { ...emptySchedules, workerStops: [workerStop] } }), 'confirm');
    assert.equal(getSleepEntry({ ...awake, schedules: { ...emptySchedules, removed: [createRecord('job')] } }), 'sleepNow', 'jobs alone are removed without asking');
  });

  it('a stopped process with nothing left that would wake it is already asleep; with no conversation, nothing to put to sleep', () => {
    const stopped = { ...awake, isProcessActive: false };
    assert.equal(getSleepEntry(stopped), 'alreadyAsleep');
    assert.equal(getSleepEntry({ ...stopped, hasConversation: false }), 'nothingHere');
    assert.equal(getSleepEntry({ ...stopped, isRetryArmed: true }), 'sleepNow', 'an armed limit wait would resume it');
    assert.equal(getSleepEntry({ ...stopped, isIdleWorkArmed: true }), 'sleepNow', 'a per-turn conversation\'s idle countdown would resume it to compact');
    assert.equal(getSleepEntry({ ...stopped, schedules: { ...emptySchedules, quietWatches: [createWatch('q', 2)] } }), 'sleepNow');
    assert.equal(getSleepEntry({ ...stopped, schedules: { ...emptySchedules, removed: [createRecord('job')] } }), 'sleepNow', 'a sleeping agent\'s jobs are still removed');
  });
});

describe('the screens', () => {
  const emptyOutcome: SleepOutcome = { removedJobs: [], keptJobs: [], stoppedWorkers: [], unstoppedWorkers: [], quietWorkerCount: 0, reminderCount: 0, lostWork: null, stoppedTasks: [], isLimitWaitCancelled: false, failure: null, isMessageWaiting: false };

  it('the confirmation says what runs and will be stopped, what runs on, what stays, and what follows', () => {
    const workerStops = [
      { watch: createWatch('a', 1), worker: { name: 'builder S2', pids: [1], runDir: null, workDir: null, armedAtMs }, processes: [] },
      { watch: createWatch('b', 2), worker: { name: 'reviewer', pids: [2], runDir: null, workDir: null, armedAtMs: nowMs - 12 * 60_000 }, processes: [] },
    ];
    const asked = createRecord('domain renewal', { spec: { kind: 'once', onceAtIso: '2027-03-25T09:00:00.000Z' }, nextRunAt: Date.parse('2027-03-25T09:00:00.000Z'), isUserRequested: true });
    const schedules: SleepSchedulePlan = { kept: [asked], removed: [], workerStops, quietWatches: [createWatch('script', 3)], reminderCount: 2 };
    const text = runWithLocale('en', () => buildSleepConfirmText({ isTurnRunning: true, schedules, nowMs }));
    const askedText = runWithLocale('en', () => getSleepJob(asked, nowMs).shownScheduleText);
    assert.equal(text, [
      '💤 Put this topic to sleep now?',
      'The agent is working now: its turn will be interrupted.',
      'Workers that will be stopped (2):',
      '  · builder S2 — 1 h 20 min',
      '  · reviewer — 12 min',
      '⏳ Workers that keep running (1) — their end will be noted here, the agent is not woken:',
      '  · script — 1 h 20 min',
      'Kept:',
      `  · ${askedText} · domain renewal`,
      'Your reminders stay: 2.',
      'Everything else that would wake the agent is removed too. Your next message wakes it.',
    ].join('\n'));
    const turnOnly = runWithLocale('en', () => buildSleepConfirmText({ isTurnRunning: true, schedules: { ...schedules, kept: [], workerStops: [], quietWatches: [], reminderCount: 0 }, nowMs }));
    assert.equal(turnOnly, [
      '💤 Put this topic to sleep now?',
      'The agent is working now: its turn will be interrupted.',
      'Everything else that would wake the agent is removed too. Your next message wakes it.',
    ].join('\n'), 'nothing kept: no promise that anything stays');
  });

  it('the result lists what was removed, stopped inside the agent, stopped as workers and kept — and leaves out what did not happen', () => {
    const hourly = runWithLocale('en', () => getSleepJob(createRecord('check the deploy'), nowMs));
    const check = runWithLocale('en', () => getSleepJob(createRecord('free disk', { deliveryKind: 'check', checkCommand: 'true' }), nowMs));
    const asked = runWithLocale('en', () => getSleepJob(createRecord('nightly run', { spec: { kind: 'cron', cronExpr: '0 5 * * *' }, isUserRequested: true }), nowMs));
    const text = runWithLocale('en', () => buildSleepResultText({
      removedJobs: [hourly, check],
      keptJobs: [asked],
      stoppedWorkers: [{ name: 'builder S2', pids: [1], runDir: '/runs/s2', workDir: '/repo/wt', armedAtMs }],
      unstoppedWorkers: [],
      quietWorkerCount: 1,
      reminderCount: 2,
      stoppedTasks: [{ taskId: 't1', description: 'npm run dev' }, { taskId: 't2', description: 'research the API' }],
      lostWork: { backgroundTasks: [{ taskId: 't2', description: 'research the API' }], scheduledJobCount: 1, hasUnreadTaskResult: false, wasTurnInFlight: false },
      isLimitWaitCancelled: true,
      failure: null,
      isMessageWaiting: true,
    }));
    assert.equal(text, [
      '💤 Asleep. Your next message wakes the agent.',
      'Removed:',
      '  · every hour at :00 · check the deploy',
      '  · check · free disk',
      'Stopped inside the agent: background tasks: «npm run dev», «research the API»; its own scheduled jobs: 1.',
      'Workers stopped:',
      '  · builder S2 (run folder /runs/s2, worktree /repo/wt)',
      '⏳ Workers still running: 1 — their end will be noted here, the agent is not woken.',
      'The wait for the usage limit\'s reset is cancelled.',
      'Kept:',
      `  · ${asked.shownScheduleText} · nightly run`,
      'Your reminders stay: 2.',
      'What came meanwhile wakes it now.',
    ].join('\n'));
    assert.equal(hourly.shownScheduleText, 'every hour at :00', 'a repeating job reads as one, in the topic\'s words — never its next run, never a cron expression');
    const bare = runWithLocale('en', () => buildSleepResultText(emptyOutcome));
    assert.equal(bare, '💤 Asleep. Your next message wakes the agent.');
  });

  it('a step that failed after the first sweep says why, and what was already done before it — the jobs are gone, the operator knows which', () => {
    const hourly = runWithLocale('en', () => getSleepJob(createRecord('check the deploy'), nowMs));
    const stopped = { name: 'builder S2', pids: [1], runDir: '/runs/s2', workDir: null, armedAtMs };
    const text = runWithLocale('en', () => buildSleepResultText({ ...emptyOutcome, removedJobs: [hourly], stoppedWorkers: [stopped], failure: 'the process did not stop' }));
    assert.equal(text, [
      '⚠️ Could not put the topic to sleep: the process did not stop',
      'Done before that:',
      'Removed:',
      '  · every hour at :00 · check the deploy',
      'Workers stopped:',
      '  · builder S2 (run folder /runs/s2)',
    ].join('\n'));
    const withHeld = runWithLocale('en', () => buildSleepResultText({ ...emptyOutcome, removedJobs: [hourly], failure: 'the process did not stop', isMessageWaiting: true }));
    assert.equal(withHeld, [
      '⚠️ Could not put the topic to sleep: the process did not stop',
      'Done before that:',
      'Removed:',
      '  · every hour at :00 · check the deploy',
      'What came meanwhile is passed on to the agent.',
    ].join('\n'), 'what came meanwhile after the lists, never under «Done before that», never «wakes it»: the agent may still run');
    const nothingDone = runWithLocale('en', () => buildSleepResultText({ ...emptyOutcome, failure: 'the process did not stop' }));
    assert.equal(nothingDone, '⚠️ Could not put the topic to sleep: the process did not stop', 'nothing was done: no empty «Done before that»');
  });
});

describe('the texts', () => {
  it('are sent as plain text, so no locale carries a Markdown escape: a user would see «/claude\\_mode» with its backslash', () => {
    const sleepKeys = Object.keys(enDict).filter((key) => key.startsWith('sleep.'));
    assert.ok(sleepKeys.length > 0);
    for (const locale of localeCodes) {
      for (const key of sleepKeys) assert.doesNotMatch(getKeyInLang(locale, key) ?? '', /\\/, `${locale} ${key}`);
    }
  });
});

describe('whether a tapped question still covers what the sleep would stop', () => {
  const builder = { watch: createWatch('builder', 1), worker: { name: 'builder', pids: [1], runDir: null, workDir: null, armedAtMs }, processes: [] };
  const reviewer = { watch: createWatch('reviewer', 2), worker: { name: 'reviewer', pids: [2], runDir: null, workDir: null, armedAtMs }, processes: [] };
  const schedules = (workerStops: SleepSchedulePlan['workerStops']): SleepSchedulePlan => ({ kept: [], removed: [], workerStops, quietWatches: [], reminderCount: 0 });

  it('names what it was drawn from: the turn and the workers\' watches', () => {
    assert.deepEqual(getSleepQuestionContent({ isTurnRunning: true, schedules: schedules([builder]) }), { isTurnMentioned: true, workerWatchIds: [builder.watch.id] });
  });

  it('a turn it did not name, or a worker it did not list, makes it stale; fewer workers or a turn that ended do not', () => {
    const asked = getSleepQuestionContent({ isTurnRunning: false, schedules: schedules([builder]) });
    assert.equal(checkIsSleepQuestionCurrent({ isTurnRunning: false, schedules: schedules([builder]) }, asked), true);
    assert.equal(checkIsSleepQuestionCurrent({ isTurnRunning: false, schedules: schedules([]) }, asked), true, 'the worker ended: nothing new is stopped');
    assert.equal(checkIsSleepQuestionCurrent({ isTurnRunning: true, schedules: schedules([builder]) }, asked), false, 'a turn it did not name');
    assert.equal(checkIsSleepQuestionCurrent({ isTurnRunning: false, schedules: schedules([builder, reviewer]) }, asked), false, 'a worker it did not list');
    const turnOnly = getSleepQuestionContent({ isTurnRunning: true, schedules: schedules([]) });
    assert.equal(checkIsSleepQuestionCurrent({ isTurnRunning: false, schedules: schedules([]) }, turnOnly), true, 'the turn ended');
  });
});

describe('the confirmation\'s buttons', () => {
  it('carry the drawing and the button, within Telegram\'s 64 bytes, and decode back', () => {
    for (const isConfirmed of [true, false]) {
      const data = buildSleepCallbackData(987654321, isConfirmed);
      assert.ok(Buffer.byteLength(data) <= callbackDataMaxBytes, data);
      assert.deepEqual(parseSleepCallbackData(data), { drawing: 987654321, isConfirmed });
    }
  });

  it('any other data is no tap of this screen', () => {
    for (const data of ['slp_x_go', 'slp_1_yes', 'slp_1_go_extra', 'fbk_1', '']) assert.equal(parseSleepCallbackData(data), null, data);
  });
});

describe('the note the agent reads when it wakes', () => {
  const note: SleepNoteRecord = {
    at: armedAtMs,
    removedJobs: [{ name: 'check the deploy', scheduleText: 'every hour at :00', prompt: 'look at the deploy' }],
    stoppedWorkers: [{ name: 'builder S2', pids: [101], runDir: '/runs/s2', workDir: '/repo/wt' }],
    quietWorkers: [{ name: 'script', pids: [105], runDir: null, workDir: null }],
  };

  it('ONE block: what /sleep did, what the process lost, each removed job with its schedule and prompt, each worker with its places', () => {
    const lostWork = { backgroundTasks: [{ taskId: 't1', description: 'e2e' }], scheduledJobCount: 1, hasUnreadTaskResult: false, wasTurnInFlight: false };
    const text = buildSleepNote(note, lostWork, 'English');
    assert.match(text, /^\[charness\] The operator put this topic to sleep with \/sleep at /);
    assert.match(text, /Your process took with it: background tasks t1 «e2e»; 1 session-only CronCreate job\(s\)\./);
    assert.match(text, /- "check the deploy" — every hour at :00; prompt: look at the deploy/);
    assert.match(text, /- "builder S2" — PID 101; run directory \/runs\/s2; working folder \/repo\/wt/);
    assert.match(text, /- "script" — PID 105\n/);
    assert.match(text, /IN English/);
  });

  it('without a loss, jobs or workers it says only what /sleep did', () => {
    const text = buildSleepNote({ at: armedAtMs, removedJobs: [], stoppedWorkers: [], quietWorkers: [] }, null, 'English');
    assert.equal(text.split('\n').length, 2);
    assert.doesNotMatch(text, /took with it|removed \(arm|Workers/);
  });

  it('a sleep that stopped short does not tell the agent its process was stopped: it says why, and that only what it lists was done', () => {
    const text = buildSleepNote({ ...note, stopFailure: 'the process did not stop' }, null, 'English');
    const [firstLine] = text.split('\n');
    assert.match(firstLine, /^\[charness\] The operator ran \/sleep at .+, but it stopped short \(the process did not stop\): your process may not have been stopped, and only what is listed below was removed or stopped\.$/);
    assert.doesNotMatch(text, /your process was stopped/);
    assert.match(text, /- "check the deploy" — every hour at :00; prompt: look at the deploy/, 'what it did remove is still listed');
  });

  it('the newer sleep\'s end stands: one that went through after a failed one clears the failure, a failed one after a good one sets it', () => {
    const newer: SleepNoteRecord = { at: nowMs, removedJobs: [], stoppedWorkers: [], quietWorkers: [] };
    assert.equal(mergeSleepNotes({ ...note, stopFailure: 'x' }, newer).stopFailure, undefined);
    assert.equal(mergeSleepNotes(note, { ...newer, stopFailure: 'y' }).stopFailure, 'y');
  });

  it('a second sleep before the agent woke adds to the first: the newer time, every job and worker of both', () => {
    const newer: SleepNoteRecord = { at: nowMs, removedJobs: [{ name: 'new job', scheduleText: 'once', prompt: 'p' }], stoppedWorkers: [], quietWorkers: [] };
    assert.deepEqual(mergeSleepNotes(note, newer), { at: nowMs, removedJobs: [...note.removedJobs, ...newer.removedJobs], stoppedWorkers: note.stoppedWorkers, quietWorkers: note.quietWorkers });
    assert.equal(mergeSleepNotes(undefined, newer), newer);
  });
});
