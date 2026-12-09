/**
 * @description `/sleep` — the operator puts a topic to sleep NOW, as if its idle mark had come, and nothing the agent set up wakes it
 * again: only a person's message, or a job the person asked for. The pure half: which of the topic's schedules go and which
 * stay, which workers are stopped, whether the operator is asked first, the texts of the confirmation and of the result, the
 * `slp_*` button codec, and the note the agent reads with the prompt that wakes it. `connectors/telegram/commands/sleep.ts` draws
 * the screens; `bot.ts` reads the topic and performs the sleep.
 *
 * What survives a sleep (the owner's decisions of 2026-12-08: «the user's own reminders always stay»): the `/reminders` reminders, the
 * jobs the agent created because the person asked for them (`ScheduleRecord.isUserRequested`), and — for a job made before that mark
 * existed — a one-shot more than a day ahead (the likeliest shape of a person's reminder). Every other agent prompt job and every other
 * check (a watchdog) is removed. A worker watch's worker is STOPPED — its process group terminated — but only for a
 * process id found by that watch whose command line is a `claude` / `opencode` process that started before the watch was armed (a
 * recycled pid is never signalled); the watch goes with it. A worker that cannot be proven to be one keeps running under a QUIET watch
 * (`ScheduleRecord.isWakeQuiet`): its end posts the usual line, removes the watch and wakes nobody. A watch whose worker is already
 * gone, or that already failed, is removed.
 */

import { t } from '../i18n';
import { checkIsCheckSchedule, checkIsReminderSchedule } from '../scheduler/deliveryKind';
import { describeSchedule } from '../scheduler/recurrence';
import { getAnnouncedScheduleText } from '../scheduler/scheduleText';
import { getCheckShownName, getCheckStatusElapsedText } from '../scheduler/checkStatus';
import type { ScheduleRecord } from '../scheduler/types';
import { checkIsWorkerWatch, checkIsWorkerWatchRunning, getWorkerWatchPids, getWorkerWatchRunDir } from '../scheduler/workerWatch';
import { formatLocalDateAndClock } from './localClock';
import { describeLostWorkForAgent, type LostWork } from './lostWork';

/**
 * @name WorkerProcess
 * @description A live process as `/sleep` reads it before it signals anything: its command line, its process group, when it started
 * and the folder it runs in (`null` when that cannot be read).
 */
export interface WorkerProcess {
  pid: number;
  commandLine: string;
  processGroupId: number;
  startedAtMs: number;
  workDir: string | null;
}

/**
 * @name WorkerProcessReading
 * @description A watch's pid as `/sleep` read it: its live process; `gone` (`ps` found no such pid); or `unreadable` (`ps` failed or
 * timed out — a loaded machine — so the worker may well run on: its watch must neither be removed nor its worker signalled).
 */
export type WorkerProcessReading = { kind: 'alive'; process: WorkerProcess } | { kind: 'gone' } | { kind: 'unreadable' };

/** A one-shot made before the person's mark existed is kept when it is due further ahead than this: likely a reminder the person asked for. */
const legacyKeptOneShotLeadMs = 24 * 60 * 60 * 1000;

/** How late after its watch was armed a worker's process may read as started: `ps` gives whole seconds. */
const workerStartToleranceMs = 2000;

/** Interpreters an agent CLI may run under, its script the next word (an npm install of Claude Code: `node …/cli.js`). */
const scriptInterpreterNames: ReadonlySet<string> = new Set(['node', 'nodejs', 'bun']);
/** A script path of an agent CLI an interpreter runs, by the CLI it is. */
const agentScriptPatterns = {
  claude: /(?:^|\/)claude(?:\.[cm]?js)?$|\/@anthropic-ai\/claude-code\//,
  opencode: /(?:^|\/)opencode(?:\.[cm]?js)?$|\/opencode-ai\//,
} as const;
/** The print flags of a `claude -p` worker (the `charness-delegate-claude` skill). */
const claudePrintFlags: ReadonlySet<string> = new Set(['-p', '--print']);
/** What the bot's OWN Claude agents are launched with (json-stream): such a process is a topic's agent, never a worker. */
const claudeStreamInputPattern = /--input-format(?:=|\s+)stream-json\b/;
/** The subcommand of an `opencode run` worker (the `charness-delegate-opencode` skill); the bot's server is `opencode serve`. */
const openCodeWorkerSubcommand = 'run';

