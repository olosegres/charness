import { getConversationMark } from '../accountLoad/conversationMark';
import { createHash, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import type {
  AgentAdapter,
  AgentSession,
  AgentRuntimeInfo,
  AgentApiErrorClass,
  CompactionRefusal,
  CompactionResult,
  DisplayPrefsReader,
  EffortSetOutcome,
  EffortState,
  JsonStreamTailOffset,
  JsonStreamTailWriter,
  KeptModelApplyOptions,
  OpenCodeQuestion,
  RecentTurn,
  ReattachRecap,
  ResolvedThreadDisplayPrefs,
  ResumeSessionOptions,
  SeenWatermark,
  SeenWatermarkWriter,
  SendInputOptions,
  SubagentStatusEvent,
  SurfaceOpenQuestionOutcome,
  ThinkingEvent,
  ToolResultEvent,
  TurnEndedEvent,
  TurnModelAnswer,
} from '../types';
import { unnumberedProcessGeneration } from '../types';
import type { OutboundHints } from '../platform/outbound';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import type { OpenCodePendingQuestion } from './openCodeAdapter';
import { classifyAgentApiError, getAuthErrorReason } from '../apiErrorRetry';
import { readTranscriptErrorWrittenAtMs } from '../utils/transcriptErrorTime';
import { questionInterruptedText } from '../utils/openQuestionPlan';
import { checkIsInstalled, installTool } from '../installManager';
import { prepareMcpFlags, cleanupMcpTempFiles } from '../mcpConfig';
import { buildClaudeLaunchAccount, checkIsClaudeAtOtherAddress, getClaudeUserSettingsDir, readClaudeSettingsAddress, readClaudeSettingsSources } from '../utils/claudeAccountSettings';
import { prepareClaudeCompactHookFlags } from '../utils/claudeCompactHook';
import { claudeSettingsFlag } from '../utils/claudeApiKeyHelper';
import type { ClaudeConfigDirApplyResult, ClaudeConfigDirReader, ClaudeModelRejection, ClaudeModelsSink, ClaudeRateLimitSink, ClaudeTurnCostSink } from './claudeConfigDir';
import { checkLoadsUserClaudeSettings, getClaudePlatformEnvironment, getClaudePlatformFlags } from './claudePlatformFlags';
import { getClaudeAgentPluginFlags, getUnloadedAgentSkillsDir } from '../utils/agentPlugin';
import { checkIsBotSkillsEnabled } from '../utils/botSkills';
import {
  checkIsIdleCompactionEnabled,
  checkIsLaunchAutoCompactWindowStale,
  getAutoCompactWindowOfSettingsArgument,
  getClaudeLocalSettingsRoot,
  getClaudeManagedSettingsDir,
  getClaudeSettingsFilePaths,
  getContextCapTokens,
  getLaunchAutoCompactWindow,
  getLocalSettingsRootProbe,
  readOwnAutoCompactWindows,
  type LaunchAutoCompactWindow,
  type LaunchAutoCompactWindowSetting,
} from '../utils/claudeAutoCompactWindow';
import { resolveDataDir } from '../state';
import { getCodeBlockState, getOpenCodeBlockField, outsideCodeBlocks, type CodeBlockState } from '../utils/codeBlocks';
import { readLatestCompactSummaryFromTranscript } from '../utils/claudeCompactSummary';
import { readNewClaudeCompactionSkillsGivenTwice } from '../utils/claudeSkillsGivenTwiceReader';
import { getClaudeBinary } from '../utils/resolveBinary';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';
import { t } from '../i18n';
import { formatResumeContext, resumeContextTurnLimit } from '../resumeContext';
import { getClaudeAvailableLevels, checkIsClaudeEffortLevel, getInstanceDefaultEffort } from '../effortLevels';
import {
  checkIsValidUuid,
  getClaudeProjectsRoot,
  getClaudeTranscriptPath,
  listClaudeSessionsForWorkDir,
  readRecentClaudeTurns,
  readClaudeReattachTranscript,
  clearEffortPref,
  loadEffortPrefs,
  saveEffortPref,
} from './claudeCliAdapter';
import {
  ClaudeStreamLineReader,
  parseStreamJsonLine,
  classifyClaudeStreamMessage,
  buildCanUseToolAllow,
  buildCanUseToolDeny,
  getClaudeAuthErrorCodeReason,
  checkIsModelAnswerTurnEnd,
  type ClaudeStreamAction,
  modelNotFoundErrorCode,
} from '../utils/claudeStreamJson';
import {
  buildMcpReconnectControlRequest,
  buildMcpStatusControlRequest,
  decideMcpHeal,
  getMcpServerStatus,
  mcpControlRequestTimeoutMs,
  type McpHealOutcome,
  type McpReconnectControlRequest,
  type McpStatusControlRequest,
} from '../utils/claudeMcpHeal';
import { execFilePromise, getTmuxSessionTarget, readAgentLaunchEnvironment, startAgentTmuxSession, tmuxAsync } from '../utils/tmuxExec';
import { basePollIntervalMs, getNextPollDelay } from '../utils/pollBackoff';
import { readClaudeContextUsedTokens, readClaudeFirstCallContextTokens, readClaudeLastModelCallAtMsSync, readClaudeRuntimeInfo } from '../utils/claudeRuntimeInfo';
import { checkIsRecord } from '../utils/checkIsRecord';
import { prepareClaudeSessionLaunch, readClaudeTranscriptRestoredCostUsd } from '../utils/claudeTranscriptContent';
import {
  busyIdleWatchdogMs,
  checkShouldClearBusyOnIdle,
  compactionAbsoluteTimeoutMs,
  compactionSilenceTimeoutMs,
  compactionWaitPollMs,
  getCompactionTimeoutOutcome,
  getCompactionWaitVerdict,
} from '../utils/jsonStreamBusyWatchdog';
import {
  buildJsonStreamTmuxSessionName,
  buildWrapperScript,
  readWrapperScriptConfigDir,
  readWrapperScriptLaunchedAtMs,
  readWrapperScriptLaunchFlags,
  readWrapperScriptAutoCompactWindow,
  claudeModelFlag,
  claudeEffortFlag,
  checkIsPidAlive,
  pidExitWaitTimeoutMs,
  waitForPidExitOrKill,
  createStdoutTailState,
  decodeStdoutTailChunk,
  getFileSize,
  getJsonStreamSessionPaths,
  getStdoutLineBoundaryOffset,
  getStdoutTailDecision,
  openFifoWriterNonBlocking,
  parseJsonStreamTmuxSessionName,
  readExitCodeFile,
  readFileByteRange,
  readPidFile,
  readStderrTail,
  resolveAdoptedTail,
  resolveJsonStreamSessionDir,
  stdoutOversizeWarnBytes,
  waitForPidFile,
  writeFifoText,
  FifoWriteError,
  fifoWriteStallTimeoutMs,
  type JsonStreamSessionPaths,
  type StdoutTailState,
} from '../utils/jsonStreamHost';
import { checkIsSameClaudeConfigDir } from '../utils/claudeProfiles';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName } from './adapterNames';
import { checkIsOtherClaudeVersion, claudeModelAliases } from '../utils/claudeModelPlan';
import { readClaudeHandshakeModels } from '../utils/claudeModelVersions';
import { ClaudeStartError } from './claudeStartError';
import { checkIsClaudeAutoStopSupported } from '../utils/claudeCodeVersion';
import { getSessionLaunchOptions, type ClaudeModelReader, type SessionLaunchDefaultsReader } from './sessionLaunchDefaults';
import { checkIsNotificationTurnPending, getPendingWorkHoldRemainingMs, getPendingWorkSignals, pendingWorkHoldDefaultMs, type PendingWorkInput } from '../utils/jsonStreamPendingWork';
import { getInputsAfterEcho, getInputsAfterTurnEnd, getInputsOnTheirWay, getInputsWithOldestEchoMarked, getInputsWithoutEchoMarks, type UnconsumedInput } from '../utils/jsonStreamUnconsumedInput';
import {
  checkIsMidTurnAnswerReminderDue,
  checkIsAnswerTool,
  createIdleMidTurnAnswerWatch,
  getWatchAfterMidTurnMessage,
  getWatchAfterDeliveredAnswer,
  type MidTurnAnswerWatch,
} from '../utils/midTurnAnswerWatch';
import type { BackgroundWorkSignal } from '../utils/workingSignals';
import { checkHasLostWork, getLostWorkFromTailRecord, mergeLostWork, type LostWork } from '../utils/lostWork';
import {
  checkIsLoopStoppedResult,
  cronCreateToolName,
  cronDeleteToolName,
  getCancelledJobIdFromCronDeleteResult,
  getScheduledJobFromCronCreateResult,
  getScheduledJobFromLoopWakeupResult,
  getScheduledJobsAfterFiring,
  loopWakeupJobId,
  loopWakeupToolName,
  type ScheduledJob,
} from '../utils/claudeScheduledJobs';
import { dataDirFs } from '../dataDirFs';


/** The two lifecycles of the json-stream host (see {@link ClaudeJsonStreamAdapter.lifecycle}). */
export type JsonStreamLifecycle = 'idle' | 'perTurn';

/**
 * In-flight explicit stops, per key — a second stop (or a start's implicit stop)
 * AWAITS the first instead of racing it: the delayed first `tmux kill-session`
 * could otherwise land AFTER a fresh same-name spawn and kill the new session.
 * MODULE-level, shared by the idle and the per-turn adapter instances: both host
 * a conversation under the SAME tmux name and dir, and a `/claude_mode` switch
 * stops the process on one instance while the other spawns the next.
 */
const stopsInFlightByKey = new Map<string, Promise<void>>();

/**
 * The number the next spawned, re-spawned or adopted process gets ({@link StreamSession.processGeneration}). MODULE-level for the same
 * reason as {@link stopsInFlightByKey}: a `/claude_mode` switch between the idle and the per-turn instance keeps the conversation's request
 * watches, and a number both instances handed out would read the new process as the one a prompt was written to — a message that died
 * unread with the old process would read as taken in (review 21 #1 a). It starts above `unnumberedProcessGeneration`, the name the
 * wake-up probe gives a live session of a backend that cannot number its processes.
 */
let nextProcessGeneration = unnumberedProcessGeneration + 1;

/**
 * The re-spawns of each conversation that are under way or about to start ({@link ClaudeJsonStreamAdapter.waitForRespawn}): a model,
 * effort or account change replaces the process, with it down for seconds, and only `/effort` in the bot's session queue. MODULE-level, like
 * {@link stopsInFlightByKey}: the bot asks whichever instance the topic runs now. Each entry settles (never rejects) once its re-spawn
 * is over, whatever its end.
 */
const respawnsInFlightByKey = new Map<string, Set<Promise<void>>>();

/** Record `respawn` as under way for `conversationKey` until it settles. */
function noteRespawnInFlight(conversationKey: string, respawn: Promise<unknown>): void {
  const settled = respawn.then(() => undefined, () => undefined);
  const inFlight = respawnsInFlightByKey.get(conversationKey) ?? new Set<Promise<void>>();
  inFlight.add(settled);
  respawnsInFlightByKey.set(conversationKey, inFlight);
  void settled.then(() => {
    inFlight.delete(settled);
    if (inFlight.size === 0 && respawnsInFlightByKey.get(conversationKey) === inFlight) respawnsInFlightByKey.delete(conversationKey);
  });
}

/**
 * @description Coalesce window for streamed answer/thinking deltas before an
 * `output`/`thinking` emit — the CLI streams per-token, so raw per-delta emits
 * would flood Telegram with edits. Mirrors OpenCode's `sseOutputBatchMs` (500).
 */
export const streamOutputBatchMs = 350;

/** Prefix of the per-turn token accounting line (L-D11); the process-level e2e
 *  and the live cache check read it. */
export const claudeJsonStreamUsageLogPrefix = '[ClaudeJson] usage ';

/** How long to wait for the `initialize` control-response handshake before
 *  proceeding without the interactive control channel (questions unavailable). */
const initializeHandshakeTimeoutMs = 15000;

/** The first request id a prompt names (its header, or a reminder's): what a re-post with rebuilt text has in common. */
const promptRequestIdRe = /\breq_[A-Za-z0-9_-]+/;

/** The key of a prompt in the torn-prompt counts: its conversation and the request it names, else its text. */
function getTornPromptKey(session: Pick<StreamSession, 'key'>, text: string): string {
  const requestId = promptRequestIdRe.exec(text)?.[0];
  return `${keyToString(session.key)}\u0000${requestId ?? createHash('sha256').update(text).digest('hex')}`;
}

/** How often a user turn held for a CLI that does not read yet (`waitForReadingInput`), and a restart held for its work (`applyKeptModel`), looks again. */
const readingInputPollMs = 100;

/** What {@link StreamSession.fifoFd} holds after the close: a number no open file ever has. */
const closedFifoFd = -1;

/** Awaiter bookkeeping for a bot-issued compaction (see {@link StreamSession.pendingCompaction}). */
interface PendingStreamCompaction {
  resolve: (result: CompactionResult) => void;
  /** The repeating silence watchdog (an INTERVAL, cleared on every resolve path). */
  timer: NodeJS.Timeout | null;
  /** Set when a `compact_status` reported `success` (wait for the boundary's tokens). */
  sawSuccess: boolean;
  /** When the bot sent the `/compact`: the "compaction in flight" judgement never outlasts the longest the bot waits for one. */
  startedAt: number;
}

/** The settled reply to a bot-issued control request (see
 *  {@link ClaudeJsonStreamAdapter.requestControl}). */
interface ControlResponseOutcome {
  /** The response envelope's `subtype` was `success` (vs `error`). */
  isSuccess: boolean;
  /** The INNER `response` record, `null` for a plain ack that returns no data. */
  payload: Record<string, unknown> | null;
}

/** Awaiter bookkeeping for ONE bot-issued control request, keyed by its
 *  `request_id` in {@link StreamSession.pendingControlRequests}. */
interface PendingControlRequest {
  resolve: (outcome: ControlResponseOutcome | null) => void;
  timer: NodeJS.Timeout;
}

/** The pending answer to a live AskUserQuestion control_request. */
interface PendingStreamQuestion {
  /** The control_request `request_id` the control_response must echo. */
  requestId: string;
  /** The AskUserQuestion `tool_use_id` (echoed as `toolUseID`). */
  toolUseId: string;
  /** The raw `input` (`{questions:[…]}`) — passed back verbatim + `answers`. */
  rawInput: Record<string, unknown>;
  /** The parsed questions (order matches the answer matrix). */
  questions: OpenCodeQuestion[];
  /** Its control_response is being written: nothing answers it a second time, and it is saved until the write is over. */
  isReplyBeingWritten?: boolean;
}

/** A sub-agent that runs now. */
interface RunningSubagent {
  title: string | null;
  /** Its id on the list of background tasks (one the turn waits for is not on it); `null` until its `task_started` was seen. */
  taskId: string | null;
}

export interface StreamSession {
  key: SessionKey;
  workDir: string;
  /** The `--session-id` UUID (== Claude on-disk transcript id, shared with the
   *  tmux backend's `claudeSessionId`). */
  sessionId: string;
  // — external process transport (plan 2026-07-05-jsonstream-restart-isolation:
  //   claude is tmux-hosted, NOT a bot child, so bot restarts never touch it) —
  /**
   * pid of the external claude process (from the wrapper's `pid` file); `null` once the adapter has ended it. A session whose re-spawn
   * failed outlives its process, and the system gives a freed number to somebody else's.
   */
  pid: number | null;
  /** Host-file layout (stdin fifo / stdout log / pid / exitcode / …). */
  paths: JsonStreamSessionPaths;
  /** Non-blocking write fd on the stdin FIFO; {@link closedFifoFd} once it is closed. */
  fifoFd: number;
  /** Serialises FIFO writes so control frames and user turns keep wire order. */
  stdinWriteChain: Promise<void>;
  /**
   * A frame was left half-written in the stdin FIFO (its reader stopped taking bytes mid-frame): whatever is written
   * after it would be read as the rest of that line, so nothing is — every later write fails at once, and the process
   * is suspended so the conversation's next trigger resumes it in a fresh one.
   */
  isStdinBroken: boolean;
  /**
   * The CLI has shown that it reads its stdin: it answered the initialize handshake, or wrote any output. A freshly
   * spawned (resumed) CLI may read nothing for a long while — seen live: the handshake timed out after 15 s and the
   * first prompt met a full FIFO 5 s later — so a user turn waits for this before it is written (see
   * {@link ClaudeJsonStreamAdapter.waitForReadingInput}). Always set for an adopted process: it has been reading.
   */
  isReadingInput: boolean;
  /** `stdout.jsonl` tail bookkeeping (byte offsets + stateful utf8 decode). */
  tail: StdoutTailState;
  pollTimer: NodeJS.Timeout | null;
  pollDelayMs: number;
  unchangedStreak: number;
  /** One-shot oversize warning (no stdout rotation in v1 — locked decision). */
  isOversizeWarned: boolean;
  /** Last line-boundary offset handed to the tail writer (monotonic guard). */
  lastPersistedTailOffset: number;
  reader: ClaudeStreamLineReader;
  isActive: boolean;
  /** True between an explicit stop and process exit → emit `stopped` not `closed`. */
  isStopping: boolean;
  /** True when the stop is a SUSPEND (idle stop, the session kept resumable) → emit `suspended`, not `stopped`. */
  isSuspending: boolean;
  /** True while re-spawning for a model/effort change → suppress closed/stopped. */
  isRespawning: boolean;
  /** The re-spawn that replaces this process, once one began: a start still waiting for this process's handshake ends with it. */
  replacement: Promise<void> | null;
  /**
   * Which process this is (`AgentAdapter.getProcessGeneration`): a new number for every spawn, re-spawn and adopt, unique across both
   * instances of the adapter, so a prompt written to one process is never read as taken in by the one that replaced it.
   */
  processGeneration: number;
  /** True from a user turn sent until its `result` → drives `checkIsBusy`. Never set by a sub-agent's frame (`markTurnOutput`). */
  isBusy: boolean;
  /** `Date.now()` of the last consumed stdout byte / turn-start kick. Feeds the
   *  idle watchdog (`utils/jsonStreamBusyWatchdog`): stdout silence with nothing
   *  in flight is how a stuck-busy session (a missed terminal `result`) is
   *  detected and cleared, so the typing indicator can't hang for an hour. */
  lastStdoutActivityAt: number;
  /** `tool_use` ids started but whose `tool_result` hasn't returned. A non-empty
   *  set means the agent is legitimately waiting on a tool (possibly silent, e.g.
   *  a long Bash) → the idle watchdog must NOT clear busy. */
  outstandingToolUseIds: Set<string>;
  /** The model PINNED by an explicit `/model` pick — the `--model` spawn flag,
   *  replayed verbatim on every effort/model re-spawn. `null` means "no pick,
   *  claude runs its own default", so it must NOT be overwritten with the
   *  resolved live id (that would silently pin the session to one snapshot). */
  model: string | null;
  /** The model claude itself reports in `system/init` (the resolved id, e.g.
   *  `claude-opus-4-5-20251101`) — the only source of the LIVE model when no
   *  explicit pick was made, which is every default start, every resume, and
   *  every boot-time adopt. Read by {@link ClaudeJsonStreamAdapter.getCurrentModel}
   *  so `/status` and the pinned banner can name the running model at all. */
  reportedModel: string | null;
  /** The model Claude Code started in place of the version asked for ({@link model}), until the end of the turn that showed it. */
  replacedByModel: string | null;
  /** The process talks to another address than Anthropic's own; read with the handshake's answer alone, so an adopted one says `false`. */
  isAtOtherAddress: boolean;
  effort: string | null;
  /** The `CLAUDE_CONFIG_DIR` this process runs with (its account profile, `utils/claudeProfiles.ts`); `null` =
   *  the default profile. Set at spawn from the reader, recovered from the wrapper script at adopt. */
  configDir: string | null;
  /**
   * When the bot launched this process (ms since the epoch): taken at spawn, read back from the wrapper script at adopt, `null` when
   * the wrapper holds none. What a turn's model answer tells of an account's login is told by it (`TurnModelAnswer`): a process
   * launched after a refusal read the credentials as they are now.
   */
  launchedAtMs: number | null;
  /**
   * The `autoCompactWindow` this process was launched under (`utils/claudeAutoCompactWindow.ts`): read from its own `--settings` at
   * spawn, from the wrapper script at adopt; unknown without one. A window that is not the one a launch carries now makes the process
   * stale ({@link ClaudeJsonStreamAdapter.checkIsLaunchWindowStale}).
   */
  launchAutoCompactWindow: LaunchAutoCompactWindow;
  /** The conversation's running cost this process started from, until its first turn reports one: `0` for a new
   *  conversation, the transcript's last saved total for a resume (what the CLI restores); `null` from then on, for an
   *  adopted process (whose start the bot did not see) and when the transcript could not be read. */
  startCostUsd: number | null;
  /** The topic's profile changed while the process worked: re-spawn under the reader's directory at turn end. */
  isConfigDirSwitchPending: boolean;
  /**
   * A turn's end found the deferred account switch due and released it: its re-spawn starts one timer tick later. Set before the bot
   * hears of that end (`turnEnded`), cleared when the apply is over (a re-spawn, a no-op, deferred again): what `checkIsRespawnPending`
   * reads as «about to start» — a switch merely pending on an idle process is no re-spawn coming.
   */
  isConfigDirSwitchReleased: boolean;
  // — answer accumulation —
  currentResponseText: string;
  emittedLength: number;
  /**
   * The turn in progress was already under way when this process was adopted (a bot restart): its first part was emitted by the
   * old process, and the replay starts at the saved offset, so the cursor above says nothing of it. The `result` backstop would
   * take the whole final message for text the stream under-delivered; it is skipped until the turn's end clears this. Set only for
   * a turn whose answer text WAS emitted before the adopt (`isAnswerEmittedInTurn` of the persisted record): one that had emitted
   * nothing is replayed whole, and its cursor is complete.
   */
  isAnswerCursorUnknown: boolean;
  /** Answer text of the turn in progress has been emitted (so far); persisted with the tail offset for an adopt, cleared with the cursor. */
  isAnswerEmittedInTurn: boolean;
  /** Where the answer text emitted so far ends, inside of a code block or not; persisted with the tail offset, cleared with the cursor and by a tool call. */
  answerCodeBlock: CodeBlockState;
  /**
   * The agent called a tool since its last text: the next text is a message of its own (`OutboundHints.startsNewMessage`), whether or not
   * the bot got to show the call. In memory only: a restarted bot starts a new message anyway. Not cleared at a turn's end, where the bot
   * marks the boundary itself (`handleAgentTurnEnded`).
   */
  isNewMessageDue: boolean;
  /**
   * The running turn has streamed something of the agent's own (text, reasoning, a tool call) since it opened: an echo of ours that
   * comes after that is a message taken into the running turn (mid-turn), not the prompt that opens it. Cleared when a turn opens or ends.
   */
  hasAgentOutputInTurn: boolean;
  /** Whether a person's message taken in mid-turn still waits for a delivered answer (a send tool's or `answer_request`'s successful call) in this turn (`utils/midTurnAnswerWatch.ts`). In memory only. */
  midTurnAnswerWatch: MidTurnAnswerWatch;
  outputTimer: NodeJS.Timeout | null;
  // — reasoning —
  reasoningText: string;
  reasoningStartedAt: number | null;
  reasoningTimer: NodeJS.Timeout | null;
  reasoningActive: boolean;
  // — tools —
  toolNamesById: Map<string, string>;
  /** AskUserQuestion `tool_use_id`s — their tool_result is the internal
   *  "questions have been answered" echo, never rendered as a tool result. */
  questionToolUseIds: Set<string>;
  // — sub-agent (v1: status-only in non-full; streamed text in full) —
  /** Those that run now, by the id of the call that started each, the longest running first. */
  runningSubagents: Map<string, RunningSubagent>;
  childResponseText: string;
  childEmittedLength: number;
  childOutputTimer: NodeJS.Timeout | null;
  // — control channel —
  pendingInitResolve: (() => void) | null;
  /** Why a process that exited before its initialize handshake did (its stderr): the start fails with it. */
  startExitDetail: string | null;
  initRequestId: string | null;
  /** Control requests the BOT wrote that are awaiting their `control_response`,
   *  keyed by `request_id` (the `initialize` handshake keeps its own resolver
   *  above, since it predates this map and settles a plain `void`). Per session
   *  object, so nothing can be read against a replaced session. */
  pendingControlRequests: Map<string, PendingControlRequest>;
  // — compaction (F3: `/compact` over a stream-json turn) —
  /** True from a bot-issued `/compact` turn until its terminal signal — suppresses
   *  the compaction turn's own output so only the bot's confirmation shows. */
  compactionInProgress: boolean;
  /** Awaiter for the in-flight bot-issued compaction, resolved by the CLI's
   *  `compact_boundary` / failing `compact_status` / turn end / timeout. */
  pendingCompaction: PendingStreamCompaction | null;
  // — question —
  /** The AskUserQuestion calls the CLI waits on, oldest first: calls of one step run in parallel, so there may be several. */
  waitingQuestions: PendingStreamQuestion[];
  // — api error one-shot guard (re-armed on recovery) —
  apiErrorFired: boolean;
  /**
   * When the window that REJECTED this session's last request resets (epoch ms, its `rate_limit_event`); cleared by an
   * allowed one. The usage-limit error that follows names the reset in a wording that changes between releases (or not
   * at all) — this exact value wins over the parse of it.
   */
  rejectedResetAtMs: number | null;
  /**
   * The CLI's own code of the API error the turn's main-thread `assistant` message wrapped (`authentication_failed`,
   * `oauth_org_not_allowed`, …; `apiErrorCode` action), `null` when none. Read by the turn's error (an account refusal is told
   * by it, whatever the text says) and cleared at every turn end.
   */
  turnApiErrorCode: string | null;
  /** False after adopt until an init or terminal result: an error before the saved tail offset cannot be ruled out. */
  isTurnErrorHistoryKnown: boolean;
  /**
   * One-shot: swallow the NEXT terminal `result{is_error}` because it is the
   * direct consequence of an interrupt WE issued (`sendInterrupt`), not a real
   * provider error. Without it a user-initiated abort — a `/esc`, or the
   * question-cancel path's SIGINT — surfaces the CLI's contentless error result
   * as a bogus "Claude error: API error" line (`claudeStreamJson` falls back to
   * the literal `'API error'` for an `is_error` result carrying no text).
   * Only for a CLI whose result does not say how the turn ended: one that does (`isInterrupted`) is believed, because an interrupt sent
   * while the CLI starts is read before the `init` of the turn it aborts, and that `init` retires this mark.
   * Consumed by the aborted turn's result, or retired by the next definitive `init`; reasoning that arrives in between belongs to the
   * interrupted turn, whose thinking line has ended, and is dropped.
   */
  swallowNextAbortError: boolean;
  /** Last transcript byte offset persisted as the seen-watermark (S7 monotonic
   *  guard). `-1` until the first advance so a never-advanced session writes on
   *  its first relayed message. */
  lastWatermarkOffset: number;
  /**
   * User messages written to stdin that Claude has not echoed back yet
   * (`--replay-user-messages`): a message written mid-turn is read only when the
   * running turn reaches a point to take it in. Kept with their texts, because messages
   * taken in together are echoed as ONE line (`utils/jsonStreamUnconsumedInput.ts`).
   * See `checkHasUnconsumedInput`.
   */
  unconsumedInputs: UnconsumedInput[];
  /**
   * The CLI's live background-task list (`system/background_tasks_changed`,
   * re-sent whole on every change), id → the description the agent gave it: a
   * background Bash / Monitor / sub-agent the process is still running between
   * turns. Non-empty = working within the hold (L-D2, `utils/jsonStreamPendingWork.ts`)
   * — a stop would kill them. Persisted with the tail offset so an adopt restores it.
   */
  backgroundTasks: Map<string, string>;
  /**
   * When a background task's `task_notification` announced the turn it starts and that
   * turn has not shown yet; `null` otherwise. Counts as working for a short grace: the
   * gap between the task's end and its turn's first output read as idle once.
   */
  notificationTurnPendingSince: number | null;
  /**
   * The running turn is one the CLI started by itself, with no write of the bot behind it: a finished background task's turn, a session
   * `CronCreate` job's firing, a turn that opened with nothing of ours listed. An echo of one of our messages makes it ours. Read only
   * while busy (`checkIsCliOwnTurn`): the bot counts no request's activity for such a turn.
   */
  isCliOwnTurn: boolean;
  /** When the agent's last turn ended (the process start before its first turn): the pending-work hold counts from it. */
  lastTurnEndedAt: number;
  /**
   * The next `result` ends a bot-issued `/compact` turn, not one of the agent's: the compaction settles on its
   * `compact_boundary`, so `compactionInProgress` is already off when that result arrives.
   */
  isCompactionResultPending: boolean;
  /** The session-only `CronCreate` jobs the process holds, oldest first (`utils/claudeScheduledJobs.ts`). */
  scheduledJobs: Map<string, ScheduledJob>;
  /** The CLI version reported on `system/init` (`claude_code_version`); the
   *  auto-stop gate (L-D10) reads it. `null` until the first init / on an adopt. */
  claudeCodeVersion: string | null;
  /**
   * Set while `onStdout` applies the lines of one chunk. A persist requested in
   * the middle of a line (a `result`'s flush) would name the line's end with a
   * state the rest of the line still changes: it waits for the end of the line,
   * and is written once the chunk is through (see `onStdout`).
   */
  applyingChunk: { isPersistDeferred: boolean } | null;
  /**
   * An ADOPTED session's stdout size at the adopt (`null` otherwise, or once
   * reached): the tail must consume up to here before the session's live state
   * (busy, tasks, input) is trustworthy — see {@link ClaudeJsonStreamAdapter.whenAdoptReplayed}.
   */
  adoptCatchUpOffset: number | null;
  /** Waiters of {@link ClaudeJsonStreamAdapter.whenAdoptReplayed}, settled once the tail is released and the catch-up offset reached, or the session ends. */
  adoptCatchUpResolvers: Array<() => void>;
  /**
   * An ADOPTED session whose stdout is not read yet: the boot has not restored what its replayed frames are read against
   * (armed retries, the limit episode the boot recovery owns, pending questions). No poll is armed until
   * {@link ClaudeJsonStreamAdapter.releaseAdoptedTails}; `false` for a spawned session.
   */
  isTailHeld: boolean;
}

