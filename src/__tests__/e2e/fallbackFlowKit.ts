/**
 * @description What the process-level flows of the usage-limit fallback (`fallbackSwitchE2e.test.ts` — Claude ↔
 * Claude, `fallbackSwitchOpenCodeE2e.test.ts` — to and from OpenCode) share: the slice of `state.json` they read and
 * edit, the fake `claude`'s launch and turn logs, the reset instant the fakes name and how the bot words it, and
 * starting / restarting the instance. Matches neither runner glob.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fakeClaudeHoldExitFileName, fakeClaudeLogFileNames, getFlagValues, getLaunchSessionId, type FakeClaudePrompt, type FakeClaudeTurn } from '../jiraE2e/fakeClaudeContract';
import { enDict } from '../../i18n/en';
import { checkIsPidAlive } from '../../utils/jsonStreamHost';
import { IsolatedCharness, readJsonLines, type IsolatedCharnessOptions, type IsolatedInstanceLayout } from './isolatedCharness';
import type { FakeTelegram, FakeTelegramMessage } from '../telegramE2e/fakeTelegram';
import type { TopicDriver } from '../telegramE2e/topicDriver';
import type { AgentData, BindingData, ClaudeAccountWaitRecord, ClaudeProfileRecord, CompactIdleTrackingEntry, OpenCodeSignInWaitRecord, ParkedSession } from '../../state';
import type { ClaudeProfileOverrideSource } from '../../accountLoad/wakeAdmission';
import type { LimitHeldPrompt } from '../../utils/limitHeldPrompts';
import type { OpenRequestState } from '../../requests/types';
import type { ScheduleRecord } from '../../scheduler/types';
import type { ClaudeAccountAlertState } from '../../utils/claudeAccountAlert';
import type { FallbackChainEntry } from '../../utils/fallbackChain';
import type { ClaudeCostBaseline } from '../../utils/claudeApiSpend';
import type { LimitNoteRecord } from '../../limitNotes/plan';
import type { OpenCodeHandoverRecord, OpenCodeSwitchRecord } from '../../utils/openCodeCarryOver';
import type { LostInputRecord } from '../../utils/lostInputs';
import type { LimitReminderChoice } from '../../limitNotes/reminderChoices';
import type { PendingQuestionState, ReAskedQuestionRecord, OpenQuestionRecord, WithdrawnQuestionRecord, ToolRequestRecord } from '../../types';
import type { TopicChoices, TopicDefaults } from '../../topicChoices';
import type { ClaudeModelStore } from '../../utils/claudeModelVersions';

/** The line the bot prints once its long polling is up. */
const launchLine = 'Launching Telegraf bot (long polling';
const bootTimeoutMs = 60 * 1000;
const agentStartTimeoutMs = 60 * 1000;
/** How long {@link assertOnceSaved} waits for a save, and how often it looks. */
const savedStateTimeoutMs = 20 * 1000;
const savedStatePollMs = 50;
const msPerDay = 24 * 60 * 60 * 1000;
/** The hour (UTC) the fake limit resets at. */
const resetHourUtc = 1;