/** @description The last segment of a path. */
function getBaseName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf('/') + 1);
}

/** @description Which agent CLI a command line runs and the words after it: by its program, or the script an interpreter runs. */
function getAgentCommand(words: readonly string[]): { cli: keyof typeof agentScriptPatterns; args: readonly string[] } | null {
  const programName = getBaseName(words[0] ?? '');
  if (programName === 'claude' || programName === 'opencode') return { cli: programName, args: words.slice(1) };
  if (!scriptInterpreterNames.has(programName)) return null;
  const script = words[1] ?? '';
  if (agentScriptPatterns.claude.test(script)) return { cli: 'claude', args: words.slice(2) };
  if (agentScriptPatterns.opencode.test(script)) return { cli: 'opencode', args: words.slice(2) };
  return null;
}

/**
 * @description Whether a command line is an agent WORKER's, as the `charness-delegate-*` skills launch one: `claude -p …` (by any path,
 * or an interpreter running Claude Code's script) that is not a json-stream session — the bot's own topic agents are — or
 * `opencode run …` (the bot's server is `opencode serve`). Anything else — a topic's agent, a shell, a build, a test run, a recycled
 * pid now naming another program — is never stopped by `/sleep`.
 */
export function checkIsAgentWorkerCommandLine(commandLine: string): boolean {
  const command = getAgentCommand(commandLine.trim().split(/\s+/));
  if (command === null) return false;
  if (command.cli === 'opencode') return command.args[0] === openCodeWorkerSubcommand;
  return command.args.some((word) => claudePrintFlags.has(word)) && !claudeStreamInputPattern.test(commandLine);
}

/**
 * @description Whether `/sleep` may stop this process as the worker of a watch armed at `watchArmedAtMs`: an agent worker's
 * command line, and started before the watch was armed (a worker is launched first, its pid then goes into the watch). A process
 * that started later carries a RECYCLED pid: the worker the watch was armed on is gone.
 */
export function checkIsStoppableWorker(workerProcess: WorkerProcess, watchArmedAtMs: number): boolean {
  return checkIsWorkerProcessOfWatch(workerProcess, watchArmedAtMs) && checkIsAgentWorkerCommandLine(workerProcess.commandLine);
}

/** @description Whether the process can be the one the watch was armed on: it started no later than the watch (a recycled pid did). */
function checkIsWorkerProcessOfWatch(workerProcess: WorkerProcess, watchArmedAtMs: number): boolean {
  return workerProcess.startedAtMs <= watchArmedAtMs + workerStartToleranceMs;
}

/**
 * @description The target of the stop signal: the worker's whole process group when the worker leads its own (an agent launches it
 * detached, `setsid`, so its children — tool calls, a build — go with it), else the worker's process alone (a group led by another
 * process may be the agent's own, or the bot's).
 */
export function getWorkerStopTarget(workerProcess: Pick<WorkerProcess, 'pid' | 'processGroupId'>): number {
  return workerProcess.processGroupId === workerProcess.pid ? -workerProcess.pid : workerProcess.pid;
}

/** @name SleepWorker @description A worker `/sleep` names: the watch's shown name, its processes, run directory and folder. */
export interface SleepWorker {
  name: string;
  pids: number[];
  runDir: string | null;
  workDir: string | null;
  /** When its watch was armed: how long the worker has run, as the screen says. */
  armedAtMs: number;
}

/** @name SleepWorkerStop @description A worker to stop: what it is, and the processes to signal. */
export interface SleepWorkerStop {
  watch: ScheduleRecord;
  worker: SleepWorker;
  processes: WorkerProcess[];
}

/**
 * @name SleepSchedulePlan
 * @description What `/sleep` does with the topic's schedules: `kept` (the agent jobs the person asked for — {@link checkIsKeptAgentJob}),
 * `removed` (every other agent prompt job, every check that is not a live worker's watch, every watch whose worker is gone),
 * `workerStops` (a worker it can prove is an agent worker: stopped, its watch removed), `quietWatches` (a live worker it cannot prove:
 * its watch made quiet; one already quiet is not listed), and how many `/reminders` reminders stay.
 */
export interface SleepSchedulePlan {
  kept: ScheduleRecord[];
  removed: ScheduleRecord[];
  workerStops: SleepWorkerStop[];
  quietWatches: ScheduleRecord[];
  reminderCount: number;
}