/**
 * How a spawn opens its conversation: `new` under the id; `resume` it, failing when its transcript is the metadata-only
 * stub of a conversation that is gone — the caller recovers (a fresh session, the one-line notice, a whole prompt for a
 * tracker); `resumeOrRestart` for a live process the bot is moving (a model, effort or account change) — nobody above
 * can recover a re-spawn, so a conversation that is gone starts again under the same id and the bot is told
 * (`conversationLost`). A transcript that is simply missing loses nothing — a session that never took a turn has none,
 * and its id is started — unless a `resume` caller saw the session take a turn (`isConversationRecorded`): then the
 * file was removed while the conversation slept, and the resume fails like on a stub.
 */
type SpawnConversation = 'new' | 'resume' | 'resumeOrRestart';

/** The questions the CLI waits on that nothing was answered to yet, oldest first. */
function getUnansweredQuestions(session: StreamSession): PendingStreamQuestion[] {
  return session.waitingQuestions.filter((question) => question.isReplyBeingWritten !== true);
}

/** Whether an adopted session's live state is not rebuilt yet: held until the boot's release, or replaying its downtime tail. */
function checkIsSessionReplayPending(session: StreamSession): boolean {
  return session.isTailHeld || session.adoptCatchUpOffset !== null;
}

/** Let go of everyone waiting for an adopted session's replay ({@link ClaudeJsonStreamAdapter.whenAdoptReplayed}). */
function resolveAdoptReplayWaiters(session: StreamSession): void {
  for (const resolve of session.adoptCatchUpResolvers.splice(0)) resolve();
}

/**
 * @name SessionRespawnChange
 * @description What a re-spawn changes: the model and effort the new process runs with, and the account's config directory
 * (`undefined`: the one it runs with now, `null`: the default account's).
 */
interface SessionRespawnChange {
  model: string | null;
  effort: string | null;
  configDir?: string | null;
}

/** The folder of the user settings the conversation's process loads, `null` when it loads none (a tracker's). */
function getLoadedUserSettingsDir(key: SessionKey, configDir: string | null): string | null {
  return checkLoadsUserClaudeSettings(key) ? getClaudeUserSettingsDir(configDir) : null;
}

/**
 * @description SECOND Claude backend: drives the `claude` CLI over its
 * documented `--input-format stream-json --output-format stream-json` protocol
 * (typed events, no TUI scrape) as an EXTERNAL tmux-hosted process per
 * {@link SessionKey} (plan 2026-07-05-jsonstream-restart-isolation): a `#!/bin/sh`
 * wrapper backgrounds claude with stdin on a FIFO the process itself holds
 * `0<>` and stdout appended to a `stdout.jsonl` the adapter TAILS — so a bot
 * restart (every hot reload) neither EOFs claude's stdin nor loses its output;
 * the restarted bot re-adopts the tmux session and replays the missed tail.
 * Same structured events, on the SAME subscription billing (proven
 * `apiKeySource:"none"` + `seven_day` rate-limit event; the wrapper runs
 * `env -u ANTHROPIC_API_KEY`, never `--bare`).
 *
 * Structural template is {@link import('./openCodeAdapter').OpenCodeAdapter}
 * (event-driven, own process, per-key session map); the Claude on-disk
 * transcript readers are reused for `/sessions` / resume / recap.
 *
 * Interactive questions (`AskUserQuestion`) reach Telegram through the same
 * `question` event + pin flow as OpenCode: the CLI surfaces them as a
 * `control_request` (`subtype:"can_use_tool"`, `tool_name:"AskUserQuestion"`)
 * on stdout, answered with a `control_response` carrying
 * `updatedInput.answers` on stdin — a wire protocol reverse-engineered from a
 * live capture + the open-source `@anthropic-ai/claude-agent-sdk`. Ordinary
 * tool permissions are auto-allowed (operator trusts their own agent — parity
 * with the tmux backend's `bypassPermissions`), so only questions block.
 *
 * A topic flips between it and the tmux-scrape backend via `/claude_mode`
 * (they share the on-disk transcript, so the switch resumes the same
 * conversation). The DEFAULT Claude backend (`getDefaultClaudeBackendName`):
 * `/login` is handled out-of-band by the bot (`claude auth login` in a pty),
 * so it no longer needs a TUI to sign in.
 */
export class ClaudeJsonStreamAdapter extends EventEmitter implements AgentAdapter {
  readonly name: string;
  readonly label: string;
  /**
   * `idle` — the process stays between turns and is stopped at the idle mark (L3);
   * `perTurn` — the process is stopped right after each turn (L5, L-D3), by the
   * bot on the `turnEnded` event. Same host, same session layout: one process per
   * conversation at a time whichever lifecycle runs it.
   */
  readonly lifecycle: JsonStreamLifecycle;

  /** How long the agent's own pending work holds the process after its last turn (`utils/jsonStreamPendingWork.ts`). */
  private pendingWorkHoldMs: number;

  /**
   * `writeFifo` replaces the stdin FIFO write (tests only: a reader that stalls or stops mid-frame cannot be made
   * portably with a real pipe).
   */
  constructor(options: { lifecycle: JsonStreamLifecycle; backgroundHoldMs?: number; writeFifo?: typeof writeFifoText; stdinStallTimeoutMs?: number } = { lifecycle: 'idle' }) {
    super();
    this.lifecycle = options.lifecycle;
    this.pendingWorkHoldMs = options.backgroundHoldMs ?? pendingWorkHoldDefaultMs;
    this.writeFifo = options.writeFifo ?? writeFifoText;
    this.stdinStallTimeoutMs = options.stdinStallTimeoutMs ?? fifoWriteStallTimeoutMs;
    this.name = options.lifecycle === 'perTurn' ? claudePerTurnAdapterName : claudeJsonStreamAdapterName;
    this.label = options.lifecycle === 'perTurn' ? 'Claude Code (per-turn)' : 'Claude Code (stream)';
  }
  /** Emits incremental text deltas (like the tmux scrape) → the transports
   *  synthesise continuation (`getDmDraftContinuation` / group delta path). */
  readonly outputsDeltas = true;
  /** No TUI banner → keep the bot's `agent.ready` cue + one-shot boot ping (L2). */
  readonly selfGreetsOnStart = false;

  private readonly sessions = new Map<string, StreamSession>();
  /**
   * The compactions the bot did NOT issue that completed in each conversation (the CLI's own overflow compaction), by conversation key:
   * `AgentAdapter.getOwnCompactionCount`. Kept here, not on the process's session — every spawn and every adopt would start it at 0, and
   * two processes in a row that each compacted by themselves would both read 1, no change between them. Dropped when the conversation is
   * released (`finalizeExternalExit`), never by a suspend or a re-spawn.
   */
  private readonly ownCompactionCounts = new Map<string, number>();
  /**
   * The records the skills-given-twice check read last, by conversation key: a compaction's are checked (and told) once. Dropped with
   * `ownCompactionCounts`, when the conversation is released.
   */
  private readonly skillsCheckRecordsIds = new Map<string, string>();
  private readonly claudePath = getClaudeBinary();
  private readonly writeFifo: typeof writeFifoText;
  /** How long a user turn waits for a CLI that reads nothing, and a write for a reader that takes nothing (tests shorten it). */
  private readonly stdinStallTimeoutMs: number;
  /**
   * How often each user prompt was left half-written, by conversation and the request it names (else its text): a second tear
   * of the same request's prompt — a re-post may be rebuilt with other text — is logged loudly. Dropped once one of its writes lands.
   */
  private readonly tornPromptCounts = new Map<string, number>();

  private displayPrefsReader: DisplayPrefsReader | null = null;
  private seenWatermarkWriter: SeenWatermarkWriter | null = null;
  private jsonStreamTailWriter: JsonStreamTailWriter | null = null;
  private sessionLaunchDefaultsReader: SessionLaunchDefaultsReader | null = null;
  private claudeModelReader: ClaudeModelReader | null = null;
  private claudeConfigDirReader: ClaudeConfigDirReader | null = null;
  /** The stops in flight — the module-level map shared by both lifecycles' instances (see {@link stopsInFlightByKey}). */
  private readonly stopsInFlight = stopsInFlightByKey;
  /** The agent's own pending work each ended process took with it, until the bot takes it ({@link takeLostWork}). */
  private readonly lostWorkByKey = new Map<string, LostWork>();

  /** A test instance's shorter pending-work hold (`createAdapter.registerPendingWorkHoldMs`). */
  setPendingWorkHoldMs(holdMs: number): void {
    this.pendingWorkHoldMs = holdMs;
  }

  setDisplayPrefsReader(reader: DisplayPrefsReader): void {
    this.displayPrefsReader = reader;
  }

  setSeenWatermarkWriter(writer: SeenWatermarkWriter): void {
    this.seenWatermarkWriter = writer;
  }

  setJsonStreamTailWriter(writer: JsonStreamTailWriter): void {
    this.jsonStreamTailWriter = writer;
  }

  setSessionLaunchDefaultsReader(reader: SessionLaunchDefaultsReader): void {
    this.sessionLaunchDefaultsReader = reader;
  }

  setClaudeConfigDirReader(reader: ClaudeConfigDirReader): void {
    this.claudeConfigDirReader = reader;
  }

  setClaudeModelReader(reader: ClaudeModelReader): void {
    this.claudeModelReader = reader;
  }

  private claudeRateLimitSink: ClaudeRateLimitSink | null = null;
  private claudeTurnCostSink: ClaudeTurnCostSink | null = null;
  private claudeModelsSink: ClaudeModelsSink | null = null;

  /** Where a session's `rate_limit_event` frames go (the bot's per-profile usage cache). */
  setClaudeRateLimitSink(sink: ClaudeRateLimitSink): void {
    this.claudeRateLimitSink = sink;
  }

  /** Where every turn's `total_cost_usd` goes (an API account's spend, `utils/claudeApiSpend.ts`). */
  setClaudeTurnCostSink(sink: ClaudeTurnCostSink): void {
    this.claudeTurnCostSink = sink;
  }

  /** Where every start's answer about the models goes (what each short name stands for, `utils/claudeModelVersions.ts`). */
  setClaudeModelsSink(sink: ClaudeModelsSink): void {
    this.claudeModelsSink = sink;
  }

  /** The config directory the conversation's next process must start with (its account profile). */
  private resolveConfigDir(key: SessionKey): string | null {
    return this.claudeConfigDirReader?.(key) ?? null;
  }

  private getLaunchOptions(key: SessionKey): { model: string | null; effort: string } {
    return getSessionLaunchOptions({
      chosenModel: this.claudeModelReader?.(key) ?? null,
      savedEffort: this.getEffort(key),
      defaults: this.sessionLaunchDefaultsReader?.(key) ?? null,
      botDefaultEffort: getInstanceDefaultEffort(),
    });
  }

  private getDisplayPrefs(key: SessionKey): ResolvedThreadDisplayPrefs {
    return this.displayPrefsReader?.(key) ?? getDefaultDisplayPrefs();
  }