/** The slice of `state.json` the flows read and edit. */
export interface PersistedState {
  claudeProfiles?: Record<string, ClaudeProfileRecord>;
  /** General's account for all topics; absent for `default`. */
  claudeProfileDefault?: string;
  /** What each account said of its Claude models at its last start, and the versions seen (`claudeModels.ts`). */
  claudeModels?: ClaudeModelStore;
  /** General's values for all topics, and what a person chose in each topic (`topicChoices.ts`). */
  topicDefaults?: TopicDefaults;
  topicChoices?: Record<string, TopicChoices>;
  /** The models limit moves brought to the topics, which stand over their own until a person picks one. */
  claudeModelRuns?: Record<string, string>;
  /** The topics General's last OpenCode change has still to reach. */
  openCodeOwed?: string[];
  /** A topic's own «withdraw an unanswered question after», in hours. */
  questionWithdrawOverrides?: Record<string, number>;
  /** The topics a lost OpenCode 2 sign-in stopped. */
  openCodeSignInWaits?: OpenCodeSignInWaitRecord[];
  /** What the operator was told of the accounts' sign-ins (`utils/claudeAccountAlert.ts`). */
  claudeAccountAlerts?: ClaudeAccountAlertState;
  /** The per-topic account picks, keyed by the topic. */
  claudeProfileOverrides?: Record<string, string>;
  /** Who made each of those picks (`accountLoad/wakeAdmission.ts`), keyed alike. */
  claudeProfileOverrideSources?: Record<string, ClaudeProfileOverrideSource>;
  /** The conversations waiting for a Claude account that can work, with when each wait began (an older bare key is a wait too). */
  claudeAccountWaits?: Array<ClaudeAccountWaitRecord | string>;
  /** The scheduled jobs, by id (a job names the conversation it belongs to in `threadKey`). */
  schedules?: Record<string, ScheduleRecord>;
  /** The ids of the messages each topic holds, a person's from the moment the bot has read them. */
  messages?: Record<string, number[]>;
  /** The requests that wait for an answer, by the topic and who asked. */
  openRequests?: Record<string, OpenRequestState>;
  fallbackChain?: FallbackChainEntry[];
  /** The instance-wide auto-switch choice; absent until an operator chooses (then the default, ON, applies). */
  claudeAutoSwitchOnLimitEnabled?: boolean;
  agents?: Record<string, AgentData>;
  /** The folder each topic is bound to, keyed by the topic. */
  bindings?: Record<string, BindingData>;
  parkedSessions?: Record<string, ParkedSession>;
  /** What the move to OpenCode 2 left for each topic (`utils/openCodeCarryOver.ts`), keyed by the topic. */
  openCodeHandovers?: Record<string, OpenCodeHandoverRecord>;
  openCodeSwitch?: OpenCodeSwitchRecord;
  /** What waits for each topic's agent: over a usage limit, a pause, or until OpenCode is ready. */
  limitHeldPrompts?: Record<string, LimitHeldPrompt[]>;
  /** The armed API-error retries (a usage-limit wait among them), keyed by the topic. */
  apiRetries?: Record<string, { kind: string; attempt: number; fireAt: number; isLimitProbe?: boolean; resumeOn?: FallbackChainEntry }>;
  /** The last conversation cost each topic's Claude session reported (`utils/claudeApiSpend.ts`), keyed by the topic. */
  claudeCostBaselines?: Record<string, ClaudeCostBaseline>;
  /** When the bot last resumed each topic's conversation by itself for lost work (the loop guard), keyed by the topic. */
  lostWorkResumedAt?: Record<string, number>;
  /** The interactive question each topic's agent is waiting on (its message id among the fields), keyed by the topic. */
  pendingQuestions?: Record<string, PendingQuestionState>;
  toolRequests?: Record<string, ToolRequestRecord[]>;
  /** The question the idle compaction re-asked for each topic (its message id among the fields), keyed by the topic. */
  reAskedQuestions?: Record<string, ReAskedQuestionRecord>;
  /** The questions each topic's agent was told to go on without (oldest first), keyed by the topic. */
  setAsideQuestions?: Record<string, OpenQuestionRecord[]>;
  /** The questions of each topic nobody answered in time (oldest first), keyed by the topic. */
  withdrawnQuestions?: Record<string, WithdrawnQuestionRecord[]>;
  /** How many questions each topic ever set aside: the counter the record ids come from, keyed by the topic. */
  setAsideQuestionSequences?: Record<string, number>;
  /** The question wait each topic chose for itself with `/question_wait` (a topic that follows General has none), keyed by the topic. */
  /** The compact-on-idle instants each topic's conversation carries (dropped when the conversation ends), keyed by the topic. */
  compactIdleTracking?: Record<string, CompactIdleTrackingEntry>;
  /** What the accounts notes keep per conversation (`limitNotes/plan.ts`), keyed by the topic. */
  limitNotes?: Record<string, LimitNoteRecord>;
  /** The limit-reminder interval each topic chose for itself with `/limits_reminders` (minutes; `0` = Off), keyed by the topic. */
  limitRemindersOverrides?: Record<string, LimitReminderChoice>;
  /** The messages a stop lost whose senders are still to be told. */
  lostInputs?: LostInputRecord[];
  [field: string]: unknown;
}

export function getStatePath(layout: IsolatedInstanceLayout): string {
  return path.join(layout.dataDir, 'state.json');
}

/**
 * The state file as last SAVED: a save waits for a pause in the changes (`DEFAULT_SAVE_DEBOUNCE_MS`), so right after something the bot just did,
 * a value that must appear, change or go is asserted with {@link assertOnceSaved} (or waited for), one that must stay as it is with one read.
 */
export function readPersistedState(layout: IsolatedInstanceLayout): PersistedState {
  return JSON.parse(fs.readFileSync(getStatePath(layout), 'utf8'));
}