/** @description A watch's worker as the surfaces name it: the shown name, the pids, its run directory, the folder it runs in. */
export function getSleepWorker(watch: ScheduleRecord, processes: readonly WorkerProcess[]): SleepWorker {
  return {
    name: getCheckShownName(watch.name),
    pids: processes.length > 0 ? processes.map((workerProcess) => workerProcess.pid) : getWorkerWatchPids(watch.checkCommand ?? ''),
    runDir: watch.statusWorkerRunDir ?? getWorkerWatchRunDir(watch.checkCommand ?? ''),
    workDir: processes.find((workerProcess) => workerProcess.workDir !== null)?.workDir ?? null,
    armedAtMs: Date.parse(watch.createdAt),
  };
}

/** @description The process ids `/sleep` reads before it sorts the schedules: those of the running worker watches. */
export function getSleepWorkerPids(records: readonly ScheduleRecord[]): number[] {
  return [...new Set(records.filter(checkIsWorkerWatchRunning).flatMap((record) => getWorkerWatchPids(record.checkCommand ?? '')))];
}

/**
 * @description Whether `/sleep` keeps an agent's job (not a `/reminders` reminder — those always stay): the person asked for it
 * (`isUserRequested`); or, on a job made before that mark existed, a one-shot (not a check) more than a day ahead at `nowMs`. A worker
 * watch never is: it is the agent's own.
 */
export function checkIsKeptAgentJob(record: ScheduleRecord, nowMs: number): boolean {
  if (checkIsWorkerWatch(record)) return false;
  if (record.isUserRequested !== undefined) return record.isUserRequested;
  return record.spec.kind === 'once' && !checkIsCheckSchedule(record) && record.nextRunAt !== null && record.nextRunAt - nowMs > legacyKeptOneShotLeadMs;
}

/**
 * @description Sort the topic's schedules for `/sleep` at `nowMs` (see {@link SleepSchedulePlan}). `readProcess` gives what was read of a
 * pid (read beforehand: {@link getSleepWorkerPids}). A watch with a pid that could not be read keeps running under a quiet watch: its
 * worker is neither taken for gone nor stopped on a partial reading.
 */
export function getSleepSchedulePlan(records: readonly ScheduleRecord[], readProcess: (pid: number) => WorkerProcessReading, nowMs: number): SleepSchedulePlan {
  const plan: SleepSchedulePlan = { kept: [], removed: [], workerStops: [], quietWatches: [], reminderCount: 0 };
  for (const record of records) {
    if (checkIsReminderSchedule(record)) {
      plan.reminderCount += 1;
      continue;
    }
    if (checkIsKeptAgentJob(record, nowMs)) {
      plan.kept.push(record);
      continue;
    }
    if (!checkIsWorkerWatch(record) || !checkIsWorkerWatchRunning(record)) {
      plan.removed.push(record);
      continue;
    }
    const pids = getWorkerWatchPids(record.checkCommand ?? '');
    const armedAtMs = Date.parse(record.createdAt);
    const readings = pids.map(readProcess);
    const isAnyUnreadable = readings.some((reading) => reading.kind === 'unreadable');
    // A process that started after the watch carries a recycled pid: the watch's worker is gone.
    const alive = readings
      .flatMap((reading) => (reading.kind === 'alive' ? [reading.process] : []))
      .filter((workerProcess) => checkIsWorkerProcessOfWatch(workerProcess, armedAtMs));
    if (pids.length > 0 && alive.length === 0 && !isAnyUnreadable) {
      plan.removed.push(record);
      continue;
    }
    if (alive.length > 0 && !isAnyUnreadable && alive.every((workerProcess) => checkIsStoppableWorker(workerProcess, armedAtMs))) {
      plan.workerStops.push({ watch: record, worker: getSleepWorker(record, alive), processes: alive });
      continue;
    }
    if (record.isWakeQuiet !== true) plan.quietWatches.push(record);
  }
  return plan;
}

/**
 * @name SleepTopicAgent
 * @description The topic's agent as `/sleep` sees it: none (no agent picked, a released one), the raw shell, the deprecated tmux
 * Claude (refused: frozen), or one it can put to sleep.
 */
export type SleepTopicAgent = 'none' | 'terminal' | 'tmuxClaude' | 'sleepable';