  private advanceSeenWatermark(key: SessionKey, watermark: SeenWatermark): void {
    this.seenWatermarkWriter?.(key, watermark);
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Lifecycle (S1)
  // ─────────────────────────────────────────────────────────────────────────

  async startSession(key: SessionKey, workDir: string, _args?: string, sessionId?: string): Promise<void> {
    await this.stopSessionInternal(key);
    const id = sessionId && checkIsValidUuid(sessionId) ? sessionId : randomUUID();
    await this.spawnSession(key, workDir, id, { ...this.getLaunchOptions(key), conversation: 'new', configDir: this.resolveConfigDir(key) });
  }

  async resumeSession(key: SessionKey, workDir: string, sessionId: string, options?: ResumeSessionOptions): Promise<void> {
    await this.stopSessionInternal(key);
    if (!checkIsValidUuid(sessionId)) throw new Error(`Invalid sessionId: ${sessionId}`);
    await this.spawnSession(key, workDir, sessionId, { ...this.getLaunchOptions(key), conversation: 'resume', configDir: this.resolveConfigDir(key), isConversationRecorded: options?.isConversationRecorded === true });

    // Post the short last-N-turn context block ONLY on the explicit user resume
    // (`/sessions` pick) — a silent re-attach stays quiet (ResumeSessionOptions).
    if (options?.isWithRecentContext) {
      try {
        const turns = await this.getRecentTurns(key, workDir, sessionId, resumeContextTurnLimit);
        const rendered = formatResumeContext(turns);
        if (rendered) this.emit('output', key, rendered, { isComplete: true } satisfies OutboundHints);
      } catch (e) {
        console.warn(`[ClaudeJson] resume context block failed:`, e instanceof Error ? e.message : e);
      }
    }
  }

  /**
   * @description Spawn (or re-spawn) the CLI process for a thread as an
   * EXTERNAL tmux-hosted process (wrapper + FIFO stdin + stdout file — the
   * probe-proven layout in `utils/jsonStreamHost.ts`), start the stdout tail
   * poller, and complete the `initialize` control handshake (which enables the
   * `AskUserQuestion` control channel). Rejects — with the wrapper's exit code
   * and a stderr excerpt — if the process fails to come up. Reused by start /
   * resume / effort-respawn.
   */
  private async spawnSession(
    key: SessionKey,
    workDir: string,
    sessionId: string,
    opts: { effort: string | null; model: string | null; conversation: SpawnConversation; configDir: string | null; isConversationRecorded?: boolean },
  ): Promise<void> {
    if (!checkIsInstalled('claude')) {
      this.emit('output', key, 'Installing Claude Code...');
      await installTool('claude');
    }

    // A conversation is resumable only when its transcript HOLDS one. A session that never took a turn
    // (e.g. `/model` right after `/new`) has no transcript: nothing is lost, its id is started. A conversation whose
    // transcript the CLI's own cleanup removed leaves only a metadata stub when its process is stopped — proof it had
    // turns: `--resume` answers "No conversation found" and `--session-id` "already in use" on it (the stub is removed
    // first). Removed while it SLEPT, it leaves no file at all: only the caller knows it had turns (`isConversationRecorded`).
    const transcriptPath = getClaudeTranscriptPath(workDir, sessionId);
    const { isResumable, isConversationLost } = await prepareClaudeSessionLaunch(
      transcriptPath,
      opts.conversation !== 'new',
      opts.isConversationRecorded === true,
    );
    // What the new process restores, read while none of the conversation runs (an API account's spend counts from it).
    const startCostUsd = isResumable ? await readClaudeTranscriptRestoredCostUsd(transcriptPath, sessionId) : 0;
    if (opts.conversation === 'resume' && isConversationLost) {
      throw new Error(`No conversation to resume for session ${sessionId}: its transcript holds none`);
    }
    const mcpFlags = await prepareMcpFlags({ key, dataDir: resolveDataDir() });
    const pluginFlags = await getClaudeAgentPluginFlags(this.claudePath, checkIsBotSkillsEnabled(key));
    const args: string[] = [
      '-p',
      // Followed by an option on purpose: `--disallowedTools` takes several values.
      ...getClaudePlatformFlags(key),
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--verbose',
      // Followed by an option on purpose: `--plugin-dir` takes several values on Claude Code 2.0.25–2.1.74.
      ...pluginFlags,
      '--replay-user-messages',
      // Bypass ALL permission checks (tmux-backend parity) so the operator's own
      // agent never stalls on a permission prompt. `--dangerously-skip-permissions`
      // + `bypassPermissions` means regular tools (Bash/Read/…) never route through
      // the stdio prompt tool at all. `--permission-prompt-tool stdio` STAYS: it is
      // what keeps `AskUserQuestion` in the tool list AND still routes it through the
      // control channel even under bypass (verified live on v2.1.201 — bypass does
      // NOT suppress AskUserQuestion, and `apiKeySource` stays `none`). The residual
      // circuit-breakers claude never bypasses (`rm -rf /`, `rm -rf ~`) still arrive
      // as `can_use_tool` and are answered by the generic auto-allow below.
      '--dangerously-skip-permissions',
      '--permission-mode', 'bypassPermissions',
      '--permission-prompt-tool', 'stdio',
    ];
    if (isResumable) args.push('--resume', sessionId);
    else args.push('--session-id', sessionId);
    if (opts.model) args.push(claudeModelFlag, opts.model);
    if (opts.effort) args.push(claudeEffortFlag, opts.effort);
    args.push(...mcpFlags);
    // Overflow-triggered compaction gets the bot's summary guidance (see the module), and every compaction is followed by
    // the skills restore; a profile that holds a pasted API key gets them in its own settings file, beside the
    // `apiKeyHelper` that reads the key. The auto-compact window rides there too: the context cap, or the full window of a
    // conversation the bot compacts on idle.
    const autoCompactWindow = this.getLaunchAutoCompactWindowSetting(key, workDir, opts.configDir);
    // A named account runs on its own sign-in, whatever the machine or a settings file holds (`utils/claudeAccountSettings.ts`).
    const platformEnvironment = getClaudePlatformEnvironment(key);
    const launchEnvironment = platformEnvironment ?? await readAgentLaunchEnvironment();
    const settingsSources = readClaudeSettingsSources({ userConfigDir: getLoadedUserSettingsDir(key, opts.configDir), workDir });
    const settingsFlags = prepareClaudeCompactHookFlags(resolveDataDir(), buildClaudeLaunchAccount(opts.configDir, settingsSources, launchEnvironment), {
      skillsRestore: { unavailableSkillsDir: getUnloadedAgentSkillsDir(pluginFlags) },
      autoCompactWindow,
    });
    args.push(...settingsFlags);

    // Subscription billing: the wrapper drops ANTHROPIC_API_KEY (a set key would
    // meter the API) unless it belongs to a gateway set beside it; a tracker conversation's wrapper starts claude
    // with `env -i` and the agent allowlist instead (R32) — no key either. The CLI
    // reads the OAuth login from ~/.claude — `apiKeySource:"none"` (probe-verified
    // under the wrapper). A named account also starts without the machine's other
    // tokens, provider switches and address (`utils/claudeSignInEnvironment.ts`), while
    // the main account keeps them, set on purpose. An API account (`utils/claudeProfiles.ts`) is metered on
    // purpose, yet never through that variable: its key is the console login's in
    // its own directory, or a pasted key the `apiKeyHelper` of its settings reads.
    const sessionDir = resolveJsonStreamSessionDir(resolveDataDir(), key);
    const paths = getJsonStreamSessionPaths(sessionDir);
    const tmuxName = buildJsonStreamTmuxSessionName(key);
    console.log(`[ClaudeJson] spawn ${keyToString(key)} session=${sessionId} resume=${isResumable} effort=${opts.effort} model=${opts.model ?? 'default'} configDir=${opts.configDir ?? 'default'} autoCompactWindow=${autoCompactWindow?.tokens ?? 'cli-default'} (tmux ${tmuxName})`);

    const launchedAtMs = Date.now();
    let pid: number;
    let fifoFd: number;
    try {
      // Fresh host layout — a stale dir/fifo from a crashed run must not be reused.
      dataDirFs.rmSync(sessionDir, { recursive: true, force: true });
      dataDirFs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      await execFilePromise('mkfifo', [paths.stdinFifo]);
      dataDirFs.writeFileSync(
        paths.wrapperFile,
        buildWrapperScript(this.claudePath, args, workDir, paths, platformEnvironment, opts.configDir, launchedAtMs, getConversationMark(keyToString(key)), readClaudeSettingsAddress(settingsSources)),
        { mode: 0o755 },
      );
      // A stale same-name tmux session (crashed bot / pre-adopt build) would make
      // `new-session` fail — and must not keep running unowned next to ours.
      await tmuxAsync('kill-session', '-t', getTmuxSessionTarget(tmuxName));
      await startAgentTmuxSession('new-session', '-d', '-s', tmuxName, paths.wrapperFile);
      const pidRead = await waitForPidFile(paths.pidFile);
      if (pidRead === null) throw createSpawnError('claude never wrote its pid file', paths);
      pid = pidRead;
      const fdRead = await openFifoWriterNonBlocking(paths.stdinFifo);
      if (fdRead === null) throw createSpawnError('claude is not holding its stdin FIFO', paths);
      fifoFd = fdRead;
    } catch (e) {
      cleanupMcpTempFiles({ key, dataDir: resolveDataDir() });
      await tmuxAsync('kill-session', '-t', getTmuxSessionTarget(tmuxName));
      try { dataDirFs.rmSync(sessionDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      throw new ClaudeStartError(`Failed to start Claude stream session: ${e instanceof Error ? e.message : String(e)}`, e instanceof ClaudeStartError ? e.cliWords : null);
    }

    const session: StreamSession = {
      key, workDir, sessionId,
      pid, paths, fifoFd,
      stdinWriteChain: Promise.resolve(), isStdinBroken: false, isReadingInput: false,
      tail: createStdoutTailState(0),
      pollTimer: null, pollDelayMs: basePollIntervalMs, unchangedStreak: 0,
      isOversizeWarned: false, lastPersistedTailOffset: 0,
      reader: new ClaudeStreamLineReader(),
      isActive: true, isStopping: false, isSuspending: false, isRespawning: false, replacement: null, processGeneration: this.createProcessGeneration(), isBusy: false, unconsumedInputs: [],
      lastStdoutActivityAt: Date.now(), outstandingToolUseIds: new Set(),
      model: opts.model, reportedModel: null, replacedByModel: null, effort: opts.effort,
      isAtOtherAddress: checkIsClaudeAtOtherAddress({ configDir: opts.configDir, sources: settingsSources, environment: launchEnvironment }),
      configDir: opts.configDir, launchedAtMs, isConfigDirSwitchPending: false, isConfigDirSwitchReleased: false, startCostUsd,
      // What the process reads is what its own `--settings` names: a launch file that could not be written leaves it unknown.
      launchAutoCompactWindow: getAutoCompactWindowOfSettingsArgument(settingsFlags[0] === claudeSettingsFlag ? settingsFlags[1] ?? null : null),
      currentResponseText: '', emittedLength: 0, isAnswerCursorUnknown: false, isAnswerEmittedInTurn: false, outputTimer: null,
      answerCodeBlock: outsideCodeBlocks, isNewMessageDue: false, hasAgentOutputInTurn: false, midTurnAnswerWatch: createIdleMidTurnAnswerWatch(),
      reasoningText: '', reasoningStartedAt: null, reasoningTimer: null, reasoningActive: false,
      toolNamesById: new Map(), questionToolUseIds: new Set(),
      runningSubagents: new Map(), childResponseText: '', childEmittedLength: 0, childOutputTimer: null,
      pendingInitResolve: null, startExitDetail: null, initRequestId: null, pendingControlRequests: new Map(),
      compactionInProgress: false, pendingCompaction: null,
      waitingQuestions: [], apiErrorFired: false, rejectedResetAtMs: null, turnApiErrorCode: null, isTurnErrorHistoryKnown: true, swallowNextAbortError: false,
      lastWatermarkOffset: -1,
      backgroundTasks: new Map(), notificationTurnPendingSince: null, isCliOwnTurn: false, lastTurnEndedAt: Date.now(), isCompactionResultPending: false, scheduledJobs: new Map(),
      claudeCodeVersion: null, applyingChunk: null,
      adoptCatchUpOffset: null, adoptCatchUpResolvers: [], isTailHeld: false,
    };
    this.sessions.set(keyToString(key), session);
    // A fresh spawn starts a fresh stdout file — reset the persisted tail offset
    // so a later adopt never resumes from a previous run's position.
    this.jsonStreamTailWriter?.(key, buildTailRecord(session, 0));
    this.schedulePoll(session, basePollIntervalMs);

    await this.finishStart(session, { isConversationLost });
  }

  /**
   * @description The last step of a start: the process answers its handshake, and the bot is told. `replaced`: a newer model, effort or
   * account change replaced the process meanwhile, and its own process is up and announced — the conversation started, so whoever waits for
   * this start goes on with it; when that one does not come up, this start fails with it.
   * `isConversationLost`: a live re-spawn found the conversation gone and began a new one under the same id. The bot says so, for a replaced
   * process too: its replacement found the new conversation there.
   */
  private async finishStart(session: StreamSession, { isConversationLost }: { isConversationLost: boolean }): Promise<'started' | 'replaced'> {
    // Initialize handshake: declares the interactive control channel (permission
    // prompts + AskUserQuestion route to stdio). Without it AskUserQuestion is not
    // even in the tool list (verified). Best-effort — proceed on timeout so a
    // handshake hiccup never blocks a plain-output session. The response arrives
    // through the tail poller started by the spawn.
    await this.performInitialize(session);
    if (session.replacement !== null) {
      await session.replacement;
      if (isConversationLost) this.emit('conversationLost', session.key);
      return 'replaced';
    }
    // A CLI that exited before its handshake never started: the start fails with the CLI's own words — reported as a
    // "ready" session that then "ended", the topic was told both, and a wake waited out a handshake nobody would send.
    if (!session.isActive && !session.isStopping) {
      throw new ClaudeStartError(`Failed to start Claude stream session: the CLI exited at start${session.startExitDetail ? `: ${session.startExitDetail}` : ''}`, session.startExitDetail);
    }
    this.emit('started', session.key);
    if (isConversationLost) this.emit('conversationLost', session.key);
    return 'started';
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  External-process transport: stdout tail poll + exit detection
  // ─────────────────────────────────────────────────────────────────────────

  /** Arm the next tail poll (single-flight `setTimeout` chain, mirroring the
   *  scrape backend's `schedulePoll` — never overlapping ticks). */
  private schedulePoll(session: StreamSession, delayMs: number): void {
    // A held tail is read only from its release: a stdin write (the snap) must not start the replay early either.
    if (!session.isActive || session.isTailHeld) return;
    if (session.pollTimer) clearTimeout(session.pollTimer);
    session.pollDelayMs = delayMs;
    session.pollTimer = setTimeout(() => {
      session.pollTimer = null;
      this.pollTailTick(session);
    }, delayMs);
  }

  /** Snap the tail cadence back to base — called on every stdin write, when
   *  fresh output is expected shortly (mirrors the scrape backend's write snap). */
  private snapPollToBase(session: StreamSession): void {
    if (!session.isActive) return;
    session.unchangedStreak = 0;
    this.schedulePoll(session, basePollIntervalMs);
  }

  private pollTailTick(session: StreamSession): void {
    if (!session.isActive || this.sessions.get(keyToString(session.key)) !== session) return;
    let isChanged = false;
    try {
      isChanged = this.drainStdoutTail(session);
    } catch (e) {
      console.warn(`[ClaudeJson] stdout tail read failed for ${keyToString(session.key)}:`, e instanceof Error ? e.message : e);
    }
    // Exit detection (locked decision): the wrapper writes `exitcode` when
    // claude exits; pid-alive covers a hard-killed wrapper that never wrote it.
    const exitCode = readExitCodeFile(session.paths.exitCodeFile);
    if (exitCode !== null || session.pid === null || !checkIsPidAlive(session.pid)) {
      // Final drain — bytes flushed at process exit may postdate the read above.
      try { this.drainStdoutTail(session); } catch { /* already reported above */ }
      this.finalizeExternalExit(session, exitCode ?? readExitCodeFile(session.paths.exitCodeFile));
      return;
    }
    this.settleAdoptCatchUp(session, false);
    // Backstop: a busy session gone silent with nothing in flight lost its
    // terminal `result` — clear the stuck flag so the typing indicator can't hang.
    this.maybeClearBusyOnIdle(session);
    const next = getNextPollDelay({ isChanged, currentDelayMs: session.pollDelayMs, unchangedStreak: session.unchangedStreak });
    session.unchangedStreak = next.unchangedStreak;
    this.schedulePoll(session, next.delayMs);
  }

  /**
   * @description Idle watchdog (bounded safety net). `isBusy` is cleared in
   * exactly one place — a processed terminal `result` (`handleTurnEnd`) — so a
   * single missed `result` (an aborted `interrupt`, a process gone quiet after
   * the answer, a future CLI dropping the line) hangs the native typing
   * indicator indefinitely. When the session is busy but stdout has been silent
   * past {@link busyIdleWatchdogMs} and nothing is genuinely in flight, the turn
   * has really ended: clear the flag. The pure decision + its rationale live in
   * `utils/jsonStreamBusyWatchdog` — every in-flight signal (tool / sub-agent /
   * question / batched answer) vetoes the clear, so a legitimately long-running
   * turn is never truncated (a working agent never goes silent with nothing in
   * flight — it streams deltas or waits on a tool/sub-agent/user).
   */
  private maybeClearBusyOnIdle(session: StreamSession): void {
    const shouldClear = checkShouldClearBusyOnIdle({
      isBusy: session.isBusy,
      msSinceStdoutActivity: Date.now() - session.lastStdoutActivityAt,
      idleTimeoutMs: busyIdleWatchdogMs,
      outstandingToolCount: session.outstandingToolUseIds.size,
      subagentActive: [...session.runningSubagents.values()].some((subagent) => !checkIsBackgroundSubagent(session, subagent)),
      hasUnflushedAnswer: session.currentResponseText.length !== session.emittedLength,
    });
    if (!shouldClear) return;
    console.warn(`[ClaudeJson] busy-idle watchdog: ${keyToString(session.key)} idle ${busyIdleWatchdogMs}ms with nothing in flight — clearing stuck busy (missed terminal result?)`);
    session.isBusy = false;
    // A turn that never reported its `result` leaves no marks behind.
    session.unconsumedInputs = getInputsWithoutEchoMarks(session.unconsumedInputs);
    this.endTurnThinking(session);
    // The record must not keep saying "turn in flight": an adopt would restore the cleared flag.
    this.jsonStreamTailWriter?.(session.key, buildTailRecord(session, session.lastPersistedTailOffset));
  }

  /**
   * @description Read whatever `stdout.jsonl` grew since the last poll and feed
   * it through the SAME decode → line-reader → classifier pipeline the stdio
   * pipe used to feed. Returns whether anything new was consumed (drives the
   * adaptive poll backoff). After consuming, persists the line-boundary tail
   * offset so a bot restart resumes exactly where processing stopped.
   */
  private drainStdoutTail(session: StreamSession): boolean {
    const size = getFileSize(session.paths.stdoutFile);
    if (size === null) return false; // not created yet (claude still booting)
    if (size > stdoutOversizeWarnBytes && !session.isOversizeWarned) {
      session.isOversizeWarned = true;
      console.warn(`[ClaudeJson] stdout log for ${keyToString(session.key)} exceeds ${stdoutOversizeWarnBytes} bytes (no rotation in v1)`);
    }
    const decision = getStdoutTailDecision(session.tail, size);
    if (decision.kind === 'reseed') {
      // External truncation — the retained partial line died with the old file.
      session.reader = new ClaudeStreamLineReader();
      return false;
    }
    if (decision.kind === 'none') return false;
    const chunk = readFileByteRange(session.paths.stdoutFile, decision.startOffset, decision.endOffset);
    if (chunk.length === 0) return false;
    const text = decodeStdoutTailChunk(session.tail, chunk);
    if (text) {
      // Any new stdout — even a `tool_progress` frame the classifier ignores —
      // means the process is alive and working; feed the idle watchdog's clock.
      session.lastStdoutActivityAt = Date.now();
      this.onStdout(session, text);
    }
    // Persist the consumption boundary ONLY when nothing sits in the answer /
    // child batchers: the offset means "everything before here has LEFT the
    // adapter", so text still waiting in a 350ms batch must hold it back —
    // otherwise a reload in that window skips the batched text on replay
    // (live seam-loss 2026-07-05: lines 216–221 were consumed
    // into the batch, the offset moved past them, and the kill dropped them).
    // A deferred persist happens in `flushAnswer` / the child flush, right
    // after the batched text is emitted.
    if (checkIsEmitCaughtUp(session)) this.persistTailOffset(session);
    return true;
  }

  /** Persist the tail's line-boundary offset (monotonic; inert until the
   *  writer is registered — same idiom as the seen-watermark writer). */
  private persistTailOffset(session: StreamSession): void {
    if (session.applyingChunk) {
      session.applyingChunk.isPersistDeferred = true;
      return;
    }
    this.writeTailRecord(session, createCurrentTailRecord(session));
  }

  private writeTailRecord(session: StreamSession, record: JsonStreamTailOffset): void {
    if (record.offsetBytes <= session.lastPersistedTailOffset) return;
    session.lastPersistedTailOffset = record.offsetBytes;
    this.jsonStreamTailWriter?.(session.key, record);
  }

  /**
   * @description Single teardown convergence point for the external process —
   * both the explicit stop (`isStopping` → `stopped`) and the poll tick's exit
   * detection (→ `closed`, with the wrapper-reported exit code and a stderr
   * excerpt). Kills any tmux leftovers, removes the host dir, and cleans the
   * MCP temp files. A respawn owns its own transition (`isRespawning`).
   */
  private finalizeExternalExit(session: StreamSession, exitCode: number | null): void {
    if (session.isRespawning) return; // an effort/model re-spawn owns the transition
    const key = session.key;
    // Only act if this session is still the current one for the key.
    if (this.sessions.get(keyToString(key)) !== session) return;
    // An explicit stop (`/quit`, `/new`, a backend switch) releases the conversation and its record: nothing to tell
    // its agent, nothing to write back — a write after the release would bring back a record the bot dropped.
    if (!session.isStopping || session.isSuspending) {
      this.recordLostWork(session);
      this.clearPendingWorkOfEndedProcess(session);
    }
    this.clearTimers(session);
    session.isActive = false;
    this.sessions.delete(keyToString(key));
    // The conversation is released (an explicit stop, or a process that died): what was counted of its compactions goes with it. An idle
    // stop (suspend) and a re-spawn keep it — the conversation lives on, and the next process counts on from here.
    if (!session.isSuspending) {
      this.ownCompactionCounts.delete(keyToString(key));
      this.skillsCheckRecordsIds.delete(keyToString(key));
    }
    this.settleAdoptCatchUp(session, true);
    this.closeFifo(session);
    const stderrTail = session.isStopping ? '' : readStderrTail(session.paths.stderrFile);
    // An explicit stop killed the host and waited for the process already (`terminateSessionProcess`). A second kill, by
    // name and not awaited, could run after the NEXT start created its tmux session of the same name and end that one.
    if (!session.isStopping) void tmuxAsync('kill-session', '-t', getTmuxSessionTarget(buildJsonStreamTmuxSessionName(key)));
    try { dataDirFs.rmSync(session.paths.dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    cleanupMcpTempFiles({ key, dataDir: resolveDataDir() });
    if (session.pendingInitResolve !== null && !session.isStopping) {
      // Gone before its initialize handshake: a start that failed, which the start reports by throwing — not a session
      // that ended. End the handshake wait now: nothing will answer it.
      console.warn(`[ClaudeJson] ${keyToString(key)}: the CLI exited before its initialize handshake (code=${exitCode})${stderrTail ? ` stderr: ${stderrTail}` : ''}`);
      session.startExitDetail = stderrTail || null;
      session.pendingInitResolve();
      return;
    }
    if (session.isSuspending) {
      // The session id stays persisted: the next trigger resumes the conversation (L3).
      console.log(`[ClaudeJson] session ${keyToString(key)} suspended (code=${exitCode})`);
      this.emit('suspended', key);
    } else if (session.isStopping) {
      console.log(`[ClaudeJson] session ${keyToString(key)} stopped (code=${exitCode})`);
      this.emit('stopped', key);
    } else {
      console.warn(`[ClaudeJson] session ${keyToString(key)} exited unexpectedly (code=${exitCode})${stderrTail ? ` stderr: ${stderrTail}` : ''}`);
      this.emit('closed', key);
    }
  }

  /**
   * Close the FIFO fd AFTER any queued writes settle, so an in-flight write never hits a closed fd (EBADF noise on every stop) —
   * and only once: a session whose re-spawn failed stays, and is stopped again later. The system gives a freed number to the next
   * file or socket the bot opens, so the session forgets it here: closed or written to again, it would be the state file's.
   */
  private closeFifo(session: StreamSession): void {
    session.stdinWriteChain = session.stdinWriteChain
      .catch(() => { /* write failures were already logged */ })
      .then(() => {
        const fd = session.fifoFd;
        if (fd === closedFifoFd) return;
        session.fifoFd = closedFifoFd;
        try {
          fs.closeSync(fd);
        } catch (e) {
          console.warn(`[ClaudeJson] ${keyToString(session.key)}: closing the stdin FIFO failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Reattach at boot (S3) — adopt the external process, resume the tail
  // ─────────────────────────────────────────────────────────────────────────

  /** Scan tmux for `cjson-…` sessions that outlived the bot (mirror of the
   *  scrape backend's scan). The bot decides adopt-vs-orphan per key — this
   *  method only lists. */
  async listExistingTmuxSessions(): Promise<Array<{ key: SessionKey; sessionName: string }>> {
    const raw = await tmuxAsync('list-sessions', '-F', '#{session_name}');
    if (!raw) return [];
    const result: Array<{ key: SessionKey; sessionName: string }> = [];
    for (const name of raw.split('\n').map((s) => s.trim()).filter(Boolean)) {
      const key = parseJsonStreamTmuxSessionName(name);
      if (key) result.push({ key, sessionName: name });
    }
    return result;
  }

  /** Kill an orphan `cjson-…` tmux session AND its host dir (the dir is
   *  per-thread, derived from the parsed name; an unparseable name only
   *  kills the tmux session). */
  async killOrphanTmuxSession(sessionName: string): Promise<void> {
    console.log(`[ClaudeJson] kill orphan tmux session: ${sessionName}`);
    await tmuxAsync('kill-session', '-t', getTmuxSessionTarget(sessionName));
    const key = parseJsonStreamTmuxSessionName(sessionName);
    if (!key) return;
    try {
      dataDirFs.rmSync(resolveJsonStreamSessionDir(resolveDataDir(), key), { recursive: true, force: true });
    } catch { /* best-effort */ }
  }

  /**
   * @description Adopt an external json-stream process that survived a bot
   * restart: reopen the stdin FIFO writer and resume the stdout tail from the
   * persisted line-boundary offset — everything claude produced during the
   * downtime replays through the normal pipeline, so the in-flight turn is
   * delivered end-to-end (which is why the bot posts NO reattach recap for an
   * adopt). An unknown / foreign-session offset seeds to the CURRENT EOF (no
   * backlog flood — the first-migration case). No initialize handshake — the
   * surviving process completed it at spawn; a pending question is restored
   * from the sidecar so its buttons stay answerable. The tail is NOT read yet:
   * it waits for {@link releaseAdoptedTails}, which the boot calls once it has
   * restored the state the replay is read against. Returns `false` — after
   * killing the leftovers — when the process is dead (exitcode present / pid
   * gone / FIFO unheld): the caller falls back to the dead-process `--resume`
   * reopen.
   */
  async adoptExistingTmuxSession(
    key: SessionKey,
    sessionName: string,
    workDir: string,
    claudeSessionId: string,
    persistedTail: JsonStreamTailOffset | null,
  ): Promise<boolean> {
    const names = await tmuxAsync('list-sessions', '-F', '#{session_name}');
    if (!names.split('\n').includes(sessionName)) {
      console.log(`[ClaudeJson] adopt: tmux session ${sessionName} no longer exists`);
      return false;
    }
    const k = keyToString(key);
    if (this.sessions.has(k)) {
      console.log(`[ClaudeJson] adopt: already tracking ${k}, skipping`);
      return true;
    }
    const sessionDir = resolveJsonStreamSessionDir(resolveDataDir(), key);
    const paths = getJsonStreamSessionPaths(sessionDir);
    const pid = readPidFile(paths.pidFile);
    const exitCode = readExitCodeFile(paths.exitCodeFile);
    if (pid === null || exitCode !== null || !checkIsPidAlive(pid)) {
      console.log(`[ClaudeJson] adopt: ${sessionName} process is dead (pid=${pid} exit=${exitCode}), cleaning up`);
      this.storeLostWork(key, getLostWorkFromTailRecord(persistedTail, claudeSessionId));
      await this.killOrphanTmuxSession(sessionName);
      return false;
    }
    const fifoFd = await openFifoWriterNonBlocking(paths.stdinFifo);
    if (fifoFd === null) {
      console.log(`[ClaudeJson] adopt: ${sessionName} is not holding its stdin FIFO, cleaning up`);
      await this.killOrphanTmuxSession(sessionName);
      return false;
    }
    const size = getFileSize(paths.stdoutFile) ?? 0;
    const adoptedTail = resolveAdoptedTail(persistedTail, claudeSessionId, size);
    const { startOffset, isTurnInFlight, outstandingToolUseIds, claudeCodeVersion } = adoptedTail;

    console.log(`[ClaudeJson] adopt: re-attaching to ${sessionName} in ${workDir} (pid=${pid}, tail=${startOffset}/${size})`);
    const launchFlags = readWrapperScriptLaunchFlags(paths.wrapperFile);
    const session: StreamSession = {
      key, workDir, sessionId: claudeSessionId,
      pid, paths, fifoFd,
      stdinWriteChain: Promise.resolve(), isStdinBroken: false, isReadingInput: true,
      tail: createStdoutTailState(startOffset),
      pollTimer: null, pollDelayMs: basePollIntervalMs, unchangedStreak: 0,
      isOversizeWarned: false, lastPersistedTailOffset: startOffset,
      reader: new ClaudeStreamLineReader(),
      // isBusy starts from the PERSISTED turn-in-flight flag: a turn in a long, silent
      // tool call leaves no frame after the tail offset to rebuild it from. The
      // replayed/live events then keep it right (the agent's own deltas/toolUse set
      // it, `result` clears it) — see `markTurnOutput`.
      isActive: true, isStopping: false, isSuspending: false, isRespawning: false, replacement: null, processGeneration: this.createProcessGeneration(), isBusy: isTurnInFlight, unconsumedInputs: [],
      // The outstanding tools come from the record too: they veto the busy-idle watchdog, which would
      // otherwise clear the restored turn after its silence window and let the stale-tool stop kill it.
      lastStdoutActivityAt: Date.now(), outstandingToolUseIds: new Set(outstandingToolUseIds),
      // The model and level the surviving process was spawned with are in its own wrapper too: it keeps them whatever
      // the topic resolves to now, and a later re-spawn passes them on. The model it answered with comes from the record.
      model: launchFlags.model, reportedModel: adoptedTail.reportedModel, replacedByModel: null, isAtOtherAddress: false, effort: launchFlags.effort,
      // The account the surviving process runs on is in its own wrapper; the bot compares it with the topic's pick.
      // A switch the user picked while the process worked survives the reload: it still applies at the turn's end.
      configDir: readWrapperScriptConfigDir(paths.wrapperFile), launchedAtMs: readWrapperScriptLaunchedAtMs(paths.wrapperFile), isConfigDirSwitchPending: adoptedTail.isConfigDirSwitchPending, isConfigDirSwitchReleased: false, startCostUsd: null,
      // The window the surviving process runs under is in its own wrapper too: one under an older window is brought to the current one.
      launchAutoCompactWindow: readWrapperScriptAutoCompactWindow(paths.wrapperFile),
      currentResponseText: '', emittedLength: 0, isAnswerCursorUnknown: adoptedTail.isAnswerEmittedInTurn, isAnswerEmittedInTurn: adoptedTail.isAnswerEmittedInTurn, outputTimer: null,
      // A turn adopted in flight: its earlier output and any message it took in are the old process's — nothing is watched.
      answerCodeBlock: adoptedTail.answerCodeBlock, isNewMessageDue: false, hasAgentOutputInTurn: false, midTurnAnswerWatch: createIdleMidTurnAnswerWatch(),
      reasoningText: '', reasoningStartedAt: null, reasoningTimer: null, reasoningActive: false,
      toolNamesById: new Map(), questionToolUseIds: new Set(),
      runningSubagents: new Map(), childResponseText: '', childEmittedLength: 0, childOutputTimer: null,
      pendingInitResolve: null, startExitDetail: null, initRequestId: null, pendingControlRequests: new Map(),
      compactionInProgress: false, pendingCompaction: null,
      waitingQuestions: this.readQuestionSidecar(paths),
      apiErrorFired: false, rejectedResetAtMs: null, turnApiErrorCode: null, isTurnErrorHistoryKnown: false, swallowNextAbortError: false,
      lastWatermarkOffset: -1,
      // The frames that built the list and reported the version lie before the
      // tail offset (not replayed): both come from the persisted record, with the
      // rest of the pending work (a turn announced, the hold's start, scheduled jobs).
      backgroundTasks: new Map(adoptedTail.backgroundTasks.map((task) => [task.taskId, task.description])),
      notificationTurnPendingSince: adoptedTail.notificationTurnPendingSinceMs,
      // A turn in flight at the adopt is taken for the bot's own: nothing tells otherwise from the record.
      isCliOwnTurn: false,
      lastTurnEndedAt: adoptedTail.lastTurnEndedAtMs ?? Date.now(),
      isCompactionResultPending: false,
      scheduledJobs: new Map(adoptedTail.scheduledJobs.map((job) => [job.jobId, job])),
      claudeCodeVersion, applyingChunk: null,
      // Nothing to catch up on when the tail already sits at EOF.
      adoptCatchUpOffset: startOffset < size ? size : null, adoptCatchUpResolvers: [],
      // Read from `releaseAdoptedTails` on: the boot restores its state first.
      isTailHeld: true,
    };
    for (const question of session.waitingQuestions) {
      // The external process is still blocked on this question — busy, and the
      // question's internal tool_result echo must stay suppressed after answer.
      session.isBusy = true;
      session.questionToolUseIds.add(question.toolUseId);
    }
    this.sessions.set(k, session);
    this.emit('started', key);
    // The bot before went away while the agent stood on them: they are raised again, as OpenCode's are at a reattach.
    for (const { requestId, questions } of session.waitingQuestions) this.emit('question', key, { requestId, questions });
    return true;
  }

  /**
   * @description Start reading the stdout of every session adopted since the last release — the boot calls it once its
   * restore step is done (`runSessionBootPhase`). An adopted tail replays what the process wrote while the bot was down,
   * and the bot reads those frames against state the boot restores AFTER the adopts: a limit error read before the boot
   * recovery had armed that episode was handled as a live one (a «usage limit» notice for a window already over), and a
   * retry it armed was armed a second time by the restore. The first read comes `firstReadDelayMs` after the release.
   */
  releaseAdoptedTails(firstReadDelayMs: number = basePollIntervalMs): void {
    for (const session of this.sessions.values()) {
      if (!session.isTailHeld) continue;
      session.isTailHeld = false;
      // Nothing was behind the tail: the state is the persisted one, current as soon as it may be read.
      if (session.adoptCatchUpOffset === null) resolveAdoptReplayWaiters(session);
      this.schedulePoll(session, firstReadDelayMs);
    }
  }

  /**
   * Whether an adopted session's live state is not rebuilt yet: its tail is held until the boot releases it, or still has
   * downtime frames to replay — {@link whenAdoptReplayed} would wait.
   */
  checkIsAdoptReplayPending(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session !== undefined && checkIsSessionReplayPending(session);
  }

  /**
   * @description Resolves once an ADOPTED session's tail is released by the boot
   * ({@link releaseAdoptedTails}) and has consumed what its stdout held at the
   * adopt — the replayed frames have rebuilt the live state (busy, tasks, input)
   * — or once the session is gone. Immediate for a session that was not adopted.
   * The stale-tool-list stop (L4) and the idle fire look only after this: a look
   * before it would read a turn in flight as idle.
   */
  whenAdoptReplayed(key: SessionKey): Promise<void> {
    const session = this.sessions.get(keyToString(key));
    if (!session || !checkIsSessionReplayPending(session)) return Promise.resolve();
    return new Promise((resolve) => { session.adoptCatchUpResolvers.push(resolve); });
  }

  /** Settle the adopt catch-up once the tail consumed up to the adopt-time EOF (or the session ended). */
  private settleAdoptCatchUp(session: StreamSession, isSessionGone: boolean): void {
    if (isSessionGone) {
      // A session that ends while held, or with nothing behind its tail, still has waiters to let go.
      session.adoptCatchUpOffset = null;
      session.isTailHeld = false;
      resolveAdoptReplayWaiters(session);
      return;
    }
    if (session.adoptCatchUpOffset === null || session.tail.consumedBytes < session.adoptCatchUpOffset) return;
    session.adoptCatchUpOffset = null;
    resolveAdoptReplayWaiters(session);
    // A switch the user picked before the reload, whose turn ended meanwhile, applies now that the state is current.
    this.releasePendingConfigDirSwitch(session);
    this.applyPendingConfigDirSwitch(session);
  }

  /** Restore the questions a previous bot life left the agent standing on (see
   *  {@link saveWaitingQuestions}): one saved question, or a list of them.
   *  Parse-boundary narrowing; a corrupt sidecar yields none. */
  private readQuestionSidecar(paths: JsonStreamSessionPaths): PendingStreamQuestion[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(paths.questionFile, 'utf8'));
    } catch {
      return []; // absent (the common case) or corrupt
    }
    return (Array.isArray(parsed) ? parsed : [parsed])
      .map((saved) => this.parseSavedQuestion(saved))
      .filter((question): question is PendingStreamQuestion => question !== null);
  }

  /** The questions array re-runs the same validator as a live control_request, so a corrupt entry yields `null`, never a malformed question. */
  private parseSavedQuestion(parsed: unknown): PendingStreamQuestion | null {
    if (!checkIsRecord(parsed)) return null;
    const { requestId, toolUseId, rawInput, questions } = parsed;
    if (typeof requestId !== 'string' || typeof toolUseId !== 'string') return null;
    if (!checkIsRecord(rawInput) || !Array.isArray(questions)) return null;
    const revalidated = this.parseQuestions({ questions });
    if (revalidated.length === 0) return null;
    return { requestId, toolUseId, rawInput, questions: revalidated };
  }

  private performInitialize(session: StreamSession): Promise<void> {
    const requestId = 'init_' + randomUUID();
    session.initRequestId = requestId;
    const request = {
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'initialize', supportedDialogKinds: ['refusal_fallback_prompt'] },
    };
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; session.pendingInitResolve = null; resolve(); } };
      session.pendingInitResolve = done;
      this.writeStdin(session, request);
      setTimeout(() => {
        if (!settled) console.warn(`[ClaudeJson] initialize handshake timed out for ${keyToString(session.key)} — questions may be unavailable`);
        done();
      }, initializeHandshakeTimeoutMs);
    });
  }

  stopSession(key: SessionKey): void {
    void this.stopSessionInternal(key);
  }

  /** The stop of {@link stopSession}, resolved once the process is gone and the session dropped (joins a stop already in flight). */
  async stopSessionAndWait(key: SessionKey): Promise<void> {
    await this.stopSessionInternal(key);
  }

  /**
   * @description Stop the process but KEEP the session resumable (lifecycle plan
   * L3): the same teardown as a stop (SIGTERM, tmux kill, host dir removed —
   * L-D13), converging on `suspended` instead of `stopped`, so the bot keeps the
   * persisted id and the retry / compaction state the stop would drop. The caller
   * checks `checkIsWorking` first — a suspend kills a background task like any
   * stop. Joins a stop already in flight.
   */
  async suspendSession(key: SessionKey): Promise<void> {
    await this.stopSessionInternal(key, { isSuspend: true });
  }

  private async stopSessionInternal(key: SessionKey, options: { isSuspend: boolean } = { isSuspend: false }): Promise<void> {
    const k = keyToString(key);
    const inFlight = this.stopsInFlight.get(k);
    if (inFlight) return inFlight; // join the running stop instead of racing it
    const session = this.sessions.get(k);
    if (!session) return;
    const stopPromise = this.performStop(session, options).finally(() => { this.stopsInFlight.delete(k); });
    this.stopsInFlight.set(k, stopPromise);
    return stopPromise;
  }

  /** Explicit stop = hard-kill the EXTERNAL process (released sessions are
   *  never adopted — locked decision): SIGTERM the pid, kill the tmux session,
   *  then converge through {@link finalizeExternalExit} (dir removal + `stopped`,
   *  or `suspended` for an idle stop that keeps the session resumable). */
  private async performStop(session: StreamSession, options: { isSuspend: boolean }): Promise<void> {
    // Reject a pending question server-side before teardown so the model's
    // AskUserQuestion turn is unblocked (deny), mirroring OpenCode's reject.
    this.rejectQuestion(session.key);
    session.isStopping = true;
    session.isSuspending = options.isSuspend;
    // Let the reject (and any queued frame) reach the FIFO before the kill.
    await session.stdinWriteChain.catch(() => { /* already logged */ });
    await this.terminateSessionProcess(session);
    this.finalizeExternalExit(session, null);
  }

  /**
   * @description SIGTERM the session's process, kill its tmux host and wait until the process is gone — for a bounded
   * time, after which a process that ignores the stop is SIGKILLed. A CLI stopped after a turn writes its transcript
   * metadata back at exit — a metadata-only stub when the transcript was removed meanwhile — and the next launch on the
   * same conversation id decides from the transcript: it must find what the exit leaves, and never run beside the old
   * process, which could still write into the file the new one uses.
   *
   * Once per process: its number is forgotten then, so a later stop of a session that stayed signals nobody.
   */
  private async terminateSessionProcess(session: StreamSession): Promise<void> {
    const { pid } = session;
    this.signalSessionProcess(session, 'SIGTERM');
    await tmuxAsync('kill-session', '-t', getTmuxSessionTarget(buildJsonStreamTmuxSessionName(session.key)));
    if (pid === null) return;
    const outcome = await waitForPidExitOrKill(pid);
    session.pid = null;
    if (outcome !== 'exited') {
      console.warn(`[ClaudeJson] ${keyToString(session.key)}: process ${pid} was still running ${pidExitWaitTimeoutMs} ms after it was stopped${outcome === 'killed' ? ' — killed it' : ' and survived a kill'}`);
    }
  }

  /** Signal the session's process; one the adapter has ended already gets nothing. */
  private signalSessionProcess(session: StreamSession, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (session.pid === null) return;
    try {
      process.kill(session.pid, signal);
    } catch {
      // Gone already: the exit wait or the tail poll's exit check finds that too.
    }
  }

  checkIsActive(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session?.isActive === true;
  }

  /** A process being stopped stays active until its exit, but takes no more input (`writeStdin` abandons a write on `isStopping`). */
  checkIsAcceptingInput(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session !== undefined && this.checkIsLiveForRespawn(session);
  }

  flushPendingOutput(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;
    // The text the process wrote an instant before its tool call may not have been polled yet (the poll lags by its backoff):
    // read it first, or the batch flushed below would miss it and the answer would still overtake it. `refreshWorkingState` reads
    // nothing from inside the handling of a chunk (a question event asks for it here). Not from an adopted tail the boot still holds
    // either: its replay is read only from the boot's release on (`releaseAdoptedTails`), and what it holds lands after the answer —
    // nothing to warn of, so it is not asked at all.
    if (!session.isTailHeld) this.refreshWorkingState(key);
    this.flushAnswer(session, false);
  }

  checkIsBusy(key: SessionKey): boolean {
    return this.sessions.get(keyToString(key))?.isBusy === true;
  }

  checkHasUnconsumedInput(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session !== undefined && this.getUnconsumedInputsOnTheirWay(session).length > 0;
  }

  /**
   * The written messages that may still be on their way to the CLI's turn — a bounded judgement, see {@link getInputsOnTheirWay}.
   * Every read drops what is no longer on its way from the list too, so a stale entry never waits for the next write to go.
   */
  private getUnconsumedInputsOnTheirWay(session: StreamSession): UnconsumedInput[] {
    const inputsOnTheirWay = getInputsOnTheirWay({ inputs: session.unconsumedInputs, isBusy: session.isBusy, now: Date.now() });
    session.unconsumedInputs = inputsOnTheirWay;
    return inputsOnTheirWay;
  }

  /**
   * @description The `autoCompactWindow` a launch of `key`'s conversation in `workDir` under `configDir` carries now
   * (`getLaunchAutoCompactWindow`): the conversation's context cap, else the full window when the bot compacts the conversation on idle;
   * the user's own settings files are read for sizes of their own (under a cap the smaller wins, for every model or for the model a
   * per-model size names; theirs alone without one).
   */
  private getLaunchAutoCompactWindowSetting(key: SessionKey, workDir: string, configDir: string | null): LaunchAutoCompactWindowSetting | null {
    const isIdleCompactionEnabled = checkIsIdleCompactionEnabled(key);
    const capTokens = getContextCapTokens(key);
    // Nothing in the user's files can change the answer: neither a cap nor idle compaction.
    if (capTokens === null && !isIdleCompactionEnabled) return null;
    const ownWindows = readOwnAutoCompactWindows(getClaudeSettingsFilePaths({
      userConfigDir: getLoadedUserSettingsDir(key, configDir),
      workDir,
      localSettingsRoot: getClaudeLocalSettingsRoot(workDir, getLocalSettingsRootProbe()),
      managedSettingsDir: getClaudeManagedSettingsDir(),
    }));
    return getLaunchAutoCompactWindow({ isIdleCompactionEnabled, capTokens, ownWindows });
  }

  /**
   * @description Whether `key`'s live process runs under another `autoCompactWindow` than a launch would carry now — an older launch
   * file (the full window of every process alive when a context cap was set), or a setting changed since. It reads the window it was
   * launched with once, at its start, so only a new launch brings the current one: the user-idle mark compacts and stops it
   * (`compactOnIdle.ts` `getUserIdleCompactionDecision`). An unknown launch window is never stale; nor is a session that is not live.
   */
  checkIsLaunchWindowStale(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive || !session.launchAutoCompactWindow.isKnown) return false;
    return checkIsLaunchAutoCompactWindowStale(session.launchAutoCompactWindow, this.getLaunchAutoCompactWindowSetting(key, session.workDir, session.configDir));
  }

  /**
   * @description Whether the process is WORKING and must not be stopped (L-D2):
   * a running turn, a background task the CLI still runs (background Bash /
   * Monitor / sub-agent — a stop kills them, and a finished one starts its own
   * turn), input written but not yet taken in, or a bot-issued compaction in
   * flight. An unknown / inactive session is not working.
   */
  checkIsWorking(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return false;
    return session.isBusy || this.getBackgroundWorkSignals(key).length > 0;
  }

  /**
   * @description What keeps the process working apart from its running turn (L-D2), by name: the agent's own pending work
   * (background tasks and scheduled jobs within the hold, a finished task's turn on its way), input not yet taken in, a
   * compaction in flight. Empty for an unknown / inactive session. Each signal is BOUNDED, so none holds a turn-less process
   * for good: pending work by the hold, input by the grace the CLI has to start the turn that takes it in
   * (`unconsumedInputGraceMs`), a compaction by the longest the bot itself waits for one (`compactionAbsoluteTimeoutMs`).
   */
  getBackgroundWorkSignals(key: SessionKey): BackgroundWorkSignal[] {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return [];
    const signals = getPendingWorkSignals(this.getPendingWorkInput(session));
    const inputsOnTheirWay = this.getUnconsumedInputsOnTheirWay(session);
    if (inputsOnTheirWay.length > 0) signals.push({ kind: 'unconsumedInput', count: inputsOnTheirWay.length });
    // The flag alone is not enough: a compaction nobody awaits any more, or one older than the bot's own timeout, is stale.
    if (session.compactionInProgress && session.pendingCompaction !== null && Date.now() - session.pendingCompaction.startedAt < compactionAbsoluteTimeoutMs) {
      signals.push({ kind: 'compaction' });
    }
    return signals;
  }

  /**
   * @description The hold left for the session's background tasks / scheduled jobs (`utils/jsonStreamPendingWork.ts`):
   * `null` without a live session or with nothing pending, `0` once spent. The idle fire re-checks no later than this.
   */
  getPendingWorkHoldRemainingMs(key: SessionKey): number | null {
    const session = this.sessions.get(keyToString(key));
    return session?.isActive ? getPendingWorkHoldRemainingMs(this.getPendingWorkInput(session)) : null;
  }

  /**
   * @description Read what the process wrote since the last tail poll, so the working judgement is current: a stop
   * decides on it, and the poll may lag the process by its backoff.
   */
  refreshWorkingState(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;
    // Not from inside the handling of a chunk: that read is going on right now, and a second one would handle the lines behind the
    // chunk ahead of the rest of it.
    if (session.applyingChunk) return;
    // A held tail is read only from the boot's release on; a caller that decides on the state waits for `whenAdoptReplayed`.
    if (session.isTailHeld) {
      console.warn(`[ClaudeJson] ${keyToString(key)}: the working state was asked for before the boot released the adopted session; its output is not read yet`);
      return;
    }
    try {
      this.drainStdoutTail(session);
    } catch (e) {
      console.warn(`[ClaudeJson] stdout tail read failed for ${keyToString(key)}:`, e instanceof Error ? e.message : e);
    }
  }

  /**
   * @description The agent's own pending work the conversation's LAST process took with it when it ended — a crash, a
   * re-spawn, the idle stop after the pending-work hold, a process found gone at the adopt — handed over once (`null`
   * when nothing was lost or it was already taken). The bot tells the agent (`utils/lostWork.ts`).
   */
  takeLostWork(key: SessionKey): LostWork | null {
    const k = keyToString(key);
    const lostWork = this.lostWorkByKey.get(k) ?? null;
    this.lostWorkByKey.delete(k);
    return lostWork;
  }

  /**
   * @description What the LIVE process holds now that would die with it — read by the bot before it stops the
   * process itself for a backend switch (an explicit stop records nothing); `null` when nothing is pending.
   */
  getPendingWork(key: SessionKey): LostWork | null {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return null;
    const pendingWork = this.describePendingWork(session, { isTurnCutOff: true });
    return checkHasLostWork(pendingWork) ? pendingWork : null;
  }

  /**
   * Keep what a process that ended by itself (or at the idle stop) held. A turn a crash cut off is not counted: the
   * request core re-posts and wakes an open request (R21); the idle stop never runs mid-turn.
   */
  private recordLostWork(session: StreamSession): void {
    this.storeLostWork(session.key, this.describePendingWork(session, { isTurnCutOff: false }));
  }

  /** The pending work of a process: its background tasks, its scheduled jobs, a finished task's turn not yet run, and — when the bot itself cuts it off — the turn under way. */
  private describePendingWork(session: StreamSession, options: { isTurnCutOff: boolean }): LostWork {
    return {
      backgroundTasks: [...session.backgroundTasks].map(([taskId, description]) => ({ taskId, description })),
      scheduledJobCount: session.scheduledJobs.size,
      hasUnreadTaskResult: checkIsNotificationTurnPending({ now: Date.now(), notificationTurnPendingSince: session.notificationTurnPendingSince }),
      wasTurnInFlight: options.isTurnCutOff && session.isBusy && !session.compactionInProgress,
    };
  }

  /**
   * The ended process's pending work is handled here (kept for the bot, or released): the record must not carry it,
   * or the next boot would read the conversation's process as one that died with work pending.
   */
  private clearPendingWorkOfEndedProcess(session: StreamSession): void {
    session.backgroundTasks = new Map();
    session.scheduledJobs = new Map();
    session.notificationTurnPendingSince = null;
    this.jsonStreamTailWriter?.(session.key, buildTailRecord(session, session.lastPersistedTailOffset));
  }

  private storeLostWork(key: SessionKey, lostWork: LostWork): void {
    if (checkHasLostWork(lostWork)) this.lostWorkByKey.set(keyToString(key), lostWork);
    else this.lostWorkByKey.delete(keyToString(key));
  }

  private getPendingWorkInput(session: StreamSession): PendingWorkInput {
    return {
      now: Date.now(),
      backgroundTaskCount: session.backgroundTasks.size,
      scheduledJobCount: session.scheduledJobs.size,
      lastTurnEndedAt: session.lastTurnEndedAt,
      holdMs: this.pendingWorkHoldMs,
      notificationTurnPendingSince: session.notificationTurnPendingSince,
    };
  }

  /** The CLI version the live process reported on `system/init`, `null` until then (L-D10 gate input). */
  getClaudeCodeVersion(key: SessionKey): string | null {
    return this.sessions.get(keyToString(key))?.claudeCodeVersion ?? null;
  }

  /** L-D10: only a CLI that reports the background-task list may be stopped automatically. */
  checkIsAutoStopSupported(key: SessionKey): boolean {
    return checkIsClaudeAutoStopSupported(this.getClaudeCodeVersion(key));
  }

  async getRuntimeInfo(key: SessionKey): Promise<AgentRuntimeInfo> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) {
      return { version: null, model: null, contextWindowTokens: null, contextUsedTokens: null };
    }
    const filePath = getClaudeTranscriptPath(session.workDir, session.sessionId);
    try {
      return await readClaudeRuntimeInfo(filePath);
    } catch {
      return { version: null, model: null, contextWindowTokens: null, contextUsedTokens: null };
    }
  }

  /** The transcript of the live session of `key`, `null` when it has none or is not active — read in the caller's tick (see `AgentAdapter.getContextUsedTokens`). */
  private getActiveTranscriptPath(key: SessionKey): string | null {
    const session = this.sessions.get(keyToString(key));
    return session?.isActive ? getClaudeTranscriptPath(session.workDir, session.sessionId) : null;
  }

  getOwnCompactionCount(key: SessionKey): number {
    return this.ownCompactionCounts.get(keyToString(key)) ?? 0;
  }

  async getContextUsedTokens(key: SessionKey): Promise<number | null> {
    const filePath = this.getActiveTranscriptPath(key);
    return filePath === null ? null : readClaudeContextUsedTokens(filePath);
  }

  async getFirstCallContextTokens(key: SessionKey): Promise<number | null> {
    const filePath = this.getActiveTranscriptPath(key);
    return filePath === null ? null : readClaudeFirstCallContextTokens(filePath);
  }

  getClaudeSessionId(key: SessionKey): string | null {
    return this.sessions.get(keyToString(key))?.sessionId ?? null;
  }

  getCompactionRefusal(key: SessionKey): CompactionRefusal | null {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return { error: t('compact.start_agent_first') };
    if (session.pendingCompaction) return { error: t('compact.failed', { reason: 'a compaction is already running' }) };
    // A background task that has just ended gets its own turn first, ahead of a `/compact` written now: the end of that turn would be
    // taken for the compaction's and its answer dropped. What says so may not have been polled yet.
    this.refreshWorkingState(key);
    return session.isBusy || this.checkIsTurnOnItsWay(key) ? { error: t('compact.busy') } : null;
  }

  /**
   * @description Real, CONFIRMED compaction on the json-stream backend (F3):
   * send `/compact` (or `/compact <instruction>` for F2's closing section) as a
   * stream-json user turn — the CLI parses the slash command, compacts, and
   * reports the outcome on a `compact_boundary` (success, with token counts) /
   * a failing `compact_status` frame. The whole turn's own output is suppressed
   * (`compactionInProgress`) so only the bot's confirmation shows. Resolves the
   * {@link CompactionResult} — a success carrying the boundary frame's pre/post
   * token counts (`null` when only `compact_status success` was seen) — awaiting
   * the terminal signal so the caller can post its notice AFTER the context was
   * really compacted.
   */
  async compactContext(key: SessionKey, instruction?: string): Promise<CompactionResult> {
    const refusal = this.getCompactionRefusal(key);
    if (refusal !== null) return { ok: false, ...refusal };
    const session = this.sessions.get(keyToString(key));
    if (!session) return { ok: false, error: t('compact.start_agent_first') };

    const trimmed = instruction?.trim();
    const text = trimmed ? `/compact ${trimmed}` : '/compact';
    const startedAt = Date.now();
    const result = await new Promise<CompactionResult>((resolve) => {
      // Bounded by SILENCE, not by elapsed time. A flat 3-minute cap on total
      // elapsed time is what made idle compaction look mute: a real 3 min 15.6 s
      // compaction (`compact_metadata.duration_ms: 195649`) was declared failed
      // while the CLI was succeeding, so the notice was never posted. Summarising
      // scales with the context being summarised, and compact-on-idle exists FOR
      // big contexts — any fixed cap fails exactly where the feature matters.
      // While it works the CLI heartbeats `system/status status:"compacting"`
      // every few seconds, so real silence is the honest death signal.
      const timer = setInterval(() => {
        const verdict = getCompactionWaitVerdict({
          msSinceStdoutActivity: Date.now() - session.lastStdoutActivityAt,
          msSinceCompactionStarted: Date.now() - startedAt,
          silenceTimeoutMs: compactionSilenceTimeoutMs,
          absoluteTimeoutMs: compactionAbsoluteTimeoutMs,
        });
        if (verdict === 'keepWaiting') return;
        const outcome = getCompactionTimeoutOutcome({
          verdict,
          sawSuccess: session.pendingCompaction?.sawSuccess === true,
        });
        if (outcome.kind === 'succeededWithoutTokenCounts') {
          this.resolveCompaction(session, { ok: true, preTokens: null, postTokens: null });
          return;
        }
        this.resolveCompaction(session, {
          ok: false,
          error: outcome.reason === 'silent'
            ? `the CLI went silent for ${Math.round(compactionSilenceTimeoutMs / 1000)}s without confirming the compaction`
            : `the compaction did not finish within ${Math.round(compactionAbsoluteTimeoutMs / 60_000)} min`,
        });
      }, compactionWaitPollMs);
      timer.unref?.();
      session.pendingCompaction = { resolve, timer, sawSuccess: false, startedAt };
      session.compactionInProgress = true;
      session.isCompactionResultPending = true;
      // Fresh turn: reset the answer cursor + idle-watchdog clock, mark busy.
      session.currentResponseText = '';
      session.emittedLength = 0;
      session.answerCodeBlock = outsideCodeBlocks;
      session.isBusy = true;
      session.lastStdoutActivityAt = Date.now();
      // Not counted as unconsumed input: a bot-issued `/compact` is a control
      // turn whose echo is not guaranteed, and it only runs on an idle session.
      this.writeStdin(session, { type: 'user', message: { role: 'user', content: text } });
    });
    if (result.ok) {
      console.log(`[ClaudeJson] compacted ${keyToString(key)} (pre=${result.preTokens ?? '?'} post=${result.postTokens ?? '?'})`);
      return result;
    }
    console.warn(`[ClaudeJson] compaction failed for ${keyToString(key)}: ${result.error}`);
    // The raw internal reason is wrapped into the user-facing template HERE (not at
    // the resolve sites) so every failure path reads the same way in the topic.
    return { ok: false, error: t('compact.failed', { reason: result.error }) };
  }

  /**
   * @description Read the newest compaction summary from the on-disk transcript
   * (the `isCompactSummary:true` message) so F2 can lift its appended closing
   * section into the idle-compaction notice. Returns `null` when the session is
   * inactive, the transcript is unreadable, or no summary is present.
   */
  async getLatestCompactionSummary(key: SessionKey): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return null;
    return readLatestCompactSummaryFromTranscript(getClaudeTranscriptPath(session.workDir, session.sessionId));
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Input (S3)
  // ─────────────────────────────────────────────────────────────────────────

  sendInput(key: SessionKey, input: string, options: SendInputOptions = {}): void {
    // A failed write is logged by the write itself; a caller that must know awaits `sendInputAndWait`.
    void this.sendInputAndWait(key, input, options).catch(() => {});
  }

  /**
   * @description {@link sendInput} that resolves once the user turn is written WHOLE into the CLI's stdin, and rejects
   * when it could not be (`EAGAIN` past the stall budget, a dead reader, a broken stream): the prompt never reached the
   * agent, and its caller is told so instead of believing it delivered. The state a turn start sets is set before the
   * first await, as `sendInput` always did; a write that failed takes its message back off the unconsumed-input list, and the busy flag
   * when nothing of the CLI was seen since. A session that is not active drops the input, as before (logged).
   */
  sendInputAndWait(key: SessionKey, input: string, options: SendInputOptions = {}): Promise<void> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) {
      console.warn(`[ClaudeJson] sendInput to inactive session ${keyToString(key)} dropped`);
      return Promise.resolve();
    }
    const wasBusy = session.isBusy;
    // A fresh user turn begins → reset the answer cursor so its first tail is a
    // new message (the bot also flips `needsNewMessage` for delta adapters). Only
    // when no turn is running: the tail is polled, so the `result` of a turn that
    // has just ended may still be unread, and it settles against THIS cursor —
    // reset here, its text would be emitted as the start of the new turn's, glued
    // to it. The running turn's own end resets it (`handleTurnEnd`).
    if (!wasBusy) this.resetAnswerCursor(session);
    session.apiErrorFired = false;
    session.isBusy = true;
    // A fresh turn resets the idle-watchdog clock: without this a session that
    // sat idle for minutes (busy=false, clock stale) would trip the watchdog on
    // its very next poll — before claude has a chance to emit the first token.
    const turnStartedAt = Date.now();
    session.lastStdoutActivityAt = turnStartedAt;
    // The turn in flight is persisted at once (same offset, flipped flag): a restart
    // during a long, silent tool call finds no frame after the offset to rebuild it.
    this.jsonStreamTailWriter?.(key, buildTailRecord(session, session.lastPersistedTailOffset));
    return this.writeUserMessage(session, input, wasBusy, options.isMidTurnAnswerWatched === true).catch((error: unknown) => {
      // Nothing of this turn reached the CLI: it is not owed an echo (the write took its message back off the list), and — unless
      // the CLI showed life since — it is as busy as it was.
      if (session.lastStdoutActivityAt === turnStartedAt) session.isBusy = wasBusy;
      throw error;
    });
  }

  /** Forget the answer text of the turn in progress: what was streamed so far was emitted (or dropped) and belongs to a turn that is over. */
  private resetAnswerCursor(session: StreamSession): void {
    session.currentResponseText = '';
    session.emittedLength = 0;
    session.isAnswerCursorUnknown = false;
    session.isAnswerEmittedInTurn = false;
    session.answerCodeBlock = outsideCodeBlocks;
  }

  sendSignal(key: SessionKey, _signal: string): void {
    this.sendInterrupt(key);
  }

  sendEscape(key: SessionKey): void {
    this.sendInterrupt(key);
  }

  private sendInterrupt(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;
    this.writeStdin(session, {
      type: 'control_request',
      request_id: 'interrupt_' + randomUUID(),
      request: { subtype: 'interrupt' },
    });
    // An interrupt ABORTS the current turn. The CLI does not reliably emit a
    // terminal `result` for an aborted turn, so clearing `isBusy` here (rather
    // than waiting on the idle watchdog) makes the explicit stop deterministic —
    // the typing indicator drops immediately. If output resumes, a delta re-arms
    // busy; if a `result` does arrive, `handleTurnEnd` is a harmless no-op.
    session.isBusy = false;
    // The aborted turn's marks are void. (The marker the CLI writes after the interrupt request is no echo, so it marks nothing.)
    session.unconsumedInputs = getInputsWithoutEchoMarks(session.unconsumedInputs);
    // The person stopped the turn: no reminder for a message it took in.
    session.midTurnAnswerWatch = createIdleMidTurnAnswerWatch();
    session.outstandingToolUseIds.clear();
    this.endTurnThinking(session);
    // The interrupt stops the turn's own sub-agents too (measured on 2.1.358); one in the background works on.
    this.endTurnSubagents(session);
    // When the CLI DOES emit a terminal `result{is_error}` for this abort, it
    // carries no text → `claudeStreamJson` labels it the literal `'API error'`.
    // Arm the one-shot so `handleTurnEnd` swallows it instead of relaying a bogus
    // "Claude error: API error" (the reported triple-message on question-cancel,
    // and any bare `/esc` mid-turn). A new `init` retires it if the result never arrives.
    session.swallowNextAbortError = true;
  }

  /**
   * Write one user turn, keeping it on the unconsumed list until Claude echoes it back (it has read it); settles as its write
   * does, and a write that failed takes its message back off the list — no echo is owed for it. What went stale before this
   * write is dropped first: it must not come back to life beside the new message.
   */
  private writeUserMessage(session: StreamSession, content: string, wasBusy: boolean, isMidTurnAnswerWatched: boolean): Promise<void> {
    const pending: UnconsumedInput = { text: content, since: Date.now(), hasUnmatchedEcho: false, isMidTurnAnswerWatched };
    session.unconsumedInputs = [...getInputsOnTheirWay({ inputs: session.unconsumedInputs, isBusy: wasBusy, now: pending.since }), pending];
    return this.writeStdin(session, { type: 'user', message: { role: 'user', content } }, { userText: content }).catch((error: unknown) => {
      session.unconsumedInputs = session.unconsumedInputs.filter((unconsumed) => unconsumed !== pending);
      throw error;
    });
  }

  /**
   * Enqueue one stream-json frame onto the stdin FIFO. The per-session chain keeps wire order and waits out a full
   * buffer (see `writeFifoText`); the returned promise is THIS frame's write — it resolves once the frame is written
   * whole and rejects when it is not (logged here, so a caller may leave it: the chain's own handler keeps it from being
   * an unhandled rejection). A frame left half-written breaks the stream: see {@link StreamSession.isStdinBroken}.
   */
  private writeStdin(session: StreamSession, obj: unknown, options: { userText?: string } = {}): Promise<void> {
    const line = JSON.stringify(obj) + '\n';
    const checkIsAbandoned = (): boolean => session.isStopping || !session.isActive;
    const write = session.stdinWriteChain.then(async () => {
      if (session.isStdinBroken) throw new Error('the stdin stream is broken: a frame before this one was left half-written');
      // A user turn waits for a CLI that reads: written into a FIFO nobody drains, a big prompt is left half-written.
      if (options.userText !== undefined) await this.waitForReadingInput(session, checkIsAbandoned);
      return this.writeFifo(session.fifoFd, line, { checkIsAbandoned, stallTimeoutMs: this.stdinStallTimeoutMs });
    });
    if (options.userText !== undefined) {
      const promptKey = getTornPromptKey(session, options.userText);
      void write.then(() => this.tornPromptCounts.delete(promptKey), () => {});
    }
    session.stdinWriteChain = write.catch((e) => {
      console.error(`[ClaudeJson] stdin write failed for ${keyToString(session.key)}:`, e instanceof Error ? e.message : e);
      if (e instanceof FifoWriteError && e.isTorn && !session.isStopping && session.isActive) {
        if (options.userText !== undefined) this.noteTornPrompt(session, options.userText);
        this.breakStdin(session);
      }
    });
    // New input → output expected shortly; snap the tail poll back to base.
    this.snapPollToBase(session);
    return write;
  }

  /**
   * Hold a user turn until the CLI shows it reads its stdin ({@link StreamSession.isReadingInput}). After the stall budget
   * the turn is written anyway — a CLI that never answers the handshake must still get its prompts — and the write then
   * has the budget of its own; a stop under way ends the wait (nothing was written).
   */
  private async waitForReadingInput(session: StreamSession, checkIsAbandoned: () => boolean): Promise<void> {
    const startedAt = Date.now();
    while (!session.isReadingInput) {
      if (checkIsAbandoned()) throw new FifoWriteError('the write was abandoned: the process is being stopped', 0, 1);
      if (Date.now() - startedAt >= this.stdinStallTimeoutMs) {
        console.warn(`[ClaudeJson] ${keyToString(session.key)}: the CLI showed no sign of reading its input for ${Math.round(this.stdinStallTimeoutMs / 1000)} s (no handshake answer, no output); the prompt is written anyway`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, readingInputPollMs));
    }
  }

  /**
   * A user prompt was left half-written. Counted per conversation and text: the same prompt torn again means the CLI
   * keeps stopping mid-prompt on every retry — said loudly, while the prompt stays pending with its request's retries.
   */
  private noteTornPrompt(session: StreamSession, text: string): void {
    const promptKey = getTornPromptKey(session, text);
    const count = (this.tornPromptCounts.get(promptKey) ?? 0) + 1;
    this.tornPromptCounts.set(promptKey, count);
    if (count >= 2) {
      console.error(`[ClaudeJson] ${keyToString(session.key)}: the SAME prompt (${text.length} chars) was left half-written ${count} times: its CLI stops reading its input in the middle of it. It stays pending — its request keeps its retries — but it will not get through until that is fixed`);
    }
  }

  /**
   * A frame was left half-written: nothing more is written into the stream, and the process is suspended — the
   * conversation keeps its id and its next trigger resumes it in a fresh process, with a stdin of its own. A suspend that
   * fails must not leave a live process nobody can write to: it is killed, and the tail poll's exit check ends the session.
   */
  private breakStdin(session: StreamSession): void {
    session.isStdinBroken = true;
    console.error(`[ClaudeJson] ${keyToString(session.key)}: a stdin frame was left half-written; nothing more is written to this process, it is suspended and its next prompt resumes the conversation`);
    void this.suspendSession(session.key).catch((e) => {
      console.warn(`[ClaudeJson] suspending ${keyToString(session.key)} after its broken stdin failed (${e instanceof Error ? e.message : String(e)}); killing its process`);
      this.signalSessionProcess(session, 'SIGKILL');
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Output parsing (S2) + control channel (S4)
  // ─────────────────────────────────────────────────────────────────────────

  private onStdout(session: StreamSession, chunk: string): void {
    const applyingChunk = { isPersistDeferred: false };
    // The last place in the chunk with everything before it emitted. The text behind it may stay in its batch when the chunk is
    // through; without this place the text already emitted would be read again after a kill in that window, and told twice.
    let caughtUpRecord: JsonStreamTailOffset | null = null;
    session.applyingChunk = applyingChunk;
    try {
      session.reader.push(chunk);
      for (let line = session.reader.takeLine(); line !== null; line = session.reader.takeLine()) {
        this.applyStdoutLine(session, line);
        if (!applyingChunk.isPersistDeferred || !checkIsEmitCaughtUp(session)) continue;
        applyingChunk.isPersistDeferred = false;
        caughtUpRecord = createCurrentTailRecord(session);
      }
    } finally {
      session.applyingChunk = null;
    }
    if (caughtUpRecord === null) return;
    if (checkIsEmitCaughtUp(session)) this.persistTailOffset(session);
    else this.writeTailRecord(session, caughtUpRecord);
  }

  private applyStdoutLine(session: StreamSession, line: string): void {
    const msg = parseStreamJsonLine(line);
    if (!msg) return;
    // Any output: the CLI is up, and a user turn held for it may be written.
    session.isReadingInput = true;
    for (const action of classifyClaudeStreamMessage(msg)) {
      this.applyAction(session, action);
    }
    // S7: advance the seen-watermark as each PARENT assistant message settles
    // (is relayed), not only at turn end. The external process normally
    // SURVIVES a bot restart now (adopt replays the stdout tail — no recap),
    // but when the process itself DIES mid-turn the dead-process `--resume`
    // fallback recaps from this watermark: without the per-message advance
    // the aborted turn's already-relayed assistant messages would re-count
    // as a false "missed N" (same shared recap reader as the tmux backend,
    // the 2026-07-04 bug). A settled `assistant` message is on disk here, so
    // the transcript EOF includes it. A CHILD (sub-agent) message
    // (`parent_tool_use_id` set) must never advance the watermark.
    if (msg.type === 'assistant' && msg.parent_tool_use_id == null) {
      this.advanceWatermarkFromTranscript(session);
    }
  }

  /**
   * @description Settle the CLI's reply to a control_request the BOT wrote,
   * matched by `request_id`: the spawn-time `initialize` handshake, plus the MCP
   * heal's `mcp_status` / `mcp_reconnect` round-trips. A response for an id we
   * are not waiting on belongs to nothing of ours — ignore it rather than guess
   * which awaiter it might settle.
   */
  private handleControlResponse(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'controlResponse' }>): void {
    if (session.pendingInitResolve && action.requestId === session.initRequestId) {
      session.isReadingInput = true;
      if (action.isSuccess) this.claudeModelsSink?.(session.configDir, readClaudeHandshakeModels(action.payload, { isOtherAddress: session.isAtOtherAddress }));
      session.pendingInitResolve();
      return;
    }
    const pending = session.pendingControlRequests.get(action.requestId);
    if (!pending) return;
    session.pendingControlRequests.delete(action.requestId);
    clearTimeout(pending.timer);
    pending.resolve({ isSuccess: action.isSuccess, payload: action.payload });
  }

  /**
   * @description Write ONE bot-issued control_request and resolve with its
   * `control_response`, or `null` when none arrives within
   * {@link mcpControlRequestTimeoutMs}. The reply comes back through the normal
   * stdout-tail → classifier path (the CLI answers on the same stdio control
   * channel `can_use_tool` uses), so the bounded timer is what keeps a silent
   * CLI from hanging the caller. Never rejects: an unanswered request is an
   * unknown, not an error.
   *
   * A session that is no longer the live one for its key gets NOTHING written:
   * its fd is closed (and its number reusable), so a write after teardown could
   * land in an unrelated file — and no reply could ever settle the awaiter
   * anyway. Same identity guard as the poll tick and the exit finalizer.
   */
  private requestControl(
    session: StreamSession,
    requestId: string,
    frame: McpStatusControlRequest | McpReconnectControlRequest,
  ): Promise<ControlResponseOutcome | null> {
    if (!session.isActive || this.sessions.get(keyToString(session.key)) !== session) return Promise.resolve(null);
    return new Promise<ControlResponseOutcome | null>((resolve) => {
      const timer = setTimeout(() => {
        // Only the entry still parked here is ours to time out — a response that
        // landed first already removed it (and resolved).
        if (!session.pendingControlRequests.delete(requestId)) return;
        resolve(null);
      }, mcpControlRequestTimeoutMs);
      timer.unref?.();
      session.pendingControlRequests.set(requestId, { resolve, timer });
      this.writeStdin(session, frame);
    });
  }

  /**
   * @description Heal the bot's own injected MCP server inside this LIVE session:
   * ask `mcp_status`, and reconnect the server ONLY when it reports `failed`
   * (the latched state a bot restart leaves behind — the CLI never retries it,
   * so the bot's tools stay gone for the rest of the session). `connected` is
   * left strictly alone, and any other status (`needs-auth`, an unknown future
   * one) is skipped rather than guessed at — see `decideMcpHeal`.
   *
   * Control frames only: nothing written here can be read as a user turn, the
   * session is never marked busy, and the pending-request map is keyed by
   * `request_id` so the `can_use_tool` / `interrupt` paths are untouched.
   *
   * `healed` is reported off the reconnect's own ack, and that ack is MEASURED to
   * be both synchronous and honest — so no confirming third round-trip is needed
   * and adding one would only be ceremony. Against a still-dead endpoint the
   * reconnect answers `{subtype:'error', error:'ECONNREFUSED…'}` (never a hollow
   * success), and after a successful one an IMMEDIATELY following `mcp_status`
   * already reads `connected`. Do not re-litigate this as a missing verification.
   */
  async healMcpServer(key: SessionKey, serverName: string): Promise<McpHealOutcome> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return 'unavailable';
    const statusRequestId = 'mcp_status_' + randomUUID();
    const status = await this.requestControl(session, statusRequestId, buildMcpStatusControlRequest(statusRequestId));
    // No answer (timeout) or an `error` verdict: nothing is known about the
    // server, so nothing may be done to it.
    if (!status?.isSuccess) return 'unavailable';
    const decision = decideMcpHeal(getMcpServerStatus(status.payload, serverName));
    if (decision === 'healthy') return 'healthy';
    if (decision === 'skip') return 'skipped';
    const reconnectRequestId = 'mcp_reconnect_' + randomUUID();
    const reconnect = await this.requestControl(session, reconnectRequestId, buildMcpReconnectControlRequest(reconnectRequestId, serverName));
    // `mcp_reconnect` answers a bare success ack (no inner record); anything
    // else means the reconnect did not land, so the server is still broken.
    if (reconnect?.isSuccess !== true) return 'unavailable';
    return 'healed';
  }

  private applyAction(session: StreamSession, action: ClaudeStreamAction): void {
    // Error evidence is not output: compaction suppression must not hide it from the recovery decision.
    if (action.kind === 'apiErrorCode') {
      session.turnApiErrorCode = action.code;
      return;
    }
    // A bot-issued `/compact` turn produces its own noise ("Not enough messages
    // to compact.", the summarisation itself) — suppress ALL of it so only the
    // bot's confirmation shows. The compact_* frames + turn end still drive the
    // awaiter; a stray provider error still surfaces. (A CLI-side AUTO compaction
    // during a normal turn is NOT gated here — `compactionInProgress` is only set
    // by our own `compactContext`, and `pendingCompaction` guards the handlers.)
    if (session.compactionInProgress) {
      switch (action.kind) {
        case 'turnEnd': this.handleTurnEnd(session, action); return;
        case 'compactStatus': this.handleCompactStatus(session, action); return;
        case 'compactBoundary': this.handleCompactBoundary(session, action); return;
        case 'init': this.handleInit(session, action); return;
        case 'backgroundTasks': this.handleBackgroundTasks(session, action); return;
        case 'taskNotification': this.handleTaskNotification(session, action); return;
        case 'apiRetry': this.maybeEmitApiError(session, action.text); return;
        // A reply to one of OUR control requests is never the compaction turn's
        // output — its awaiter must settle whatever else is running.
        case 'controlResponse': this.handleControlResponse(session, action); return;
        default: return; // swallow text / thinking / tool / toolResult / control / echo
      }
    }
    switch (action.kind) {
      case 'init':
        // Per-turn `init` re-emits; the id is fixed by our `--session-id`, so the
        // id itself is nothing to act on. The MODEL it carries is load-bearing:
        // it is the only report of what claude actually runs. Without capturing
        // it `/status` and the pinned banner showed no model at all on a default
        // start / resume / adopt (nothing ever set the `--model` pick).
        this.handleInit(session, action);
        // `init` opens every turn: the turn runs from here, not from its first output. Always a new turn — also after an interrupt, when
        // the CLI's marker line has set the busy flag again: the marker's mark must not outlive the turn that opens here.
        this.markTurnStarted(session, { isNewTurn: true });
        return;
      case 'turnStarted':
        // `session_state_changed` `running` also comes back in the MIDDLE of a turn (after a permission or a question: `requires_action` →
        // `running`): it opens a turn only when none was running. A job's firing always opens one.
        this.markTurnStarted(session, { isNewTurn: action.wakeupSource !== null || !session.isBusy, isJobFiring: action.wakeupSource !== null });
        if (action.wakeupSource !== null) session.scheduledJobs = getScheduledJobsAfterFiring(session.scheduledJobs, action.wakeupSource);
        return;
      case 'backgroundTasks':
        this.handleBackgroundTasks(session, action);
        return;
      case 'taskNotification':
        this.handleTaskNotification(session, action);
        return;
      case 'subagentActive':
        this.markSubagentActive(session, action);
        return;
      case 'textDelta':
        this.markTurnOutput(session, action);
        if (action.isSubagent) this.handleSubagentText(session, action.text);
        else this.appendAnswerDelta(session, action.text);
        return;
      case 'thinkingDelta':
        this.markTurnOutput(session, action);
        if (action.isSubagent) return; // child reasoning never rendered (parity)
        // Still on its way when the person interrupted the turn: its reasoning was ended then, and must not open a second one.
        if (session.swallowNextAbortError) return;
        this.appendThinkingDelta(session, action.text);
        return;
      case 'toolUse':
        this.markTurnOutput(session, action);
        this.handleToolUse(session, action);
        return;
      case 'toolResult':
        this.handleToolResult(session, action);
        return;
      case 'turnEnd':
        this.handleTurnEnd(session, action);
        return;
      case 'controlRequest':
        this.handleControlRequest(session, action);
        return;
      case 'controlResponse':
        this.handleControlResponse(session, action);
        return;
      case 'apiRetry':
        this.maybeEmitApiError(session, action.text);
        return;
      case 'compactStatus':
        // A CLI-side auto-compaction (no bot-issued `/compact`) — no awaiter to
        // resolve, so this is a no-op; the guard lives in the handler.
        this.handleCompactStatus(session, action);
        return;
      case 'compactBoundary':
        this.handleCompactBoundary(session, action);
        return;
      case 'rateLimit':
        this.handleRateLimit(session, action);
        return;
      case 'userEcho':
        // Claude has read one or SEVERAL of our user messages (those it takes in together are one echo). A message written
        // mid-turn is taken into the RUNNING turn, so the session is busy from here until the turn's `result`, even if an
        // earlier `result` already cleared it.
        // With anything of ours listed, the echo is one of ours (matched, or tied to the oldest entry below): the turn is the bot's.
        if (session.unconsumedInputs.length > 0) session.isCliOwnTurn = false;
        const inputsBeforeEcho = session.unconsumedInputs;
        const inputsAfterEcho = getInputsAfterEcho(inputsBeforeEcho, action.text);
        // An echo that took nothing off the list is a message the turn took in in a shape nothing here matches: it is tied to the
        // oldest entry not yet marked, which the turn's end drops. With nothing listed it marks nothing — a user line of the CLI's
        // own takes no message written after it with it.
        session.unconsumedInputs = inputsAfterEcho.length === inputsBeforeEcho.length ? getInputsWithOldestEchoMarked(inputsAfterEcho) : inputsAfterEcho;
        // A watched message taken in after the turn already streamed something of its own is one the turn read mid-turn: its answer
        // is watched (a marked entry is a new object, so it counts as taken in here too).
        if (session.hasAgentOutputInTurn && inputsBeforeEcho.some((input) => input.isMidTurnAnswerWatched === true && !session.unconsumedInputs.includes(input))) {
          session.midTurnAnswerWatch = getWatchAfterMidTurnMessage();
        }
        session.isBusy = true;
        return;
    }
  }

  /**
   * The agent streamed something of its own (text, reasoning, a tool call): its turn runs, so the session is busy. `sendInput` normally
   * said so already, but an ADOPTED session (bot restart mid-turn) rebuilds the busy state from the replayed / live events; `turnEnd`
   * clears it. A sub-agent's frame says nothing about the turn: one in the background works on after the `result`, and nothing would
   * clear a mark set there until the next turn ends. While a turn waits for its sub-agent, the `Agent` call before it has marked it.
   */
  private markTurnOutput(session: StreamSession, action: { isSubagent: boolean }): void {
    if (action.isSubagent) return;
    session.isBusy = true;
    session.hasAgentOutputInTurn = true;
  }

  private handleInit(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'init' }>): void {
    // A definitive new turn: the previous one may have ended without a result to consume its error or interrupt.
    session.swallowNextAbortError = false;
    if (!session.compactionInProgress) session.isCompactionResultPending = false;
    session.turnApiErrorCode = null;
    session.isTurnErrorHistoryKnown = true;
    if (action.model) {
      // Read at the process' first turn: Claude Code runs the newest version in place of one it knows as retired, and says nothing.
      if (session.reportedModel === null && checkIsOtherClaudeVersion(session.model, action.model)) session.replacedByModel = action.model;
      session.reportedModel = action.model;
    }
    if (action.claudeCodeVersion) session.claudeCodeVersion = action.claudeCodeVersion;
  }

  /** Replace the live background-task list with the frame's (it is re-sent
   *  WHOLE on every change). The tail-offset persist that follows
   *  this frame's drain carries the new list to `state.json`. */
  private handleBackgroundTasks(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'backgroundTasks' }>): void {
    const backgroundTasks = new Map(action.tasks.map((task) => [task.taskId, task.description]));
    // A sub-agent off the list is over, also one that was stopped and sends no `task_notification`.
    this.dropSubagents(session, (subagent) => checkIsBackgroundSubagent(session, subagent) && !backgroundTasks.has(subagent.taskId));
    session.backgroundTasks = backgroundTasks;
  }

  /** A background task ended: its own turn is coming — the list empties right after this frame, the turn shows later. */
  private handleTaskNotification(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'taskNotification' }>): void {
    if (session.backgroundTasks.has(action.taskId)) session.notificationTurnPendingSince = Date.now();
    if (action.toolUseId !== null && session.runningSubagents.delete(action.toolUseId)) this.emitSubagentStatus(session);
  }

  /**
   * A turn began (its `init`, the CLI's running state, a scheduled job firing): busy from here; an announced turn has shown.
   * `isNewTurn`: a turn really OPENS here, so the marks of the turn before are forgotten — one that never reported a result must not
   * leave marks for a later turn's end to act on. A `running` inside a running turn (after a permission or a question) is no new turn.
   */
  private markTurnStarted(session: StreamSession, options: { isNewTurn: boolean; isJobFiring?: boolean }): void {
    // A turn the bot never wrote to (a task's notification, a scheduled job) starting while nothing ran: a running turn counts every
    // listed message as queued behind it, so what went stale before it must not be revived by it.
    if (!session.isBusy) this.getUnconsumedInputsOnTheirWay(session);
    if (options.isNewTurn) {
      session.unconsumedInputs = getInputsWithoutEchoMarks(session.unconsumedInputs);
      // A turn that never reported its `result` (an aborted one) leaves no watch to the turn that opens here.
      session.hasAgentOutputInTurn = false;
      session.midTurnAnswerWatch = createIdleMidTurnAnswerWatch();
      // Whose turn opens: the CLI's own when a finished task or a job starts it, or when nothing of ours waits to be taken in; an
      // echo of ours later in the turn makes it ours (`userEcho`). A bot-issued `/compact` is the bot's.
      const isStartedByCli = options.isJobFiring === true || session.notificationTurnPendingSince !== null || session.unconsumedInputs.length === 0;
      session.isCliOwnTurn = !session.compactionInProgress && isStartedByCli;
    }
    session.isBusy = true;
    session.notificationTurnPendingSince = null;
  }

  // — compaction (F3) —

  private handleCompactStatus(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'compactStatus' }>): void {
    const pending = session.pendingCompaction;
    if (!pending) return;
    if (action.result === 'success') {
      // Wait for the boundary frame (it carries the pre/post token counts).
      pending.sawSuccess = true;
      return;
    }
    // Any non-success result (e.g. "not enough messages") is a failure.
    this.resolveCompaction(session, {
      ok: false,
      error: action.error ?? action.result ?? 'compaction did not run',
    });
  }

  private handleCompactBoundary(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'compactBoundary' }>): void {
    // A replay can include the whole manual compaction, without the old worker's awaiter.
    if (action.trigger === 'manual') session.isCompactionResultPending = true;
    if (!session.pendingCompaction) {
      // The CLI's own compaction (a context overflow mid-turn, or one met while replaying the downtime tail):
      // nobody waits for it, but the conversation's context was replaced all the same.
      const conversationKey = keyToString(session.key);
      this.ownCompactionCounts.set(conversationKey, (this.ownCompactionCounts.get(conversationKey) ?? 0) + 1);
      this.emit('contextCompacted', session.key, action.trigger);
      this.scheduleSkillsGivenTwiceCheck(session);
      return;
    }
    this.resolveCompaction(session, { ok: true, preTokens: action.preTokens, postTokens: action.postTokens }, action.trigger);
  }

  /**
   * Resolve (and clear) the in-flight compaction awaiter exactly once. Every way a bot-issued compaction can
   * succeed (its boundary, its turn end, the timeout that saw its success) ends here, so a success is told
   * once as `contextCompacted`.
   */
  private resolveCompaction(session: StreamSession, result: CompactionResult, trigger: string | null = null): void {
    const pending = session.pendingCompaction;
    if (!pending) return;
    session.pendingCompaction = null;
    session.compactionInProgress = false;
    if (pending.timer) clearInterval(pending.timer);
    pending.resolve(result);
    if (!result.ok) return;
    this.emit('contextCompacted', session.key, trigger);
    this.scheduleSkillsGivenTwiceCheck(session);
  }

  /**
   * @description After a compaction, read off the hot path whether it gave the agent a skill's full text twice
   * (`utils/claudeSkillsGivenTwiceReader.ts`: a few unreferenced reads, until the compaction's records show) and tell the bot
   * (`skillsGivenTwice`) — once per compaction: records already checked are passed over, also by a check that ends after a later one.
   * Never touches the agent; a failed read is logged and ends it.
   */
  private scheduleSkillsGivenTwiceCheck(session: StreamSession): void {
    const { key } = session;
    const conversationKey = keyToString(key);
    const transcriptPath = getClaudeTranscriptPath(session.workDir, session.sessionId);
    readNewClaudeCompactionSkillsGivenTwice(transcriptPath, this.skillsCheckRecordsIds.get(conversationKey)).then((check) => {
      if (check === null || this.skillsCheckRecordsIds.get(conversationKey) === check.recordsId) return;
      this.skillsCheckRecordsIds.set(conversationKey, check.recordsId);
      if (check.skills.length > 0) this.emit('skillsGivenTwice', key, check.skills);
    }).catch((e: unknown) => console.warn(`[ClaudeJson] the skills-given-twice check of ${conversationKey} failed:`, e instanceof Error ? e.message : e));
  }

  // — answer text —

  private appendAnswerDelta(session: StreamSession, text: string): void {
    // Reasoning is over the moment the answer starts (Claude closes the thinking
    // block before the text block).
    this.finishReasoning(session);
    session.currentResponseText += text;
    if (session.outputTimer) return; // a flush is already scheduled
    session.outputTimer = setTimeout(() => {
      session.outputTimer = null;
      this.flushAnswer(session, false);
    }, streamOutputBatchMs);
  }

  private flushAnswer(session: StreamSession, isFinal: boolean): void {
    this.emitAnswer(session, isFinal);
    // With it: one of the two alone would leave the saved place before a text already emitted for as long as both keep streaming.
    this.emitSubagentText(session);
    // Both batchers are drained — the held-back consumption boundary is now
    // safe to persist (see `drainStdoutTail`).
    if (checkIsEmitCaughtUp(session)) this.persistTailOffset(session);
  }

  private emitAnswer(session: StreamSession, isFinal: boolean): void {
    if (session.outputTimer) { clearTimeout(session.outputTimer); session.outputTimer = null; }
    // White space alone waits for the words after it: the bot drops a blank text, and they would stand on the line before.
    const tail = getUnemittedAnswerText(session);
    if (tail) {
      session.emittedLength = session.currentResponseText.length;
      session.isAnswerEmittedInTurn = true;
      const meta: OutboundHints = {
        ...(isFinal ? { isFinal: true } : {}), ...(session.isNewMessageDue ? { startsNewMessage: true } : {}), ...getOpenCodeBlockField(session.answerCodeBlock),
      };
      session.answerCodeBlock = getCodeBlockState(tail, session.answerCodeBlock);
      session.isNewMessageDue = false;
      // NO isContinuation: `outputsDeltas` adapters let the transports synthesise it.
      this.emit('output', session.key, tail, meta);
    }
  }

  // — reasoning / thinking —

  private appendThinkingDelta(session: StreamSession, text: string): void {
    if (!session.reasoningActive) { session.reasoningActive = true; session.reasoningStartedAt = Date.now(); session.reasoningText = ''; }
    session.reasoningText += text;
    if (session.reasoningTimer) return;
    session.reasoningTimer = setTimeout(() => {
      session.reasoningTimer = null;
      this.emit('thinking', session.key, { phase: 'live', text: session.reasoningText });
    }, streamOutputBatchMs);
  }

  private finishReasoning(session: StreamSession): void {
    if (!session.reasoningActive) return;
    if (session.reasoningTimer) { clearTimeout(session.reasoningTimer); session.reasoningTimer = null; }
    const durationMs = session.reasoningStartedAt ? Date.now() - session.reasoningStartedAt : undefined;
    this.emit('thinking', session.key, { phase: 'done', text: session.reasoningText, durationMs });
    session.reasoningActive = false;
    session.reasoningStartedAt = null;
  }

  /** The turn is over: the bot takes down what still looks like work, for a turn may close with a text the bot hides, or with none. */
  private endTurnThinking(session: StreamSession): void {
    this.finishReasoning(session);
    this.emit('thinking', session.key, { phase: 'turnEnd', text: '' } satisfies ThinkingEvent);
  }

  // — tools —

  private handleToolUse(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'toolUse' }>): void {
    // AskUserQuestion never renders as a tool (it is intercepted on the control
    // channel); guard defensively.
    if (action.tool === 'AskUserQuestion') return;
    if (action.isSubagent) return; // the sub-agent line shows it (`subagentActive`)
    // A thought ends where its tool starts: its seconds are not those of the tool.
    this.finishReasoning(session);
    session.toolNamesById.set(action.toolUseId, action.tool);
    // Track it as in flight until its tool_result returns — a busy session with
    // an outstanding tool (e.g. a long silent Bash) must NOT trip the idle
    // watchdog even though stdout goes quiet while the tool runs.
    session.outstandingToolUseIds.add(action.toolUseId);
    // The text written before the call still waits in the batch window when the poll read it together with this line: it goes out
    // first, so it lands above the tool's status (the bot's `Answered via MCP.` filter reads the text after a status as a new start).
    this.flushAnswer(session, false);
    session.isNewMessageDue = true;
    session.emittedLength = session.currentResponseText.length;
    session.answerCodeBlock = outsideCodeBlocks;
    // Transient status only; the completed body arrives as a toolResult.
    this.emit('status', session.key, `🔧 ${action.tool}`);
  }

  private handleToolResult(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'toolResult' }>): void {
    // The tool returned — no longer in flight (do this before any early return so
    // the outstanding-tool set can never leak and pin the idle watchdog open).
    session.outstandingToolUseIds.delete(action.toolUseId);
    // Skip AskUserQuestion's internal "questions have been answered" tool_result.
    if (session.questionToolUseIds.has(action.toolUseId)) return;
    const tool = session.toolNamesById.get(action.toolUseId) ?? 'tool';
    // A send tool counts as the answer once it delivered (its result is no error); the agent's own call only.
    if (!action.isSubagent && !action.isError && checkIsAnswerTool(tool)) {
      session.midTurnAnswerWatch = getWatchAfterDeliveredAnswer(session.midTurnAnswerWatch);
    }
    this.trackScheduledJob(session, tool, action.output);
    if (!action.output.trim()) return;
    // Mode-agnostic emit — the bot applies the per-thread `/tool_results` pref.
    this.emit('toolResult', session.key, { tool, output: action.output, ...(action.isError ? { isError: true } : {}) } satisfies ToolResultEvent);
  }

  /** A `CronCreate` / `CronDelete` / `ScheduleWakeup` result changes the session-only jobs the process holds. */
  private trackScheduledJob(session: StreamSession, tool: string, output: string): void {
    if (tool === loopWakeupToolName && checkIsLoopStoppedResult(output)) {
      session.scheduledJobs.delete(loopWakeupJobId);
    } else if (tool === cronCreateToolName || tool === loopWakeupToolName) {
      const job = tool === cronCreateToolName ? getScheduledJobFromCronCreateResult(output) : getScheduledJobFromLoopWakeupResult(output);
      if (job) session.scheduledJobs.set(job.jobId, job);
    } else if (tool === cronDeleteToolName) {
      const jobId = getCancelledJobIdFromCronDeleteResult(output);
      if (jobId) session.scheduledJobs.delete(jobId);
    }
  }

  // — sub-agent (v1) —

  private markSubagentActive(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'subagentActive' }>): void {
    const known = session.runningSubagents.get(action.toolUseId);
    session.runningSubagents.set(action.toolUseId, { title: action.title ?? known?.title ?? null, taskId: action.taskId ?? known?.taskId ?? null });
    this.emitSubagentStatus(session);
  }

  /** Take those that are over off the line; it changes only when one of them was on it. */
  private dropSubagents(session: StreamSession, checkIsOver: (subagent: RunningSubagent) => boolean): void {
    const runningSubagents = new Map([...session.runningSubagents].filter(([, subagent]) => !checkIsOver(subagent)));
    if (runningSubagents.size === session.runningSubagents.size) return;
    session.runningSubagents = runningSubagents;
    this.emitSubagentStatus(session);
  }

  /** One line for all that run: it names the longest running one, and goes with the last. */
  private emitSubagentStatus(session: StreamSession): void {
    const [longestRunning] = session.runningSubagents.values();
    this.emit('subagentStatus', session.key, { active: longestRunning !== undefined, title: longestRunning?.title ?? null } satisfies SubagentStatusEvent);
  }

  private handleSubagentText(session: StreamSession, text: string): void {
    // Under the other modes the sub-agent line alone shows it (`subagentActive`).
    if (this.getDisplayPrefs(session.key).subagent !== 'full') return;
    session.childResponseText += text;
    if (session.childOutputTimer) return;
    session.childOutputTimer = setTimeout(() => {
      session.childOutputTimer = null;
      this.flushAnswer(session, false);
    }, streamOutputBatchMs);
  }

  private emitSubagentText(session: StreamSession): void {
    if (session.childOutputTimer) { clearTimeout(session.childOutputTimer); session.childOutputTimer = null; }
    const tail = getUnemittedSubagentText(session);
    if (!tail) return;
    session.childEmittedLength = session.childResponseText.length;
    this.emit('output', session.key, tail, { isSubagent: true } satisfies OutboundHints);
  }

  /** The turn is over: the sub-agents it waited for are too; those in the background work on and keep the line, and a text of theirs still goes out. */
  private endTurnSubagents(session: StreamSession): void {
    this.dropSubagents(session, (subagent) => !checkIsBackgroundSubagent(session, subagent));
    if (session.childOutputTimer && session.runningSubagents.size > 0) return;
    if (session.childOutputTimer) { clearTimeout(session.childOutputTimer); session.childOutputTimer = null; }
    session.childResponseText = '';
    session.childEmittedLength = 0;
  }

  // — turn end —

  /** Every terminal `result` — a normal turn, a compaction turn, an error — ends with the `turnEnded` event. */
  private handleTurnEnd(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'turnEnd' }>): void {
    // Every turn's cost, the compaction turn's too: what an account billed to API credits spends (the bot keeps the baseline).
    if (action.totalCostUsd !== null) {
      this.claudeTurnCostSink?.(session.key, session.configDir, {
        sessionId: session.sessionId, totalCostUsd: action.totalCostUsd, startCostUsd: session.startCostUsd, isError: action.isError,
      });
      session.startCostUsd = null;
    }
    // Read before `applyTurnEnd` clears the error code. Only a fully observed answer proves account recovery.
    const hasModelOutput = checkIsModelAnswerTurnEnd(action);
    const isModelAnswer = session.isTurnErrorHistoryKnown && hasModelOutput && session.turnApiErrorCode === null;
    // A successful replay counts even if all the output preceded the saved offset. Only recovery needs full history.
    const isReplay = session.adoptCatchUpOffset !== null;
    const isCompletedAgentTurn = !session.isCompactionResultPending && !session.swallowNextAbortError
      && !action.isError && session.turnApiErrorCode === null && (isReplay || hasModelOutput || session.hasAgentOutputInTurn || !!action.resultText);
    // Read before `applyTurnEnd` consumes the interrupt's flag: an interrupted, failed or compaction turn owes no reminder.
    const isMidTurnAnswerReminderDue = checkIsMidTurnAnswerReminderDue(session.midTurnAnswerWatch, {
      isFailedOrInterrupted: action.isError || session.swallowNextAbortError || session.compactionInProgress,
    });
    session.midTurnAnswerWatch = createIdleMidTurnAnswerWatch();
    session.hasAgentOutputInTurn = false;
    this.applyTurnEnd(session, action);
    // The turn's text has been emitted (or dropped) by now: the next turn starts from an empty cursor, whenever its prompt was written.
    this.resetAnswerCursor(session);
    if (session.replacedByModel !== null) {
      this.emitModelRejected(session, session.replacedByModel);
      session.replacedByModel = null;
    }
    // Released before the bot hears of this end, applied after its handlers: its turn probe reads the re-spawn as coming from here.
    this.releasePendingConfigDirSwitch(session);
    // Ahead of `turnEnded`: the bot writes the reminder before the per-turn stop is decided there.
    if (isMidTurnAnswerReminderDue) this.emit('midTurnAnswerMissing', session.key);
    // After the handlers above: the bot's per-turn stop (L5) reads the session's state as settled here.
    this.emit('turnEnded', session.key, {
      isCompletedAgentTurn,
      ...(isCompletedAgentTurn && isReplay ? {
        replayedTurnEndAtMs: readClaudeLastModelCallAtMsSync(getClaudeTranscriptPath(session.workDir, session.sessionId)) ?? this.getStdoutModifiedAtMs(session),
      } : {}),
      ...(isModelAnswer ? { modelAnswer: this.buildModelAnswer(session) } : {}),
    } satisfies TurnEndedEvent);
    this.applyPendingConfigDirSwitch(session);
  }

  private buildModelAnswer(session: StreamSession): TurnModelAnswer {
    return { configDir: session.configDir, processLaunchedAtMs: session.launchedAtMs, launchedModel: session.model, reportedModel: session.reportedModel };
  }

  /** Claude Code does not run the model this process was started with; nothing to tell for one started without a model of its own. */
  private emitModelRejected(session: StreamSession, actualModel: string | null): boolean {
    if (session.model === null) return false;
    this.emit('claudeModelRejected', session.key, { configDir: session.configDir, model: session.model, actualModel } satisfies ClaudeModelRejection);
    return true;
  }

  private applyTurnEnd(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'turnEnd' }>): void {
    // Every terminal result consumes its error evidence, including compaction's early return below.
    const apiErrorCode = session.turnApiErrorCode;
    session.turnApiErrorCode = null;
    session.isTurnErrorHistoryKnown = true;
    // L-D11: every turn's accounting, the compaction turn included — the
    // cross-process prompt-cache check reads these lines, so they must be real
    // and repeatable, never reconstructed from a transcript afterwards.
    if (action.usage) {
      const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = action.usage;
      console.log(`${claudeJsonStreamUsageLogPrefix}${keyToString(session.key)}: input=${inputTokens} cacheRead=${cacheReadTokens} cacheWrite=${cacheWriteTokens} output=${outputTokens}`);
    }
    session.isBusy = false;
    // The pending-work hold counts from the agent's own last turn: a bot-issued compaction is not one. A task that
    // finished during the turn is NOT folded into it: its own turn starts right after this `result` (`init` +45 ms,
    // measured on 2.1.310), so its announcement stays until that turn shows — clearing it here would let the per-turn
    // stop kill the process in that gap.
    if (!session.isCompactionResultPending) session.lastTurnEndedAt = Date.now();
    session.isCompactionResultPending = false;
    // The queue is taken in by the turn that starts next, its wait starting over from this end — less what this turn took in in a shape
    // nothing matches (the marked entries). A FAILED turn (usage limit, API error) keeps its queue too: measured on 2.1.330 (an unknown
    // `--model`; an HTTP 400, and an HTTP 429 after its ten retries, from a loopback API — `utils/jsonStreamUnconsumedInput.ts`
    // `getInputsAfterTurnEnd` has the command), the CLI writes a new `init` 0.02–0.2 s after the error `result` and runs the queued
    // message as its own turn; in a turn that fails, the echo comes at its end, right before its `result`. Emptied, the list read that message as taken
    // in before its turn began: the per-turn stop killed the process ahead of it, and the bot decided its request's turn ended. The grace
    // (`unconsumedInputGraceMs`) still bounds each entry, so one the CLI never echoes holds nothing for good — a deferred account switch
    // included: it waits for that turn's end like any work (`checkIsConfigDirSwitchDue`), and fires at it.
    session.unconsumedInputs = getInputsAfterTurnEnd(session.unconsumedInputs, Date.now());
    session.isCliOwnTurn = false;
    session.outstandingToolUseIds.clear();
    this.endTurnThinking(session);
    this.endTurnSubagents(session);

    // A bot-issued `/compact` turn ends here. Emit NOTHING (the summary text /
    // "not enough" message are suppressed) and settle the awaiter: a still-pending
    // compaction with no failure signal is a clean success (fallback for a build
    // that skipped the boundary frame); an errored turn is a failure.
    if (session.compactionInProgress) {
      session.swallowNextAbortError = false;
      if (session.pendingCompaction) {
        const sawSuccess = session.pendingCompaction.sawSuccess;
        this.resolveCompaction(
          session,
          sawSuccess || !action.isError
            ? { ok: true, preTokens: null, postTokens: null }
            : { ok: false, error: action.errorText ?? 'compaction failed' },
        );
      } else {
        session.compactionInProgress = false;
      }
      return;
    }
    // One-shot: consume the interrupt's swallow flag for THIS terminal result
    // (read-and-clear so it can never leak onto a later, unrelated turn).
    const swallowAbortError = action.isInterrupted ?? session.swallowNextAbortError;
    session.swallowNextAbortError = false;
    if (action.isError && action.errorText) {
      // The turn is over, whatever it ended on: the text it streamed goes out FIRST and at once (a debounced flush would
      // let the notice overtake it), and the saved offset moves past the turn. A text left in the 350 ms batch held the
      // offset back — a restart in that window replayed the turn together with its error, already handled.
      this.flushAnswer(session, true);
      // Our own interrupt produced this error result — relay nothing (no bogus
      // "Claude error", no spurious retry). A REAL provider error still
      // classifies / surfaces normally, also right behind an interrupt.
      if (swallowAbortError) {
        console.log(`[ClaudeJson] swallowed interrupt-aborted turn error for ${keyToString(session.key)}: ${action.errorText}`);
        return;
      }
      if (apiErrorCode === modelNotFoundErrorCode && this.emitModelRejected(session, null)) return;
      const emitted = this.maybeEmitApiError(session, action.errorText, apiErrorCode);
      if (!emitted) this.emit('output', session.key, `Claude error: ${action.errorText}`, { isFinal: true, startsNewMessage: true });
      return;
    }

    // Reconciliation backstop: if the delta stream under-delivered vs the final
    // `result` text, append the gap so the answer is never short. Not for a turn
    // adopted in flight: what its old process emitted is not in the cursor, so the
    // whole final message would read as the gap and go out a second time.
    if (action.resultText && !session.isAnswerCursorUnknown && action.resultText.length > session.currentResponseText.length
        && action.resultText.startsWith(session.currentResponseText)) {
      session.currentResponseText = action.resultText;
    }
    this.flushAnswer(session, true);

    // Advance the seen watermark to the transcript's current byte size so a bot
    // restart can count assistant messages produced while it was down. Also runs
    // per settled parent message (see `onStdout`); this turn-end call is the
    // safety-net catch-up for the final assistant line.
    this.advanceWatermarkFromTranscript(session);
  }

  /**
   * @description Advance the persisted seen-watermark to the transcript's current
   * byte size when it grew past the last write (S7). A cheap `fs.statSync().size`
   * (NOT a whole-file read — this runs per settled parent assistant message, not
   * only at turn end) plus a monotonic guard, mirroring the tmux backend's
   * {@link import('./claudeCliAdapter').ClaudeCliAdapter} advance so both Claude
   * paths track "relayed up to here". Best-effort — a transcript not yet on disk
   * leaves the watermark where it was; the next relayed message re-tries.
   */
  private advanceWatermarkFromTranscript(session: StreamSession): void {
    try {
      const filePath = getClaudeTranscriptPath(session.workDir, session.sessionId);
      const eof = fs.statSync(filePath).size;
      if (eof <= session.lastWatermarkOffset) return; // monotonic: only real growth writes
      session.lastWatermarkOffset = eof;
      this.advanceSeenWatermark(session.key, { sessionId: session.sessionId, claudeTranscriptOffset: eof });
    } catch {
      // Transcript not yet on disk (UUID just born) / stat failed — retry next relay.
    }
  }

  // — api error —

  /**
   * Subscription usage-window signal; not surfaced to the topic (parity) — handed to the bot's usage cache for the
   * profile this process runs on, and a rejection's reset kept for the usage-limit error that follows it.
   */
  private handleRateLimit(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'rateLimit' }>): void {
    if (action.status === 'rejected') session.rejectedResetAtMs = action.resetsAtMs;
    else if (action.status === 'allowed' || action.status === 'allowed_warning') session.rejectedResetAtMs = null;
    this.claudeRateLimitSink?.(session.configDir, {
      status: action.status, rateLimitType: action.rateLimitType, resetsAtMs: action.resetsAtMs, windows: action.windows,
    });
  }

  /**
   * When a replayed error was written: the transcript's own timestamp of its API-error entry, else the stdout log's mtime
   * (the boot recovery's rule), else `null`.
   */
  private getReplayedErrorWrittenAtMs(session: StreamSession, text: string): number | null {
    const fromTranscript = readTranscriptErrorWrittenAtMs(getClaudeTranscriptPath(session.workDir, session.sessionId), text);
    return fromTranscript ?? this.getStdoutModifiedAtMs(session);
  }

  private getStdoutModifiedAtMs(session: StreamSession): number | null {
    try {
      return fs.statSync(session.paths.stdoutFile).mtimeMs;
    } catch {
      return null;
    }
  }

  /**
   * Classify + emit an `apiError` once per episode; returns whether it fired. A usage limit takes the reset of the window
   * that rejected the request when one is still ahead — exact, where the text's is a parse of whatever this release
   * prints. (The same rejection marks the profile limited, which is what confirms an `isUnconfirmed` wording.) An account
   * refusal is `auth` by the CLI's own code (`apiErrorCode`: signed out, or the organization turned its use off) whatever the
   * text says, by the text otherwise, and says why (`authReason`) — the bot moves the conversation to another account on it.
   */
  private maybeEmitApiError(session: StreamSession, text: string, apiErrorCode: string | null = null): boolean {
    if (session.apiErrorFired) return false;
    const now = Date.now();
    const isReplayed = session.adoptCatchUpOffset !== null;
    const codeAuthReason = getClaudeAuthErrorCodeReason(apiErrorCode);
    // An error read from the downtime tail ended a turn when it was WRITTEN: a reset named by its clock ("resets 10:20am") is
    // the next occurrence after that moment, not after the replay's — read against the replay it became tomorrow's.
    const classified: AgentApiErrorClass | null = codeAuthReason !== null
      ? { kind: 'auth', authReason: codeAuthReason }
      : classifyAgentApiError(text, isReplayed ? this.getReplayedErrorWrittenAtMs(session, text) ?? now : now);
    if (!classified) return false;
    if (classified.kind === 'auth') {
      if (classified.authReason === undefined) classified.authReason = getAuthErrorReason(text);
      classified.authDetail = text;
    }
    const rejectedResetAtMs = session.rejectedResetAtMs;
    const apiError: AgentApiErrorClass = {
      ...(classified.kind === 'usageLimit' && rejectedResetAtMs !== null && rejectedResetAtMs > now
        ? { ...classified, resetAt: rejectedResetAtMs }
        : classified),
      // The downtime tail of an adopt is still being replayed: this error ended a turn before the bot started.
      ...(isReplayed ? { isReplayed: true } : {}),
    };
    session.apiErrorFired = true;
    this.emit('apiError', session.key, apiError);
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Questions & permissions — control channel (S4)
  // ─────────────────────────────────────────────────────────────────────────

  private handleControlRequest(session: StreamSession, action: Extract<ClaudeStreamAction, { kind: 'controlRequest' }>): void {
    if (action.subtype === 'can_use_tool') {
      if (action.toolName === 'AskUserQuestion' && action.input && action.toolUseId) {
        session.questionToolUseIds.add(action.toolUseId);
        this.surfaceQuestion(session, action.requestId, action.toolUseId, action.input);
        return;
      }
      // Any other tool → auto-allow (operator trusts their own agent; parity with
      // the tmux backend's bypassPermissions). Under bypass this fires only for the
      // residual circuit-breakers claude never bypasses (`rm -rf /`, `rm -rf ~`).
      // `buildCanUseToolAllow` guarantees the schema-required `updatedInput`.
      this.writeControlResponse(session, action.requestId, buildCanUseToolAllow(action.input, action.toolUseId));
      return;
    }
    if (action.subtype === 'request_user_dialog') {
      // No dialog UI in Telegram → cancel so the CLI falls back gracefully.
      this.writeControlResponse(session, action.requestId, { behavior: 'cancelled' });
      return;
    }
    // Unknown control request → generic success so the CLI is never left hanging.
    this.writeControlResponse(session, action.requestId, {});
  }

  private surfaceQuestion(session: StreamSession, requestId: string, toolUseId: string, rawInput: Record<string, unknown>): void {
    const questions = this.parseQuestions(rawInput);
    if (questions.length === 0) {
      // Nothing to ask — allow with the raw input so the turn continues.
      this.writeControlResponse(session, requestId, buildCanUseToolAllow(rawInput, toolUseId));
      return;
    }
    // A replayed line of a question that waits already.
    if (session.waitingQuestions.some((waiting) => waiting.requestId === requestId)) return;
    session.waitingQuestions.push({ requestId, toolUseId, rawInput, questions });
    session.isBusy = true;
    this.saveWaitingQuestions(session);
    // The agent waits now: a frame of the thought before the question, still in its batch window, would land under the question.
    this.finishReasoning(session);
    const payload: OpenCodePendingQuestion = { requestId, questions };
    this.emit('question', session.key, payload);
  }

  /**
   * @description Persist the waiting questions to the host dir. The external
   * claude process stays BLOCKED on its `can_use_tool` across a bot restart,
   * but the control_request line lies BEFORE the persisted tail offset (it was
   * consumed pre-restart), so tail replay alone would never resurface it — the
   * sidecar is what lets an adopting bot still answer over the FIFO. A question
   * leaves it once its reply is WRITTEN: one that went with the bot before that
   * would leave the CLI waiting for good. One question is saved bare, as every
   * earlier version of the bot reads it. Dies with the dir on stop.
   */
  private saveWaitingQuestions(session: StreamSession): void {
    const saved = session.waitingQuestions.map(({ requestId, toolUseId, rawInput, questions }) => ({ requestId, toolUseId, rawInput, questions }));
    try {
      if (saved.length > 0) dataDirFs.writeFileSync(session.paths.questionFile, JSON.stringify(saved.length === 1 ? saved[0] : saved));
      else dataDirFs.unlinkSync(session.paths.questionFile);
    } catch (e) {
      // The stop took the folder with it.
      if (saved.length > 0) console.warn(`[ClaudeJson] cannot persist the waiting question for ${keyToString(session.key)}:`, e instanceof Error ? e.message : e);
    }
  }

  /** Map the AskUserQuestion `input.questions` to the shared question shape
   *  (dropping option `preview`, which breaks in the Telegram relay). */
  private parseQuestions(rawInput: Record<string, unknown>): OpenCodeQuestion[] {
    const rawQuestions = Array.isArray(rawInput.questions) ? rawInput.questions : [];
    const result: OpenCodeQuestion[] = [];
    for (const raw of rawQuestions) {
      if (typeof raw !== 'object' || raw === null) continue;
      const q = raw as Record<string, unknown>;
      if (typeof q.question !== 'string') continue;
      const rawOptions = Array.isArray(q.options) ? q.options : [];
      const options = rawOptions
        .map((o): OpenCodeQuestion['options'][number] | null => {
          if (typeof o !== 'object' || o === null) return null;
          const oo = o as Record<string, unknown>;
          if (typeof oo.label !== 'string') return null;
          return typeof oo.description === 'string' ? { label: oo.label, description: oo.description } : { label: oo.label };
        })
        .filter((o): o is OpenCodeQuestion['options'][number] => o !== null);
      if (options.length === 0) continue;
      const question: OpenCodeQuestion = { question: q.question, options };
      if (typeof q.header === 'string') question.header = q.header;
      if (q.multiSelect === true) question.multiple = true;
      result.push(question);
    }
    return result;
  }

  /** The questions the CLI waits on end with the turn or the process: denied in words that say nobody answered or declined ({@link questionInterruptedText}). */
  rejectQuestion(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    for (const pending of getUnansweredQuestions(session)) {
      this.replyToQuestion(session, pending, buildCanUseToolDeny(questionInterruptedText, pending.toolUseId));
    }
  }

  /**
   * @description Set the question `requestId` aside: DENY its `can_use_tool` with `text` as the message. The CLI hands the model
   * a denied tool call's message as the tool's result and the turn goes on — no interrupt, unlike {@link rejectQuestion}'s
   * abandonment (the Agent SDK: «When denying, provide a message explaining why. Claude sees this message and may adjust its
   * approach»). The answers already given travel in `text` itself, so `givenAnswers` is not read here. Does nothing, and says
   * so (`false`), unless `requestId` is a question the CLI waits on now. `onSettled`: whether the frame was written.
   */
  setQuestionAside(key: SessionKey, requestId: string, text: string, _givenAnswers: (string[] | null)[], onSettled?: (isSent: boolean) => void): boolean {
    const session = this.sessions.get(keyToString(key));
    const pending = session?.isActive ? getUnansweredQuestions(session).find((question) => question.requestId === requestId) : undefined;
    if (!session || !pending) return false;
    // The turn resumes now, as after an answer: restart the idle-watchdog clock the wait for the person had run down.
    session.lastStdoutActivityAt = Date.now();
    this.replyToQuestion(session, pending, buildCanUseToolDeny(text, pending.toolUseId), onSettled);
    return true;
  }

  /** A question whose reply could not be written waits still: it is raised again, so the bot tells the agent once more. */
  async surfaceOpenQuestion(key: SessionKey, exceptRequestId?: string): Promise<SurfaceOpenQuestionOutcome> {
    const session = this.sessions.get(keyToString(key));
    const question = session?.isActive ? getUnansweredQuestions(session).find(({ requestId }) => requestId !== exceptRequestId) : undefined;
    if (!question) return 'none';
    this.emit('question', key, { requestId: question.requestId, questions: question.questions });
    return 'emitted';
  }

  /**
   * Answer or deny a waiting question's `can_use_tool` request, once: from here on it is nobody's to answer, and it is
   * forgotten when the frame is written. A write that failed leaves it waiting.
   */
  private replyToQuestion(session: StreamSession, question: PendingStreamQuestion, response: Record<string, unknown>, onSettled?: (isSent: boolean) => void): void {
    question.isReplyBeingWritten = true;
    this.writeControlResponse(session, question.requestId, response).then(
      () => {
        session.waitingQuestions = session.waitingQuestions.filter((waiting) => waiting !== question);
        this.saveWaitingQuestions(session);
        onSettled?.(true);
      },
      () => {
        question.isReplyBeingWritten = false;
        onSettled?.(false);
      },
    );
  }

  private writeControlResponse(session: StreamSession, requestId: string, response: Record<string, unknown>): Promise<void> {
    return this.writeStdin(session, { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Session history / resume (S5) — reuse the shared Claude transcript readers
  // ─────────────────────────────────────────────────────────────────────────

  async getSessions(_key: SessionKey, workDir: string): Promise<AgentSession[]> {
    return listClaudeSessionsForWorkDir(getClaudeProjectsRoot(), workDir);
  }

  async getRecentTurns(_key: SessionKey, workDir: string, sessionId: string, limit: number): Promise<RecentTurn[]> {
    const filePath = getClaudeTranscriptPath(workDir, sessionId);
    return readRecentClaudeTurns(filePath, limit);
  }

  async getSessionCompactionSummary(_key: SessionKey, workDir: string, sessionId: string): Promise<string | null> {
    return readLatestCompactSummaryFromTranscript(getClaudeTranscriptPath(workDir, sessionId));
  }

  async getReattachRecap(key: SessionKey, workDir: string, sessionId: string, watermark: SeenWatermark | null): Promise<ReattachRecap> {
    const filePath = getClaudeTranscriptPath(workDir, sessionId);
    const offset = watermark?.claudeTranscriptOffset;
    const isWatermarkKnown = typeof offset === 'number' && watermark?.sessionId === sessionId;
    const { missedCount, turns, headOffset } = readClaudeReattachTranscript(filePath, isWatermarkKnown ? offset : null, resumeContextTurnLimit);
    const headWatermark: SeenWatermark | undefined =
      headOffset === undefined ? undefined : { sessionId, claudeTranscriptOffset: headOffset };
    return { missedCount, turns, isWatermarkKnown, isActive: this.checkIsBusy(key), headWatermark };
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Model / effort (S6) — spawn flags; a live change re-spawns with --resume
  // ─────────────────────────────────────────────────────────────────────────

  /** With no live process there is nothing to change here: the next start reads the kept model (`claudeModelReader`). */
  async setModel(key: SessionKey, modelId: string): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session || !this.checkIsLiveForRespawn(session)) return null;
    await this.respawnWithChange(session, { model: modelId, effort: session.effort });
    return null;
  }

  /**
   * A restart ends the process with whatever it has not read, so it waits for the running turn and for every message on its way
   * ({@link getUnconsumedInputsOnTheirWay}: right after a refused turn the CLI runs what was queued behind it); each then stands in the
   * conversation once, in the order it was sent. Only the process that is there now is waited for, not the one this restart brings.
   */
  async applyKeptModel(key: SessionKey, { isWorkAwaited, waitForPicks }: KeptModelApplyOptions): Promise<boolean> {
    let isWaiting = isWorkAwaited;
    let session = await this.findSessionOffKeptModel(key, waitForPicks);
    while (session !== null) {
      const isWorking = isWaiting ? session.isBusy || this.getUnconsumedInputsOnTheirWay(session).length > 0 : this.checkIsWorking(key);
      if (isWorking && !isWaiting) return false;
      if (isWorking) {
        await new Promise((resolve) => setTimeout(resolve, readingInputPollMs));
      } else {
        await this.respawnWithChange(session, { model: this.getLaunchOptions(key).model, effort: session.effort, configDir: this.resolveConfigDir(key) });
        isWaiting = false;
      }
      session = await this.findSessionOffKeptModel(key, waitForPicks);
    }
    return true;
  }

  /** The live process that runs another model than the one kept for the conversation, or on another account, once no re-spawn and no pick is under way. */
  private async findSessionOffKeptModel(key: SessionKey, waitForPicks: () => Promise<void>): Promise<StreamSession | null> {
    await waitForPicks();
    await this.waitForRespawn(key);
    const session = this.sessions.get(keyToString(key));
    if (!session || !this.checkIsLiveForRespawn(session)) return null;
    const isOnKept = session.model === this.getLaunchOptions(key).model && checkIsSameClaudeConfigDir(this.resolveConfigDir(key), session.configDir);
    return isOnKept ? null : session;
  }

  /**
   * @description The model the session is RUNNING. Claude's own `system/init`
   * report wins over the pinned `--model` pick: it is the resolved id (an alias
   * like `opus` resolves to its snapshot) and it is the only value present when
   * no pick was ever made. The pick is the fallback for the window between a
   * `/model` re-spawn and its first `init`, so the label never blanks out
   * mid-switch.
   */
  getCurrentModel(key: SessionKey): string | null {
    const session = this.sessions.get(keyToString(key));
    return session?.reportedModel ?? session?.model ?? null;
  }

  getLaunchedModel(key: SessionKey): string | null {
    return this.sessions.get(keyToString(key))?.model ?? null;
  }

  async getAvailableModels(): Promise<string[]> {
    // The CLI `--model` accepts these aliases (resolved to the latest snapshot).
    return [...claudeModelAliases];
  }

  async setEffort(key: SessionKey, level: string): Promise<EffortSetOutcome> {
    if (!checkIsClaudeEffortLevel(level)) {
      return { status: 'refused', reason: t('effort.invalid_level', { level, valid: getClaudeAvailableLevels().join(', ') }) };
    }
    const levelBefore = this.getEffort(key);
    saveEffortPref(key, level);
    const session = this.sessions.get(keyToString(key));
    if (!session || !this.checkIsLiveForRespawn(session)) return { status: 'stored', notice: t('effort.start_agent_first') };
    await this.respawnWithEffortPick(session, level, { picked: level, before: levelBefore });
    return { status: 'applied' };
  }

  /**
   * @description Re-spawn for an effort pick that is already on disk. A process that does not come up again ends the pick: the level from
   * before is put back, so the next start runs what the topic was told it keeps — unless a newer pick has replaced this one meanwhile.
   */
  private async respawnWithEffortPick(session: StreamSession, effort: string | null, pick: { picked: string | null; before: string | null }): Promise<void> {
    const { key } = session;
    try {
      await this.respawnWithChange(session, { model: session.model, effort });
    } catch (e) {
      if (this.getEffort(key) === pick.picked) {
        if (pick.before === null) clearEffortPref(key);
        else saveEffortPref(key, pick.before);
      }
      throw e;
    }
  }

  getEffort(key: SessionKey): string | null {
    return loadEffortPrefs()[keyToString(key)] ?? null;
  }

  /** The pref IS the thread's own pick here: a default is never stored as one. */
  getOwnEffort(key: SessionKey): string | null {
    return this.getEffort(key);
  }

  /** The live process runs the level it was spawned with (`--effort`); the next start resolves the launch chain afresh. */
  getEffortState(key: SessionKey): EffortState {
    const session = this.sessions.get(keyToString(key));
    return { running: session?.isActive ? session.effort : null, nextStart: this.getLaunchOptions(key).effort };
  }

  /**
   * @description Forget the thread's own pick. A live process that runs a different level than the conversation now
   * resolves to (the platform's default, the instance default) is re-spawned with it, like a pick; one that
   * already runs it is left alone, and a stopped conversation reads the default at its next start. A re-spawn under
   * way brings its process up with the level the old one ran, so it is waited for, and that process is looked at.
   */
  async clearEffort(key: SessionKey): Promise<void> {
    await this.waitForRespawn(key);
    const levelBefore = this.getEffort(key);
    clearEffortPref(key);
    const session = this.sessions.get(keyToString(key));
    if (!session || !this.checkIsLiveForRespawn(session)) return;
    const { effort } = this.getLaunchOptions(key);
    if (session.effort !== effort) await this.respawnWithEffortPick(session, effort, { picked: null, before: levelBefore });
  }

  async getAvailableEffortLevels(_key: SessionKey): Promise<string[]> {
    return getClaudeAvailableLevels();
  }

  /**
   * @description Apply a model/effort change by re-spawning the child with
   * `--resume <sessionId>` (the on-disk session persists, so only an in-flight
   * streaming reply is lost — same trade-off as OpenCode's server restart). The
   * intermediate exit is suppressed (`isRespawning`) so the bot sees no
   * closed/stopped churn: what the topic shows of the old process is taken back in
   * {@link replaceSessionProcess}.
   */
  private respawnWithChange(session: StreamSession, change: SessionRespawnChange): Promise<void> {
    const respawn = this.runRespawnWithChange(session, change);
    session.replacement = respawn;
    noteRespawnInFlight(keyToString(session.key), respawn);
    return respawn;
  }

  /** {@link respawnWithChange}'s work, recorded as under way for {@link waitForRespawn} while it runs. */
  private async runRespawnWithChange(session: StreamSession, change: SessionRespawnChange): Promise<void> {
    session.isRespawning = true;
    try {
      await this.replaceSessionProcess(session, change);
    } catch (e) {
      // The re-spawn is over: the old session stays as a stopped one (the next prompt's ensure starts the conversation again), not
      // as a re-spawn still under way, which holds every watch of the conversation (`checkIsRespawnPending`).
      session.isRespawning = false;
      throw e;
    }
  }

  /** {@link respawnWithChange}'s steps: the old process ended, the new one spawned with `--resume` and `change`. */
  private async replaceSessionProcess(
    session: StreamSession,
    change: SessionRespawnChange,
  ): Promise<void> {
    const { key, workDir, sessionId } = session;
    // The re-spawned process starts with none of the old one's background tasks or jobs, and the turn it cuts off is
    // re-prompted by nothing else. What an earlier re-spawn ended and nobody took yet stays: this process may never have worked.
    const pendingWork = this.describePendingWork(session, { isTurnCutOff: true });
    const untakenWork = this.lostWorkByKey.get(keyToString(key));
    this.storeLostWork(key, untakenWork ? mergeLostWork(untakenWork, pendingWork) : pendingWork);
    this.rejectQuestion(key);
    await session.stdinWriteChain.catch(() => { /* already logged */ });
    this.clearTimers(session);
    session.isActive = false;
    // Nothing answers this process's handshake any more: its start goes on with the replacement ({@link finishStart}).
    session.pendingInitResolve?.();
    // The bot hears nothing of this exit, so the lines of the thought, the tool and the sub-agents that die here are closed here; after
    // the last poll, or a frame still read from the old process would open them again.
    this.endTurnThinking(session);
    this.dropSubagents(session, () => true);
    this.closeFifo(session);
    await this.terminateSessionProcess(session);
    // Read again: the old process took up to seconds to end, and a person may have picked another account meanwhile.
    const configDir = change.configDir === undefined ? session.configDir : this.resolveConfigDir(key);
    // spawnSession lays the host dir out fresh and replaces the map entry.
    try {
      await this.spawnSession(key, workDir, sessionId, { effort: change.effort, model: change.model, conversation: 'resumeOrRestart', configDir });
    } catch (error) {
      // The CLI can recreate a removed profile on startup, but not its link to the shared transcripts.
      if (!(error instanceof ClaudeStartError) || configDir === null || fs.existsSync(path.join(configDir, 'projects'))) throw error;
      const conversationKey = keyToString(key);
      const occupying = this.sessions.get(conversationKey);
      if (occupying && occupying !== session) throw error;
      const currentDir = this.resolveConfigDir(key);
      if (checkIsSameClaudeConfigDir(currentDir, configDir)) throw error;
      // A failed handshake drops the map entry. Keep picks and watches waiting on this same re-spawn.
      this.sessions.set(conversationKey, session);
      // An account change uses the kept model. A /model pick is not saved until this start succeeds.
      const model = change.configDir === undefined ? change.model : this.getLaunchOptions(key).model;
      await this.spawnSession(key, workDir, sessionId, {
        effort: change.effort, model, conversation: 'resumeOrRestart', configDir: currentDir,
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Account profile (`/account`) — the spawn's CLAUDE_CONFIG_DIR; a live change re-spawns
  // ─────────────────────────────────────────────────────────────────────────

  /** The `CLAUDE_CONFIG_DIR` the live process runs with (`null` = default profile); `undefined` without a live process. */
  getSessionClaudeConfigDir(key: SessionKey): string | null | undefined {
    const session = this.sessions.get(keyToString(key));
    return session?.isActive ? session.configDir : undefined;
  }

  /**
   * @description Bring the live process onto the account profile its conversation resolves to NOW: nothing
   * when it already runs there; a re-spawn with `--resume` (the `/model` path — same conversation and effort, the
   * model kept for the conversation) when it is idle; deferred to the end of its turn when it works, since a re-spawn kills the turn
   * and any background task. A sleeping conversation needs nothing: its next resume reads the reader.
   *
   * `isAfterLimit`: the switch answers a usage limit (the offer button, auto-switch, a pick during the limit
   * wait). The turn is dead and the model cannot act on the limited account, so the re-spawn happens NOW even
   * when the session looks working (busy flag, unconsumed input). Live background tasks (background Bash,
   * sub-agents) are stopped by it too — a deliberate choice: the user chose to move, and a process on a limited
   * account cannot make progress; the caller says so when `getBackgroundWorkSignals` listed any.
   *
   * Another account may be picked while a re-spawn is under way, by this call or an earlier one: every call waits it out and looks at the
   * process that came up, so it runs on the account the conversation resolves to. Two calls end otherwise: `deferred` — the process works,
   * and moves when its turn ends —, and one whose re-spawn failed, which leaves no process: the next start reads the account.
   */
  async applyClaudeConfigDir(key: SessionKey, options: { isAfterLimit?: boolean } = {}): Promise<ClaudeConfigDirApplyResult> {
    const conversationKey = keyToString(key);
    let isRespawned = false;
    let result: ClaudeConfigDirApplyResult | null = null;
    // Until a look at the process that is there now finds nothing left to change.
    while (result === null || result === 'respawned') {
      const session = this.sessions.get(conversationKey);
      if (session?.isRespawning && session.replacement !== null) {
        // Its failure is told by the call that began it; here it leaves no live process.
        isRespawned = await session.replacement.then(() => true, () => false);
        if (this.sessions.get(conversationKey) !== session) continue;
      }
      result = await this.applyClaudeConfigDirToProcess(session, options);
      if (result !== 'respawned') continue;
      isRespawned = true;
      if (this.sessions.get(conversationKey) === session) return result;
    }
    return result === 'unchanged' && isRespawned ? 'respawned' : result;
  }

  /** {@link applyClaudeConfigDir} for the process there is now, looked at once. */
  private async applyClaudeConfigDirToProcess(session: StreamSession | undefined, options: { isAfterLimit?: boolean }): Promise<ClaudeConfigDirApplyResult> {
    // A process being stopped is as good as gone: its next resume reads the account the conversation resolves to then.
    if (!session || !this.checkIsLiveForRespawn(session)) return 'inactive';
    const { key } = session;
    const wanted = this.resolveConfigDir(key);
    if (checkIsSameClaudeConfigDir(wanted, session.configDir)) {
      session.isConfigDirSwitchPending = false;
      return 'unchanged';
    }
    // A message queued behind the turn defers it like any work — one behind a turn that ended in an error result too: the CLI runs it as
    // its next turn within a fraction of a second (measured, `applyTurnEnd`), and a re-spawn now would kill it unread.
    if (!options.isAfterLimit && this.checkIsWorking(key)) {
      session.isConfigDirSwitchPending = true;
      // Recorded now: a reload before the turn ends must not drop the user's pick.
      this.jsonStreamTailWriter?.(key, buildTailRecord(session, session.lastPersistedTailOffset));
      return 'deferred';
    }
    session.isConfigDirSwitchPending = false;
    console.log(`[ClaudeJson] ${keyToString(key)}: re-spawning under configDir=${wanted ?? 'default'} (was ${session.configDir ?? 'default'})`);
    // Not the model it ran: General's may have been refused on the account it leaves (`StateStore.getClaudeModel`).
    await this.respawnWithChange(session, { model: this.getLaunchOptions(key).model, effort: session.effort, configDir: wanted });
    return 'respawned';
  }

  /**
   * A deferred account switch that the process's idle releases now: pending, on a live process that no longer works — a message queued
   * behind the turn, one behind a turn that ended in an error result included, holds it until its own turn's end (the grace bounds it).
   */
  private checkIsConfigDirSwitchDue(session: StreamSession): boolean {
    // On the per-turn lifecycle the bot stops this very process at the same turn end (L5): a re-spawn there would race that stop, and
    // the resume after it spawns on the account the conversation resolves to then anyway (review 22 #1 a). A CLI too old for the
    // auto-stop is never stopped by the bot, so its switch still re-spawns.
    if (this.lifecycle === 'perTurn' && this.checkIsAutoStopSupported(session.key)) return false;
    return session.isConfigDirSwitchPending && session.isActive && !this.checkIsWorking(session.key);
  }

  /**
   * @description Whether a change may re-spawn `session`'s process now: it is live and not being stopped. A re-spawn that met a stop
   * would terminate the same process twice and bring one back the stop's caller believes gone (review 22 #1 a): a process being
   * stopped takes the change at its next start instead (an effort or account pick is read then; a model pick is refused).
   */
  private checkIsLiveForRespawn(session: StreamSession): boolean {
    return session.isActive && !session.isStopping;
  }

  /**
   * @description Which process of this conversation is live (`AgentAdapter.getProcessGeneration`): a new number for each spawn, re-spawn
   * and adopt; `undefined` with none live (stopped, or down for a re-spawn).
   */
  getProcessGeneration(key: SessionKey): number | undefined {
    const session = this.sessions.get(keyToString(key));
    return session?.isActive ? session.processGeneration : undefined;
  }

  /** A number no other process of any instance of this adapter got ({@link nextProcessGeneration}). */
  private createProcessGeneration(): number {
    const generation = nextProcessGeneration;
    nextProcessGeneration += 1;
    return generation;
  }

  /**
   * @description Whether this conversation's process is being re-spawned, or is about to be (`AgentAdapter.checkIsRespawnPending`):
   * a re-spawn under way (`isRespawning`, also while the process is down for it), or a deferred account switch a turn's end released
   * (`isConfigDirSwitchReleased`: set before that `turnEnded`, one timer tick ahead of the re-spawn, {@link applyPendingConfigDirSwitch}).
   */
  checkIsRespawnPending(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (!session) return false;
    return session.isRespawning || session.isConfigDirSwitchReleased;
  }

  /**
   * @description Resolves once no re-spawn of this conversation's process is under way or about to start
   * (`AgentAdapter.waitForRespawn`): at once with none; else when the last one is over, whatever its end — re-spawned, a no-op, deferred
   * again, failed. The bot's ensure and command transitions wait here, so none resumes a second process beside a re-spawn whose process
   * is down for it (review 21 nit 6).
   */
  async waitForRespawn(key: SessionKey): Promise<void> {
    const conversationKey = keyToString(key);
    for (let inFlight = respawnsInFlightByKey.get(conversationKey); inFlight !== undefined; inFlight = respawnsInFlightByKey.get(conversationKey)) {
      await Promise.all(inFlight);
    }
  }

  /**
   * @description Whether a finished background task's own turn is on its way: its `task_notification` came, the turn has not opened
   * yet, within the grace (`AgentAdapter.checkIsTurnOnItsWay`). The CLI starts it ~0.1 s after the `result` of the turn it ended in.
   */
  checkIsTurnOnItsWay(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (session?.isActive !== true || session.isBusy) return false;
    return checkIsNotificationTurnPending({ now: Date.now(), notificationTurnPendingSince: session.notificationTurnPendingSince });
  }

  /**
   * @description Whether the turn that runs, or is on its way, is one the CLI started by itself (`AgentAdapter.checkIsCliOwnTurn`): a
   * finished task's, a session job's, one with nothing of ours behind it — `isCliOwnTurn` while busy, a task's turn on its way between.
   */
  checkIsCliOwnTurn(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (session?.isActive !== true) return false;
    return session.isBusy ? session.isCliOwnTurn : this.checkIsTurnOnItsWay(key);
  }

  /** At a turn's end: a deferred switch that is due now is released (`isConfigDirSwitchReleased`), before the bot hears of the end. */
  private releasePendingConfigDirSwitch(session: StreamSession): void {
    session.isConfigDirSwitchReleased = this.checkIsConfigDirSwitchDue(session);
  }

  /** A deferred profile switch runs once the turn that held it off has ended (and nothing else works). */
  private applyPendingConfigDirSwitch(session: StreamSession): void {
    if (!session.isConfigDirSwitchReleased) return;
    // A write in the turn end's handlers (the todo reminder) made the process work again: the next turn end looks again.
    if (!this.checkIsConfigDirSwitchDue(session)) {
      session.isConfigDirSwitchReleased = false;
      return;
    }
    // Detached from the tail poll that delivered the `result`: the re-spawn tears this very session down. Recorded as under way from
    // now, the turn end's own tick, so an ensure that comes before the re-spawn starts already waits for it (`waitForRespawn`).
    const applied = new Promise<void>((resolve) => {
      setTimeout(() => {
        void this.applyClaudeConfigDir(session.key)
          .catch((e) => {
            console.warn(`[ClaudeJson] ${keyToString(session.key)}: the deferred profile switch failed:`, e instanceof Error ? e.message : e);
            // The pick was answered long ago with «applies when its turn ends»: only this tells the person that it did not.
            this.emit('error', session.key, e instanceof Error ? e : new Error(String(e)));
          })
          // Over: re-spawned (this session is replaced, `isRespawning` covered the way), a no-op, or deferred again.
          .finally(() => {
            session.isConfigDirSwitchReleased = false;
            resolve();
          });
      }, 0).unref?.();
    });
    noteRespawnInFlight(keyToString(session.key), applied);
  }

  private clearTimers(session: StreamSession): void {
    if (session.pollTimer) { clearTimeout(session.pollTimer); session.pollTimer = null; }
    if (session.outputTimer) { clearTimeout(session.outputTimer); session.outputTimer = null; }
    if (session.reasoningTimer) { clearTimeout(session.reasoningTimer); session.reasoningTimer = null; }
    if (session.childOutputTimer) { clearTimeout(session.childOutputTimer); session.childOutputTimer = null; }
    // An in-flight compaction dies with the session: the process that was going
    // to confirm it is gone, so settle the caller now instead of leaving it
    // parked until the silence watchdog notices a session that no longer exists.
    this.resolveCompaction(session, { ok: false, error: 'the session ended before the compaction confirmed' });
    // Same reasoning for bot-issued control requests: the process they were
    // talking to is going away (stop / exit / model-effort respawn), so their
    // replies can never arrive. Settle each as an unknown (`null`) and drop the
    // map, rather than leaving a caller parked on the round-trip timeout and a
    // timer armed against a dead session.
    const pendingControls = [...session.pendingControlRequests.values()];
    session.pendingControlRequests.clear();
    for (const pending of pendingControls) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
  }
}

/** The tail record persisted for a session at `offsetBytes` — the offset and the working
 *  state in force there (task list, turn in flight, outstanding tools) travel together
 *  (see `JsonStreamTailOffset`). */
function buildTailRecord(session: StreamSession, offsetBytes: number): JsonStreamTailOffset {
  const backgroundTasks = [...session.backgroundTasks].map(([taskId, description]) => ({ taskId, description }));
  const isWorkPending = session.backgroundTasks.size > 0 || session.scheduledJobs.size > 0;
  return {
    sessionId: session.sessionId,
    offsetBytes,
    backgroundTaskIds: backgroundTasks.map((task) => task.taskId),
    isTurnInFlight: session.isBusy,
    outstandingToolUseIds: [...session.outstandingToolUseIds],
    // Only once known: the record never claims a version the process did not report.
    ...(session.claudeCodeVersion !== null ? { claudeCodeVersion: session.claudeCodeVersion } : {}),
    ...(session.reportedModel !== null ? { reportedModel: session.reportedModel } : {}),
    // The pending work only while there is some: an idle record stays as it was.
    ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
    ...(isWorkPending ? { lastTurnEndedAtMs: session.lastTurnEndedAt } : {}),
    ...(session.scheduledJobs.size > 0 ? { scheduledJobs: [...session.scheduledJobs.values()] } : {}),
    ...(session.notificationTurnPendingSince !== null ? { notificationTurnPendingSinceMs: session.notificationTurnPendingSince } : {}),
    ...(session.isConfigDirSwitchPending ? { isConfigDirSwitchPending: true } : {}),
    // Only while a turn is in flight (an idle record stays as it was): written both ways, since an absent flag reads as "emitted".
    ...(session.isBusy ? { isAnswerEmittedInTurn: session.isAnswerEmittedInTurn } : {}),
    ...getOpenCodeBlockField(getAnswerCodeBlock(session)),
  };
}

/**
 * @description Whether every consumed event has LEFT the adapter — nothing is
 * waiting in the answer / sub-agent 350ms batchers. Gates the tail-offset
 * persist: batched-but-unemitted text must keep the persisted offset BEHIND
 * it, so a restart replays (never skips) it. Live thinking text is
 * deliberately ignored — it renders as a transient frame, so a lost batch of
 * it at a reload seam costs nothing permanent.
 */
function checkIsEmitCaughtUp(session: StreamSession): boolean {
  return !getUnemittedAnswerText(session) && !getUnemittedSubagentText(session);
}

/** The answer's text still in its batch, less white space alone: that waits for the words after it, and nothing waits for it. */
function getUnemittedAnswerText(session: StreamSession): string {
  const text = session.currentResponseText.slice(session.emittedLength);
  return text.trim() ? text : '';
}

/** Where the answer goes on behind the place read up to: white space that waits for its words lies before that place. */
function getAnswerCodeBlock(session: StreamSession): CodeBlockState {
  const [waitingWhiteSpace] = /^\s*/.exec(session.currentResponseText.slice(session.emittedLength)) ?? [''];
  return getCodeBlockState(waitingWhiteSpace, session.answerCodeBlock);
}

/** The sub-agent's text still in its batch, less white space alone: that waits for the words after it, and nothing waits for it. */
function getUnemittedSubagentText(session: StreamSession): string {
  const text = session.childResponseText.slice(session.childEmittedLength);
  return text.trim() ? text : '';
}

/** The tail record as of the last line applied. */
function createCurrentTailRecord(session: StreamSession): JsonStreamTailOffset {
  return buildTailRecord(session, getStdoutLineBoundaryOffset(session.tail, session.reader.pendingByteCount));
}

/** Whether the sub-agent works in the background, so the turn that started it may end before it. */
function checkIsBackgroundSubagent(session: StreamSession, subagent: RunningSubagent): subagent is RunningSubagent & { taskId: string } {
  return subagent.taskId !== null && session.backgroundTasks.has(subagent.taskId);
}

/** Spawn-fail diagnostics: the wrapper's exit code + a stderr excerpt (the
 *  passive `stderr.log` is read ONLY here and at unexpected exit — locked
 *  decision, no live stderr consumer). */
function createSpawnError(failedStep: string, paths: JsonStreamSessionPaths): ClaudeStartError {
  const exitCode = readExitCodeFile(paths.exitCodeFile);
  const stderrTail = readStderrTail(paths.stderrFile);
  const parts: string[] = [];
  if (exitCode !== null) parts.push(`exit=${exitCode}`);
  if (stderrTail) parts.push(`stderr: ${stderrTail}`);
  return new ClaudeStartError(`${failedStep}${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`, stderrTail || null);
}