/**
 * Assert what the bot saves in `state.json`: the same assertions again until they hold, for the save comes a moment after what the flow
 * saw (a message, a launch, a log line). When they never hold, the last failure is thrown as it is, the values in it.
 * Not for a value that must stay absent or unchanged, nor where something else in the bot (a timer, a retry) can make it true within the
 * timeout: the wait would then pass on a broken bot.
 */
export async function assertOnceSaved(assertSaved: () => void, timeoutMs: number = savedStateTimeoutMs): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  do {
    try {
      assertSaved();
      return;
    } catch (e) {
      lastError = e;
    }
    await new Promise((resolve) => setTimeout(resolve, savedStatePollMs));
  } while (Date.now() < deadline);
  throw lastError;
}

/** One launch the fake `claude` logged. */
export interface FakeLaunch {
  argv: string[];
  isSessionLaunch: boolean;
  pid: number;
  /** The pid of an earlier process of the same conversation that was STILL running when this one started, else `null`. */
  overlapsPid?: number | null;
  /** The `CLAUDE_CONFIG_DIR` the process was started with: a second account's directory; `null` for the first. */
  claudeConfigDir: string | null;
  /** The NAMES of the variables the process was started with (never a value). */
  envNames?: string[];
  /** Whether the `apiKeyHelper` of its `--settings` printed a plausible API key; `null` without a helper. */
  isHelperKeyPlausible?: boolean | null;
  /** The `autoCompactWindow` of its own `--settings` (`utils/claudeAutoCompactWindow.ts`); `null` without one. */
  launchSettingsAutoCompactWindow?: unknown;
}

/** Every launch the fake logged: the sessions and the one-shot calls (`auth status`, `--version`). */
export function getAllLaunches(layout: IsolatedInstanceLayout): FakeLaunch[] {
  return readJsonLines<FakeLaunch>(path.join(layout.fakeLogDir, fakeClaudeLogFileNames.launches));
}

export function getSessionLaunches(layout: IsolatedInstanceLayout): FakeLaunch[] {
  return getAllLaunches(layout).filter((launch) => launch.isSessionLaunch);
}

/** Every turn the fake agents ran, whatever it was labelled (a «continue» nudge carries no request, so no label). */
export function getAllAgentTurns(layout: IsolatedInstanceLayout): FakeClaudeTurn[] {
  return readJsonLines<FakeClaudeTurn>(path.join(layout.fakeLogDir, fakeClaudeLogFileNames.turns));
}

export function getAgentTurns(layout: IsolatedInstanceLayout, label: string): FakeClaudeTurn[] {
  return getAllAgentTurns(layout).filter((turn) => turn.issueKey === label);
}

export interface TurnLaunchMatch {
  sessionId: string;
  /** The account's config directory the process runs under; `null` for the default account. */
  configDir: string | null;
  /** A `--model` the process was launched with. */
  model: string;
}

/** @description Whether some turn — labelled or not — ran in a process launched for `match.sessionId` under `match.configDir` with `--model <match.model>`. */
export function checkHasTurnOnLaunch(layout: IsolatedInstanceLayout, match: TurnLaunchMatch): boolean {
  const launches = getSessionLaunches(layout);
  return getAllAgentTurns(layout).some((turn) => {
    const launch = launches.find((candidate) => candidate.pid === turn.pid);
    return launch !== undefined
      && getLaunchSessionId(launch.argv) === match.sessionId
      && launch.claudeConfigDir === match.configDir
      && getFlagValues(launch.argv, '--model').includes(match.model);
  });
}

/** The launch of the process that ran turn `turnIndex` of `label` (the fake records launches by pid). */
export function getLaunchOfTurn(layout: IsolatedInstanceLayout, label: string, turnIndex: number): FakeLaunch {
  const turn = getAgentTurns(layout, label)[turnIndex];
  if (!turn) throw new Error(`turn ${turnIndex + 1} of ${label} is not recorded`);
  const launch = getSessionLaunches(layout).filter((candidate) => candidate.pid === turn.pid).at(-1);
  if (!launch) throw new Error(`no launch recorded for the process ${turn.pid} that ran ${label}`);
  return launch;
}

/** The config directory a second Claude account `name` runs under. */
export function getAccountConfigDir(layout: IsolatedInstanceLayout, name: string): string {
  return path.join(layout.dataDir, 'claude-profiles', name);
}

/** How many times a boot whose auth status probe of an account timed out is restarted before the step fails. */
const slowAuthProbeRestartLimit = 3;