/** @name SleepTopicReading @description What `/sleep` reads of a topic before it decides. */
export interface SleepTopicReading {
  isGeneral: boolean;
  agent: SleepTopicAgent;
  /** The agent's process runs now. */
  isProcessActive: boolean;
  /** The conversation has an id to resume (it sleeps, or runs). */
  hasConversation: boolean;
  /** A turn runs now: `/sleep` interrupts it. */
  isTurnRunning: boolean;
  /** An API-error retry or a usage-limit wait is armed: it would resume the agent. */
  isRetryArmed: boolean;
  /**
   * The idle countdown or an agent-armed compaction is armed: on a stopped per-turn conversation it would resume the agent to compact it
   * (L-D7), so that conversation is not «already asleep».
   */
  isIdleWorkArmed: boolean;
  schedules: SleepSchedulePlan;
}

/**
 * @name SleepEntry
 * @description What `/sleep` answers at once: a refusal or a note (General, no agent, the tmux backend, already asleep), the
 * confirmation (a turn runs or workers will be stopped), or the sleep itself.
 */
export type SleepEntry = 'generalOnly' | 'nothingHere' | 'tmuxRefused' | 'alreadyAsleep' | 'confirm' | 'sleepNow';

/** @description Whether the schedules hold anything `/sleep` would change. */
function checkHasScheduleWork(plan: SleepSchedulePlan): boolean {
  return plan.removed.length > 0 || plan.workerStops.length > 0 || plan.quietWatches.length > 0;
}

/**
 * @description What `/sleep` does in a topic (the owner's decision 5: no choices on the screen — the confirmation only when
 * something RUNS that it stops). A topic whose process is already down with nothing left to remove — no schedule, no armed retry, no
 * idle countdown that would resume it to compact — is already asleep; with no conversation either there is nothing to put to sleep.
 */
export function getSleepEntry(reading: SleepTopicReading): SleepEntry {
  if (reading.isGeneral) return 'generalOnly';
  if (reading.agent === 'none' || reading.agent === 'terminal') return 'nothingHere';
  if (reading.agent === 'tmuxClaude') return 'tmuxRefused';
  const hasWork = reading.isProcessActive || reading.isRetryArmed || reading.isIdleWorkArmed || checkHasScheduleWork(reading.schedules);
  if (!hasWork) return reading.hasConversation ? 'alreadyAsleep' : 'nothingHere';
  return reading.isTurnRunning || reading.schedules.workerStops.length > 0 ? 'confirm' : 'sleepNow';
}

/** @description A list under its header, one item per row: a phone shows a long list as a wall of text otherwise. */
function formatSleepList(header: string, items: readonly string[]): string[] {
  return items.length > 0 ? [header, ...items.map((item) => t('sleep.listRowText', { item }))] : [];
}

/** @description What stays: the agent jobs kept, each by its schedule and name, and the count of `/reminders` reminders. */
function formatKeptLines(keptJobs: readonly SleepJob[], reminderCount: number): string[] {
  const lines = formatSleepList(t('sleep.keptHeaderText'), keptJobs.map(formatJobForTopic));
  if (reminderCount > 0) lines.push(t('sleep.resultRemindersText', { count: reminderCount }));
  return lines;
}

/** @description The confirmation's text: what runs and will be stopped, the workers that run on, what stays, and what follows. */
export function buildSleepConfirmText(input: { isTurnRunning: boolean; schedules: SleepSchedulePlan; nowMs: number }): string {
  const lines = [t('sleep.confirmTitleText')];
  if (input.isTurnRunning) lines.push(t('sleep.confirmTurnText'));
  const formatWorkerRow = (worker: SleepWorker): string => t('sleep.confirmWorkerRowText', { name: worker.name, elapsed: getCheckStatusElapsedText(input.nowMs - worker.armedAtMs) });
  const { workerStops, quietWatches } = input.schedules;
  if (workerStops.length > 0) {
    lines.push(t('sleep.confirmWorkersText', { count: workerStops.length }));
    lines.push(...workerStops.map(({ worker }) => formatWorkerRow(worker)));
  }
  // A worker the bot cannot prove is an agent's runs on: named too, so «everything else is removed» below hides nothing that runs.
  if (quietWatches.length > 0) {
    lines.push(t('sleep.confirmQuietWorkersText', { count: quietWatches.length }));
    lines.push(...quietWatches.map((watch) => formatWorkerRow(getSleepWorker(watch, []))));
  }
  lines.push(...formatKeptLines(input.schedules.kept.map((record) => getSleepJob(record, input.nowMs)), input.schedules.reminderCount));
  lines.push(t('sleep.confirmFooterText'));
  return lines.join('\n');
}

/** Callback data of the confirmation: `slp_<drawing>_go` (sleep) and `slp_<drawing>_no` (cancel). */
export const sleepCallbackPattern = /^slp_(\d+)_(go|no)$/;

/** @name SleepTap @description A decoded confirmation tap: which drawing of the screen, and the button. */
export interface SleepTap {
  drawing: number;
  isConfirmed: boolean;
}

/** @description The callback data of a confirmation button, the drawing baked in. */
export function buildSleepCallbackData(drawing: number, isConfirmed: boolean): string {
  return `slp_${drawing}_${isConfirmed ? 'go' : 'no'}`;
}

/** @description A confirmation button's data decoded; `null` for any other data. */
export function parseSleepCallbackData(data: string): SleepTap | null {
  const match = sleepCallbackPattern.exec(data);
  return match ? { drawing: Number.parseInt(match[1], 10), isConfirmed: match[2] === 'go' } : null;
}

/** @name SleepJob @description A job removed or kept, as the topic and the agent are told of it. */
export interface SleepJob {
  name: string;
  /** The schedule in the topic's words (`scheduleText.ts`). */
  shownScheduleText: string;
  /** The schedule as the agent reads it (`describeSchedule`, English). */
  agentScheduleText: string;
  prompt: string;
  isCheck: boolean;
}

/** @description A job as the result and the agent's note name it. */
export function getSleepJob(record: ScheduleRecord, nowMs: number): SleepJob {
  return {
    name: record.name,
    shownScheduleText: getAnnouncedScheduleText(record.spec, nowMs),
    agentScheduleText: describeSchedule(record.spec),
    prompt: record.prompt,
    isCheck: record.deliveryKind === 'check',
  };
}

/**
 * @name SleepOutcome
 * @description What a sleep did, for the result the topic shows. `lostWork` is what the agent's process held when it was stopped
 * (its background tasks and own scheduled jobs).
 */
export interface SleepOutcome {
  removedJobs: SleepJob[];
  /** The agent jobs kept: the person asked for them ({@link checkIsKeptAgentJob}). */
  keptJobs: SleepJob[];
  stoppedWorkers: SleepWorker[];
  /** Workers that did not stop when signalled: still running, their watches kept quiet. */
  unstoppedWorkers: SleepWorker[];
  quietWorkerCount: number;
  reminderCount: number;
  lostWork: LostWork | null;
  isLimitWaitCancelled: boolean;
  /**
   * Why the sleep stopped short (a step after the first sweep threw: the interrupt, the compaction, the stop), `null` when it went
   * through. What the outcome lists was done before that, and the agent's note already holds it.
   */
  failure: string | null;
  /** A prompt came while the sleep ran (a kept job's fire, a message from outside the topic's queue): it was held, and wakes the agent now. */
  isMessageWaiting: boolean;
}

/** @description How a worker is named in the result: its name, run directory and folder. */
function formatWorkerForTopic(worker: SleepWorker): string {
  const places = [
    worker.runDir === null ? null : t('sleep.workerRunDirText', { path: worker.runDir }),
    worker.workDir === null ? null : t('sleep.workerFolderText', { path: worker.workDir }),
  ].filter((place): place is string => place !== null);
  return places.length > 0 ? `${worker.name} (${places.join(', ')})` : worker.name;
}

/** @description A job as the topic lists it: a check by its name, a prompt job by its schedule and name. */
function formatJobForTopic(job: SleepJob): string {
  return job.isCheck ? t('sleep.checkLabel', { name: job.name }) : t('sleep.jobLabel', { schedule: job.shownScheduleText, name: job.name });
}

/**
 * @description The result the confirmation (or the reply) becomes: what was removed, stopped and kept — or, when a step failed, why,
 * and what was already done before it.
 */