/**
 * @description Wait until the boot's account scan recorded what `checkIsRecorded` asks. The bot gives `claude auth status` 20 s
 * (`claudeAuthStatusProbeTimeoutMs`; it was 5 s) and asks an account that gave no answer again only after 5 minutes; the fake `claude`
 * (node + tsx) takes about 1 s on a calm box but started slower than the old 5 s while a full flow run booted several instances at once
 * (seen in two flows: both probes of a boot timed out, and every
 * later step failed with it). Only that proven case — the bot's own «gave no status: timed out» line for `configDir`, new since the
 * last boot — restarts the bot (`restart`), logged, at most {@link slowAuthProbeRestartLimit} times: a restart forgets the 5-minute
 * window and its boot scan probes again. Anything else fails the step as before.
 */
export async function waitForBootAuthProbe(options: {
  description: string;
  timeoutMs: number;
  configDir: string;
  getCharness: () => IsolatedCharness;
  checkIsRecorded: () => boolean;
  restart: () => Promise<void>;
}): Promise<void> {
  const timedOutLine = `[accounts] the auth status probe under ${options.configDir} gave no status: timed out`;
  for (let restartCount = 0; ; restartCount += 1) {
    // The output may accumulate across restarts: only a timed-out line written by THIS boot counts.
    const output = (): string => options.getCharness().output;
    const bootOutputStart = output().lastIndexOf('Charness Bot (multi-thread) starting...');
    const checkIsTimedOutThisBoot = (): boolean => output().indexOf(timedOutLine, bootOutputStart) >= 0;
    await options.getCharness().waitFor(options.description, options.timeoutMs, () => options.checkIsRecorded() || checkIsTimedOutThisBoot());
    if (options.checkIsRecorded()) return;
    if (restartCount >= slowAuthProbeRestartLimit) throw new Error(`the boot's auth status probe under ${options.configDir} timed out on ${restartCount + 1} boots in a row`);
    console.log(`[flow] the fake claude answered the boot's auth status probe too late (a loaded box): restarting the bot (${restartCount + 1} of ${slowAuthProbeRestartLimit}), its boot scan probes again`);
    await options.restart();
  }
}

/** The instant the fakes say the limit resets: a few days ahead, so the notice and the button carry the date. */
export function computeResetsAtIso(daysAhead: number): string {
  const now = new Date(Date.now() + daysAhead * msPerDay);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), resetHourUtc)).toISOString();
}

/** The reset as the bot words it in an instance whose zone is UTC. */
export function getResetClock(resetsAtIso: string): string {
  return `${resetsAtIso.slice(0, 10)} ${resetsAtIso.slice(11, 16)}`;
}

/**
 * The bot's usage-limit «switched» notices in a topic. They start with the switch mark like the question and the
 * outcome lines of a MANUAL switch between backends, so the limit wording tells them apart.
 */
export function listSwitchNotices(driver: TopicDriver): FakeTelegramMessage[] {
  return driver.listMessages().filter((message) => message.text.startsWith('🔁') && message.text.includes('usage limit'));
}

/** The «continue» prompts the bot sent the fake `claude` by itself (a turn a limit cut off, moved or waited out), oldest first. */
export function listContinuePrompts(layout: IsolatedInstanceLayout): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(layout.fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes(enDict['apiRetry.continueNudge']));
}

/** The context bridges (`[Backend switch] …`) the fake `claude` was sent, oldest first. */
export function listBridgePrompts(layout: IsolatedInstanceLayout): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(layout.fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes('[Backend switch]'));
}

/** What a flow starts in place of the checkout's plain `charness`, and how long its first boot may take. */
export interface InstanceLaunch {
  options?: IsolatedCharnessOptions;
  bootTimeoutMs?: number;
}

/** Start charness on the instance and wait for its first poll to reach the fake Bot API. */
export async function startCharnessOnInstance(
  layout: IsolatedInstanceLayout,
  fakeTelegram: FakeTelegram,
  launch: InstanceLaunch = {},
): Promise<IsolatedCharness> {
  const charness = new IsolatedCharness(layout, launch.options);
  const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
  await charness.start(launch.bootTimeoutMs ?? bootTimeoutMs, (runOutput) => runOutput.includes(launchLine) && fakeTelegram.listCalls('getUpdates').length > pollsBefore);
  return charness;
}

/** Stop the bot, edit `state.json` the way a persisted instance would hold it, start the bot again (`launch`: how, when not the plain way). */
export async function restartCharnessWithState(
  layout: IsolatedInstanceLayout,
  fakeTelegram: FakeTelegram,
  running: IsolatedCharness,
  edit: (state: PersistedState) => void,
  launch?: InstanceLaunch,
): Promise<IsolatedCharness> {
  await running.stop();
  const persisted = readPersistedState(layout);
  edit(persisted);
  fs.writeFileSync(getStatePath(layout), JSON.stringify(persisted));
  return startCharnessOnInstance(layout, fakeTelegram, launch);
}

interface ExitPick {
  triggerLimit: () => void;
  topicKey: string;
  account: string;
  pick: () => Promise<FakeTelegramMessage>;
}

/** Hold the exit flush until the pick is recorded. The sign-in probe and pick must beat the bot's 5 s kill deadline. */
export async function pickDuringExit(charness: IsolatedCharness, layout: IsolatedInstanceLayout, options: ExitPick): Promise<void> {
  const oldPid = getSessionLaunches(layout).at(-1)?.pid;
  if (!oldPid) throw new Error('No running agent to switch');
  const holdPath = path.join(layout.fakeStateDir, fakeClaudeHoldExitFileName);
  fs.writeFileSync(holdPath, '');
  try {
    options.triggerLimit();
    await charness.waitFor('the bot to stop the process for the move', agentStartTimeoutMs, () =>
      readPersistedState(layout).claudeProfileOverrideSources?.[options.topicKey] === 'limit' &&
      readJsonLines<{ pid: number }>(path.join(layout.fakeLogDir, fakeClaudeLogFileNames.stopSignals)).some((record) => record.pid === oldPid));
    const reply = options.pick();
    const recorded = charness.waitFor('the pick before the process exits', agentStartTimeoutMs, () => {
      if (!checkIsPidAlive(oldPid)) throw new Error('The old CLI exited before the pick was recorded');
      const state = readPersistedState(layout);
      return state.claudeProfileOverrides?.[options.topicKey] === options.account && state.claudeProfileOverrideSources?.[options.topicKey] === 'operator';
    }).then(() => fs.rmSync(holdPath, { force: true }));
    await Promise.all([reply, recorded]);
  } finally {
    fs.rmSync(holdPath, { force: true });
  }
}

/** Wait until the fake agent runs in a NEW process started with `configDir` (`null`: the first account) on `sessionId`. */
export async function waitForSessionRespawn(
  charness: IsolatedCharness,
  layout: IsolatedInstanceLayout,
  description: string,
  configDir: string | null,
  sessionId: string,
  launchesBefore: number,
): Promise<void> {
  await charness.waitFor(description, agentStartTimeoutMs, () => {
    const launches = getSessionLaunches(layout);
    const latest = launches.at(-1);
    return launches.length > launchesBefore && latest !== undefined && latest.claudeConfigDir === configDir && getLaunchSessionId(latest.argv) === sessionId;
  });
}

/** The `/limits` board a topic shows, found by the callback data of its rows (`lim_*`, or a signed-out account's `acct_signin_*`). */
export interface OpenedLimitsBoard {
  message: FakeTelegramMessage;
  /** The callback data of the row whose label (without its ✓) starts with `rowName` (`Claude · Main` — an account by its display name —, `OpenCode · openai`), on the board's current drawing. */
  rowData: (rowName: string) => string;
  /** The label of that row, on the current drawing. */
  rowLabel: (rowName: string) => string;
}

/**
 * @description The operator types `/limits` in a topic (General included); resolves the board the bot answers with: the
 * newest message after the command that carries account rows (`lim_*`, or only `acct_signin_*` when every account is signed out) — not a
 * wait notice that only names the command in passing.
 */
export async function openLimitsBoard(fakeTelegram: FakeTelegram, driver: TopicDriver, threadId: number): Promise<OpenedLimitsBoard> {
  const sentMessageId = fakeTelegram.pushOperatorMessage(threadId, '/limits');
  const message = await driver.waitForMessage('the /limits board', (candidate) => candidate.message_id > sentMessageId && driver.getKeyboardData(candidate).flat().some((data) => data.startsWith('lim_') || data.startsWith('acct_signin_')));
  // Read off the message's CURRENT keyboard: a row button carries the revision of the drawing it sits in, so a redrawn board's rows
  // have new data and a button of an older drawing is refused.
  const findRow = (rowName: string): { label: string; data: string } => {
    const labels = driver.getKeyboardLabels(message).flat();
    const data = driver.getKeyboardData(message).flat();
    const index = labels.findIndex((label) => label.replace('✓ ', '').startsWith(rowName));
    if (index < 0) throw new Error(`no board row «${rowName}» in ${labels.join(' | ')}`);
    return { label: labels[index], data: data[index] };
  };
  return { message, rowData: (rowName) => findRow(rowName).data, rowLabel: (rowName) => findRow(rowName).label };
}