export function buildSleepResultText(outcome: SleepOutcome): string {
  const lines = buildSleepResultDetailLines(outcome);
  if (outcome.failure === null) {
    return [t('sleep.resultTitleText'), ...lines, ...(outcome.isMessageWaiting ? [t('sleep.resultMessageWaitingText')] : [])].join('\n');
  }
  // What was removed and stopped before the failure stays done: the operator is told it, the agent finds it in its note. What came
  // meanwhile goes to an agent that may never have stopped: said apart, after the lists, never as «wakes it».
  const failed = [t('sleep.failedText', { error: outcome.failure }), ...(lines.length > 0 ? [t('sleep.failedDoneText'), ...lines] : [])];
  return [...failed, ...(outcome.isMessageWaiting ? [t('sleep.failedMessageWaitingText')] : [])].join('\n');
}

/** @description The result's lines under its title: what was removed, stopped and kept. */
function buildSleepResultDetailLines(outcome: SleepOutcome): string[] {
  const lines: string[] = [];
  lines.push(...formatSleepList(t('sleep.removedHeaderText'), outcome.removedJobs.map(formatJobForTopic)));
  const insideParts = [
    outcome.lostWork && outcome.lostWork.backgroundTasks.length > 0 ? t('sleep.resultInsideTasksText', { count: outcome.lostWork.backgroundTasks.length }) : null,
    outcome.lostWork && outcome.lostWork.scheduledJobCount > 0 ? t('sleep.resultInsideJobsText', { count: outcome.lostWork.scheduledJobCount }) : null,
  ].filter((part): part is string => part !== null);
  if (insideParts.length > 0) lines.push(t('sleep.resultInsideText', { list: insideParts.join(', ') }));
  lines.push(...formatSleepList(t('sleep.workersStoppedHeaderText'), outcome.stoppedWorkers.map(formatWorkerForTopic)));
  lines.push(...formatSleepList(t('sleep.workersUnstoppedHeaderText'), outcome.unstoppedWorkers.map(formatWorkerForTopic)));
  if (outcome.quietWorkerCount > 0) lines.push(t('sleep.resultWorkersQuietText', { count: outcome.quietWorkerCount }));
  if (outcome.isLimitWaitCancelled) lines.push(t('sleep.resultLimitWaitText'));
  lines.push(...formatKeptLines(outcome.keptJobs, outcome.reminderCount));
  return lines;
}

/**
 * @name SleepQuestionContent
 * @description What a confirmation named as running and stopped: the turn it said is interrupted, and the watches of the workers it said
 * will be stopped.
 */
export interface SleepQuestionContent {
  isTurnMentioned: boolean;
  workerWatchIds: string[];
}

/** @description What the confirmation drawn from `reading` names. */
export function getSleepQuestionContent(reading: Pick<SleepTopicReading, 'isTurnRunning' | 'schedules'>): SleepQuestionContent {
  return { isTurnMentioned: reading.isTurnRunning, workerWatchIds: reading.schedules.workerStops.map((workerStop) => workerStop.watch.id) };
}

/**
 * @description Whether a tap on the question `asked` still covers what the sleep would stop now (`reading`, read at the tap): no turn
 * runs that it did not name, and every worker to stop is one it listed (one that ended since is no reason to ask again). Otherwise it is
 * asked again in place: nothing is interrupted or stopped on a question about something else.
 */
export function checkIsSleepQuestionCurrent(reading: Pick<SleepTopicReading, 'isTurnRunning' | 'schedules'>, asked: SleepQuestionContent): boolean {
  if (reading.isTurnRunning && !asked.isTurnMentioned) return false;
  return reading.schedules.workerStops.every((workerStop) => asked.workerWatchIds.includes(workerStop.watch.id));
}

/**
 * @name SleepAttempt
 * @description What a sleep the operator confirmed did: `slept` with its outcome, or `turnStarted` — a turn began between the reading
 * and the sleep (a start's replay, a kept job's fire) and the operator was not asked about one: nothing was done, the question comes
 * instead, so no turn is cut off unasked.
 */
export type SleepAttempt = { kind: 'slept'; outcome: SleepOutcome } | { kind: 'turnStarted' };

/** @name SleepNoteJob @description A removed job as the agent's note keeps it (persisted). */
export interface SleepNoteJob {
  name: string;
  scheduleText: string;
  prompt: string;
}

/** @name SleepNoteWorker @description A worker as the agent's note keeps it (persisted). */
export interface SleepNoteWorker {
  name: string;
  pids: number[];
  runDir: string | null;
  workDir: string | null;
}

/**
 * @name SleepNoteRecord
 * @description What the agent is told with the prompt that wakes it after `/sleep` (persisted in `state.json` until then): when,
 * the jobs removed, the workers stopped and those left running under a quiet watch.
 */
export interface SleepNoteRecord {
  at: number;
  removedJobs: SleepNoteJob[];
  stoppedWorkers: SleepNoteWorker[];
  quietWorkers: SleepNoteWorker[];
  /**
   * Why the sleep stopped short after its first sweep (`SleepOutcome.failure`): the process may still run and the rest was not done,
   * so the note must not say it was stopped. Absent when the sleep went through — a later `/sleep` that did clears it.
   */
  stopFailure?: string;
}

/** @description A worker as the agent's note keeps it. */
export function getSleepNoteWorker(worker: SleepWorker): SleepNoteWorker {
  return { name: worker.name, pids: worker.pids, runDir: worker.runDir, workDir: worker.workDir };
}

/**
 * @description One note from two sleeps the agent was not woken between (a second `/sleep` that found jobs created since, say): the
 * newer time, every job and worker of both.
 */
export function mergeSleepNotes(untold: SleepNoteRecord | undefined, newer: SleepNoteRecord): SleepNoteRecord {
  if (!untold) return newer;
  return {
    at: newer.at,
    removedJobs: [...untold.removedJobs, ...newer.removedJobs],
    stoppedWorkers: [...untold.stoppedWorkers, ...newer.stoppedWorkers],
    quietWorkers: [...untold.quietWorkers, ...newer.quietWorkers],
    // The newer sleep's end is what stands: one that went through says nothing of an older one's failure.
    ...(newer.stopFailure === undefined ? {} : { stopFailure: newer.stopFailure }),
  };
}

/** @description A worker line of the agent's note: name, pids, run directory and folder. */
function formatWorkerForAgent(worker: SleepNoteWorker): string {
  const parts = [
    worker.pids.length > 0 ? `PID ${worker.pids.join(', ')}` : null,
    worker.runDir === null ? null : `run directory ${worker.runDir}`,
    worker.workDir === null ? null : `working folder ${worker.workDir}`,
  ].filter((part): part is string => part !== null);
  return `- "${worker.name}"${parts.length > 0 ? ` — ${parts.join('; ')}` : ''}`;
}

/**
 * @description The ONE note the agent reads ahead of the prompt that wakes it after `/sleep`, the loss of its process included (the
 * lost-work note is merged in, never a second block). English with the baked reply-language directive, like every agent-facing text.
 */
export function buildSleepNote(record: SleepNoteRecord, lostWork: LostWork | null, replyLanguage: string): string {
  const time = formatLocalDateAndClock(record.at);
  const lines = [record.stopFailure === undefined
    ? `[charness] The operator put this topic to sleep with /sleep at ${time}: your process was stopped and everything that would have woken you was removed.`
    : `[charness] The operator ran /sleep at ${time}, but it stopped short (${record.stopFailure}): your process may not have been stopped, and only what is listed below was removed or stopped.`];
  const lostText = lostWork === null ? '' : describeLostWorkForAgent(lostWork);
  if (lostText !== '') lines.push(`Your process took with it: ${lostText}. No notification will ever arrive for that.`);
  if (record.removedJobs.length > 0) {
    lines.push('Bot schedules removed (arm again with schedule_create only what still matters):');
    for (const job of record.removedJobs) lines.push(`- "${job.name}" — ${job.scheduleText}; prompt: ${job.prompt}`);
  }
  if (record.stoppedWorkers.length > 0) {
    lines.push('Workers stopped (their process group was terminated; their watches removed) — their work may be half done, look at their run directory and working folder before anything else:');
    for (const worker of record.stoppedWorkers) lines.push(formatWorkerForAgent(worker));
  }
  if (record.quietWorkers.length > 0) {
    lines.push('Workers left running (the bot could not prove they are agent workers): their watches woke nobody while the topic slept and wake you again from now on — read their results first if they ended:');
    for (const worker of record.quietWorkers) lines.push(formatWorkerForAgent(worker));
  }
  lines.push(`Read this before the message below; tell the user about it, IN ${replyLanguage}, only if it matters for what they ask.`);
  return lines.join('\n');
}
