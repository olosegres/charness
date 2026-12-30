import { EventEmitter } from 'events';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { AgentAdapter, AgentApiErrorClass, AgentRuntimeInfo, AgentSession, CompactionResult, ConversationForHandover, DisplayPrefsReader, DisplayVerbosityMode, EffortSetOutcome, EffortState, OpenCodePendingQuestion, OpenCodeQuestion, PostedInput, ReattachRecap, RecentTurn, ResolvedThreadDisplayPrefs, ResumeSessionOptions, SeenWatermark, SeenWatermarkWriter, SendInputOptions, SurfaceOpenQuestionOutcome, ThinkingEvent, ThreadLocaleReader, ToolResultEvent } from '../types';
import type { OutboundHints } from '../platform/outbound';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { checkIsShortStatedReset, classifyAgentApiError, usageLimitDefaultMs } from '../apiErrorRetry';
import { checkIsInstalled, defaultOpenCodeUrl, installTool, checkIsOpenCodeServerRunning, ensureOpenCodeServer, getOpenCodeChildEnv, getOpenCodeServerAuthHeaders, getOpenCodeServerHealth, getToolCommand, getToolLaunch, onOpenCodeServerExit, readOpenCodeServerExposure, readOpenCodeServerLaunch, restartOpenCodeServer, type OpenCodeServerExposure } from '../installManager';
import { createOpenCodeProfileServer } from './openCodeProfileServer';
import { getCodeBlockState, getOpenCodeBlockField } from '../utils/codeBlocks';
import { getOpenCodeProfileEnv, type OpenCodeProfile } from '../utils/openCodeProfiles';
import { checkIsValidProviderId, normalizeProviderId, openCodePeekLimitMs, parseOpenCodeProviderCatalog, type OpenCodeProviderCatalog } from '../utils/openCodeProviderCatalog';
import { resolveDataDir } from '../state';
import { appendDiagLog } from '../diagLog';
import { sleep } from '../utils';
import { AgentBackendUnavailableError } from './backendUnavailableError';
import { getValidatedOpenCodeUrl } from '../utils/getValidatedOpenCodeUrl';
import {
  getOpenCodeServerRestartRetryDelayMs,
  mislaunchedServerRecheckDelayMs,
  openCodeServerRestartRetryBudgetMs,
  openCodeServerRestartRetryDelaysMs,
} from '../utils/openCodeServerRestartRetry';
import {
  checkIsEventForSession,
  checkShouldLogDrop,
  getEventOwnerKey,
  getLineageDepthToAncestor,
  touchLineageOnUse,
  updateSessionLineage,
  type BoundSessionRef,
} from '../openCodeSessionRouting';
import { OpenCodeOwnerlessEvents } from '../openCodeOwnerlessEvents';
import { getUnshownOpenCodeTexts, OpenCodeTextProgress, type UnshownText } from '../openCodeShownText';
import { getShownPositionAtRestart, missedTextsMax, noteConversationFollowed, type AgentTextPosition, type ShownAnswersOfTopic } from '../utils/shownAnswers';
import { t, runWithLocale, defaultLocale } from '../i18n';
import { formatResumeContext, resumeContextTurnLimit } from '../resumeContext';
import { getUserPromptWithoutGlue } from '../threadContextPreamble';
import { getOpenQuestionForSession, listAskingSessionIds } from '../openCodeOpenQuestion';
import { buildOpenCodeSchedulerMcpRegistration, schedulerMcpServerName } from '../scheduler/injection';
import {
  checkIsMidTurnAnswerReminderDue,
  checkIsParentAtOrAfterWatchedMessage,
  checkIsAnswerTool,
  createIdleMidTurnAnswerWatch,
  getWatchAfterMidTurnMessage,
  getWatchAfterDeliveredAnswer,
  type MidTurnAnswerWatch,
} from '../utils/midTurnAnswerWatch';
import { checkIsOpenCodeSessionWorking, checkIsResponseHeadersTimeout, openCodeCompactionWaitPolicy, type OpenCodeCompactionOutcome, type OpenCodeCompactionWaitPolicy } from '../utils/openCodeCompactionWait';
import { loadOpenCodeCompactionMark, saveOpenCodeCompactionMark } from '../utils/openCodeCompactionMarks';
import { checkIsOpenCodeMessageId, createOpenCodeMessageId } from '../utils/openCodeMessageId';
import { checkIsRecord } from '../utils/checkIsRecord';
import {
  buildSessionTitleSnippet,
  checkIsMeaningfulPrompt,
  checkIsPlaceholderTitle,
} from '../openCodeSessionTitle';
import { clampEffortToAvailable, getInstanceDefaultEffort } from '../effortLevels';
import { getProviderDisconnectOutcome, type ProviderDisconnectResult } from '../utils/providerDisconnectPlan';
import type { ProviderConnectResult } from '../utils/providerConnectPlan';
import { getSseStreamTransition } from '../utils/sseStreamLifecycle';
import {
  buildDelegatingStatusText,
  getSubagentPartAction,
} from '../utils/subagentRender';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';
import { checkIsReplacementTurnMissing, checkIsWedgedTurn } from '../utils/openCodeTurnActivity';
import {
  checkHasOpenCodeCompactPlugin,
  checkIsOpenCodeSessionStatusIdle,
  getCompactPluginActivation,
  installOpenCodeCompactPlugin,
  resolveOpenCodeGlobalPluginDir,
} from '../utils/openCodeCompactPlugin';
import { getOpenCodeSkillsGivenTwiceDir, takeNewOpenCodeSkillsGivenTwiceNote } from '../utils/openCodeSkillsGivenTwiceNote';
import {
  getOpenCodeAgentSkillsExpectation,
  getOpenCodeAgentSkillsServerAction,
  type OpenCodeServerLaunchReading,
} from '../utils/agentPlugin';
import { checkIsBotSkillsEnabled } from '../utils/botSkills';
import {
  checkIsSimpleApiMethod,
  checkProviderHasAuthCatalogEntry,
  getGenericProviderAuthMethods,
  parseProviderAuthMethods,
  type OpenCodeAuthMethod,
} from '../utils/openCodeAuthLogin';
import { getOpenCodeErrorLogText, getOpenCodeErrorMessage, getOpenCodeRefusalWithoutSentValue } from '../utils/openCodeErrorText';
import { findModelByQuery } from '../utils/openCodeModelQuery';
import { clearEffortPref, loadSavedEffort, loadSavedModel, saveEffortPref, saveModelPref } from '../utils/openCodePrefs';
import { checkIsOpenCodePendingContextPlaceholder, checkIsOpenCodeTokenCount, getOpenCodeCallInputTokens, getOpenCodeContextUsedTokens } from '../utils/openCodeTokens';
import { buildOpenCodeToolStatusText, reasoningLiveEmitMs, sseOutputBatchMs, statusDebounceMs, summarizeProviderRetryReason } from '../utils/openCodeRenderRules';
import { withDeadline } from '../utils/withDeadline';

export { getOpenCodeErrorLogText, getOpenCodeErrorMessage, openCodeErrorMessageMaxLength } from '../utils/openCodeErrorText';
export { listSavedOpenCodeModelPicks } from '../utils/openCodePrefs';

const execFileAsync = promisify(execFile);

interface OpenCodeModelOverride {
  providerID: string;
  modelID: string;
}

interface OpenCodeSessionStatus {
  type?: string;
  attempt?: number;
  message?: string;
  next?: number;
}

/** A prompt taken for a topic's agent: it is posted at once, or when what holds it back is over. */
interface TakenPrompt {
  text: string;
  isMidTurnAnswerWatched: boolean;
  /** A person wrote it, not the bot: they are told when a stop keeps it from the agent. */
  isPersonInput: boolean;
  /** A stop came before it was posted: it never will be. */
  isStopped: boolean;
  /** The message id of its post, once it is posted. */
  postedMessageId: string | null;
  /**
   * Told what became of it, for a sender that waits ({@link OpenCodeAdapter.sendInputUntilAccepted}); only the first word counts. `null`:
   * nobody waits, and a post that fails is told in the topic.
   */
  settle: ((outcome: TakenPromptOutcome) => void) | null;
  /** {@link SendInputOptions.onOutcome}: beside whoever waits, and beside what is told in the topic. */
  onOutcome: SendInputOptions['onOutcome'];
  onBeforePost: SendInputOptions['onBeforePost'];
}

/** `stopped`: a stop came before its post; an error: why the server does not have it. */
type TakenPromptOutcome = 'accepted' | 'stopped' | Error;

/** How many recent message ids a session remembers: the user messages it counted, and the `parentID` of each own step. */
const recentMessageIdsMax = 100;

export interface OpenCodeSession {
  key: SessionKey;
  sessionId: string;
  workDir: string;
  isActive: boolean;
  /** Accumulated text parts for current response */
  currentResponseText: string;
  /**
   * Length (chars) of {@link currentResponseText} that has already been
   * emitted as an `output` event. Both emit sites (the debounce timer in
   * `handleTextDelta` and `flushOutput`) send only the unsent tail
   * `currentResponseText.slice(lastEmittedLength)` and advance this, so the
   * full response reaches Telegram exactly once. Reset to 0 wherever
   * `currentResponseText` is reset to `''`.
   */
  lastEmittedLength: number;
  /** Timer for batching SSE deltas before emitting output */
  outputTimer: NodeJS.Timeout | null;
  /** Id of the newest compaction summary message (`message.updated` with `summary: true`), learned
   *  before its text streams, so its parts can be told apart from an ordinary answer. */
  compactionSummaryMessageId: string | null;
  /** The bot's own `compactContext` call is open: a summary message announced now is the one that call writes. */
  isBotCompactionInFlight: boolean;
  /** How that compaction ended, as the event stream told it; `null` until it did ({@link OpenCodeAdapter.compactContext}). */
  botCompactionOutcome: OpenCodeCompactionOutcome | null;
  /** Prompts written after that compaction was interrupted or failed, posted once its request is off the history ({@link OpenCodeAdapter.compactContext}). */
  promptsHeldByCompaction: TakenPrompt[];
  /** The id of the summary message the bot's own compaction wrote (learned while its call was open), kept after the call returned: the last of its text may stream later. */
  botCompactionSummaryMessageId: string | null;
  /** When the conversation was taken up; `null` for a new one, and once the message that may have been under way then is known ({@link OpenCodeAdapter.getMissedMessageRead}). */
  resumedAtMs: number | null;
  /** The compaction summary that was being written when the conversation was taken up: its start went past the bot, so it is posted whole once it is finished. */
  missedSummaryMessageId: string | null;
  /** The summary posted whole, or given up on: each is posted once ({@link OpenCodeAdapter.postWholeSummary}). */
  wholeSummaryMessageId: string | null;
  /**
   * The parts of {@link missedSummaryMessageId} as they came, while it is only taken for a summary because the history could not be read:
   * its own announcement tells, and when it is an ordinary answer they are told after all. `null`: known to be a summary, or none.
   */
  unprovenSummaryParts: Array<Record<string, unknown>> | null;
  /** The conversation's own events that wait for a look at its history, in their order; `null` when none is under way. */
  heldEvents: Array<() => void> | null;
  /** How far the bot has heard, and told, the conversation's text parts. */
  textProgress: OpenCodeTextProgress;
  /** What was written while the bot was away is told: the history of the conversation is not recapped too. */
  isMissedTextTold: boolean;
  /** The message the text in {@link currentResponseText} belongs to (the `messageID` of its deltas); `null` before the first delta. Reset alongside it. */
  responseMessageId: string | null;
  /** {@link currentResponseText} holds that summary: its tails carry `isCompactionSummary`. Reset alongside it. */
  isResponseCompactionSummary: boolean;
  /**
   * Accumulated SUB-AGENT (child session) text for the current turn, streamed
   * only in `/subagent full` mode. Kept strictly SEPARATE from
   * {@link currentResponseText}: a child transcript must never advance the
   * parent's emit cursor / continuation accounting. Reset wherever
   * `currentResponseText` is reset.
   */
  childResponseText: string;
  /** Emit cursor over {@link childResponseText} (same tail-emit discipline as
   * {@link lastEmittedLength}). Reset alongside it. */
  childLastEmittedLength: number;
  /** Debounce timer for child text deltas — mirrors {@link outputTimer} but
   * over the child accumulator, so the two streams never share a flush. */
  childOutputTimer: NodeJS.Timeout | null;
  /**
   * Title of the delegation currently running in a child session, recorded
   * from the parent's `task` tool part (`state.title` / `state.input.description`)
   * while it is pending/running and cleared when it completes/errors. Drives
   * the status-only-mode "🤖 sub-agent: <title> …" status (S4) and is the field
   * the S5 "Delegating" activity status will reuse. v1 tracks ONE delegation —
   * parallel tasks are last-writer-wins and the first completion clears.
   */
  activeSubagentTitle: string | null;
  /** Whether model info has been shown to the user (shown once on first response) */
  isModelInfoShown: boolean;
  /** Model override for this session (passed with each prompt) */
  modelOverride: OpenCodeModelOverride | null;
  /** Last known model label from SSE events */
  currentModelLabel: string | null;
  /** Latest valid parent-assistant context observation, kept as an atomic tuple. */
  latestParentRuntimeContext: OpenCodeParentAssistantContext | null;
  /** Increments for each live parent-assistant observation from SSE. */
  parentAssistantObservationVersion: number;
  /** Map partID -> part type for resolving delta events */
  partTypes: Map<string, string>;
  /** Timer for debouncing status (tool/reasoning) updates */
  statusDebounceTimer: NodeJS.Timeout | null;
  /** Latest status text pending emission */
  pendingStatus: string | null;
  /** Whether the latest status text, pending or emitted, is the «❌» of a send tool's failed call: a send that delivers takes it back. */
  isSendFailureLatestStatus: boolean;
  /**
   * Accumulated reasoning (chain-of-thought) text for the CURRENT response,
   * kept strictly SEPARATE from {@link currentResponseText} so it never leaks
   * into the answer (or its continuation accounting). Reset to `''` when a new
   * reasoning stream starts or the response's reasoning ends.
   */
  reasoningText: string;
  /**
   * Epoch ms of the FIRST reasoning delta of the current response, or `null`
   * when no reasoning is in flight. Drives the "thought for {N}s" duration on
   * the `thinking` `done` emit; reset on reasoning end.
   */
  reasoningStartedAt: number | null;
  /**
   * Debounce timer for the live `thinking` emit — the reasoning delta stream is
   * chatty, so live emits are coalesced the same way text deltas are.
   */
  reasoningTimer: NodeJS.Timeout | null;
  /**
   * Part ids whose completed tool OUTPUT has already been emitted as a
   * `toolResult` event — OpenCode re-sends a part on every state change (and
   * may re-deliver the completed shape), so without this guard one result
   * would reach the topic several times. Cleared on the NEXT prompt (not on
   * the turn flush): part re-deliveries can straddle the finish/idle flush,
   * and since part ids are unique a late clear can never suppress a genuine
   * new result — while an early clear would re-open the double-emit window.
   */
  emittedToolResultPartIds: Set<string>;
  /** Pending question awaiting user's answer */
  pendingQuestion: OpenCodePendingQuestion | null;
  /**
   * Currently selected reasoning-effort level (a model variant) for this
   * thread, or `null` if none has been chosen. Applied per-prompt by
   * `sendPromptAsync` as `body.variant` on the prompt request.
   */
  effortLevel: string | null;
  /**
   * Whether this session is mid-generation. Tracked from SSE `session.status`
   * (and cleared on `session.idle`); set optimistically when a prompt is sent.
   * Drives {@link checkIsOpenCodeSessionBusy} (the scheduler's wait-for-idle
   * probe). A normal busy turn queues new prompts, but a provider-managed
   * `retry` is different: OpenCode will not read the queue until its retry time,
   * so the next user prompt aborts that stale turn before using the current
   * model override.
   */
  isBusy: boolean;
  /**
   * Whether a prompt was sent and we are still waiting for the turn it started
   * to resolve at the next own-session `session.idle`. Reset on each prompt send;
   * cleared on the resolving idle. With {@link sawTurnActivity} it drives the
   * "prompt delivered but the agent never ran a turn" detector (a WEDGED session
   * accepts the prompt then idles with no assistant activity — live 2026-08-15).
   */
  awaitingTurnResponse: boolean;
  /**
   * Prompts sent that OpenCode has not yet shown as a NEW user message on the
   * event stream (a prompt sent while a turn runs is queued into it), and the
   * user message ids already counted. See `checkHasUnconsumedInput`.
   */
  unconsumedInputCount: number;
  seenUserMessageIds: Set<string>;
  /**
   * Whether ANY assistant activity (message.updated / part, own OR sub-agent
   * child), or an error of the turn, was observed since the last prompt was sent.
   * Reset false on prompt send; a healthy or a refused turn always sets it. Its
   * absence at idle is the wedge signal.
   */
  sawTurnActivity: boolean;
  /**
   * Whether a person's message posted into the running turn (OpenCode reads it between steps) still waits for a delivered answer — a
   * successful call of the bot's send tools or `answer_request` by a step that read it; plain text does not count — before the turn's own idle (`utils/midTurnAnswerWatch.ts`). In memory only.
   */
  midTurnAnswerWatch: MidTurnAnswerWatch;
  /**
   * Whether the bot aborted the running turn and its own idle has not come yet. A person's message posted meanwhile (the free-text
   * reply that cancels a pending question) is no mid-turn message: the bot ended that turn before posting it, so it arms no watch.
   * Cleared by the own idle (the abort's, or — were that one lost — the next turn's), and by an own `busy` that starts a turn from idle.
   */
  isAbortIdlePending: boolean;
  /**
   * The id the watched mid-turn message was posted with (the bot names it: `prompt_async`'s `messageID`), so the watch needs no event to
   * learn it. Only a step whose `parentID` is that message or a later one can answer it. Meaningful while the watch is armed.
   */
  midTurnWatchedMessageId: string | null;
  /** The newest own-session message id the session has shown (any role): a message id the bot makes never sorts before it. */
  newestMessageId: string | null;
  /**
   * The newest `parentID` of a step whose delivered answer counted in the running turn (reset at its end): a watch put back after a
   * failed post is judged against what was already answered meanwhile.
   */
  newestAnswerParentId: string | null;
  /**
   * Each own-session assistant message's `parentID` (`message.updated`): the user message that step read. Bounded like
   * {@link OpenCodeSession.seenUserMessageIds}.
   */
  assistantMessageParentIds: Map<string, string>;
  /**
   * The failures of the current turn already handled, by their surfaced text. OpenCode reports most failures twice —
   * `session.error` AND the failed assistant message's `info.error`, in either order — and may update that message
   * more than once: each is posted (or handed to the auto-retry) once. Cleared by each prompt sent and at the session's
   * own idle → busy edge (a turn started otherwise: `/compact`, a client outside the bot).
   */
  handledTurnErrorTexts: Set<string>;
  /**
   * Signature of the current provider-managed `session.status=retry`, or null.
   * Doubles as the one-notice-per-retry dedup key and the signal that the next
   * user prompt must interrupt the wait instead of queueing behind it.
   */
  providerRetrySignature: string | null;
  /**
   * Reason text of the last provider-retry notice posted: a retry loop repeats
   * its attempt counter, so a notice goes out on attempt 1 or when this text
   * changes — never once per attempt. Cleared when the retry ends.
   */
  providerRetryNoticeMessage?: string | null;
  /**
   * Set once an exhausted-limit / auth retry was aborted and reported as an
   * `apiError`: the remaining retry frames of that episode neither re-abort nor
   * re-report. Cleared by the first non-retry status.
   */
  isProviderRetryEscalated?: boolean;
  /** Ignore stale model updates until the post-abort selected-model turn starts. */
  isAwaitingModelAfterProviderRetryAbort: boolean;
  /** Consume the idle emitted by an aborted provider-retry turn before handling the replacement turn. */
  isAwaitingProviderRetryAbortIdle: boolean;
  /**
   * Wait for the post-abort replacement's own `busy` status before arming wedge
   * detection. Never open-ended — {@link providerRetryReplacementStartTimer}
   * bounds it, because while this is set the idle handler swallows every own idle.
   */
  isAwaitingProviderRetryReplacementStart: boolean;
  /**
   * Bound on that wait, or `null` when no replacement boundary is armed. A
   * wedged session accepts the replacement prompt and never runs it, so its
   * `busy` never arrives and the boundary would latch forever — swallowing every
   * later idle, pinning {@link isBusy}, and disarming wedge detection. On expiry
   * the adapter ends the episode and emits `noResponse` so the bot's recovery
   * escalation runs. Cleared whenever the boundary resolves or the session is
   * torn down; `unref`ed so it can never hold the process open.
   */
  providerRetryReplacementStartTimer: NodeJS.Timeout | null;
  /** Shared abort request so concurrent prompts cannot race abort-after-prompt. */
  providerRetryAbortPromise: Promise<void> | null;
  /**
   * Whether context compaction is in flight (between
   * `session.next.compaction.started` and `…ended` / `session.compacted`).
   * Counts as busy for {@link checkIsOpenCodeSessionBusy}.
   */
  isCompacting: boolean;
  /**
   * Child (sub-agent) session ids currently busy, learned from routed
   * `session.status` events. A running sub-agent counts as busy for
   * {@link checkIsOpenCodeSessionBusy}. Cleared per-child when that child
   * goes idle.
   */
  busyChildSessionIds: Set<string>;
  /**
   * Id of the LAST completed parent assistant message of the turn, captured from
   * the message events (no extra HTTP). Advanced to the persisted
   * {@link SeenWatermark} on each parent-message `finish` (S7 — so a mid-turn
   * restart re-counts nothing already relayed) and again on `session.idle` (the
   * safety net), so a bot restart can count only the assistant messages produced
   * after it (the reattach recap). `undefined` until the first assistant message
   * finishes.
   */
  lastMessageId?: string;
  /**
   * Whether this session may still be renamed by the bot-side fallback. Set
   * `true` only for sessions the bot created WITHOUT explicit `/opencode args`
   * (those rely on opencode's native auto-title — R1). Cleared on the first
   * meaningful prompt once the fallback has run (or decided auto-title already
   * named it), so the bot never overwrites a real name and PATCHes at most
   * once. Resumed / args-titled sessions start `false` — never auto-renamed.
   */
  isAutoNamePending: boolean;
}

interface OpenCodeApiSession {
  id: string;
  /** Set for a sub-agent's session: the one that started it. */
  parentID?: string;
  slug?: string;
  title?: string;
  time?: {
    created?: number;
    updated?: number;
  };
}

/**
 * @description SSE event envelope from OpenCode server.
 * All SSE messages are `data:` lines containing JSON with { type, properties }.
 * There are no `event:` lines — the event type is inside the JSON payload.
 */
interface OpenCodeSseEvent {
  type: string;
  properties: Record<string, unknown>;
  /**
   * Owning project-instance directory from the `/global/event` envelope
   * (`{ directory, payload }`). The server multiplexes one PROJECT INSTANCE
   * per directory, and instance-local state (pending questions, permissions)
   * is only reachable when the request selects that instance via
   * `?directory=` — a reply sent without it lands in the serve-cwd default
   * instance and 404s (`QuestionNotFoundError`). Absent on the bare
   * `/event` shape, which is instance-local by construction.
   */
  directory?: string;
}

/**
 * @description The adapter's SINGLE live SSE stream over `/global/event` (plan
 * 2026-06-17). One multiplexed stream carries every project instance's events
 * for the whole server, each wrapped in `payload` and tagged with a top-level
 * `directory` field. The bot parses each event exactly once and routes it by
 * the envelope `directory` + `sessionID`. Opened when the FIRST active session
 * (any folder) appears, closed when the LAST one goes away.
 *
 * Background (why not `/event?directory=<dir>`): on opencode 1.14.41 the
 * per-directory endpoint stops delivering session events to an aged sole
 * subscriber (it keeps emitting `server.heartbeat`, so the stall watchdog never
 * trips) — the topic then hangs. `/global/event` delivers reliably regardless
 * of connection age (plan 2026-06-17 S1).
 */
interface SseStreamState {
  /**
   * A fixed label for this stream in logs/diag (`globalStreamLabel`). No longer
   * a `?directory=` selector — the global stream has no per-folder scope; the
   * owning directory of each event comes from the event envelope instead.
   */
  directory: string;
  /**
   * Abort controller for the live `fetch` + reader. `.abort()` unblocks the
   * parked `reader.read()` immediately on teardown or stall, instead of waiting
   * for the server to deliver the next byte (audit S7 / #12).
   */
  controller: AbortController | null;
  /**
   * Stall watchdog `setTimeout`. OpenCode emits a `server.heartbeat` every
   * ~10 s, so a live stream always delivers bytes within `sseStallTimeoutMs`;
   * if none arrive the socket is silently dead (open TCP, no FIN/RST) and
   * `reader.read()` would park forever. Firing aborts the controller so the
   * reader reconnects.
   */
  stallTimer: NodeJS.Timeout | null;
  /**
   * Reconnect `setTimeout`. Cleared on teardown so a fired callback can't
   * re-enter the reader loop for a stream whose last session is already gone
   * (audit S8 / #14).
   */
  reconnectTimer: NodeJS.Timeout | null;
  /**
   * Latch flipped to `true` by teardown so an in-flight reconnect/await that
   * resumes after the stream is closed exits instead of reopening it. A closed
   * stream reference is also dropped from `globalStream`, but a reconnect
   * promise may already hold a stale reference.
   */
  isClosed: boolean;
  /** Resolves once the server has sent anything: from then on no event of it is missed. */
  firstData: Promise<void>;
  noteFirstData: () => void;
}

/**
 * OpenCode `/global/event` wraps the real event in `payload`, while `/event`
 * emits it directly. Normalise both shapes before dispatching.
 */
export function normaliseOpenCodeSseEvent(raw: unknown): OpenCodeSseEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const event = typeof candidate.type === 'string'
    ? candidate
    : candidate.payload && typeof candidate.payload === 'object'
      ? candidate.payload as Record<string, unknown>
      : null;
  if (!event || typeof event.type !== 'string') return null;
  const properties = event.properties && typeof event.properties === 'object'
    ? event.properties as Record<string, unknown>
    : {};
  const directory = typeof candidate.directory === 'string' && candidate.directory
    ? candidate.directory
    : undefined;
  return directory !== undefined
    ? { type: event.type, properties, directory }
    : { type: event.type, properties };
}

/**
 * @description Append the `?directory=` instance selector to an API path when
 * the owning instance is known. Without it the server resolves its serve-cwd
 * default instance, whose in-memory state (questions, permissions) does not
 * contain requests raised in other project instances — the reply then fails
 * with 404 even though the request is alive in its own instance.
 */
export function buildDirectoryScopedPath(basePath: string, directory: string | undefined): string {
  if (!directory) return basePath;
  return `${basePath}?directory=${encodeURIComponent(directory)}`;
}

interface OpenCodePart {
  id?: string;
  sessionID?: string;
  messageID?: string;
  type?: string;
  text?: string;
  /** A text part: no `end` while it is written. */
  time?: { start?: number; end?: number };
  /** Tool part fields */
  tool?: string;
  callID?: string;
  state?: OpenCodeToolState;
}

interface OpenCodeToolState {
  status: 'pending' | 'running' | 'completed' | 'error';
  input?: Record<string, unknown>;
  raw?: string;
  title?: string;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  time?: { start?: number; end?: number };
}

// The interactive-question shapes moved to `types.ts` (a leaf module) so they
// can be persisted from `state.ts` without an adapter→state import cycle.
// Re-exported here so existing importers keep resolving them from the adapter.
export type {
  OpenCodeQuestionOption,
  OpenCodeQuestion,
  OpenCodePendingQuestion,
} from '../types';

export interface OpenCodeParentAssistantContext {
  messageId: string;
  /** Omitted when OpenCode did not report a usable provider/model reference. */
  model?: OpenCodeModelOverride;
  contextUsedTokens: number;
}

interface OpenCodeContextUsage {
  input?: number;
  cache?: {
    read?: number;
    write?: number;
  };
}

interface OpenCodeMessageInfo {
  id?: string;
  sessionID?: string;
  role?: string;
  finish?: string;
  error?: unknown;
  /** True on the assistant message that stores a compaction summary (`summary:true`
   *  in the fork). Used by {@link getLatestOpenCodeCompactionSummary} to lift the
   *  freshly-generated summary out for F2's closing-section notice. */
  summary?: boolean;
  modelID?: string;
  providerID?: string;
  tokens?: OpenCodeContextUsage;
  /** An assistant message's: the user message its step read (the newest one when the step began). */
  parentID?: string;
  /** When the server created the message, epoch ms. */
  time?: { created?: number };
}

/**
 * @description One record from `GET /session/:id/message`: the stored message
 * `info` (carries `role`) plus its `parts` array (text / tool / step parts).
 * Same `parts` shape the SSE `message.part.updated` path handles. Fields are
 * optional — guarded at the parse boundary in {@link mapOpenCodeMessagesToTurns}.
 */
interface OpenCodeMessageRecord {
  info?: OpenCodeMessageInfo;
  parts?: OpenCodePart[];
}

/**
 * @description One renderability rule for a message `part`, shared by
 * {@link mapOpenCodeMessagesToTurns} (turn body) and
 * {@link countOpenCodeAssistantMessagesSinceId} (missed count) so both agree on
 * what counts as visible prose: a non-empty `{ type: 'text' }` part (tool / step
 * / empty parts don't count). Type guard so the caller can read `part.text` as a
 * string without a cast.
 */
function checkIsRenderableTextPart(part: OpenCodePart): part is OpenCodePart & { text: string } {
  return (
    !!part &&
    typeof part === 'object' &&
    part.type === 'text' &&
    typeof part.text === 'string' &&
    part.text.trim().length > 0
  );
}

/** The prose of a stored message, its text parts joined; `''` when it has none. */
function getOpenCodeMessageText(parts: OpenCodePart[]): string {
  return parts.filter(checkIsRenderableTextPart).map((part) => part.text.trim()).join('\n\n');
}

/** The stored message `messageId` of a `GET /session/:id/message` payload. */
function findOpenCodeMessageRecord(records: unknown, messageId: string): OpenCodeMessageRecord | null {
  if (!Array.isArray(records)) return null;
  return records.find((record: OpenCodeMessageRecord | null) => record?.info?.id === messageId) ?? null;
}

/**
 * @description Map raw `GET /session/:id/message` records to the last `limit`
 * conversational turns (oldest→newest) for the resume context block.
 *
 * Pure + exported (no I/O) so it is unit-testable. For each record it joins the
 * text of every `{ type: 'text' }` part (skipping tool / step / empty parts),
 * trims, and emits a {@link RecentTurn} only when the role is user/assistant
 * AND the joined text is non-empty. Every field is guarded with `typeof` /
 * `Array.isArray` so a malformed record is skipped, never crashes — no casts.
 * Keeps only the last `limit` turns.
 */
export function mapOpenCodeMessagesToTurns(records: unknown, limit: number): RecentTurn[] {
  if (!Array.isArray(records)) return [];
  const turns: RecentTurn[] = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const { info, parts } = record as OpenCodeMessageRecord;
    const role = info?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    if (!Array.isArray(parts)) continue;
    const text = getOpenCodeMessageText(parts);
    if (text) turns.push({ role, text });
  }
  return turns.slice(-limit);
}

/**
 * @description Count the renderable assistant messages that appear AFTER the
 * watermark message in a `GET /session/:id/message` payload — the OpenCode side
 * of "how many agent messages did the user miss while the bot was down".
 *
 * Pure + exported (no I/O) so it is unit-testable against a records array. Walks
 * the chronological records (oldest→newest), skipping everything up to and
 * including the message whose `info.id === watermarkId`, then counts each later
 * `assistant`-role record that carries at least one non-empty text part (the
 * same renderability rule as {@link mapOpenCodeMessagesToTurns}, so the count
 * matches what a turn body would show). A compaction summary is no answer, and
 * is not counted.
 *
 * `isWatermarkKnown` is `false` — and `missedCount` `0` — when the payload is
 * not an array, no `watermarkId` was given, or the id is absent from the records
 * (pruned / different session). The caller treats that as the fallback
 * (no-count) recap, never a crash.
 */
export function countOpenCodeAssistantMessagesSinceId(
  records: unknown,
  watermarkId: string | undefined,
): { missedCount: number; isWatermarkKnown: boolean } {
  if (!Array.isArray(records) || !watermarkId) {
    return { missedCount: 0, isWatermarkKnown: false };
  }
  let foundWatermark = false;
  let missedCount = 0;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const { info, parts } = record as OpenCodeMessageRecord;
    if (!foundWatermark) {
      if (info?.id === watermarkId) foundWatermark = true;
      continue;
    }
    if (info?.role !== 'assistant' || info.summary === true || !Array.isArray(parts)) continue;
    if (parts.some(checkIsRenderableTextPart)) missedCount += 1;
  }
  if (!foundWatermark) return { missedCount: 0, isWatermarkKnown: false };
  return { missedCount, isWatermarkKnown: true };
}

/**
 * @description Last assistant message `id` in a `GET /session/:id/message`
 * payload — the OpenCode reattach-recap HEAD watermark ("everything currently in
 * the record is accounted for"). Pure + exported (no I/O) so it is unit-testable.
 *
 * Walks the chronological records and returns the `info.id` of the LAST record
 * whose `info.role === 'assistant'` and whose `info.id` is a string; returns
 * `undefined` for a non-array payload or when no assistant message carries an id
 * (head unknown → the caller omits the watermark and retries next reattach).
 *
 * Anchors on the last ASSISTANT message (not the last record of any role) to
 * mirror the live-advance watermark ({@link OpenCodeSession.lastMessageId}, set
 * on the parent turn's final assistant message) and the count keyed off it in
 * {@link countOpenCodeAssistantMessagesSinceId} — so the next reattach's
 * `[watermark, …)` window starts at the true tail and yields 0 on a clean
 * reattach. Unlike the missed-count it does NOT require renderable text: the
 * watermark must advance past every assistant message seen, tool-only ones too.
 */
export function getLatestOpenCodeAssistantMessageId(records: unknown): string | undefined {
  if (!Array.isArray(records)) return undefined;
  let latestId: string | undefined;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const { info } = record as OpenCodeMessageRecord;
    if (info?.role === 'assistant' && typeof info.id === 'string') latestId = info.id;
  }
  return latestId;
}

/**
 * @description Text of the NEWEST compaction summary in a `GET /session/:id/message`
 * payload — the assistant message the fork stored with `info.summary === true`.
 * Joins its renderable text parts (same rule as {@link mapOpenCodeMessagesToTurns}).
 * Pure + exported (no I/O) so it is unit-testable. Returns `null` for a non-array
 * payload or when no summary message with text is present, so F2's notice omits
 * the closing block rather than posting an empty one.
 */
export function getLatestOpenCodeCompactionSummary(records: unknown): string | null {
  if (!Array.isArray(records)) return null;
  let summaryText: string | null = null;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const { info, parts } = record as OpenCodeMessageRecord;
    if (info?.role !== 'assistant' || info.summary !== true || !Array.isArray(parts)) continue;
    summaryText = getOpenCodeMessageText(parts) || summaryText;
  }
  return summaryText;
}

/** The `provider/model` of the newest answer in a `GET /session/:id/message` payload; `null`: it holds none that names its model. */
function getLatestOpenCodeAnswerModel(records: readonly (OpenCodeMessageRecord | null)[]): string | null {
  const info = records.filter((record) => record?.info?.role === 'assistant' && record.info.providerID && record.info.modelID).at(-1)?.info;
  return info ? `${info.providerID}/${info.modelID}` : null;
}

/** The last `limit` turns of the stored `records` and, after them, what was taken for the agent and not posted yet: all of it, whatever the limit. */
function buildTurnsWithUnread(records: unknown, waiting: readonly TakenPrompt[], limit: number): RecentTurn[] {
  // One posted while the history was read may be in it already.
  const unread = waiting.filter(({ postedMessageId }) => postedMessageId === null || findOpenCodeMessageRecord(records, postedMessageId) === null);
  return [...mapOpenCodeMessagesToTurns(records, limit), ...unread.map(({ text }): RecentTurn => ({ role: 'user', text }))].slice(-Math.max(limit, unread.length));
}

/** The finished summary of the compaction that started at `startedAtMs`, by a `GET /session/:id/message` payload; `null` when it holds none. */
export function findFinishedOpenCodeCompactionSummary(records: unknown, startedAtMs: number): { messageId: string; text: string } | null {
  if (!Array.isArray(records)) return null;
  const summaries: OpenCodeMessageRecord[] = records.filter((record: OpenCodeMessageRecord | null) => record?.info?.role === 'assistant' && record.info.summary === true);
  const { info, parts } = summaries.at(-1) ?? {};
  if (!info?.id || !info.finish || info.error || (info.time?.created ?? 0) < startedAtMs) return null;
  return { messageId: info.id, text: Array.isArray(parts) ? getOpenCodeMessageText(parts) : '' };
}

/**
 * @description Why the compaction that started at `startedAtMs` failed, by a `GET /session/:id/message` payload: the error of the newest
 * summary message stored since then. `null` when that message has none, and when the payload does not tell (no such message, no history).
 */
export function getOpenCodeCompactionFailure(records: unknown, startedAtMs: number): string | null {
  if (!Array.isArray(records)) return null;
  let failure: string | null = null;
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const { info } = record as OpenCodeMessageRecord;
    if (info?.role !== 'assistant' || info.summary !== true || (info.time?.created ?? 0) < startedAtMs) continue;
    failure = info.error ? getOpenCodeErrorMessage(info.error) : null;
  }
  return failure;
}

/**
 * @description Best-effort "the turn is still in flight" signal for the reattach
 * recap, derived from the already-fetched `GET /session/:id/message` payload —
 * NO extra HTTP probe. True only when the LAST record is an `assistant` message
 * with no `finish` reason yet (a turn the agent was mid-way through when the bot
 * went down). Any uncertainty (empty / non-array payload, last record not a
 * finished-less assistant message) → `false`, so the trailing "still working"
 * line is never shown on a guess.
 */
export function checkIsOpenCodeTurnInFlight(records: unknown): boolean {
  if (!Array.isArray(records) || records.length === 0) return false;
  const last = records[records.length - 1];
  if (!last || typeof last !== 'object') return false;
  const { info } = last as OpenCodeMessageRecord;
  return info?.role === 'assistant' && info.finish === undefined;
}

/**
 * Shape of `properties.info` carrying the child→parent session link used for
 * subagent routing. Reliably present on `session.updated`; lineage is also
 * recorded opportunistically from any other event that happens to expose
 * `parentID` (S2 durability), so a child's link is known before its first
 * routed event rather than only at the next `session.updated` beat.
 */
interface OpenCodeSessionUpdatedInfo {
  id?: string;
  parentID?: string;
}

/** A part of a stored message, the way OpenCode's part endpoints name it. */
interface OpenCodePartReference {
  messageId: string;
  partId: string;
}

/**
 * @description The compaction requests in a `GET /session/:id/message` payload that OpenCode still counts as to be done, by its own rule:
 * every one after the newest assistant message that finished. A compaction that failed or was stopped leaves its request behind so.
 */
export function getPendingOpenCodeCompactionRequests(records: unknown): OpenCodePartReference[] {
  if (!Array.isArray(records)) return [];
  let pending: OpenCodePartReference[] = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const { info, parts } = record as OpenCodeMessageRecord;
    if (info?.role === 'assistant' && info.finish) pending = [];
    const messageId = info?.id;
    if (!messageId || !Array.isArray(parts)) continue;
    pending.push(...parts.flatMap((part) => (part.type === 'compaction' && part.id ? [{ messageId, partId: part.id }] : [])));
  }
  return pending;
}

/** Why a compaction failed whose request still waits in the history, with no error stored: OpenCode never got to it, or was cut off. */
const unfinishedCompactionReason = 'OpenCode stopped before it was done';

/** Why the wait for a compaction ended without one: the topic left the conversation. */
const closedConversationReason = 'the conversation was closed';

/**
 * Name of OpenCode's delegation tool — the parent session invokes it to run a
 * sub-agent in a CHILD session (verified live 2026-06-10: its tool part carries
 * `state.title` + `state.input.{description, subagent_type, prompt}`, and the
 * completed `state.output` embeds the child session id).
 */
const delegationToolName = 'task';

/**
 * Fixed `SseStreamState.directory` label for the single `/global/event` stream
 * in logs/diag. The global stream has no per-folder scope (it multiplexes every
 * project instance), so its "directory" is a constant marker, not a selector.
 */
const globalStreamLabel = '<global>';

/** Base delay (ms) for exponential backoff on SSE reconnect */
const sseReconnectBaseDelayMs = 2000;

/**
 * SSE reconnect never gives up — the bot must reconnect until success — but the
 * backoff is capped so steady-state retries settle at a fixed interval instead
 * of growing unbounded: delay = min(base · 2^min(attempt, exp), maxDelay).
 */
const maxSseReconnectBackoffExponent = 5;
const maxSseReconnectDelayMs = 60_000;

/** Measured cadence of OpenCode `server.heartbeat` on the global event stream. */
const sseHeartbeatIntervalMs = 10_000;
/**
 * If no SSE bytes — not even a heartbeat — arrive within this window, the
 * stream is silently dead (TCP still open, nothing delivered) and the parked
 * `reader.read()` would never return. 4× the heartbeat tolerates a few dropped
 * beats before forcing a reconnect, so it can't false-fire on a healthy idle
 * stream.
 */
const sseStallTimeoutMs = sseHeartbeatIntervalMs * 4;
/** The stream greets at once; a server that does not is not waited for before the history is read. */
const globalStreamDataWaitMs = 5_000;

/** Cap on tracked child→parent session links (subagent lineage). */
const maxTrackedSessionLineageEntries = 1000;

/** Bound silent-restart metadata reads so many active sessions do not overload OpenCode. */
export const openCodeRuntimeContextHydrationConcurrency = 3;

/**
 * Minimum gap between diag-logged "sse drop" lines for the SAME
 * (eventType, eventSessionId). A truly orphaned session streams hundreds of
 * deltas; without throttling the diag log floods (B19). One line per
 * (type, session) per window is enough to spot a lost turn.
 */
const sseDropLogThrottleMs = 60_000;
/** Bound on the drop-throttle map so an unbounded run of distinct orphan
 * sessions can't grow it without limit (matches the lineage-map discipline). */
const maxSseDropThrottleEntries = 500;
/** Synthetic "event type" namespacing the throttle key for ignored foreign
 * busy=true status events, so they share the drop-throttle map without
 * colliding with real `session.status` drop entries. */
const foreignBusyIgnoredLogType = 'busy-ignored';

/**
 * SSE event types whose loss makes a turn silently hang — diag-logged on drop.
 * `question.asked` / `permission.asked` are here so an unrouted one is LOGGED
 * (the user's question vanishing silently was the worst failure mode): they DO
 * carry a real top-level `sessionID` in the current OpenCode build (verified
 * live 2026-06-08), so they resolve like any other event, and a genuine miss is
 * loud, never a no-op.
 */
export const criticalSseEventTypes = new Set<string>([
  'message.part.updated',
  'message.part.delta',
  'message.updated',
  'session.idle',
  'session.error',
  'question.asked',
  'permission.asked',
]);

/** The history that tells what a conversation missed is read this often before the bot goes on without it. */
const missedTextsReadAttempts = 3;
const missedTextsReadRetryMs = 1_000;
/** No read is repeated after this long: a server that takes the read and does not answer keeps the boot, and every topic behind, for one read. */
const missedTextsReadRetryWithinMs = 5_000;

/** Somebody waits for these: they are never given up while it is not known whose they are. */
const waitedForSseEventTypes = new Set<string>(['question.asked', 'permission.asked']);
/** The pause before the open questions and permissions are read after one was let go, and how often that is tried: some five minutes. */
const openRequestsReadPauseMs = 30_000;
const openRequestsReadAttempts = 10;

/** What `session.created` / `session.updated` tell of a session shows whether another one started it. */
const sessionInfoSseEventTypes = new Set<string>(['session.created', 'session.updated']);

/**
 * Event types the dispatcher intentionally ignores WITHOUT a stdout log. On the
 * global stream the bot sees OWNED sessions emit global-only bookkeeping events
 * (`sync` / `session.diff`) the per-directory stream never surfaced; logging
 * each "unhandled SSE event" would spam stdout (plan 2026-06-17 S2). The silent
 * `server.heartbeat` is handled before dispatch and is not listed here.
 */
const ignoredSseEventTypes = new Set<string>(['sync', 'session.diff']);

/**
 * @description Grace period before the bot-side fallback rename checks whether
 * opencode's native auto-title has landed. Auto-title is generated as a side
 * effect of the first prompt's LLM turn; it was observed live to appear within
 * ~2-3 s. We wait comfortably longer so the fallback only fires when auto-title
 * genuinely failed — it must never overwrite a real LLM name with a raw snippet.
 */
const fallbackRenameGraceMs = 8000;
/** Milliseconds per minute for rendering OpenCode's provider-retry notice. */
const providerRetryMsPerMinute = 60_000;
/**
 * @description Headroom on top of the worst-case event-stream gap before a
 * replacement prompt is declared never-started.
 */
const providerRetryReplacementStartHeadroomMs = 20_000;
/**
 * @description How long a post-provider-retry replacement prompt may take to
 * produce its first `busy` status before the adapter declares that it never
 * started a turn. Derived from the SSE bounds rather than a flat number: the
 * `busy` arrives sub-second on the happy path, but it is DELIVERED over the
 * event stream, so a stall detected at {@link sseStallTimeoutMs} followed by a
 * fully backed-off reconnect ({@link maxSseReconnectDelayMs}) can hide it for
 * their sum. A flat 60s sat inside that window, so a stream hiccup would have
 * been read as a dead turn and forked/restarted a session that was answering.
 * Waiting only delays recovery; firing early discards live work.
 */
export const providerRetryReplacementStartTimeoutMs =
  sseStallTimeoutMs + maxSseReconnectDelayMs + providerRetryReplacementStartHeadroomMs;

/**
 * @description Console / diag labels per cause of a "prompt delivered but no
 * turn ran" report, kept as data so the single emit choke point stays free of
 * branchy string building. The `wedged` diag label is unchanged from before the
 * bound existed, so log greps for it keep matching.
 */
const noTurnResponseCauseLabels = {
  wedgedIdle: { console: 'wedged session', diag: 'wedged' },
  replacementNeverStarted: {
    console: 'post-retry replacement never started',
    diag: 'replacement-never-started',
  },
} as const;

type NoTurnResponseCause = keyof typeof noTurnResponseCauseLabels;

/**
 * @description Whether a `session.error` message is the bot-issued abort of a
 * running generation (`POST /session/:id/abort`) — the ONLY source of an
 * "Aborted" error in OpenCode (the user has no other abort trigger). It fires
 * on the question-cancel SIGINT, `/esc`, and the provider-retry interrupt, and
 * must be SWALLOWED rather than surfaced as "OpenCode error: Aborted" — that
 * bogus line was the third message on the question-cancel path (parity with the
 * json-stream "Claude error: API error" swallow). Matched as the exact bare
 * word so a real provider error that merely quotes "aborted" still surfaces.
 */
export function checkIsOpenCodeAbortError(errorMsg: string): boolean {
  return errorMsg.trim().toLowerCase() === 'aborted';
}

/**
 * @description Serialise an error payload FOR CLASSIFICATION ONLY. The result
 * is UNREDACTED and may contain the user's provider key verbatim: it must never
 * be emitted to a topic, never logged, and never returned to a caller that
 * surfaces text — the single legal consumer is
 * {@link classifyAgentApiError}, which only runs regexes over it and returns an
 * error CLASS.
 *
 * It exists because the safe user-facing text collapses an unrecognised payload
 * shape to a constant, and the classifier reads text to decide whether an error
 * is an auto-retryable rate-limit / usage-limit. Feeding it that constant
 * silently cancelled the retry of a real rate limit, so the two paths are split:
 * the user gets the constant, the classifier gets the payload's text. For
 * OpenCode's own `{ name, data }` provider error that text is the message, the
 * response body and the status code only — never its headers or metadata (see
 * the inline note); an unrecognised shape is serialized whole.
 */
function getOpenCodeErrorClassificationText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (!error || typeof error !== 'object') return '';
  const apiErrorData = getOpenCodeApiErrorData(error);
  if (apiErrorData) {
    // OpenCode's own shape: what the PROVIDER said — its message, its response body, the status code. Never the
    // response headers or the metadata: they name limits and resets of their own (`x-…-limit-…`, a per-minute
    // counter's `…-reset: <ISO>`), which read as a usage window that is not there.
    return [
      apiErrorData.message,
      apiErrorData.responseBody,
      typeof apiErrorData.statusCode === 'number' ? `HTTP ${apiErrorData.statusCode}` : undefined,
    ].filter((part): part is string => typeof part === 'string' && part !== '').join('\n');
  }
  try {
    // A payload whose `toJSON` opts out yields undefined rather than text.
    const serialized: string | undefined = JSON.stringify(error);
    return serialized ?? '';
  } catch {
    // Circular / non-serialisable payload (e.g. a self-referencing error object).
    return '';
  }
}

/** The two channels OpenCode reports a turn's failure on, and the line each one posts. */
const openCodeFailurePrefixes = { 'session.error': 'OpenCode error: ', 'message.error': 'Error: ' } as const;
type OpenCodeFailureChannel = keyof typeof openCodeFailurePrefixes;

const msPerSecond = 1000;

/** The fields of OpenCode's `{ name, data }` provider error the bot reads — untrusted, checked field by field. */
interface OpenCodeApiErrorData {
  message?: string;
  statusCode?: number;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
}

/** @description The `data` of an OpenCode `{ name, data: { message, … } }` error, or `null` for any other shape. */
function getOpenCodeApiErrorData(error: object): OpenCodeApiErrorData | null {
  const data: OpenCodeApiErrorData | undefined = 'data' in error && error.data && typeof error.data === 'object' ? error.data : undefined;
  return data && typeof data.message === 'string' ? data : null;
}

/**
 * @description The reset a provider states as a FIELD: the `retry-after-ms` / `retry-after` response header of an
 * OpenCode provider error (seconds, or an HTTP date), as epoch ms; `undefined` when there is none. The one header the
 * bot reads — the others name limits and counters of their own.
 */
export function getOpenCodeErrorRetryAfterAt(error: unknown, now: number): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const headers = getOpenCodeApiErrorData(error)?.responseHeaders;
  if (!headers || typeof headers !== 'object') return undefined;
  const readHeader = (name: string): string | undefined => {
    const entry = Object.entries(headers).find(([headerName]) => headerName.toLowerCase() === name);
    return typeof entry?.[1] === 'string' ? entry[1] : undefined;
  };
  const retryAfterMs = Number.parseFloat(readHeader('retry-after-ms') ?? '');
  if (Number.isFinite(retryAfterMs)) return now + retryAfterMs;
  const retryAfter = readHeader('retry-after');
  if (retryAfter === undefined) return undefined;
  const retryAfterSeconds = Number.parseFloat(retryAfter);
  if (Number.isFinite(retryAfterSeconds)) return now + retryAfterSeconds * msPerSecond;
  const retryAfterDateMs = Date.parse(retryAfter);
  return Number.isNaN(retryAfterDateMs) ? undefined : retryAfterDateMs;
}

/**
 * @description Live busy-relevant state of an OpenCode session, derived from
 * SSE events (not an HTTP poll — the stream catches sub-100 ms busy/idle
 * transitions an HTTP poll races past).
 */
export interface OpenCodeBusyState {
  /** Own session is mid-generation (`session.status` = busy). */
  isBusy: boolean;
  /** Context compaction is in flight. */
  isCompacting: boolean;
  /** Number of child (sub-agent) sessions currently busy. */
  busyChildCount: number;
}

/**
 * @description Sync "is this session occupied with a turn?" decision for the
 * scheduler's wait-for-idle loop ({@link AgentAdapter.checkIsBusy}): busy when
 * its own generation runs, a sub-agent runs, or context is compacting. This is
 * a read-only probe — a new prompt to a busy session is never aborted; OpenCode
 * queues it via `prompt_async` and reads it promptly, so unlike the Claude TUI
 * there is no interrupt-before-prompt (user decision 2026-06-06). Pure +
 * exported for unit testing.
 */
export function checkIsOpenCodeSessionBusy(state: OpenCodeBusyState): boolean {
  return state.isBusy || state.isCompacting || state.busyChildCount > 0;
}

/** Mutable busy-tracking slice of a session, updated from SSE status/idle events. */
export interface OpenCodeBusyTracking {
  isBusy: boolean;
  busyChildSessionIds: Set<string>;
}

/**
 * @description Apply a busy/idle transition (from `session.status` or
 * `session.idle`) to a session's busy-tracking state. The own session's status
 * drives `isBusy`; a lineage-VERIFIED descendant's (sub-agent child session's)
 * status maintains `busyChildSessionIds` — a child going idle must NOT clear
 * the parent's `isBusy`. A foreign non-descendant id (e.g. a wedged sibling
 * top-level session) is never recorded:
 * its busy=true is ignored — recording it would pin the thread busy forever,
 * since a wedged session never goes idle (live incident 2026-06-10) — while
 * its busy=false still deletes, self-healing ids that slipped in before
 * verification existed. Pure + exported so the routing is unit-testable.
 *
 * @returns `true` when a foreign non-descendant busy=true was ignored, so the
 * caller can diag-log it (throttled — never per event).
 */
export function applyOpenCodeStatusEvent(
  tracking: OpenCodeBusyTracking,
  ownSessionId: string,
  eventSessionId: string | null,
  isBusy: boolean,
  isVerifiedDescendant: boolean,
): boolean {
  if (!eventSessionId || eventSessionId === ownSessionId) {
    tracking.isBusy = isBusy;
  } else if (!isBusy) {
    tracking.busyChildSessionIds.delete(eventSessionId);
  } else if (isVerifiedDescendant) {
    tracking.busyChildSessionIds.add(eventSessionId);
  } else {
    return true;
  }
  return false;
}

/**
 * @description Default timeout for non-SSE HTTP requests to OpenCode.
 * 30 s comfortably covers `prompt_async` (returns 204 immediately) and
 * `getSessions` / `getModels` (file scans on the server side). The SSE
 * stream uses its own long-lived connection without this timeout.
 */
const apiRequestTimeoutMs = 30_000;

const notFoundStatus = 404;

/** The server answered a call with an error status. */
export class OpenCodeApiStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The model list each login gave last (`opencode models`), the named ones by their id. */
const modelsCache = new Map<string, { models: string[]; time: number }>();
const modelsCacheTtlMs = 5 * 60 * 1000; // 5 minutes
/** The look-up under way of each login: everyone who asks meanwhile waits for it. `null`: the login gave no answer. */
const modelLookups = new Map<string, Promise<string[] | null>>();
/** OpenCode's own store login in the two maps above; no named login has an empty id. */
const storeModelsCacheKey = '';

/** Forget a login's model list, a look-up under way included: it may have begun under the sign-in before. */
function forgetModelList(cacheKey: string): void {
  modelsCache.delete(cacheKey);
  modelLookups.delete(cacheKey);
}

/**
 * @description Cache for `GET /config/providers` (OpenCode 1.15.x). Same
 * 5-minute TTL as the models cache — variant maps change about as often as
 * the model list (operator edits `opencode.json`, restarts server).
 * Shape (observed against opencode 1.15.12):
 *   { providers: [ { id, name, models: { <modelId>: { variants?: {...} } } } ] }
 * but newer versions may key by provider id directly. The parser below
 * tolerates both.
 */
let cachedProviders: ParsedProvidersConfig | null = null;
let providersCacheTime = 0;
const providersCacheTtlMs = 5 * 60 * 1000;
/** The default server's `GET /provider` catalog, cached with the providers config (same TTL, same reset). */
let cachedProviderCatalog: { catalog: OpenCodeProviderCatalog; time: number } | null = null;

/**
 * @description Provider → model configuration map. Keys are provider ids
 * (e.g. `"anthropic"`, `"openai"`), values are model ids (e.g.
 * `"claude-3-5-sonnet"`) mapping to its variants and context limit. A model
 * with no `variants` entry maps to `[]`, which the picker treats as "this model
 * has no effort concept".
 */
export interface ParsedProvidersConfig {
  providers: Map<string, Map<string, OpenCodeProviderModel>>;
}

export interface OpenCodeProviderModel {
  variants: string[];
  contextWindowTokens: number | null;
}

/**
 * @description Build the JSON body for a `prompt_async` POST. Pure + exported
 * so the two per-prompt overrides — the model selector and the reasoning-effort
 * `variant` — can be unit-tested without a live session. Both are optional and
 * ride the same body, parallel to each other.
 *
 * @returns Body with `parts` and `messageID` always present — the bot names every user message it posts
 * (`utils/openCodeMessageId.ts`), so a body cannot be built without one; `model` only when a model override is set; `variant`
 * only when an effort level is set.
 */
export function buildPromptBody(
  input: string,
  modelOverride: { providerID: string; modelID: string } | null,
  effortLevel: string | null,
  messageId: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    parts: [{ type: 'text', text: input }],
    messageID: messageId,
  };
  if (modelOverride) {
    const modelParam: Record<string, string> = { modelID: modelOverride.modelID };
    if (modelOverride.providerID) {
      modelParam.providerID = modelOverride.providerID;
    }
    body.model = modelParam;
  }
  if (effortLevel) {
    body.variant = effortLevel;
  }
  return body;
}

function getOpenCodeRuntimeModel(providerID: unknown, modelID: unknown): OpenCodeModelOverride | null {
  if (
    typeof providerID !== 'string' ||
    !providerID.trim() ||
    typeof modelID !== 'string' ||
    !modelID.trim()
  ) {
    return null;
  }
  return { providerID, modelID };
}

/**
 * @description Return the newest parent assistant message with a valid complete
 * input-context usage total from a session-history payload. A malformed or
 * foreign record is ignored rather than making a previous valid observation
 * unusable.
 */
export function getLatestOpenCodeParentAssistantContext(
  records: unknown,
  sessionId: string,
): OpenCodeParentAssistantContext | null {
  if (!Array.isArray(records)) return null;
  let latestContext: OpenCodeParentAssistantContext | null = null;
  for (const record of records) {
    if (!checkIsRecord(record) || !checkIsRecord(record.info)) continue;
    const info = record.info;
    if (info.role !== 'assistant' || typeof info.id !== 'string' || !info.id.trim()) continue;
    if (info.sessionID !== undefined && info.sessionID !== sessionId) continue;
    if (info.error !== undefined && checkIsOpenCodeAbortError(getOpenCodeErrorMessage(info.error))) continue;
    const contextUsedTokens = getOpenCodeContextUsedTokens(info.tokens);
    if (contextUsedTokens === null) continue;
    if (checkIsOpenCodePendingContextPlaceholder(info.finish, contextUsedTokens)) continue;
    const model = getOpenCodeRuntimeModel(info.providerID, info.modelID);
    latestContext = {
      messageId: info.id,
      ...(model ? { model } : {}),
      contextUsedTokens,
    };
  }
  return latestContext;
}

/**
 * @description The context size, in tokens, the FIRST parent model call after the session's last compaction saw (input + cache), from a
 * session-history payload: the first complete parent assistant message after the newest `summary` message — the whole history when
 * there is none. The idle compaction measures its growth from it. `null` when no such message exists yet (a compaction just done, a
 * message still pending) or the payload is no history; a malformed or foreign record is skipped.
 */
export function getFirstOpenCodeParentAssistantCallTokens(records: unknown, sessionId: string): number | null {
  if (!Array.isArray(records)) return null;
  let firstCallTokens: number | null = null;
  for (const record of records) {
    if (!checkIsRecord(record) || !checkIsRecord(record.info)) continue;
    const info = record.info;
    if (info.role !== 'assistant' || typeof info.id !== 'string' || !info.id.trim()) continue;
    if (info.sessionID !== undefined && info.sessionID !== sessionId) continue;
    // The summary is the compaction's own call: everything before it, itself included, is the older epoch.
    if (info.summary === true) {
      firstCallTokens = null;
      continue;
    }
    if (firstCallTokens !== null) continue;
    if (info.error !== undefined && checkIsOpenCodeAbortError(getOpenCodeErrorMessage(info.error))) continue;
    const contextUsedTokens = getOpenCodeContextUsedTokens(info.tokens);
    if (contextUsedTokens === null || checkIsOpenCodePendingContextPlaceholder(info.finish, contextUsedTokens)) continue;
    const callInputTokens = getOpenCodeCallInputTokens(info.tokens);
    if (callInputTokens !== null && callInputTokens > 0) firstCallTokens = callInputTokens;
  }
  return firstCallTokens;
}

function getOpenCodeModelVariants(model: Record<string, unknown>): string[] {
  const variants = model.variants;
  return checkIsRecord(variants) ? Object.keys(variants) : [];
}

function getOpenCodeModelContextWindowTokens(model: Record<string, unknown>): number | null {
  const limit = model.limit;
  if (!checkIsRecord(limit) || !checkIsOpenCodeTokenCount(limit.context)) return null;
  return limit.context;
}

export function buildProviderAuthPath(providerId: string): string {
  return `/auth/${encodeURIComponent(providerId)}`;
}

/**
 * @description Pure decision for the boot self-heal: given opencode's live
 * `GET /mcp` status map (`{ <serverName>: { status, error? }, … }`), does the
 * bot-owned `charness` server need a (re)registration? True when the entry is
 * ABSENT (never registered on this server generation) or its `status` is
 * anything other than `connected` (e.g. `failed` — a stale registration to a
 * dead port left by a previous bot generation). A malformed/empty response is
 * treated as "needs register": a redundant POST is a harmless overwrite on the
 * server, whereas skipping a real failure would leave agents without the tools.
 */
export function checkNeedsSchedulerMcpReregister(mcpStatus: unknown): boolean {
  if (!checkIsRecord(mcpStatus)) return true;
  const entry = mcpStatus[schedulerMcpServerName];
  return !checkIsRecord(entry) || entry.status !== 'connected';
}

/**
 * @name OpenCodeConfigMcpLookup
 * @description What a folder's `GET /config` says about one MCP server name: `defined` — the operator's own `opencode.json` (or the
 * global one) lists it; `absent` — it lists no such server; `unreadable` — the answer is not a config at all, which decides nothing.
 */
export type OpenCodeConfigMcpLookup = 'defined' | 'absent' | 'unreadable';

/**
 * @description Whether the operator's OpenCode config defines the MCP server `serverName`. The status map (`GET /mcp`) lists both the
 * servers the operator's config defines and the ones registered at runtime, so a name found there says nothing about who made it;
 * `GET /config` lists only the config's — measured against a live server: runtime registrations never show up in it.
 */
export function getOpenCodeConfigMcpLookup(config: unknown, serverName: string): OpenCodeConfigMcpLookup {
  if (!checkIsRecord(config)) return 'unreadable';
  return checkIsRecord(config.mcp) && serverName in config.mcp ? 'defined' : 'absent';
}

/**
 * @name SchedulerMcpPending
 * @description What a scheduler-MCP retry is for: the bot's own registration, or the read of the folder's OpenCode config that tells
 * whether a `connected` charness is the bot's. The retry's log lines say which, so an operator knows what is still open — and above all
 * that the bot's tools are NOT missing when only the config read is.
 */
type SchedulerMcpPending = 'registration' | 'configRead';

/** The wording of a retry's two log lines: what it is retrying, and what stands when the last pause is over. */
function describeSchedulerMcpPending(pending: SchedulerMcpPending, directory: string): { retrying: string; gaveUp: string } {
  switch (pending) {
    case 'registration':
      return {
        retrying: `the scheduler MCP registration for ${directory}`,
        gaveUp: `[OpenCode] scheduler MCP for ${directory} is still not registered; the next session start or bot boot retries`,
      };
    case 'configRead':
      return {
        retrying: `the read of the OpenCode config of ${directory}`,
        gaveUp:
          `[OpenCode] ${directory}: the OpenCode config could not be read, so it is not known whether the connected ${schedulerMcpServerName} ` +
          `is the bot's or one the operator defined; the next session start or bot boot retries`,
      };
  }
}

/**
 * Pauses before each retry of a failed scheduler-MCP registration. A server that
 * was just (re)started can take longer than the request timeout to create a
 * folder's instance — live, the first POST after a restart timed out at 30 s and
 * the folder's agent ran without the bot's tools until the next bot boot. After
 * the last pause the bot stops; the next session start or bot boot tries again.
 */
export const schedulerMcpRetryDelaysMs: readonly number[] = [15_000, 60_000, 5 * 60_000, 15 * 60_000];

/** @description The pause before retry number `attempt` (0-based), or `null` once the retries are used up. */
export function getSchedulerMcpRetryDelayMs(attempt: number): number | null {
  return schedulerMcpRetryDelaysMs[attempt] ?? null;
}

export { getOpenCodeServerRestartRetryDelayMs, mislaunchedServerRecheckDelayMs, openCodeServerRestartRetryBudgetMs, openCodeServerRestartRetryDelaysMs };

/**
 * @description The installManager calls one attempt to bring the server up
 * makes. An instance field of the adapter so a test can simulate a missing
 * binary or a failing start without installing or spawning anything.
 */
export interface OpenCodeServerRestartOps {
  checkIsInstalled(): boolean;
  installTool(): Promise<void>;
  /** The server answers its health probe. */
  checkIsServerRunning(): Promise<boolean>;
  /** Adopt a healthy current server or start one. */
  ensureServer(): Promise<void>;
  /** Stop the current server generation and start a new one (never adopts). */
  restartServer(): Promise<void>;
  /** How the running server was launched — whether it carries the bot's skills folder. */
  readServerLaunch(): Promise<OpenCodeServerLaunchReading>;
  /** Whether the running server answers a caller without the password, and whether the bot could stop it. */
  readServerExposure(): Promise<OpenCodeServerExposure>;
}

const defaultOpenCodeServerRestartOps: OpenCodeServerRestartOps = {
  checkIsInstalled: () => checkIsInstalled('opencode'),
  installTool: () => installTool('opencode'),
  checkIsServerRunning: checkIsOpenCodeServerRunning,
  ensureServer: ensureOpenCodeServer,
  restartServer: restartOpenCodeServer,
  readServerLaunch: readOpenCodeServerLaunch,
  readServerExposure: readOpenCodeServerExposure,
};

/**
 * @description How {@link OpenCodeAdapter.ensureServerWithRetries} brings the
 * server up: `ifDown` — only when its health probe fails (a session start or
 * resume: a running server is used as it is); `adopt` — adopt a healthy current
 * server or start one (after a crash); `replace` — stop the running generation
 * and start a new one (a credential reload: the old one holds the old key).
 */
type OpenCodeServerEnsureMode = 'ifDown' | 'adopt' | 'replace';

/** @description A step worth telling the person who is waiting for a session start or resume. */
type OpenCodeServerEnsureStep = 'installing' | 'starting';

export function buildProviderApiAuthPayload(apiKey: string): Record<string, string> {
  return { type: 'api', key: apiKey };
}

/**
 * @description Drop the cached model list + provider config so the next read
 * re-fetches. Called after a credential change (`/connect`), which can change
 * which providers/models the server exposes; also the isolation seam tests use
 * to keep the module-level cache from leaking between cases.
 */
export function resetOpenCodeProviderCaches(): void {
  modelsCache.clear();
  modelLookups.clear();
  cachedProviders = null;
  providersCacheTime = 0;
  cachedProviderCatalog = null;
}

/**
 * @description The variants the LAST providers snapshot lists for `model`, however old: a model's variants hardly
 * change, and the synchronous effort display must not wait for a request. `[]` is a model the snapshot lists with
 * no variants (KNOWN to have none); `null` is a model the display cannot judge — no model, no snapshot yet, or a
 * model the snapshot does not list.
 */
function getKnownModelVariants(model: OpenCodeModelOverride | null): string[] | null {
  if (!model) return null;
  return cachedProviders?.providers.get(model.providerID)?.get(model.modelID)?.variants ?? null;
}

function getFreshProvidersConfig(now = Date.now()): ParsedProvidersConfig | null {
  if (!cachedProviders || now - providersCacheTime >= providersCacheTtlMs) return null;
  return cachedProviders;
}

export function parseProvidersResponse(raw: unknown): ParsedProvidersConfig {
  const out: ParsedProvidersConfig = { providers: new Map() };
  if (!checkIsRecord(raw)) return out;

  // Two shapes seen in the wild: `{ providers: [...] }` (array, opencode
  // 1.15.x) and `{ providers: { <id>: {...} } }` (older bundles). Parse
  // both into the same flat (providerId → modelId → model config) map so
  // the rest of the code doesn't care which shape the server sent.
  const collect = (providerId: string, providerObj: unknown): void => {
    if (!checkIsRecord(providerObj) || !checkIsRecord(providerObj.models)) return;
    const modelMap = new Map<string, OpenCodeProviderModel>();
    for (const [modelId, modelObj] of Object.entries(providerObj.models)) {
      if (!checkIsRecord(modelObj)) {
        modelMap.set(modelId, { variants: [], contextWindowTokens: null });
        continue;
      }
      modelMap.set(modelId, {
        variants: getOpenCodeModelVariants(modelObj),
        contextWindowTokens: getOpenCodeModelContextWindowTokens(modelObj),
      });
    }
    out.providers.set(providerId, modelMap);
  };

  const providersField = raw.providers;
  if (Array.isArray(providersField)) {
    for (const item of providersField) {
      if (checkIsRecord(item) && typeof item.id === 'string') collect(item.id, item);
    }
  } else if (checkIsRecord(providersField)) {
    for (const [id, value] of Object.entries(providersField)) {
      collect(id, value);
    }
  }
  return out;
}

/** Ask the CLI which models a login offers; `null` when it gives no answer. */
async function lookUpModels(profile: OpenCodeProfile | undefined): Promise<string[] | null> {
  try {
    // No shell: a path with spaces (Windows' `C:\\Program Files\\…`) stays one argument; a `.cmd` shim is launched as such.
    const modelsLaunch = getToolLaunch(getToolCommand('opencode'), ['models']);
    const { stdout } = await execFileAsync(modelsLaunch.command, modelsLaunch.args, {
      timeout: 10000,
      env: profile ? getOpenCodeProfileEnv(getOpenCodeChildEnv(), profile) : getOpenCodeChildEnv(),
      windowsVerbatimArguments: modelsLaunch.windowsVerbatimArguments,
    });
    return stdout.trim().split('\n').filter(line => line.includes('/'));
  } catch (e) {
    console.log(`[OpenCode] Failed to fetch models:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/** The look-up under way of a login, or a new one; what it finds is remembered, unless the login's list was forgotten meanwhile. */
function shareModelLookup(cacheKey: string, profile: OpenCodeProfile | undefined): Promise<string[] | null> {
  const underWay = modelLookups.get(cacheKey);
  if (underWay !== undefined) return underWay;
  const lookup = lookUpModels(profile).then((models) => {
    if (modelLookups.get(cacheKey) !== lookup) return models;
    modelLookups.delete(cacheKey);
    if (models !== null && models.length > 0) {
      modelsCache.set(cacheKey, { models, time: Date.now() });
      if (!profile) console.log(`[OpenCode] Fetched ${models.length} models from CLI`);
    }
    return models;
  });
  modelLookups.set(cacheKey, lookup);
  return lookup;
}

/**
 * @description The models a login offers (`opencode models` under its environment), remembered for 5 minutes. With `maxAgeMs` the
 * answer is no older than that, and a login that gives none offers nothing: a list remembered from before is no answer then.
 */
async function fetchAvailableModels(profile?: OpenCodeProfile, maxAgeMs?: number): Promise<string[]> {
  const cacheKey = profile?.id ?? storeModelsCacheKey;
  const remembered = modelsCache.get(cacheKey);
  if (remembered && Date.now() - remembered.time < (maxAgeMs ?? modelsCacheTtlMs)) return remembered.models;
  const models = await shareModelLookup(cacheKey, profile);
  if (models !== null) return models;
  return profile || maxAgeMs !== undefined ? [] : modelsCache.get(cacheKey)?.models ?? [];
}

/**
 * @description Resolve model input to provider/modelId format.
 * Accepts full format (provider/model) or partial query to search in available models.
 */
async function resolveModelId(input: string, models: string[]): Promise<{ providerID: string; modelID: string } | null> {
  const trimmed = input.trim();
  
  // If already in provider/model format, validate it exists
  const slashIndex = trimmed.indexOf('/');
  if (slashIndex > 0) {
    const providerID = trimmed.slice(0, slashIndex);
    const modelID = trimmed.slice(slashIndex + 1);
    // Check if model exists in available list
    const exists = models.some(m => m.toLowerCase() === trimmed.toLowerCase());
    if (exists || models.length === 0) {
      return { providerID, modelID };
    }
    // Model not in list, but might be valid - allow it with warning
    console.log(`[OpenCode] Model "${trimmed}" not in available list, using anyway`);
    return { providerID, modelID };
  }
  
  // Search by partial match
  const found = findModelByQuery(trimmed, models);
  if (found) {
    const foundSlash = found.indexOf('/');
    return {
      providerID: found.slice(0, foundSlash),
      modelID: found.slice(foundSlash + 1),
    };
  }
  
  return null;
}

export class OpenCodeAdapter extends EventEmitter implements AgentAdapter {
  readonly name = 'opencode';
  readonly label = 'OpenCode';

  /**
   * `summarize` produces a real assistant message, which rides the SSE stream into
   * the topic as agent output marked `isCompactionSummary` — so the bot must not
   * post its own copy of the summary here, or the operator would read it twice.
   */
  readonly streamsCompactionSummary = true;
  readonly isStartTextTakenOnFreshStart = true;

  /**
   * Map of serialised `SessionKey` (`"<chatId>:<threadId>"`) → live session.
   * Keyed by string rather than `SessionKey` object so map lookups work — JS
   * `Map` compares object identity, not structural equality.
   */
  private sessions: Map<string, OpenCodeSession> = new Map();
  /**
   * The compactions the SERVER started that completed in each conversation (`session.compacted` with no bot compaction open), by
   * conversation key: `AgentAdapter.getOwnCompactionCount`. Kept beside the sessions, not on them — a session object that is re-created
   * (a server restart that restores it) would start the count over. Dropped with the session ({@link dropSession}).
   */
  private ownCompactionCounts = new Map<string, number>();
  /**
   * The prompts of each topic taken and not posted yet, by conversation key, oldest first: what a stop (`/esc`, `/c`, `/quit`, `/new`)
   * still keeps from the agent ({@link stopPrompts}). Kept beside the sessions and never dropped with one: a prompt can outwait its
   * session object, and a restore after a server restart, which drops it too, is no stop.
   */
  private readonly promptsNotPosted = new Map<string, Set<TakenPrompt>>();
  /** The summary whose skills-given-twice note was told last, by conversation key: a compaction's note is told once. Dropped with the session. */
  private readonly skillsNoteSummaryIds = new Map<string, string>();
  /** Where the bot's compaction plugin leaves its skills-given-twice notes (beside the plugin folder it is installed in). */
  private readonly skillsGivenTwiceDir = getOpenCodeSkillsGivenTwiceDir(resolveOpenCodeGlobalPluginDir(process.env));

  /**
   * The ONE `/global/event` SSE stream for the whole adapter (plan 2026-06-17).
   * It multiplexes every project instance's events, each tagged with a top-level
   * `directory` field, so a single reader parses each event once and routes it
   * by envelope `directory` + `sessionID`. Opened when the FIRST active session
   * (any folder) appears, closed when the LAST one goes away. `null` while no
   * session is active.
   */
  private globalStream: SseStreamState | null = null;

  /**
   * Directories whose OpenCode instance already has the bot's scheduler MCP
   * server registered for the CURRENT server generation (plan 2026-06-17 S3).
   * Registration is now per directory on session start (decoupled from the
   * stream, which is no longer per-folder); the Set gates it to once per
   * directory per generation and is cleared on `restartServer` so each dir is
   * re-registered after the server (and its in-memory MCP table) restarts.
   */
  private registeredSchedulerMcpDirs: Set<string> = new Set();

  /**
   * Directories whose scheduler-MCP job — the bot's registration, or the config read that tells whose a `connected` charness is — is
   * waiting for a retry: the number of retries already scheduled, the pending timer (null while the retry itself runs) and what is
   * pending (the wording of its log lines). Forgotten only when the job is done (`registerSchedulerMcpForDirectory` after its POST, the
   * reconcile's `connected` branch once the config is read); a step that fails keeps the entry and its count, so the retries stay bounded.
   */
  private schedulerMcpRetries: Map<string, { attempt: number; timer: NodeJS.Timeout | null; pending: SchedulerMcpPending }> = new Map();

  /**
   * Per folder, whether the operator's own OpenCode config (`opencode.json`, project or global) defines the bot's server name: a server
   * there is not the bot's, whatever the status map says. Read once per folder and server generation
   * (see {@link readIsBotMcpNameInConfig}). Dropped where the registrations it explains are: a server restart, an instance recreate.
   */
  private isBotMcpNameInConfigByDirectory: Map<string, boolean> = new Map();

  /**
   * child sessionID → parent sessionID, learned from `session.updated` events.
   * OpenCode runs subagents (e.g. `@explore`) in child sessions whose SSE
   * events carry the child id; this map routes them back to the topic bound to
   * the parent. Bounded by `maxTrackedSessionLineageEntries`.
   */
  private sessionLineage: Map<string, string> = new Map();

  /** Events of sessions no topic is known to hold: kept until the server or the boot tells whose they are. */
  private readonly ownerlessEvents = new OpenCodeOwnerlessEvents<OpenCodeSseEvent>({
    childToParent: this.sessionLineage,
    noteParent: (childId, parentId) => this.recordSessionLineageLink(childId, parentId),
    readParentId: (sessionId) => this.readParentSessionId(sessionId),
    checkHasOwner: (sessionId) => this.resolveEventOwnerKey(sessionId) !== null,
    dispatch: (event) => this.dispatchToOwner(event),
    noteDropped: (sessionId, event) => {
      // Throttled per (event type, session): an orphaned session's delta firehose would flood the log (B19).
      if (criticalSseEventTypes.has(event.type)) this.logSseDropOncePerWindow(event.type, sessionId);
    },
    noteKeptEventLetGo: () => this.scheduleOpenRequestsRead(),
  });
  private openRequestsReadTimer: NodeJS.Timeout | null = null;

  /**
   * Last diag-log timestamp per `"<eventType>|<eventSessionId>"`, so a flood of
   * dropped events for an orphaned session logs at most once per
   * `sseDropLogThrottleMs` instead of once per delta per bound thread (B19).
   */
  private sseDropLogThrottle: Map<string, number> = new Map();

  private baseUrl: string;
  private readonly profileServer?: ReturnType<typeof createOpenCodeProfileServer>;
  private profileProvidersCache?: { config: ParsedProvidersConfig; time: number };
  private profileProviderCatalogCache?: { catalog: OpenCodeProviderCatalog; time: number };

  /**
   * Grace period (ms) the fallback rename waits for opencode's native
   * auto-title before stepping in. Instance field (initialised from
   * {@link fallbackRenameGraceMs}) purely so the naming test can drive it to 0
   * and assert the PATCH path deterministically — production never changes it.
   */
  private fallbackRenameGraceMs = fallbackRenameGraceMs;

  /**
   * @description Per-key start/stop serialisation queue (audit S8 / #13).
   * Two near-simultaneous `startSession(key, …)` calls otherwise both
   * progress through `POST /session`; the second's `stopSession(key)`
   * (line 529) clears whatever the first inserted into `this.sessions`,
   * but the losing thread still has its SSE stream and a server-side
   * session id with no owner.
   */
  private lifecycleChains: Map<string, Promise<unknown>> = new Map();

  /** Number of in-flight optional history reads used to hydrate `/status` metadata. */
  private runtimeContextHydrationCount = 0;

  /** Callers waiting for one of the bounded runtime-context hydration slots. */
  private runtimeContextHydrationWaiters: (() => void)[] = [];

  /**
   * The server restart in progress, `null` when none: a second caller shares it
   * instead of starting another, and a prompt sent meanwhile waits for it
   * ({@link sendPromptAsync}) rather than posting to a server that is down.
   */
  private serverRestart: Promise<boolean> | null = null;

  /**
   * The installManager calls of an attempt to bring the server up and its retry
   * schedule. Instance fields (initialised from the module defaults) only so the
   * tests can fail attempts and shrink the pauses — production never changes them.
   */
  private serverRestartOps: OpenCodeServerRestartOps = defaultOpenCodeServerRestartOps;
  /** The boot step said once why it leaves the running server alone (`replaceMislaunchedServer`). */
  private isMislaunchedServerSkipAnnounced = false;
  /** The pending look again of {@link replaceMislaunchedServer} at a server a working session kept it from replacing. */
  private mislaunchedServerRecheckTimer: NodeJS.Timeout | null = null;
  /** Instance field only so a test can shorten it; production keeps {@link mislaunchedServerRecheckDelayMs}. */
  private mislaunchedServerRecheckDelayMs = mislaunchedServerRecheckDelayMs;
  private serverRestartRetryDelaysMs: readonly number[] = openCodeServerRestartRetryDelaysMs;
  private serverRestartRetryBudgetMs = openCodeServerRestartRetryBudgetMs;
  /** Since this start of the bot ({@link checkHasServerAnswered}). */
  private hasServerAnswered = false;

  /**
   * @description A test instance's shorter bound on the retries that bring the server up (`CHARNESS_TEST_TIMINGS`,
   * wired by `createAdapter.registerOpenCodeServerUpBudgetMs`); production keeps {@link openCodeServerRestartRetryBudgetMs}.
   */
  setServerRestartRetryBudgetMs(budgetMs: number): void {
    this.serverRestartRetryBudgetMs = budgetMs;
  }

  /**
   * Per-thread display-prefs reader, injected by the bot at boot via
   * `createAdapter.registerDisplayPrefsReader` (S4). DELIBERATE deviation from
   * the S2/S3 "adapter stays mode-agnostic" pattern: the sub-agent branch
   * decides WHAT to accumulate (non-`full` = refresh a status, `full` = stream
   * into the separate child accumulator), which cannot be deferred to the
   * bot's render time. `null` until wired → reads fall back to all-`minimal`.
   */
  private displayPrefsReader: DisplayPrefsReader | null = null;

  /** @description Inject the per-thread display-prefs reader (see the field's JSDoc). */
  setDisplayPrefsReader(reader: DisplayPrefsReader): void {
    this.displayPrefsReader = reader;
  }

  /** Per-thread locale reader, injected at boot via `createAdapter.registerThreadLocaleReader`. */
  private threadLocaleReader: ThreadLocaleReader | null = null;

  /** @description Inject the per-thread locale reader (for adapter-side `t(...)` calls). */
  setThreadLocaleReader(reader: ThreadLocaleReader): void {
    this.threadLocaleReader = reader;
  }

  /** @description Run `fn` inside the thread's locale context so `t(...)` resolves correctly. */
  private tl<T>(key: SessionKey, fn: () => T): T {
    return runWithLocale(this.threadLocaleReader?.(key) ?? defaultLocale, fn);
  }

  /**
   * Per-thread seen-watermark writer, injected by the bot at boot via
   * `createAdapter.registerSeenWatermarkWriter`. Called at turn end
   * (`session.idle`) to persist how far the live relay had shown the record.
   * `null` until wired → {@link advanceSeenWatermark} is a no-op.
   */
  private seenWatermarkWriter: SeenWatermarkWriter | null = null;

  /** How far each topic has been shown its agent's answer (`createAdapter.registerShownAnswers`). */
  private shownAnswers: ShownAnswersOfTopic<SessionKey> | null = null;

  /** @description Inject the per-thread seen-watermark writer (see the field's JSDoc). */
  setSeenWatermarkWriter(writer: SeenWatermarkWriter): void {
    this.seenWatermarkWriter = writer;
  }

  setShownAnswers(shownAnswers: ShownAnswersOfTopic<SessionKey>): void {
    this.shownAnswers = shownAnswers;
  }

  /** @description Advance the persisted seen-watermark for `key` (no-op until the
   * writer is wired). Skips a watermark with no anchor id so the bot's recap
   * cleanly falls back to its no-count path. */
  private advanceSeenWatermark(key: SessionKey, watermark: SeenWatermark): void {
    if (watermark.opencodeMessageId === undefined) return;
    this.seenWatermarkWriter?.(key, watermark);
  }

  /** @description Resolve the thread's full display prefs, defaulting every
   * field to `minimal` for any read before the bot wires the reader at boot. */
  private getDisplayPrefs(key: SessionKey): ResolvedThreadDisplayPrefs {
    return this.displayPrefsReader?.(key) ?? getDefaultDisplayPrefs();
  }

  /** @description Resolve the thread's `/subagent` mode (the only pref the
   * OpenCode adapter consults today), via the full prefs reader. */
  private getSubagentMode(key: SessionKey): DisplayVerbosityMode {
    return this.getDisplayPrefs(key).subagent;
  }

  constructor(private readonly profile?: OpenCodeProfile) {
    super();
    // Audit S7 / #34: SSRF guard on OPENCODE_URL before any fetch runs.
    this.baseUrl = getValidatedOpenCodeUrl(process.env.OPENCODE_URL || defaultOpenCodeUrl);

    // Listen for unexpected server crashes (OOM kill, segfault, etc.)
    if (profile) {
      // A server adopted after boot with another skills setting is replaced once idle, not only by the boot repairs (final review 2 W1).
      const server = createOpenCodeProfileServer(profile, () => this.handleServerCrash(null, null), () => { void this.replaceMislaunchedServer(); });
      this.profileServer = server;
      this.serverRestartOps = {
        ...defaultOpenCodeServerRestartOps,
        checkIsServerRunning: async () => server.checkIsRunning(),
        ensureServer: server.ensure,
        restartServer: server.restart,
      };
    } else onOpenCodeServerExit((code, signal) => {
      console.error(`[OpenCode] Server crashed unexpectedly: code=${code}, signal=${signal}`);
      this.handleServerCrash(code, signal);
    });
  }

  private restoreSavedModel(key: SessionKey, session: OpenCodeSession, emitOutput: boolean): boolean {
    const saved = loadSavedModel(key);
    if (!saved) return false;

    const label = `${saved.providerID}/${saved.modelID}`;
    session.currentModelLabel = label;
    session.modelOverride = saved;
    session.isModelInfoShown = true;
    console.log(`[OpenCode] Restored saved model: ${label}`);
    if (emitOutput) this.emit('output', key, `Model: ${label}`);
    return true;
  }

  /**
   * @description Handle unexpected server process death: restart it. The topics
   * hear nothing unless it matters to them — a turn that was in flight, a session
   * the new server no longer has, or a restart that failed ({@link restartServer}).
   * SSE reconnect loop will detect the restart and recover automatically.
   */
  private handleServerCrash(code: number | null, signal: string | null): void {
    const reason = code === 137 ? 'out of memory (OOM killed)' :
      signal ? `signal ${signal}` : `exit code ${code}`;
    console.error(`[OpenCode] Server stopped (${reason}), restarting it`);
    void this.restartServer();
  }

  /**
   * @description Restart the OpenCode server process. A restart already in
   * progress is shared: its result is the caller's.
   */
  private restartServer(force = false): Promise<boolean> {
    if (this.serverRestart) {
      console.log(`[OpenCode] Server restart already in progress, waiting for it`);
      return this.serverRestart;
    }
    const restart = this.runServerRestart(force).finally(() => {
      if (this.serverRestart === restart) this.serverRestart = null;
    });
    this.serverRestart = restart;
    return restart;
  }

  /**
   * @description The body of {@link restartServer}. Bringing the server back is
   * retried ({@link ensureServerWithRetries}) and silent: a topic whose session
   * is restored hears about it only when its turn was in flight — that reply is
   * lost and has to be asked again.
   */
  private async runServerRestart(force: boolean): Promise<boolean> {
    // Read before the restore loop: resuming rebuilds every session object.
    const turnInFlightKeys = new Set(
      Array.from(this.sessions.entries()).filter(([, session]) => session.isActive && session.isBusy).map(([k]) => k),
    );
    try {
      await this.ensureServerWithRetries(force ? 'replace' : 'adopt');

      // Close the global stream up front: its reader points at the crashed
      // server's connection. The resume loop below re-opens the (idempotent)
      // single stream via connectSse (plan 2026-06-17 S4). Without this the
      // stale reader would only self-heal later via the stall watchdog —
      // closing here makes recovery deterministic and tied to the restart.
      this.closeGlobalStream();
      // The restarted server has a fresh, empty MCP table, so every directory's scheduler-MCP registration died with the old
      // generation: `ensureServerWithRetries` has dropped the gate (see `dropServerGenerationState`), so connectSse re-registers each
      // still-active directory on resume.

      // OpenCode persists sessions to disk, so the restarted server still
      // knows the previous session ids — that's the basis of this recovery.
      // For each in-memory session that was active, re-resume the SAME id
      // (verify it on the new server, rebuild the session object, reconnect
      // SSE) via the normal resume path. Only if the id is genuinely gone
      // (e.g. GET /session/:id 404) do we fall back to teardown. Take a
      // snapshot first so the resume/teardown loop can mutate `this.sessions`.
      const snapshot = Array.from(this.sessions.entries());
      for (const [k, session] of snapshot) {
        if (!session.isActive) continue;
        const { key: sessionKey, sessionId, workDir } = session;
        try {
          // resumeSessionInner is the lock-free body; we acquire the per-key
          // lifecycle lock here exactly like the public resumeSession does, so
          // the lock is taken once (no double-acquire from the crash handler).
          await this.withLifecycleLock(k, () => this.resumeSessionInner(sessionKey, workDir, sessionId));
          if (turnInFlightKeys.has(k)) {
            this.emit('output', sessionKey, this.tl(sessionKey, () => t('openCodeServer.restartedSessionRestoredNotice')));
          }
        } catch (e) {
          // The id is gone on the restarted server (or resume otherwise
          // failed). Tear the session down and notify, same as before. Emit
          // `closed` so downstream (bot.ts, wired through createAdapter.ts)
          // wipes the persisted session id too — otherwise the next bot
          // restart would try to resume an id the server no longer has.
          console.error(`[OpenCode] Could not restore session ${sessionId} after restart:`, e);
          this.emit('output', sessionKey, this.tl(sessionKey, () => t('openCodeServer.restartedSessionLostNotice')));
          this.stopSessionInner(sessionKey);
          this.emit('closed', sessionKey);
          // Defensive: stopSessionInner deletes from `this.sessions`, but
          // emit order matters for downstream cleanup races.
          this.dropSession(k);
        }
      }
      return true;
    } catch (e) {
      // The technical detail stays in the log; the topic gets one short
      // localized line — a raw exception (`spawn opencode ENOENT`) tells the
      // person in the topic nothing they can act on.
      console.error(`[OpenCode] Server restart failed, giving up:`, e);
      // Notify threads about the failure and tear them down
      // Take a snapshot first so we can safely mutate `this.sessions` inside the loop.
      const snapshot = Array.from(this.sessions.entries());
      for (const [k, session] of snapshot) {
        if (session.isActive) {
          this.emit('output', session.key, this.tl(session.key, () => t('agent.serverUnavailableNotice', { label: this.label })));
          // Mark session as inactive — no point keeping it alive
          session.isActive = false;
          // This teardown bypasses stopSessionInner, so the replacement bound
          // has to be dropped here or it outlives the session it belonged to.
          this.clearProviderRetryReplacementStartTimer(session);
          this.dropSession(k);
          this.emit('stopped', session.key);
        }
      }
      return false;
    }
  }

  /**
   * @description The ONE way the adapter brings the server up — a restart, a
   * session start or resume, the provider sign-in: each attempt first makes sure
   * the binary is installed, then starts (or adopts) the server per `mode`; a
   * failed attempt is retried on the {@link openCodeServerRestartRetryDelaysMs}
   * pauses within {@link openCodeServerRestartRetryBudgetMs}. `onStep` tells a
   * waiting person what is happening (a start or resume; a restart passes none
   * and stays silent). Throws {@link AgentBackendUnavailableError} once the
   * retries are used up — the attempts' errors stay in the log.
   */
  private async ensureServerWithRetries(mode: OpenCodeServerEnsureMode, onStep?: (step: OpenCodeServerEnsureStep) => void): Promise<void> {
    const firstAttemptStartedAt = Date.now();
    for (let retryIndex = 0; ; retryIndex++) {
      try {
        if (mode === 'ifDown' && await this.serverRestartOps.checkIsServerRunning()) {
          this.hasServerAnswered = true;
          return;
        }
        console.log(`[OpenCode] Bringing the server up (${mode}, attempt ${retryIndex + 1})...`);
        if (!this.serverRestartOps.checkIsInstalled()) {
          console.log(`[OpenCode] opencode binary not found, installing it first...`);
          if (retryIndex === 0) onStep?.('installing');
          await this.serverRestartOps.installTool();
        }
        if (retryIndex === 0) onStep?.('starting');
        if (mode === 'replace') await this.serverRestartOps.restartServer();
        else await this.serverRestartOps.ensureServer();
        console.log(`[OpenCode] Server is up`);
        this.hasServerAnswered = true;
        this.dropServerGenerationState();
        return;
      } catch (e) {
        const delayMs = getOpenCodeServerRestartRetryDelayMs(
          retryIndex,
          Date.now() - firstAttemptStartedAt,
          this.serverRestartRetryDelaysMs,
          this.serverRestartRetryBudgetMs,
        );
        if (delayMs === null) {
          console.error(`[OpenCode] The server could not be brought up after ${retryIndex + 1} attempts:`, e);
          throw new AgentBackendUnavailableError(this.label, e);
        }
        console.warn(
          `[OpenCode] Attempt ${retryIndex + 1} to bring the server up failed, retrying in ${Math.round(delayMs / 1000)}s:`,
          e instanceof Error ? e.message : e,
        );
        await sleep(delayMs);
      }
    }
  }

  checkHasServerAnswered(): boolean {
    return this.hasServerAnswered;
  }

  bringServerUp(): Promise<void> {
    return this.ensureServerWithRetries('ifDown');
  }

  /**
   * @description Forget what the bot learned about the previous OpenCode server: its runtime MCP registrations (the gate) and its
   * folders' configs. Called wherever a server was actually brought up — a restart, a session start or resume that found it down, the
   * provider sign-in — because each of those can start a new generation with an EMPTY MCP table, and a gate that still says "registered"
   * would leave every folder it names without the bot's tools until the next worker start. (A server that was already running is used
   * as it is and nothing is dropped; a fresh worker process starts with both empty.)
   */
  private dropServerGenerationState(): void {
    this.profileProvidersCache = undefined;
    this.profileProviderCatalogCache = undefined;
    if (this.profile) forgetModelList(this.profile.id);
    this.registeredSchedulerMcpDirs.clear();
    this.isBotMcpNameInConfigByDirectory.clear();
  }

  /**
   * @description {@link ensureServerWithRetries} for a session start or resume of
   * `key`: the server is brought up only when it is down, and the topic is told
   * (in its language) that OpenCode is being installed or started.
   */
  private ensureServerForSession(key: SessionKey): Promise<void> {
    return this.ensureServerWithRetries('ifDown', (step) => {
      const noticeKey = step === 'installing' ? 'openCodeServer.installingNotice' : 'openCodeServer.startingNotice';
      this.emit('output', key, this.tl(key, () => t(noticeKey)));
    });
  }

  /**
   * @description Reload credentials written by the out-of-band `opencode auth
   * login` CLI. The CLI updates auth.json directly, but a running OpenCode
   * server retains its prior provider credential in memory until restarted.
   * Reuses the normal restart + active-session restoration path.
   */
  async reloadProviderAuth(): Promise<boolean> {
    // A new sign-in may offer other models: the login's list is read again, OpenCode's own login's too.
    forgetModelList(this.profile?.id ?? storeModelsCacheKey);
    if (this.profileServer && !this.profileServer.checkIsRunning()) return true;
    return this.restartServer(true);
  }

  /**
   * @description Stop a named login's server for good — the account is being removed and no topic runs on it any more. The
   * shared server's adapter has nothing to stop.
   */
  async stopProfileServer(): Promise<void> {
    await this.profileServer?.stop();
  }

  private getServerUrl(): string {
    if (!this.profileServer) return this.baseUrl;
    const url = this.profileServer.getEndpoint();
    if (!url) throw new Error('OpenCode account server is not running');
    return url;
  }

  private getServerAuthHeaders(): Record<string, string> {
    return this.profileServer ? this.profileServer.getHeaders() : getOpenCodeServerAuthHeaders();
  }

  /** @description Read per request: every server generation the bot starts has a password of its own. */
  private getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...this.getServerAuthHeaders(),
    };
  }

  private async apiRequest<T>(
    method: string,
    urlPath: string,
    body?: unknown,
    options?: { signal?: AbortSignal; isWithoutTimeout?: boolean },
  ): Promise<T> {
    const url = `${this.getServerUrl()}${urlPath}`;
    // Audit S7 / #12: every fetch carries a timeout so a saturated server can
    // never park a request forever (B18). An external `AbortSignal` (e.g. tied
    // to session lifetime) is COMPOSED with the timeout via `AbortSignal.any`
    // (Node 22+) — the previous `options?.signal ?? timeoutSignal` SILENTLY
    // dropped the timeout whenever a caller passed its own signal, so such a
    // request could hang indefinitely. `isWithoutTimeout` is for the one call that
    // answers only when a model has finished; its caller watches the server instead.
    const signals = [
      ...(options?.signal ? [options.signal] : []),
      ...(options?.isWithoutTimeout ? [] : [AbortSignal.timeout(apiRequestTimeoutMs)]),
    ];
    const signal = AbortSignal.any(signals);
    const requestInit: RequestInit = {
      method,
      headers: this.getHeaders(),
      signal,
    };
    if (body !== undefined) {
      requestInit.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetch(url, requestInit);
    } catch (e) {
      // `e instanceof DOMException && e.name === 'TimeoutError'` is the
      // AbortSignal.timeout path; treat it like a connection failure so
      // the user gets a friendly hint, not a stack trace.
      if (e instanceof DOMException && e.name === 'TimeoutError') {
        throw new Error(`OpenCode request timed out after ${apiRequestTimeoutMs}ms (${method} ${urlPath})`);
      }
      // Node's fetch wraps low-level errors in a TypeError with `.cause`
      // holding the underlying ErrnoException. Only `'cause' in e` is a
      // reliable check (TypeScript narrows `cause` to `unknown` even on
      // TypeError in Node's lib types).
      const causeUnknown = (e as { cause?: unknown }).cause;
      const cause = causeUnknown && typeof causeUnknown === 'object' && 'code' in causeUnknown
        ? (causeUnknown as { code?: string })
        : null;
      if (cause?.code === 'ECONNREFUSED') {
        throw new Error(`OpenCode server not available at ${this.getServerUrl()}. Is "opencode serve" running?`);
      }
      throw new Error(`OpenCode server connection failed (${this.getServerUrl()}): ${getOpenCodeErrorMessage(e)}`, { cause: e });
    }

    // prompt_async returns 204 with no body
    if (response.status === 204) {
      return undefined as T;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new OpenCodeApiStatusError(response.status, `OpenCode API ${method} ${urlPath} failed: ${response.status} ${getOpenCodeErrorMessage(getOpenCodeRefusalWithoutSentValue(errorText))}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      return await response.json() as T;
    }
    // Audit S7 / #35: undici keeps the socket open until the body is
    // drained. Even when we discard it, we must read it.
    await response.text().catch(() => '');
    return undefined as T;
  }

  /**
   * @description Serialise start/stop ops per key. Returns the queued
   * promise so callers still see the original result/throw. Audit S8.
   */
  private withLifecycleLock<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleChains.get(k);
    const run = async (): Promise<T> => {
      if (prev) { try { await prev; } catch { /* swallow predecessor failures */ } }
      return fn();
    };
    const current = run();
    const tracked: Promise<unknown> = current.then(() => undefined, () => undefined);
    this.lifecycleChains.set(k, tracked);
    return current.finally(() => {
      if (this.lifecycleChains.get(k) === tracked) this.lifecycleChains.delete(k);
    });
  }

  async startSession(key: SessionKey, workDir: string, args?: string, _sessionId?: string, claimArgs?: () => boolean): Promise<void> {
    // OpenCode's session id is server-assigned via POST /session, so an
    // externally-supplied sessionId is not honoured here. The bot keeps the
    // mapping `SessionKey → opencodeSessionId` in state.json (plan §13.19) so
    // resumes after a restart go through `resumeSession()`, not startSession.
    const k = keyToString(key);
    await this.waitForServerRestart();
    return this.withLifecycleLock(k, async () => {
      await this.stopSessionInner(key);
      await this.ensureServerForSession(key);

      console.log(`[OpenCode] Starting session for ${k} in ${workDir}`);

      try {
        // R1 (verified live 2026-06-04): a session created WITHOUT a title is
        // auto-named by opencode from its first prompt's LLM turn — nicer than
        // a raw snippet and it ignores the glued thread-context preamble. A
        // session created WITH a title is treated as user-set and NEVER
        // auto-renamed, which is exactly why the old `Telegram session <k>`
        // default left every session stuck. So only pass a title for the
        // explicit `/opencode <args>` case (explicit title, no auto-rename).
        const createBody: Record<string, unknown> = {};
        if (args) createBody.title = args;
        // The bound folder IS the agent's working directory: create the session
        // in that folder's project instance (`?directory=`) so its cwd/tools are
        // scoped there. Without it the server falls back to its serve-cwd default
        // instance and the agent runs outside the topic's folder.
        const apiSession = await this.apiRequest<OpenCodeApiSession>(
          'POST',
          buildDirectoryScopedPath('/session', workDir),
          createBody,
        );

        const session: OpenCodeSession = {
          key,
          sessionId: apiSession.id,
          workDir,
          isActive: true,
          currentResponseText: '',
          lastEmittedLength: 0,
          outputTimer: null,
          compactionSummaryMessageId: null,
          isBotCompactionInFlight: false,
          botCompactionOutcome: null,
          promptsHeldByCompaction: [],
          botCompactionSummaryMessageId: null,
          resumedAtMs: null,
          textProgress: new OpenCodeTextProgress(),
          isMissedTextTold: false,
          missedSummaryMessageId: null,
          wholeSummaryMessageId: null,
          unprovenSummaryParts: null,
          heldEvents: null,
          responseMessageId: null,
          isResponseCompactionSummary: false,
          childResponseText: '',
          childLastEmittedLength: 0,
          childOutputTimer: null,
          activeSubagentTitle: null,
          isModelInfoShown: false,
          modelOverride: null,
          currentModelLabel: null,
          latestParentRuntimeContext: null,
          parentAssistantObservationVersion: 0,
          partTypes: new Map(),
          statusDebounceTimer: null,
          pendingStatus: null,
          isSendFailureLatestStatus: false,
          reasoningText: '',
          reasoningStartedAt: null,
          reasoningTimer: null,
          emittedToolResultPartIds: new Set(),
          pendingQuestion: null,
          effortLevel: loadSavedEffort(key),
          isBusy: false,
          awaitingTurnResponse: false,
          sawTurnActivity: false,
          midTurnAnswerWatch: createIdleMidTurnAnswerWatch(),
          isAbortIdlePending: false,
          midTurnWatchedMessageId: null,
          newestMessageId: null,
          newestAnswerParentId: null,
          assistantMessageParentIds: new Map(),
          handledTurnErrorTexts: new Set(),
          unconsumedInputCount: 0,
          seenUserMessageIds: new Set(),
          providerRetrySignature: null,
          isAwaitingModelAfterProviderRetryAbort: false,
          isAwaitingProviderRetryAbortIdle: false,
          isAwaitingProviderRetryReplacementStart: false,
          providerRetryReplacementStartTimer: null,
          providerRetryAbortPromise: null,
          isCompacting: false,
          busyChildSessionIds: new Set(),
          // No assistant turn has finished yet — the seen-watermark anchor is
          // set on the first `session.idle` after a turn completes.
          lastMessageId: undefined,
          // Only untitled (no-args) sessions are eligible for the bot-side
          // fallback rename; an explicit `args` title is user-set and final.
          isAutoNamePending: !args,
        };

        this.detachDuplicateSessionOwners(k, session.sessionId);
        this.sessions.set(k, session);
        this.connectSse(key);
        // Ready BEFORE model resolution (B18): a busy server can stall
        // GET /config for tens of seconds, and the topic showed no "ready"
        // reply meanwhile. The session exists and SSE is live the moment we
        // get here, so announce readiness now and resolve the model after.
        this.emit('started', key);

        // Resolve the model after readiness so a slow /config can never gate
        // the ready reply. SILENT (emitOutput=false), like `resumeSession`: the
        // bot's own `agent.ready` notice already names the resolved model (it
        // reads `getCurrentModel` after `startSession` returns), so emitting a
        // standalone `Model: <label>` line here posted a SECOND message for
        // every `/new` / `/opencode` start. Resolution itself must still run —
        // it populates `modelOverride`/`currentModelLabel` for that notice, for
        // `/effort`, and for the prompt body. A transient `/config` failure
        // leaves `isModelInfoShown` false, so the first assistant message still
        // corrects the label out loud (B9 unchanged).
        await this.fetchModelInfo(key, false);

        // Seed the bot's default reasoning effort (xhigh, clamped to the now
        // resolved model's variants) UNLESS the thread already has an explicit
        // /effort pref — the model ref is resolved by fetchModelInfo above.
        await this.applyDefaultEffortIfUnset(key);

        // If args provided, send as first message. After fetchModelInfo so the
        // resolved model override rides the prompt body.
        if (args && claimArgs?.() !== false) {
          this.sendPromptAsync(key, args);
        }
      } catch (e) {
        console.error(`[OpenCode] Failed to start session:`, e);
        throw e;
      }
    });
  }

  stopSession(key: SessionKey): void {
    // Public API contract: stop is fire-and-forget. We still queue it on
    // the lifecycle chain so an in-flight start finishes first.
    const k = keyToString(key);
    this.stopPrompts(key);
    void this.withLifecycleLock(k, () => this.stopSessionInner(key));
  }

  async stopSessionAndWait(key: SessionKey): Promise<void> {
    this.stopPrompts(key);
    await this.withLifecycleLock(keyToString(key), () => this.stopSessionInner(key));
  }

  /** Lock-free body of `stopSession`; safe to call from start/resume paths
   * that already hold the lifecycle lock. */
  private async stopSessionInner(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    const session = this.sessions.get(k);
    if (!session) return;

    console.log(`[OpenCode] Stopping session for ${k}`);

    session.isActive = false;

    if (session.outputTimer) {
      clearTimeout(session.outputTimer);
      session.outputTimer = null;
    }
    // Same teardown for the child (sub-agent) debounce — a late fire would
    // emit a marked chunk to a thread that just announced `stopped`.
    if (session.childOutputTimer) {
      clearTimeout(session.childOutputTimer);
      session.childOutputTimer = null;
    }
    // Audit S8 / #11: previously the status timer kept firing after
    // `stopSession`, emitting transient `status` events to a thread that
    // had just announced `stopped`.
    if (session.statusDebounceTimer) {
      clearTimeout(session.statusDebounceTimer);
      session.statusDebounceTimer = null;
    }
    // Same rationale: a live `thinking` debounce timer must not fire (emitting a
    // stale "thinking …" frame) after the session announced `stopped`.
    if (session.reasoningTimer) {
      clearTimeout(session.reasoningTimer);
      session.reasoningTimer = null;
    }
    // Same rationale, higher stakes: a fired replacement bound would emit
    // `noResponse` against a session that no longer exists, kicking wedge
    // recovery for a thread that was deliberately stopped.
    this.clearProviderRetryReplacementStartTimer(session);

    // Tear down the global SSE stream if this was the last active session
    // anywhere (also clears that stream's reconnect + stall timers).
    this.disconnectSse(key);

    // Abort any running generation. Audit S15: log failures instead
    // of swallowing — a 4xx here usually means the server already
    // dropped the session, which is worth surfacing.
    const abort = this.apiRequest('POST', `/session/${session.sessionId}/abort`)
      .catch(e => console.warn(`[OpenCode] abort on stopSession failed:`, e instanceof Error ? e.message : e));

    this.dropSession(k);
    this.emit('stopped', key);
    await abort;
  }

  checkIsActive(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session?.isActive ?? false;
  }

  flushPendingOutput(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    // A status still in its debounce (the question tool's own, or an earlier tool's) is older than what the bot is about to post:
    // emitted later, it would land below the post.
    if (session.statusDebounceTimer) clearTimeout(session.statusDebounceTimer);
    session.statusDebounceTimer = null;
    session.pendingStatus = null;
    // The batch window ending early: the same emit its timer makes (the emit clears the timer).
    this.emitResponseTail(key, session);
  }

  flushAllPendingOutput(): void {
    for (const session of this.sessions.values()) {
      if (session.isActive) this.emitPendingResponseTails(session.key, session);
    }
  }

  /** @description Whether a step announced in this session read the watched mid-turn message (its `parentID` is that id or a later one). */
  private checkIsWatchedMessageRead(session: OpenCodeSession): boolean {
    return [...session.assistantMessageParentIds.values()].some((parentId) => checkIsParentAtOrAfterWatchedMessage(parentId, session.midTurnWatchedMessageId));
  }

  /**
   * @description End the batch windows early: send the sub-agent's text that is waiting in its window first (it streamed earlier than
   * the parent's closing text), then the agent's; each emit clears its own timer. Nothing is reset here; the caller decides: a post
   * into the running turn keeps the buffers, while a post that starts a turn and {@link flushOutput} reset them after it. `isFinal`
   * rides the turn's last flush.
   */
  private emitPendingResponseTails(key: SessionKey, session: OpenCodeSession, isFinal = false): void {
    this.emitChildResponseTail(key, session);
    this.emitResponseTail(key, session, isFinal);
  }

  checkHasUnconsumedInput(key: SessionKey): boolean {
    // One that waits for its post (a server restart, a compaction's end) counts as well: the hand-over to another agent quotes it.
    return (this.sessions.get(keyToString(key))?.unconsumedInputCount ?? 0) > 0 || this.listPromptsNotPosted(key).length > 0;
  }

  /**
   * Count a parent-session user message the first time it shows up: OpenCode
   * re-sends `message.updated` for one message, so ids are de-duplicated (the set
   * is bounded — only recent ids can still repeat).
   */
  private noteUserMessageSeen(session: OpenCodeSession, messageId: string | undefined): void {
    if (messageId === undefined || session.seenUserMessageIds.has(messageId)) return;
    session.seenUserMessageIds.add(messageId);
    if (session.seenUserMessageIds.size > recentMessageIdsMax) {
      const oldestId = session.seenUserMessageIds.values().next().value;
      if (oldestId !== undefined) session.seenUserMessageIds.delete(oldestId);
    }
    session.unconsumedInputCount = Math.max(0, session.unconsumedInputCount - 1);
  }

  /** Remember which user message the own-session step `messageId` read (bounded: the oldest entry goes). */
  private noteAssistantMessageParent(session: OpenCodeSession, messageId: string, parentId: string): void {
    session.assistantMessageParentIds.set(messageId, parentId);
    if (session.assistantMessageParentIds.size > recentMessageIdsMax) {
      const oldestId = session.assistantMessageParentIds.keys().next().value;
      if (oldestId !== undefined) session.assistantMessageParentIds.delete(oldestId);
    }
  }

  /**
   * A delivered answer (a send tool's or `answer_request`'s completed call) of the own-session step `stepMessageId`: remembered as
   * answered in this turn (by the step's `parentID`), and the answer of the watched message when that step read it or a later user message.
   */
  private noteDeliveredAnswerStep(session: OpenCodeSession, stepMessageId: string | null | undefined): void {
    const parentId = stepMessageId ? session.assistantMessageParentIds.get(stepMessageId) : undefined;
    if (parentId === undefined) return;
    if (session.newestAnswerParentId === null || parentId > session.newestAnswerParentId) session.newestAnswerParentId = parentId;
    if (checkIsParentAtOrAfterWatchedMessage(parentId, session.midTurnWatchedMessageId)) {
      session.midTurnAnswerWatch = getWatchAfterDeliveredAnswer(session.midTurnAnswerWatch);
    }
  }

  /** The newest own-session message id shown so far (ids ascend; an id of another shape says nothing about the order). */
  private noteSessionMessageId(session: OpenCodeSession, messageId: string): void {
    if (!checkIsOpenCodeMessageId(messageId)) return;
    if (session.newestMessageId === null || messageId > session.newestMessageId) session.newestMessageId = messageId;
  }

  checkIsBusy(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return false;
    return checkIsOpenCodeSessionBusy({
      isBusy: session.isBusy,
      isCompacting: session.isCompacting,
      busyChildCount: session.busyChildSessionIds.size,
    });
  }

  sendInput(key: SessionKey, input: string, options: SendInputOptions = {}): void {
    this.sendPromptAsync(key, input, options);
  }

  sendInputUntilAccepted(key: SessionKey, input: string, options: SendInputOptions = {}): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.sendPromptAsync(key, input, options, (outcome) => {
        if (outcome instanceof Error) reject(outcome);
        else resolve(outcome === 'accepted');
      });
    });
  }

  async checkHasPostedInput(_key: SessionKey, { sessionId, messageId }: PostedInput): Promise<boolean> {
    let records: unknown;
    try {
      records = await this.apiRequest<unknown>('GET', `/session/${sessionId}/message`);
    } catch (e) {
      if (e instanceof OpenCodeApiStatusError && e.status === notFoundStatus) return false;
      throw e;
    }
    if (!Array.isArray(records)) throw new Error(`the messages of ${sessionId} came in no known shape`);
    return records.some((record: OpenCodeMessageRecord | null) => record?.info?.id === messageId);
  }

  /** Take a prompt for the topic's agent: it is posted at once, or when what holds it back is over. */
  private sendPromptAsync(key: SessionKey, text: string, options: SendInputOptions = {}, settle: TakenPrompt['settle'] = null): void {
    const prompt: TakenPrompt = {
      text,
      isMidTurnAnswerWatched: options.isMidTurnAnswerWatched === true,
      isPersonInput: options.isPersonInput === true,
      isStopped: false,
      postedMessageId: null,
      settle,
      onOutcome: options.onOutcome,
      onBeforePost: options.onBeforePost,
    };
    const keyString = keyToString(key);
    const notPosted = this.promptsNotPosted.get(keyString) ?? new Set();
    this.promptsNotPosted.set(keyString, notPosted.add(prompt));
    this.postTakenPrompt(key, prompt);
  }

  /** The prompt is posted, or never will be. */
  private forgetTakenPrompt(key: SessionKey, prompt: TakenPrompt): void {
    const notPosted = this.promptsNotPosted.get(keyToString(key));
    notPosted?.delete(prompt);
    if (notPosted?.size === 0) this.promptsNotPosted.delete(keyToString(key));
  }

  /** The prompt has no conversation to go into any more, and is not posted. */
  private dropTakenPrompt(key: SessionKey, prompt: TakenPrompt): void {
    this.forgetTakenPrompt(key, prompt);
    this.settleTakenPrompt(prompt, new Error(closedConversationReason));
  }

  private settleTakenPrompt(prompt: TakenPrompt, outcome: TakenPromptOutcome): void {
    prompt.onOutcome?.(outcome === 'accepted');
    prompt.settle?.(outcome);
  }

  /**
   * @description The body of a prompt the bot posts into `session`, named by the bot: EVERY post goes through here, so the bot's posts
   * sort in the order it made them and never before the newest message the session has shown (`utils/openCodeMessageId.ts`).
   */
  private createSessionPromptBody(session: OpenCodeSession, text: string): { body: Record<string, unknown>; messageId: string } {
    const messageId = createOpenCodeMessageId(session.newestMessageId);
    return { body: buildPromptBody(text, session.modelOverride, session.effortLevel, messageId), messageId };
  }

  /**
   * @description A note into the RUNNING turn (`AgentAdapter.queueNoteIntoRunningTurn`): `prompt_async` queues it and
   * OpenCode reads it between steps. Unlike {@link sendPromptAsync} nothing of the turn is reset — the tool-result
   * and error dedup and the wedged-turn detector stay as they are (a prompt resets them; like a prompt into a running
   * turn, a note keeps the response accumulators, so the text being streamed goes on as one message). Refused while
   * the turn waits out a provider retry (posting would not be read before the retry, and {@link sendPromptAsync}'s path
   * would abort it), during a server restart, or when the session is not busy. The prompt counts as unconsumed until
   * OpenCode shows it as a user message, like any prompt.
   */
  async queueNoteIntoRunningTurn(key: SessionKey, text: string): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    if (this.serverRestart || !session?.isActive || !this.checkIsBusy(key)) return false;
    if (session.providerRetrySignature !== null || session.providerRetryAbortPromise !== null) return false;
    if (this.checkIsBotCompactionEnding(session)) return false;
    session.unconsumedInputCount += 1;
    try {
      // Named like every post of the bot: a note sent just before a watched message sorts before it.
      await this.apiRequest('POST', `/session/${session.sessionId}/prompt_async`, this.createSessionPromptBody(session, text).body);
      return true;
    } catch (e) {
      session.unconsumedInputCount = Math.max(0, session.unconsumedInputCount - 1);
      console.warn(`[OpenCode] a note into the running turn of ${keyToString(key)} was not accepted:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

  /**
   * @description Send message via async endpoint (returns 204, response streams via SSE).
   * Fire-and-forget — errors are logged but don't block.
   *
   * A normal busy turn is preserved and receives the prompt through OpenCode's
   * queue. A provider-managed retry is interrupted first: otherwise a model
   * switch plus "continue" is accepted into the transcript but remains unread
   * behind the old provider's retry window.
   *
   * **Per-prompt effort apply:** if the thread has a stored effort level
   * (a model variant), it's sent as `body.variant` alongside `body.model`
   * — the same per-prompt override the prompt endpoint already uses for the
   * model selector. No separate request, no env configuration.
   *
   * Every wait between here and the post ends with a look whether the prompt is still wanted ({@link checkIsPromptWanted}); a held prompt
   * comes back as it was first taken.
   */
  private postTakenPrompt(key: SessionKey, prompt: TakenPrompt, isAfterRestart = false): void {
    const { text: input, isMidTurnAnswerWatched } = prompt;
    if (prompt.isStopped) {
      this.logStoppedPrompt(key);
      return;
    }
    // The death of a named login's server is looked for only every 2 s: a prompt that comes earlier brings the server back itself,
    // once: a server that dies again at once is left to that look.
    if (!isAfterRestart && !this.serverRestart && this.profileServer?.checkIsRunning() === false) void this.restartServer();
    if (this.serverRestart) {
      // Posted now, the prompt would hit the server that is down and be lost with
      // a raw `fetch failed`; it goes out once the restart has restored the session.
      // A restart that failed has stopped the session: the topic was told to send again.
      console.log(`[OpenCode] holding a prompt for ${keyToString(key)} until the server restart ends`);
      void this.serverRestart.then(() => this.postTakenPrompt(key, prompt, true));
      return;
    }
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) {
      console.log(`[OpenCode] sendInput: no active session for ${keyToString(key)}`);
      appendDiagLog(`prompt DROPPED no-active-session key=${keyToString(key)}`);
      this.dropTakenPrompt(key, prompt);
      return;
    }

    if (this.checkIsBotCompactionEnding(session)) {
      console.log(`[OpenCode] holding a prompt for ${keyToString(key)} until its unfinished compaction is off the history`);
      session.promptsHeldByCompaction.push(prompt);
      return;
    }

    console.log(`[OpenCode] sendPromptAsync: ${input.length} characters`);
    session.unconsumedInputCount += 1;
    const isReplacingProviderRetry = session.providerRetrySignature !== null || session.providerRetryAbortPromise !== null;
    // Every prompt the bot posts is named by the bot (`postedMessageId`), so its posts sort in the order it made them whatever order the
    // server receives them in — an unnamed post sent just before a watched one would get a LATER id from the server. A watched message into
    // a running turn (not one that replaces a provider retry, which aborts that turn): only a step that READ it — whose `parentID` is its
    // id or a later one — can answer it, and no event is needed to learn which message that is. A post that fails puts the watch back.
    // Model + reasoning-effort overrides ride the prompt body (see buildPromptBody).
    const { body, messageId: postedMessageId } = this.createSessionPromptBody(session, input);
    noteConversationFollowed(this.shownAnswers, key, session.sessionId, postedMessageId);
    // What the batch windows still hold is sent first, on EVERY post: the agent's text of a step in flight, and a sub-agent's, which
    // goes on streaming after the parent went idle (a backgrounded sub-agent). It is sent before the prompt goes out, before the
    // arm. On an idle session with nothing pending this sends nothing.
    this.emitPendingResponseTails(key, session);
    // A post into the RUNNING turn (not one that replaces a provider retry, which aborts it): the step in flight goes on, so the buffers
    // are kept. A post right after a bot-issued abort reads so too — it joins no running turn (`isAbortIdlePending`), but the abort's
    // idle flushes and resets the buffers anyway.
    const isPostIntoRunningTurn = session.isBusy && !isReplacingProviderRetry;
    const watchBeforePost = session.midTurnAnswerWatch;
    const watchedMessageIdBeforePost = session.midTurnWatchedMessageId;
    const isWatchedPost = isMidTurnAnswerWatched && isPostIntoRunningTurn && !session.isAbortIdlePending;
    const armedWatch = isWatchedPost ? getWatchAfterMidTurnMessage() : null;
    if (armedWatch !== null) {
      session.midTurnAnswerWatch = armedWatch;
      session.midTurnWatchedMessageId = postedMessageId;
    }

    // Bot-side fallback naming (R1 safety net): on the first MEANINGFUL prompt
    // of an untitled session, schedule a rename that only fires if opencode's
    // own auto-title never lands. Uses the RAW user text (preamble stripped) so
    // a fallback title can never carry the service header. Fire-and-forget — it
    // must not gate prompt delivery, and a failure leaves the placeholder.
    this.maybeScheduleFallbackRename(session, input);

    if (!isPostIntoRunningTurn) {
      // A prompt that starts a turn starts its response afresh (what was pending was sent above). The child (sub-agent) accumulator
      // resets with the parent's. Never for a post into the running turn: the step in flight goes on in the same message, and its own
      // finish flush already starts the next step afresh.
      session.currentResponseText = '';
      session.lastEmittedLength = 0;
      session.responseMessageId = null;
      session.isResponseCompactionSummary = false;
      session.childResponseText = '';
      session.childLastEmittedLength = 0;
    }
    // New turn → previous turn's tool-result dedup ids can no longer matter
    // (see the field's JSDoc for why the turn flush is too early to clear).
    session.emittedToolResultPartIds.clear();
    session.handledTurnErrorTexts.clear();
    // Mark busy optimistically so an immediately-following message correctly
    // sees a turn in flight; the `session.status` stream corrects/confirms it.
    session.isBusy = true;
    if (!isReplacingProviderRetry) {
      // Arm the wedged-turn detector: a healthy turn sets `sawTurnActivity` from
      // its first assistant message/part; if the next own-session idle arrives
      // with none, the prompt produced no turn (a wedged session accepts prompts
      // but its agent loop exits at once) and we surface a notice instead of
      // hanging silently.
      session.awaitingTurnResponse = true;
      session.sawTurnActivity = false;
    } else {
      // The prior retry's pending detector belongs to the turn being aborted.
      // The replacement is armed only at its own observed busy transition.
      session.awaitingTurnResponse = false;
      session.sawTurnActivity = false;
    }

    void (async () => {
      try {
        const retryAbortPromise = this.getProviderRetryAbortPromise(session);
        if (retryAbortPromise) await retryAbortPromise;
        if (isReplacingProviderRetry) {
          if (!this.checkIsPromptWanted(session, prompt)) {
            this.takeBackStoppedPrompt(session, prompt);
            return;
          }
          // SSE can report busy before prompt_async resolves. Arm the boundary
          // before sending so that busy unambiguously belongs to this prompt.
          if (this.sessions.get(keyToString(key)) === session) this.armProviderRetryReplacementStart(session);
        }
        if (this.sessionIdsWithPendingCompaction.has(session.sessionId)) {
          await this.removePendingCompaction(session);
          if (!this.checkIsPromptWanted(session, prompt)) {
            this.takeBackStoppedPrompt(session, prompt);
            return;
          }
        }
        if (prompt.onBeforePost) {
          await prompt.onBeforePost({ sessionId: session.sessionId, messageId: postedMessageId });
          if (!this.checkIsPromptWanted(session, prompt)) {
            this.takeBackStoppedPrompt(session, prompt);
            return;
          }
        }
        prompt.postedMessageId = postedMessageId;
        this.forgetTakenPrompt(key, prompt);
        await this.apiRequest('POST', `/session/${session.sessionId}/prompt_async`, body);
        this.settleTakenPrompt(prompt, 'accepted');
      } catch (e) {
        this.forgetTakenPrompt(key, prompt);
        // A prompt OpenCode never accepted will never show up as a user message,
        // so it must stop counting as unconsumed — left counted, every later turn
        // of this session would read as "not taken in yet" and never end.
        session.unconsumedInputCount = Math.max(0, session.unconsumedInputCount - 1);
        // The optimistic `isBusy = true` above never gets a `session.status`
        // idle to clear it if the POST failed — clear it so the next prompt
        // doesn't eat a spurious abort + wait.
        const current = this.sessions.get(keyToString(key));
        // The agent never got the message: no reminder may ever name it. Only the watch this post set is put back — a later watched post,
        // an answer or a turn end may have moved it on during the (up to 30 s) wait for this failure.
        // The watch put back is judged against what was already answered meanwhile (a step that read its message sent the answer).
        if (armedWatch !== null && session.midTurnAnswerWatch === armedWatch) {
          session.midTurnWatchedMessageId = watchedMessageIdBeforePost;
          const isAnsweredMeanwhile = checkIsParentAtOrAfterWatchedMessage(session.newestAnswerParentId ?? undefined, watchedMessageIdBeforePost);
          session.midTurnAnswerWatch = isAnsweredMeanwhile ? getWatchAfterDeliveredAnswer(watchBeforePost) : watchBeforePost;
        }
        if (current && !current.providerRetrySignature) {
          current.isBusy = false;
          current.awaitingTurnResponse = false;
          this.clearProviderRetryReplacementBoundary(current);
        }
        console.error(`[OpenCode] Failed to send message:`, e);
        const error = e instanceof Error ? e : new Error(String(e));
        this.settleTakenPrompt(prompt, error);
        if (prompt.settle === null) this.emit('error', key, error);
      }
    })();
  }

  private listPromptsNotPosted(key: SessionKey): TakenPrompt[] {
    return [...this.promptsNotPosted.get(keyToString(key)) ?? []];
  }

  /** What was taken for the topic's agent and not posted yet — with `fragment` only what holds it — stays unposted. Returns those prompts. */
  private stopPrompts(key: SessionKey, fragment = ''): TakenPrompt[] {
    const stopped = this.listPromptsNotPosted(key).filter((prompt) => prompt.text.includes(fragment));
    for (const prompt of stopped) {
      prompt.isStopped = true;
      this.forgetTakenPrompt(key, prompt);
      this.settleTakenPrompt(prompt, 'stopped');
    }
    return stopped;
  }

  checkIsInputKept(key: SessionKey, fragment: string): boolean {
    return this.listPromptsNotPosted(key).some((prompt) => prompt.text.includes(fragment));
  }

  checkHasUnreadMessage(key: SessionKey): boolean {
    return this.listPromptsNotPosted(key).some((prompt) => prompt.isPersonInput);
  }

  dropUnreadInputs(key: SessionKey, fragment?: string): boolean {
    return this.stopPrompts(key, fragment).some((prompt) => prompt.isPersonInput);
  }

  private logStoppedPrompt(key: SessionKey): void {
    console.log(`[OpenCode] a prompt for ${keyToString(key)} was stopped before it was posted`);
    appendDiagLog(`prompt STOPPED before-post key=${keyToString(key)}`);
  }

  /**
   * @description Whether a prompt taken for `session` may still be posted: nobody stopped the agent since, and the topic holds the same
   * conversation. While a server restart puts the sessions back a topic holds none for a moment: that is no reason to drop a message.
   */
  private checkIsPromptWanted(session: OpenCodeSession, prompt: TakenPrompt): boolean {
    if (prompt.isStopped) return false;
    return this.serverRestart !== null || this.checkIsConversationHeld(session);
  }

  /** Undo what {@link postTakenPrompt} had set for a prompt that is not posted; a later prompt on its way keeps the turn marked as running. */
  private takeBackStoppedPrompt(session: OpenCodeSession, prompt: TakenPrompt): void {
    this.logStoppedPrompt(session.key);
    this.dropTakenPrompt(session.key, prompt);
    session.unconsumedInputCount = Math.max(0, session.unconsumedInputCount - 1);
    if (session.unconsumedInputCount > 0) return;
    session.isBusy = false;
    session.awaitingTurnResponse = false;
    this.clearProviderRetryReplacementBoundary(session);
  }

  /**
   * @description Return the one shared abort request for a provider-managed
   * retry. Concurrent prompts await the same request, preventing a later abort
   * from cancelling a prompt that an earlier caller already posted.
   */
  private getProviderRetryAbortPromise(session: OpenCodeSession): Promise<void> | null {
    if (session.providerRetryAbortPromise) return session.providerRetryAbortPromise;
    if (!session.providerRetrySignature) return null;

    console.log(`[OpenCode] Aborting provider retry before new prompt`);
    session.isAwaitingModelAfterProviderRetryAbort = true;
    // The abort's idle may arrive before this request resolves, so arm its
    // one-shot consumer before dispatching rather than in the success handler.
    session.isAwaitingProviderRetryAbortIdle = true;
    if (session.isBotCompactionInFlight) this.sessionIdsWithPendingCompaction.add(session.sessionId);
    const abortPromise = this.apiRequest('POST', `/session/${session.sessionId}/abort`).then(() => undefined);
    session.providerRetryAbortPromise = abortPromise;
    void abortPromise.then(
      () => {
        const current = this.sessions.get(keyToString(session.key));
        if (current !== session || current.providerRetryAbortPromise !== abortPromise) return;
        current.providerRetrySignature = null;
        current.providerRetryAbortPromise = null;
      },
      () => {
        const current = this.sessions.get(keyToString(session.key));
        if (current === session && current.providerRetryAbortPromise === abortPromise) {
          current.isAwaitingModelAfterProviderRetryAbort = false;
          current.isAwaitingProviderRetryAbortIdle = false;
          this.clearProviderRetryReplacementBoundary(current);
          current.providerRetryAbortPromise = null;
        }
      },
    );
    return abortPromise;
  }

  /**
   * @description Arm the post-abort replacement boundary together with the bound
   * on how long that boundary may stay armed.
   *
   * The boundary exists because `session.status` carries no turn identifier: the
   * first observed `busy` is taken as the replacement turn's start. A wedged
   * session never produces that `busy`, so without a bound the boundary latches
   * forever and the topic hangs with nothing able to recover it.
   */
  private armProviderRetryReplacementStart(session: OpenCodeSession): void {
    // A second concurrent replacement prompt re-arms: drop the previous bound so
    // at most one timer per session is ever pending.
    this.clearProviderRetryReplacementStartTimer(session);
    session.isAwaitingProviderRetryReplacementStart = true;
    const timer = setTimeout(() => {
      const current = this.sessions.get(keyToString(session.key));
      // A restart / resume swapped the session object: the new session owns its
      // own bound, so this expired one has nothing left to report.
      if (current !== session) return;
      const isReplacementMissing = checkIsReplacementTurnMissing({
        isSessionActive: current.isActive,
        isAwaitingReplacementStart: current.isAwaitingProviderRetryReplacementStart,
        sawActivity: current.sawTurnActivity,
      });
      // Release the boundary UNCONDITIONALLY, before deciding whether to report.
      // Returning early while the flag is still armed would leave it with no
      // bound behind it — the exact latch this bound exists to prevent (the idle
      // guard swallows every own idle while it is set). It is reachable: activity
      // from a CHILD session satisfies the predicate, while only a PARENT message
      // releases the boundary on the normal path.
      this.clearProviderRetryReplacementBoundary(current);
      if (!isReplacementMissing) return;
      // End the abort episode here: the optimistic busy flag waits on a `busy`
      // that is never coming, and the wedged-turn detector stays disarmed because
      // this path defers arming it to that same `busy`. `isAwaitingProviderRetryAbortIdle`
      // is deliberately LEFT armed — the aborted retry's own idle is exactly the
      // event that arrives late here, and it must still be consumed once rather
      // than counting as the recovery prompt's idle.
      current.isBusy = false;
      this.reportNoTurnResponse(current.key, current, 'replacementNeverStarted');
    }, providerRetryReplacementStartTimeoutMs);
    // A pending boundary bound must never keep the process alive on shutdown.
    timer.unref();
    session.providerRetryReplacementStartTimer = timer;
  }

  /** Drop a pending replacement-start bound (teardown, or before re-arming). */
  private clearProviderRetryReplacementStartTimer(session: OpenCodeSession): void {
    if (!session.providerRetryReplacementStartTimer) return;
    clearTimeout(session.providerRetryReplacementStartTimer);
    session.providerRetryReplacementStartTimer = null;
  }

  /**
   * @description Resolve the replacement boundary: the flag and its bound are
   * cleared together so the invariant "boundary disarmed ⇒ no pending timer"
   * holds at every site, and a resolved boundary can never fire a late
   * `noResponse` against a turn that did start.
   */
  private clearProviderRetryReplacementBoundary(session: OpenCodeSession): void {
    session.isAwaitingProviderRetryReplacementStart = false;
    this.clearProviderRetryReplacementStartTimer(session);
  }

  /**
   * @description The single emit point for "the delivered prompt produced no
   * turn". Both detectors watch the SAME prompt from different angles — the
   * idle-time wedge check and the replacement-start bound — so every trigger is
   * disarmed here before emitting, and one prompt can never reach the bot's
   * recovery escalation twice.
   */
  private reportNoTurnResponse(key: SessionKey, session: OpenCodeSession, cause: NoTurnResponseCause): void {
    session.awaitingTurnResponse = false;
    this.clearProviderRetryReplacementBoundary(session);
    const labels = noTurnResponseCauseLabels[cause];
    console.warn(`[OpenCode] Prompt produced no turn (${labels.console}) for ${keyToString(key)}`);
    appendDiagLog(`prompt NO-RESPONSE ${labels.diag} key=${keyToString(key)} session=${session.sessionId}`);
    this.emit('noResponse', key);
  }

  /**
   * @description Bot-side fallback for naming an untitled session (R1 safety
   * net). The primary mechanism is opencode's own LLM auto-title; this runs
   * ONLY if that never lands.
   *
   * On the first MEANINGFUL prompt of an eligible (untitled, not-yet-renamed)
   * session it clears the pending flag — so it tries at most once — then, after
   * a grace period that lets auto-title land, reads the live title and PATCHes a
   * snippet ONLY when the title is still the bare placeholder. The snippet
   * derives from the RAW user text (preamble stripped) so it can never carry the
   * thread-context header. Fire-and-forget; a failure leaves the placeholder.
   */
  private maybeScheduleFallbackRename(session: OpenCodeSession, input: string): void {
    if (!session.isAutoNamePending) return;
    // The text arriving here is the preamble-glued prompt; meaningfulness and
    // the snippet must both be judged on the RAW user text, never the glue.
    const rawText = getUserPromptWithoutGlue(input);
    if (!checkIsMeaningfulPrompt(rawText)) return;

    // First meaningful prompt: try at most once, regardless of the outcome.
    session.isAutoNamePending = false;
    const snippet = buildSessionTitleSnippet(rawText);
    if (!snippet) return;
    const { sessionId } = session;

    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, this.fallbackRenameGraceMs));
      try {
        const apiSession = await this.apiRequest<OpenCodeApiSession>('GET', `/session/${sessionId}`);
        // Auto-title already produced a real (LLM) name — leave it; the native
        // name is better than our snippet.
        if (!checkIsPlaceholderTitle(apiSession.title)) return;
        await this.apiRequest('PATCH', `/session/${sessionId}`, { title: snippet });
        console.log(`[OpenCode] Fallback-renamed untitled session ${sessionId} after its first message`);
      } catch (e) {
        // Best-effort: a failed rename just leaves the placeholder title.
        console.warn(`[OpenCode] fallback session rename failed:`, e instanceof Error ? e.message : e);
      }
    })();
  }

  sendSignal(key: SessionKey, signal: string): void {
    if (signal === 'SIGINT') this.abortTurn(key, 'SIGINT');
  }

  /**
   * @description `/esc` / `/interrupt` — OpenCode's double Esc: abort the running generation. The conversation stays,
   * the next prompt starts a fresh turn (steers it).
   */
  sendEscape(key: SessionKey): void {
    this.abortTurn(key, 'Escape');
  }

  /**
   * @description Bot-issued `POST /session/:id/abort` of the running generation, the one path of every interrupt.
   * Clears the wedged-turn watch: a turn aborted before its first assistant output idles without any, which is the
   * abort and not a session that accepted the prompt and never ran it (that would replay the prompt on a fresh session).
   *
   * The conversation goes on without the messages it keeps from the agent, and no command tells of them, unlike one that ends the
   * conversation: their person hears it through `messagesLost`.
   */
  private abortTurn(key: SessionKey, trigger: string): void {
    const unreadMessages = this.stopPrompts(key).filter((prompt) => prompt.isPersonInput).map((prompt) => prompt.text);
    if (unreadMessages.length > 0) this.emit('messagesLost', key, unreadMessages);
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;

    console.log(`[OpenCode] Aborting session (${trigger})`);
    session.awaitingTurnResponse = false;
    // An interrupted turn owes no reminder for a message it took in.
    session.midTurnAnswerWatch = createIdleMidTurnAnswerWatch();
    // A message posted before the abort's idle joins no running turn.
    session.isAbortIdlePending = true;
    if (session.isBotCompactionInFlight) this.sessionIdsWithPendingCompaction.add(session.sessionId);
    this.apiRequest('POST', `/session/${session.sessionId}/abort`).catch((e) => {
      console.error(`[OpenCode] abort error:`, e);
    });
  }

  /**
   * @description Connect an OpenCode provider through the same API-key auth
   * endpoint the OpenCode UI uses (`PUT /auth/{providerID}`). Providers with a
   * custom auth entry must expose a one-field API method; ordinary providers
   * (including OpenRouter) use the generic API-key method synthesized from the
   * full `/provider` catalog.
   */
  async connectProvider(_key: SessionKey, providerId: string, apiKey: string): Promise<ProviderConnectResult> {
    const normalizedProviderId = normalizeProviderId(providerId);
    if (!checkIsValidProviderId(normalizedProviderId)) return { kind: 'invalidProvider' };
    const trimmedApiKey = apiKey.trim();
    if (!trimmedApiKey) return { kind: 'emptyKey' };

    try {
      const methods = await this.fetchProviderAuthMethods(normalizedProviderId);
      if (!methods.some(checkIsSimpleApiMethod)) return { kind: 'unsupportedProvider' };

      await this.apiRequest(
        'PUT',
        buildProviderAuthPath(normalizedProviderId),
        buildProviderApiAuthPayload(trimmedApiKey),
      );
      resetOpenCodeProviderCaches();
      console.log(`[OpenCode] Connected provider: ${normalizedProviderId}`);
      return { kind: 'connected' };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[OpenCode] provider connect failed for ${normalizedProviderId}:`, reason);
      return { kind: 'failed', reason };
    }
  }

  /**
   * @description Disconnect a provider through the same auth endpoint
   * `/connect` writes to (`DELETE /auth/{providerID}`), then report what the
   * delete actually achieved.
   *
   * `DELETE /auth` only clears OpenCode's own credential store. A provider
   * OpenCode enables from an ENVIRONMENT VARIABLE (`openrouter` ←
   * `OPENROUTER_API_KEY`) is still fully active afterwards, so we re-read
   * `GET /config/providers` (caches dropped first, exactly like
   * `connectProvider` does after a credential change) and hand the still-active
   * provider ids to {@link getProviderDisconnectOutcome}. Claiming a clean
   * disconnect there would be a lie — that case is what the bot-side "hide
   * provider" toggle in `/model` exists for.
   */
  async disconnectProvider(_key: SessionKey, providerId: string): Promise<ProviderDisconnectResult> {
    const normalizedProviderId = normalizeProviderId(providerId);
    if (!checkIsValidProviderId(normalizedProviderId)) return { kind: 'invalidProvider' };

    try {
      await this.ensureProviderAuthServerReady();
      await this.apiRequest('DELETE', buildProviderAuthPath(normalizedProviderId));
      resetOpenCodeProviderCaches();

      const config = await this.getProvidersConfig();
      const outcome = getProviderDisconnectOutcome(normalizedProviderId, [...config.providers.keys()]);
      console.log(`[OpenCode] Disconnected provider: ${normalizedProviderId} (${outcome})`);
      return { kind: outcome };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[OpenCode] provider disconnect failed for ${normalizedProviderId}:`, reason);
      return { kind: 'failed', reason };
    }
  }

  private ensureProviderAuthServerReady(): Promise<void> {
    return this.ensureServerWithRetries('ifDown');
  }

  /**
   * @description Fetch a provider's auth methods for the `/connect` picker.
   * Custom OAuth/multi-step methods come from `/provider/auth`; a provider that
   * only appears in the full `/provider` catalog gets OpenCode's ordinary
   * one-field API-key method. Throws on a server/transport error.
   */
  async fetchProviderAuthMethods(providerId: string): Promise<OpenCodeAuthMethod[]> {
    await this.ensureProviderAuthServerReady();
    const authCatalog = await this.apiRequest<unknown>('GET', '/provider/auth');
    if (checkProviderHasAuthCatalogEntry(authCatalog, providerId)) {
      return parseProviderAuthMethods(authCatalog, providerId);
    }
    const providerCatalog = await this.apiRequest<unknown>('GET', '/provider');
    return getGenericProviderAuthMethods(providerCatalog, providerId);
  }

  /**
   * @description Set model override for the current session.
   * Accepts either "provider/modelId" format or partial name to search.
   * @returns Error message if model not found, null on success
   */
  async setModel(key: SessionKey, modelId: string): Promise<string | null> {
    // Resolve first — both calls hit the server/CLI, not session state, so a
    // model can be picked BEFORE a session exists. `getAvailableModels` is the
    // stubbable wrapper around `fetchAvailableModels`.
    const models = await this.getAvailableModels();
    const resolved = await resolveModelId(modelId, models);
    if (!resolved) {
      return `Model "${modelId}" not found. Use /model to see available models.`;
    }
    const label = `${resolved.providerID}/${resolved.modelID}`;

    // Persist the choice unconditionally: a session started later replays the
    // saved pref via `restoreSavedModel`, so picking a model before `/opencode`
    // is no longer lost (the "No active session" bug).
    saveModelPref(key, label);

    const session = this.sessions.get(keyToString(key));
    if (session?.isActive) {
      session.modelOverride = resolved;
      session.isModelInfoShown = false;
      session.currentModelLabel = label;
      console.log(`[OpenCode] Model set to: ${label}`);

      // Discriminate by the PERSISTED pref, not session.effortLevel (which may
      // already hold a clamped default we seeded). An explicit /effort pick is
      // validated against the new model and cleared-with-notice if invalid
      // (today's behavior, plan 2026-05-30-effort-command / S4). With no
      // explicit pref the default is silently re-clamped for the new model.
      const explicit = loadSavedEffort(key);
      if (explicit) {
        const stillValid = (await this.getAvailableEffortLevels(key)).includes(explicit);
        if (stillValid) {
          session.effortLevel = explicit;
        } else {
          session.effortLevel = null;
          clearEffortPref(key);
          this.emit('output', key, t('effort.cleared_on_model_switch', { level: explicit, model: label }));
        }
      } else {
        session.effortLevel = clampEffortToAvailable(
          getInstanceDefaultEffort(),
          await this.getModelVariants(resolved),
        );
      }
      return null;
    }

    // No active session: the pref is saved above. Guard the SAME invariant as
    // the live branch — a saved effort the new model can't honour would make
    // the next session POST an invalid `body.variant`, so drop it now and tell
    // the user, mirroring the live `effort.cleared_on_model_switch` notice.
    const savedEffort = loadSavedEffort(key);
    if (savedEffort) {
      const stillValid = (await this.getModelVariants(resolved)).includes(savedEffort);
      if (!stillValid) {
        clearEffortPref(key);
        this.emit('output', key, t('effort.cleared_on_model_switch', { level: savedEffort, model: label }));
      }
    }
    console.log(`[OpenCode] Model pref saved (no active session): ${label}`);
    return null;
  }

  /**
   * @description Get list of available models from OpenCode CLI.
   */
  async getAvailableModels(_workDir?: string, options: { maxAgeMs?: number } = {}): Promise<string[]> {
    return fetchAvailableModels(this.profile, options.maxAgeMs);
  }

  /** @description The variants of a catalog model (`provider/model`) from the providers config (cached like the session's own read); `[]` for none. */
  async getCatalogModelVariants(model: string): Promise<string[]> {
    const index = model.indexOf('/');
    if (index <= 0) return [];
    return this.getModelVariants({ providerID: model.slice(0, index), modelID: model.slice(index + 1) });
  }

  getCurrentModel(key: SessionKey): string | null {
    const session = this.sessions.get(keyToString(key));
    if (session?.currentModelLabel) return session.currentModelLabel;
    // No live label (no session, or session not yet resolved) → fall back to
    // the saved pref so the /model header and success copy stay correct
    // pre-session. Mirrors getEffort's session-then-disk read order.
    const saved = loadSavedModel(key);
    return saved ? `${saved.providerID}/${saved.modelID}` : null;
  }

  async getRuntimeInfo(key: SessionKey): Promise<AgentRuntimeInfo> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) {
      return { version: null, model: null, contextWindowTokens: null, contextUsedTokens: null };
    }

    const runtimeContext = session.latestParentRuntimeContext;
    const runtimeModel = runtimeContext?.model ?? null;
    // Fetch (not cache-peek) the provider config: a cache-only read reported
    // "context limit unavailable" for the whole TTL window after a server
    // restart. A failed lookup degrades to an unknown limit — `/status` must
    // never throw. Skipped entirely without an observed model, since there is
    // then no model to look a limit up for; the two independent HTTP reads run
    // concurrently so `/status` waits for the slower one, not for their sum.
    const [health, providers] = await Promise.all([
      // One attempt: this only shows the version, and a hung server must not make `/status` wait for retries.
      this.profileServer
        ? this.apiRequest<{ version?: string }>('GET', '/global/health').catch(() => null)
        : getOpenCodeServerHealth({ timeoutRetries: 0 }),
      runtimeModel
        ? this.getProvidersConfig().catch((error) => {
          console.warn('[OpenCode] getRuntimeInfo providers lookup failed:', error instanceof Error ? error.message : error);
          return null;
        })
        : null,
    ]);
    const contextWindowTokens = runtimeModel && providers
      ? providers.providers.get(runtimeModel.providerID)?.get(runtimeModel.modelID)?.contextWindowTokens ?? null
      : null;

    return {
      version: health?.version ?? null,
      model: runtimeModel ? `${runtimeModel.providerID}/${runtimeModel.modelID}` : null,
      contextWindowTokens,
      contextUsedTokens: runtimeContext?.contextUsedTokens ?? null,
    };
  }

  /**
   * A compaction completed in the session: counted when the SERVER started it — none of the bot's own is open — so the bot can tell its
   * context replaced under it. Only `session.compacted` counts (`…compaction.ended` may come with it for the same compaction).
   * Measured against the fake server (`skillsRestoreOpenCodeE2e`): a bot compaction's `session.compacted` can arrive a few ms AFTER
   * its `/summarize` call returned — then no bot compaction is open any more and it counts as the server's own. That costs nothing: the
   * bot's own compaction drops the baseline, so the compaction module reads it from the new epoch anyway.
   */
  private noteOwnCompactionCompleted(key: SessionKey, eventType: string): void {
    const conversationKey = keyToString(key);
    const session = this.sessions.get(conversationKey);
    if (session && eventType === 'session.compacted' && !session.isBotCompactionInFlight) {
      this.ownCompactionCounts.set(conversationKey, (this.ownCompactionCounts.get(conversationKey) ?? 0) + 1);
    }
  }

  getOwnCompactionCount(key: SessionKey): number {
    return this.ownCompactionCounts.get(keyToString(key)) ?? 0;
  }

  /** Forget a session the adapter lets go of for good: what was counted of its server's own compactions goes with it. */
  private dropSession(conversationKey: string): void {
    this.sessions.delete(conversationKey);
    this.ownCompactionCounts.delete(conversationKey);
    this.skillsNoteSummaryIds.delete(conversationKey);
  }

  /**
   * The context size after the newest completed parent call, from what the session holds in memory (no HTTP): `null` without a live
   * session or such a call — and while the newest message is a compaction's SUMMARY: its input is the whole pre-compaction context, the
   * compaction's own call, so until the next model call the conversation has no figure.
   */
  async getContextUsedTokens(key: SessionKey): Promise<number | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return null;
    const latestContext = session.latestParentRuntimeContext;
    if (latestContext === null || latestContext.messageId === session.compactionSummaryMessageId) return null;
    return latestContext.contextUsedTokens;
  }

  /** The context size the first parent call after the last compaction saw, read from the session's history (one request, made only when the bot has no baseline yet). */
  async getFirstCallContextTokens(key: SessionKey): Promise<number | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return null;
    try {
      return getFirstOpenCodeParentAssistantCallTokens(await this.apiRequest<unknown>('GET', `/session/${session.sessionId}/message`), session.sessionId);
    } catch (error) {
      console.warn(`[OpenCode] reading the first call's context of ${keyToString(key)} failed:`, error instanceof Error ? error.message : error);
      return null;
    }
  }

  // ── Reasoning effort (variants) ───────────────────────────────────────────

  /**
   * @description Fetch + cache the provider/variant config
   * (`GET /config/providers`). 5-minute TTL — variant maps change about as
   * often as the model list. The response is not logged because provider
   * configuration can contain credentials.
   */
  private async getProvidersConfig(): Promise<ParsedProvidersConfig> {
    const now = Date.now();
    const freshConfig = this.profileServer
      ? this.profileProvidersCache && now - this.profileProvidersCache.time < providersCacheTtlMs ? this.profileProvidersCache.config : null
      : getFreshProvidersConfig(now);
    if (freshConfig) return freshConfig;
    const raw = await this.apiRequest<unknown>('GET', '/config/providers');
    const parsed = parseProvidersResponse(raw);
    if (this.profileServer) this.profileProvidersCache = { config: parsed, time: now };
    else {
      cachedProviders = parsed;
      providersCacheTime = now;
    }
    return parsed;
  }

  /**
   * @description The server's provider catalog (`GET /provider`: every provider with its name, source and key variables,
   * and the connected ids), cached like {@link getProvidersConfig}. The body also carries every model of every provider;
   * only the parsed catalog is kept. Throws on a server/transport error.
   */
  async getProviderCatalog(): Promise<OpenCodeProviderCatalog> {
    const cached = this.getFreshProviderCatalog();
    if (cached) return cached;
    await this.ensureProviderAuthServerReady();
    return this.fetchProviderCatalog();
  }

  /**
   * @description {@link getProviderCatalog} for a screen that must never start (or install) a server just to draw itself: the cached
   * catalog, else a read from a server that already runs, else `null`. Throws on a server/transport error of that read, and when it
   * takes too long: it then only fills the cache.
   */
  async peekProviderCatalog(): Promise<OpenCodeProviderCatalog | null> {
    return this.getFreshProviderCatalog() ?? withDeadline(this.readRunningProviderCatalog(), openCodePeekLimitMs);
  }

  private async readRunningProviderCatalog(): Promise<OpenCodeProviderCatalog | null> {
    const isRunning = await this.serverRestartOps.checkIsServerRunning();
    return isRunning ? this.fetchProviderCatalog() : null;
  }

  private getFreshProviderCatalog(): OpenCodeProviderCatalog | null {
    const cached = this.profileServer ? this.profileProviderCatalogCache : cachedProviderCatalog;
    return cached && Date.now() - cached.time < providersCacheTtlMs ? cached.catalog : null;
  }

  private async fetchProviderCatalog(): Promise<OpenCodeProviderCatalog> {
    const entry = { catalog: parseOpenCodeProviderCatalog(await this.apiRequest<unknown>('GET', '/provider')), time: Date.now() };
    if (this.profileServer) this.profileProviderCatalogCache = entry;
    else cachedProviderCatalog = entry;
    return entry.catalog;
  }

  /**
   * @description Variant names a `{providerID, modelID}` model exposes, or
   * `[]` when the ref is incomplete or the model declares no variants.
   *
   * Takes a model ref (not a session) so the no-session `setModel` path can
   * validate a freshly-picked model's variants before any session exists —
   * `getAvailableEffortLevels` resolves the ref from the live session.
   */
  private async getModelVariants(model: OpenCodeModelOverride | null): Promise<string[]> {
    const providerID = model?.providerID;
    const modelID = model?.modelID;
    if (!providerID || !modelID) return [];
    try {
      const config = await this.getProvidersConfig();
      return config.providers.get(providerID)?.get(modelID)?.variants ?? [];
    } catch (e) {
      console.warn(`[OpenCode] getProvidersConfig failed:`, e instanceof Error ? e.message : e);
      return [];
    }
  }

  /**
   * @description Resolve the live session's current model into a
   * `{providerID, modelID}` ref from the override (preferred) or the label.
   */
  private getSessionModelRef(session: OpenCodeSession): OpenCodeModelOverride | null {
    if (session.modelOverride) return session.modelOverride;
    const label = session.currentModelLabel;
    if (label && label.includes('/')) {
      return {
        providerID: label.slice(0, label.indexOf('/')),
        modelID: label.slice(label.indexOf('/') + 1),
      };
    }
    return null;
  }

  /**
   * @description Seed the bot's default reasoning effort onto a freshly
   * started/resumed session that has NO explicit per-thread `/effort` pref.
   *
   * Explicit prefs always win and are left untouched (early return). With no
   * pref, the instance default (`getInstanceDefaultEffort`) is clamped to the resolved
   * model's variants — OpenCode effort is a model variant and not every model
   * ships `xhigh`, so an unclamped value would POST an invalid `body.variant`.
   * A model with no variants resolves to `null` (no effort), which is correct.
   *
   * Never persisted: the default stays a derived fallback, the prefs file
   * remains "explicit choices only".
   */
  private async applyDefaultEffortIfUnset(key: SessionKey): Promise<void> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;
    if (loadSavedEffort(key) !== null) return; // explicit pref wins
    const variants = await this.getModelVariants(this.getSessionModelRef(session));
    session.effortLevel = clampEffortToAvailable(getInstanceDefaultEffort(), variants);
  }

  /**
   * @description Resolve the model the thread's effort applies to, WITHOUT
   * requiring a live session — the prospective model the NEXT session will
   * use. Priority mirrors `fetchModelInfo`'s resolution order so the
   * pre-session effort surface lines up with what a started session would
   * actually run:
   *   1. live session's model ref (active session wins), else
   *   2. the thread's saved `/model` pref (`loadSavedModel`), else
   *   3. the OpenCode server's default model (`GET /config`
   *      `defaultModel` / `model`).
   * Returns `null` only when none of these yield a complete `{providerID,
   * modelID}` ref, so `/effort` pre-session validates against the same model
   * `/model` would persist.
   */
  private async getProspectiveModelRef(key: SessionKey): Promise<OpenCodeModelOverride | null> {
    const session = this.sessions.get(keyToString(key));
    if (session?.isActive) {
      const liveRef = this.getSessionModelRef(session);
      if (liveRef) return liveRef;
    }

    const saved = loadSavedModel(key);
    if (saved) return saved;

    // No session and no saved pref → fall back to the server's default model,
    // resolved the SAME way `fetchModelInfo` does (defaultModel, then a
    // `provider/model` config string). Best-effort: a sick/booting server
    // just yields null and the picker reports "no levels".
    try {
      const config = await this.apiRequest<{
        model?: string;
        defaultModel?: { providerID: string; modelID: string };
      }>('GET', '/config');
      if (config?.defaultModel?.providerID && config?.defaultModel?.modelID) {
        return { providerID: config.defaultModel.providerID, modelID: config.defaultModel.modelID };
      }
      if (config?.model) {
        const slashIdx = config.model.indexOf('/');
        if (slashIdx > 0) {
          return {
            providerID: config.model.slice(0, slashIdx),
            modelID: config.model.slice(slashIdx + 1),
          };
        }
      }
    } catch (e) {
      console.warn(`[OpenCode] getProspectiveModelRef config lookup failed:`, e instanceof Error ? e.message : e);
    }
    return null;
  }

  /**
   * @description Effort levels the thread can use: exactly the variants its
   * model declares. Works pre-session too — with no live session it resolves
   * the PROSPECTIVE model (saved `/model` pref → server default) so the
   * `/effort` picker can list the next session's variants before `/opencode`,
   * mirroring how `/model` works pre-session. Empty when the (live or
   * prospective) model declares no variants or can't be resolved.
   */
  async getAvailableEffortLevels(key: SessionKey): Promise<string[]> {
    const session = this.sessions.get(keyToString(key));
    if (session?.isActive) {
      return this.getModelVariants(this.getSessionModelRef(session));
    }
    return this.getModelVariants(await this.getProspectiveModelRef(key));
  }

  async getProspectiveModelLabel(key: SessionKey): Promise<string | null> {
    const ref = await this.getProspectiveModelRef(key);
    return ref ? `${ref.providerID}/${ref.modelID}` : null;
  }

  getEffort(key: SessionKey): string | null {
    const session = this.sessions.get(keyToString(key));
    if (session) return session.effortLevel;
    return loadSavedEffort(key);
  }

  /** Only the persisted pick: a live session's `effortLevel` may be the clamped default (see {@link getEffort}). */
  getOwnEffort(key: SessionKey): string | null {
    return loadSavedEffort(key);
  }

  /**
   * The live session sends its `effortLevel` with every prompt (a model variant, or none for `auto` / a model
   * without variants). The next session seeds the pick, else the default rounded to the variants of the model it
   * will run (the live one, else the topic's saved `/model`) — read from the last providers snapshot, so this stays
   * synchronous (the banner needs it); unknown variants (the server's default model, no snapshot yet) leave the
   * default as it is. A model KNOWN to have no variants runs without any level, so there is no state to show
   * (`null`, as `/effort` answers «not available» for it).
   */
  getEffortState(key: SessionKey): EffortState | null {
    const session = this.sessions.get(keyToString(key));
    const liveSession = session?.isActive ? session : null;
    const pick = loadSavedEffort(key);
    const defaultLevel = getInstanceDefaultEffort();
    const variants = getKnownModelVariants(liveSession ? this.getSessionModelRef(liveSession) : loadSavedModel(key));
    if (variants !== null && variants.length === 0) return null;
    return {
      running: liveSession ? liveSession.effortLevel : null,
      nextStart: pick ?? clampEffortToAvailable(defaultLevel, variants ?? []) ?? defaultLevel,
    };
  }

  /**
   * @description Forget the thread's own pick; a live session takes the clamped instance default for its next
   * prompt ({@link applyDefaultEffortIfUnset}), a later one seeds it at creation.
   */
  async clearEffort(key: SessionKey): Promise<void> {
    clearEffortPref(key);
    await this.applyDefaultEffortIfUnset(key);
  }

  /**
   * @description Set the per-thread effort (variant). Validates against the
   * thread's available variants — live model when a session is running, the
   * PROSPECTIVE model (saved `/model` pref → server default) when not — then
   * persists on success (applied per-prompt by `sendPromptAsync`, plan D3; a
   * later session seeds `effortLevel` from this pref at creation). `refused` with a
   * user-facing reason on any non-success, `applied` on success — also with no
   * session: there is nothing left to do, a later session seeds the pick.
   *
   * Mirrors `setModel`'s persist-first symmetry (no `'No active session'`
   * hard-fail): a level picked BEFORE `/opencode` is saved and replayed by the
   * next session, instead of being lost — same intent as the model pref.
   */
  async setEffort(key: SessionKey, level: string): Promise<EffortSetOutcome> {
    // Session-free capable: resolves variants from the live model if active,
    // else the prospective model the next session will use.
    const available = await this.getAvailableEffortLevels(key);
    if (available.length === 0) {
      // Name the model the validation ran against — the live label if a
      // session is up, else the prospective model — so the notice is correct
      // pre-session (the live `currentModelLabel` is null then).
      const modelLabel = await this.getEffortModelLabel(key);
      return { status: 'refused', reason: t('effort.not_supported', { model: modelLabel }) };
    }
    if (!available.includes(level)) {
      return { status: 'refused', reason: t('effort.invalid_level', { level, valid: available.join(', ') }) };
    }

    // Persist unconditionally (like `setModel`'s `saveModelPref`): a session
    // started later seeds `effortLevel: loadSavedEffort(key)` at creation.
    saveEffortPref(key, level);

    // Live session → also apply now so the in-flight session honours it on the
    // next prompt without waiting for a restart.
    const session = this.sessions.get(keyToString(key));
    if (session?.isActive) session.effortLevel = level;
    console.log(`[OpenCode] Effort set to: ${level}`);
    return { status: 'applied' };
  }

  /**
   * @description Human label for the model the thread's effort validates
   * against — the live session's label when active, else the prospective
   * model's `provider/model` — for the `effort.not_supported` notice. `'?'`
   * only when no model can be resolved at all.
   */
  private async getEffortModelLabel(key: SessionKey): Promise<string> {
    const session = this.sessions.get(keyToString(key));
    if (session?.isActive && session.currentModelLabel) return session.currentModelLabel;
    const prospective = await this.getProspectiveModelRef(key);
    return prospective ? `${prospective.providerID}/${prospective.modelID}` : '?';
  }

  /**
   * @description Manually rename the live session via `PATCH /session/:id
   * { title }`, scoped to the session's owning project instance
   * (`?directory=<workDir>`) so it hits the same instance the session was
   * created in. Reuses {@link apiRequest} — no duplicate HTTP code.
   *
   * A manual rename is final: it clears `isAutoNamePending` so the bot-side
   * auto-name fallback can never overwrite the user's title later (the
   * fallback only fires while that flag is set — see
   * {@link maybeScheduleFallbackRename}).
   */
  async renameSession(key: SessionKey, title: string): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return t('rename_session.start_agent_first');

    // The user explicitly named it — auto-title must never win over a manual
    // rename, so retire the fallback for this session regardless of the PATCH
    // outcome.
    session.isAutoNamePending = false;

    try {
      await this.apiRequest(
        'PATCH',
        buildDirectoryScopedPath(`/session/${session.sessionId}`, session.workDir),
        { title },
      );
      console.log(`[OpenCode] Renamed session ${session.sessionId}`);
      return null;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.warn(`[OpenCode] manual session rename failed:`, reason);
      return t('rename_session.failed', { reason });
    }
  }

  /**
   * @description Compact the live session's context via `POST /session/:id/
   * summarize`, scoped to the session's owning project instance
   * (`?directory=<workDir>`) so it hits the same instance the session was
   * created in. Reuses {@link apiRequest} — no duplicate HTTP code.
   *
   * This is the REAL compaction path. `prompt_async` (the only other transport)
   * does no slash-command parsing server-side, so forwarding the literal
   * `/compact` text there just burned a model turn answering a two-word prompt
   * — the bug this method fixes.
   *
   * `summarize` runs a summarisation turn, so it REQUIRES a complete model ref:
   * the session's `modelOverride` (populated from the server default at session
   * start) wins, else {@link getProspectiveModelRef} resolves it exactly the way
   * `/effort` does (saved `/model` pref → server `defaultModel`). Unresolvable →
   * a notice, never a partial/empty `providerID`/`modelID`.
   *
   * `auto` is deliberately omitted: this is a MANUAL compaction and the server
   * defaults the flag to false (the automatic, overflow-triggered compaction is
   * server-side and untouched by this).
   *
   * Waits as long as OpenCode works on it ({@link waitForBotCompaction}): a slow model is no failure.
   */
  async compactContext(key: SessionKey, instruction?: string): Promise<CompactionResult> {
    const plan = await this.planCompaction(key);
    if ('refusal' in plan) return { ok: false, error: plan.refusal };
    const { session, modelRef } = plan;
    // Another one asked for at the same time may have begun while this one was planned.
    if (session.isBotCompactionInFlight) return { ok: false, error: this.getRunningCompactionRefusal() };

    // The fork's summarize endpoint appends `instruction` to its baked
    // compaction prompt (F2/S6) — only send it when non-empty so an ordinary
    // `/compact` stays byte-identical to before.
    const trimmedInstruction = instruction?.trim();
    const startedAtMs = Date.now();
    // One left from before is this one's now: done with it, or removed with it.
    this.sessionIdsWithPendingCompaction.delete(session.sessionId);
    saveOpenCodeCompactionMark(key, { sessionId: session.sessionId, startedAtMs });
    console.log(`[OpenCode] Compacting session ${session.sessionId} with ${modelRef.providerID}/${modelRef.modelID}`);
    return this.followBotCompaction(session, () => this.waitForBotCompaction(session, startedAtMs, {
      providerID: modelRef.providerID,
      modelID: modelRef.modelID,
      ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
    }));
  }

  async getCompactionRefusal(key: SessionKey): Promise<string | null> {
    const plan = await this.planCompaction(key);
    return 'refusal' in plan ? plan.refusal : null;
  }

  private getRunningCompactionRefusal(): string {
    return t('compact.failed', { reason: 'a compaction is already running' });
  }

  /** The session a compaction asked for now runs in and its model, or why it cannot start. */
  private async planCompaction(key: SessionKey): Promise<{ session: OpenCodeSession; modelRef: OpenCodeModelOverride } | { refusal: string }> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return { refusal: t('compact.start_agent_first') };
    if (session.isBotCompactionInFlight) return { refusal: this.getRunningCompactionRefusal() };
    const modelRef = session.modelOverride ?? (await this.getProspectiveModelRef(key));
    return modelRef ? { session, modelRef } : { refusal: t('compact.model_unresolved') };
  }

  /** OpenCode sessions a compaction of the bot is followed on: a server restart takes the conversation up again under that wait. */
  private readonly sessionIdsBeingCompacted = new Set<string>();

  /** The bot's compaction from its start, or from where the bot takes it up, to its end; `waitForEnd` rejects with the reason when it failed. */
  private async followBotCompaction(session: OpenCodeSession, waitForEnd: () => Promise<void>): Promise<CompactionResult> {
    // While it is open the summary message the server announces is this compaction's (see `handleMessageUpdate`): the bot
    // reads its section itself after it, so its streamed tails are marked as the bot's.
    session.isBotCompactionInFlight = true;
    session.botCompactionOutcome = null;
    this.sessionIdsBeingCompacted.add(session.sessionId);
    try {
      await waitForEnd();
      // With no word on how it ended, a mark set meanwhile stays: the next prompt looks at the history.
      if (session.botCompactionOutcome !== null) this.sessionIdsWithPendingCompaction.delete(session.sessionId);
      // Counts are always `null` here: `/summarize` reports none, so the bot's
      // completion message drops the numbers rather than inventing them.
      return { ok: true, preTokens: null, postTokens: null };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.warn(`[OpenCode] context compaction failed:`, reason);
      this.sessionIdsWithPendingCompaction.add(session.sessionId);
      // A server that did not say how it ended may be gone: the failure is not held back for it, the next prompt asks.
      if (session.botCompactionOutcome !== null || !this.checkIsConversationHeld(session)) await this.removePendingCompaction(session);
      return { ok: false, error: t('compact.failed', { reason }) };
    } finally {
      session.isBotCompactionInFlight = false;
      this.sessionIdsBeingCompacted.delete(session.sessionId);
      // The topic may have a compaction of another conversation under way by now.
      if (loadOpenCodeCompactionMark(session.key)?.sessionId === session.sessionId) saveOpenCodeCompactionMark(session.key, null);
      const heldPrompts = session.promptsHeldByCompaction.splice(0);
      const isConversationHeld = this.checkIsConversationHeld(session);
      for (const prompt of heldPrompts) {
        if (isConversationHeld) this.postTakenPrompt(session.key, prompt);
        else this.dropTakenPrompt(session.key, prompt);
      }
    }
  }

  /** The conversation is taken up and a compaction the bot asked for before its restart has not been told to be over: follow it to its end, which the bot tells. */
  private takeUpBotCompaction(session: OpenCodeSession): void {
    const mark = loadOpenCodeCompactionMark(session.key);
    if (mark === null || this.sessionIdsBeingCompacted.has(mark.sessionId)) return;
    if (mark.sessionId !== session.sessionId) {
      saveOpenCodeCompactionMark(session.key, null);
      return;
    }
    console.log(`[OpenCode] the compaction of ${session.sessionId} asked for before the restart is followed on`);
    this.emit('compactionRecovered', session.key, this.followBotCompaction(session, () => this.waitForTakenUpCompaction(session, mark.startedAtMs)));
  }

  /**
   * @description {@link waitForBotCompaction} for a compaction whose call died with the bot's last run. It may be over: the history tells. Else
   * the event stream does, as long as the server works on it. Until the server says so, prompts are held ({@link checkIsBotCompactionEnding}):
   * one posted over a request nobody works on would run it.
   */
  private async waitForTakenUpCompaction(session: OpenCodeSession, startedAtMs: number): Promise<void> {
    // The server first: one that is done by then has its summary in the history read after it. No answer counts as working, as in the watch.
    const sessionStatus = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/session/status', session.workDir)).catch(() => null);
    const state = await this.readTakenUpCompaction(session, startedAtMs);
    if (state === 'done') return;
    if (state === 'unfinished' && session.botCompactionOutcome === null && !checkIsOpenCodeSessionWorking(sessionStatus, session.sessionId)) {
      session.botCompactionOutcome = { isCompleted: false, reason: unfinishedCompactionReason };
    }
    this.sessionIdsWithPendingCompaction.delete(session.sessionId);
    const waitEnd = new AbortController();
    try {
      await Promise.race([this.watchBotCompaction(session, waitEnd.signal), this.waitForCompactionOutcome(session, waitEnd.signal)]);
    } catch (e) {
      // Its end may have fallen between the look at the history and the first event the bot heard.
      if (await this.readTakenUpCompaction(session, startedAtMs) === 'done') return;
      throw e;
    } finally {
      waitEnd.abort();
    }
    if (session.botCompactionOutcome?.isCompleted === false) throw new Error(session.botCompactionOutcome.reason);
  }

  /** What the history says of the compaction, `null` when it cannot be read: a summary that is done is posted, a failure is thrown. */
  private async readTakenUpCompaction(session: OpenCodeSession, startedAtMs: number): Promise<'done' | 'unfinished' | null> {
    const records = await this.readSessionMessages(session);
    if (!this.checkIsConversationHeld(session)) throw new Error(closedConversationReason);
    if (records === null) return null;
    const failure = getOpenCodeCompactionFailure(records, startedAtMs);
    if (failure !== null) {
      session.botCompactionOutcome = { isCompleted: false, reason: failure };
      throw new Error(failure);
    }
    const summary = findFinishedOpenCodeCompactionSummary(records, startedAtMs);
    if (summary === null) return 'unfinished';
    session.botCompactionOutcome = { isCompleted: true };
    session.botCompactionSummaryMessageId = summary.messageId;
    // One announced since the bot is back was heard from its first word.
    const isHeard = session.compactionSummaryMessageId === summary.messageId && session.missedSummaryMessageId !== summary.messageId;
    if (!isHeard) this.postWholeSummary(session, summary.messageId, summary.text);
    return 'done';
  }

  /** Until the event stream said how the bot's compaction ended: sooner than the next look of {@link watchBotCompaction}. */
  private async waitForCompactionOutcome(session: OpenCodeSession, signal: AbortSignal): Promise<void> {
    while (session.botCompactionOutcome === null) await sleep(this.compactionWaitPolicy.outcomeEventGraceMs, signal);
  }

  /** Hand the bot a summary whose text it did not hear, or not all of it, in one piece; the topic's settings say what of it is shown. */
  private postWholeSummary(session: OpenCodeSession, messageId: string, text: string): void {
    if (session.wholeSummaryMessageId === messageId) return;
    session.wholeSummaryMessageId = messageId;
    if (!text) return;
    this.emit('output', session.key, text, {
      isContinuation: false,
      isCompactionSummary: true,
      compactionSummaryMessageId: messageId,
      isBotIssuedCompaction: messageId === session.botCompactionSummaryMessageId,
    });
  }

  /** OpenCode sessions whose history may still hold the request of a compaction that did not succeed ({@link removePendingCompaction}). */
  private readonly sessionIdsWithPendingCompaction = new Set<string>();

  /** The bot's compaction was interrupted or has failed, and {@link compactContext} is not done with it: a prompt posted now would start it again. */
  private checkIsBotCompactionEnding(session: OpenCodeSession): boolean {
    return session.isBotCompactionInFlight && (session.botCompactionOutcome?.isCompleted === false || this.sessionIdsWithPendingCompaction.has(session.sessionId));
  }

  /**
   * @description Take the request of a compaction that did not succeed off the session's history. OpenCode keeps it there and would run
   * it again on the next prompt, whose message then gets the summary for a reply and no answer (measured on 1.18.30, for a stopped
   * compaction and for one the provider refused). A compaction OpenCode still works on is left alone. Never rejects: what could not be
   * removed is tried again before the next prompt goes out.
   */
  private async removePendingCompaction(session: OpenCodeSession): Promise<void> {
    try {
      const sessionStatus = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/session/status', session.workDir));
      if (checkIsOpenCodeSessionWorking(sessionStatus, session.sessionId)) return;
      const messagesPath = `/session/${session.sessionId}/message`;
      const records = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath(messagesPath, session.workDir));
      for (const { messageId, partId } of getPendingOpenCodeCompactionRequests(records)) {
        await this.apiRequest('DELETE', buildDirectoryScopedPath(`${messagesPath}/${messageId}/part/${partId}`, session.workDir));
        // A prompt can get here before the compaction's own call ends, which would then find a clean history and take it for a success.
        if (session.isBotCompactionInFlight) session.botCompactionOutcome ??= { isCompleted: false, reason: unfinishedCompactionReason };
      }
      this.sessionIdsWithPendingCompaction.delete(session.sessionId);
    } catch (e) {
      console.warn(`[OpenCode] an unfinished compaction stays in the history of ${session.sessionId} for now:`, e instanceof Error ? e.message : e);
    }
  }

  /** The limits of a compaction's wait; a field, so a test waits milliseconds. */
  private compactionWaitPolicy: OpenCodeCompactionWaitPolicy = openCodeCompactionWaitPolicy;

  /**
   * @description Run the `/summarize` call to its end. It has no time limit of its own: {@link watchBotCompaction} asks the server
   * meanwhile whether it still works on the session, and ends the wait when it does not. Rejects with the reason when the compaction
   * failed — an answered call is no proof of success, OpenCode answers `true` for a failed, an interrupted or a never started one too. So it
   * does for one a stop aborted, whose events reach nobody any more: a conversation the topic has left has no compaction to report.
   */
  private async waitForBotCompaction(session: OpenCodeSession, startedAtMs: number, body: Record<string, unknown>): Promise<void> {
    const waitEnd = new AbortController();
    const watch = this.watchBotCompaction(session, waitEnd.signal);
    const call = this.apiRequest(
      'POST',
      buildDirectoryScopedPath(`/session/${session.sessionId}/summarize`, session.workDir),
      body,
      { signal: waitEnd.signal, isWithoutTimeout: true },
    ).catch((e: unknown) => {
      // Node gave up on the response, not OpenCode on the compaction: the watch alone sees it through.
      if (checkIsResponseHeadersTimeout(e)) return watch;
      throw e;
    });
    try {
      await Promise.race([call, watch]);
      if (session.botCompactionOutcome === null && this.checkIsConversationHeld(session)) await sleep(this.compactionWaitPolicy.outcomeEventGraceMs, waitEnd.signal);
    } finally {
      // A dropped call does not stop the server, and one the watch gave up on must not hold its socket.
      waitEnd.abort();
    }
    if (session.botCompactionOutcome === null && this.checkIsConversationHeld(session)) {
      // The call was answered and no event came: the stream reconnected meanwhile, and the stored summary knows; or the compaction waited
      // behind a turn that was interrupted or failed and never ran, and its request still waits.
      const records = await this.readSessionMessages(session);
      // The history did not tell: the next prompt looks at it.
      if (records === null) this.sessionIdsWithPendingCompaction.add(session.sessionId);
      const isRequestPending = getPendingOpenCodeCompactionRequests(records).length > 0;
      const reason = getOpenCodeCompactionFailure(records, startedAtMs) ?? (isRequestPending ? unfinishedCompactionReason : null);
      if (reason !== null) session.botCompactionOutcome = { isCompleted: false, reason };
    }
    if (!this.checkIsConversationHeld(session)) throw new Error(closedConversationReason);
    const outcome = session.botCompactionOutcome;
    if (outcome?.isCompleted === false) throw new Error(outcome.reason);
  }

  /** Whether `session`'s topic still holds its conversation: not after a stop, a hand-over to another topic or a new conversation; a server restart takes the same one up again. */
  private checkIsConversationHeld(session: OpenCodeSession): boolean {
    return this.sessions.get(keyToString(session.key))?.sessionId === session.sessionId;
  }

  /**
   * @description Look at the server every `pollMs` until the bot's compaction is over: resolves when the event stream said how it ended
   * (the call itself stays open longer when the server goes straight on with a waiting prompt), rejects when nobody works on it any
   * more — the conversation was closed, the server stopped answering, or it works on this session no longer — and when `signal` aborts.
   */
  private async watchBotCompaction(session: OpenCodeSession, signal: AbortSignal): Promise<void> {
    const { pollMs, unansweredReadLimit, idleReadLimit } = this.compactionWaitPolicy;
    let unansweredReads = 0;
    let idleReads = 0;
    await sleep(pollMs, signal);
    while (session.botCompactionOutcome === null) {
      if (!this.checkIsConversationHeld(session)) throw new Error(closedConversationReason);
      try {
        const sessionStatus = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/session/status', session.workDir), undefined, { signal });
        unansweredReads = 0;
        idleReads = checkIsOpenCodeSessionWorking(sessionStatus, session.sessionId) ? 0 : idleReads + 1;
      } catch (e) {
        unansweredReads += 1;
        if (!signal.aborted) console.warn(`[OpenCode] compaction of ${session.sessionId}: the server did not say whether it still works (${unansweredReads}/${unansweredReadLimit}):`, e instanceof Error ? e.message : e);
      }
      if (unansweredReads >= unansweredReadLimit) throw new Error('the OpenCode server stopped answering');
      if (idleReads >= idleReadLimit) throw new Error('OpenCode stopped working on it without confirming the compaction');
      await sleep(pollMs, signal);
    }
  }

  /**
   * @description Whether this thread's directory instance loaded the bot's
   * compaction plugin, read from its merged config (`GET /config`, directory
   * scoped). An instance created before the plugin was installed, or one that
   * loaded an older version of it, lacks the current text until it is recreated,
   * and then the bot must keep sending the resume guidance
   * itself. A read failure answers `false`: the guidance then appears twice,
   * which beats not at all.
   */
  async checkHasCompactionResumeHook(key: SessionKey): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return false;
    try {
      const config = await this.apiRequest<{ plugin?: unknown } | null>(
        'GET',
        buildDirectoryScopedPath('/config', session.workDir),
      );
      return checkHasOpenCodeCompactPlugin(config?.plugin);
    } catch (e) {
      console.warn(`[OpenCode] reading the server config failed:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

  /**
   * @description Read the newest compaction summary for the live session via
   * `GET /session/:id/message` (directory-scoped) and lift its text out with the
   * pure {@link getLatestOpenCodeCompactionSummary}. Used by F2 to surface the
   * appended "Where we stopped" closing section in the idle-compaction notice. A
   * read failure / no summary yields `null` (the notice then omits the block).
   */
  async getLatestCompactionSummary(key: SessionKey): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return null;
    return getLatestOpenCodeCompactionSummary(await this.readSessionMessages(session));
  }

  /** The stored messages of `session`; `null` when they cannot be read. */
  private async readSessionMessages(session: OpenCodeSession): Promise<unknown> {
    try {
      return await this.apiRequest<unknown>('GET', buildDirectoryScopedPath(`/session/${session.sessionId}/message`, session.workDir));
    } catch (e) {
      console.warn(`[OpenCode] reading the conversation failed:`, e instanceof Error ? e.message : e);
      return null;
    }
  }

  getOpenCodeSessionId(key: SessionKey): string | null {
    return this.sessions.get(keyToString(key))?.sessionId ?? null;
  }

  // Folder-scoped listing: `GET /session?directory=<workDir>` returns only the
  // sessions of the bound folder's project instance. The topic is always bound
  // before this is reached (the bot gates `/sessions` on a binding), so workDir
  // is the real working folder, never a serve-cwd fallback. Sessions created in
  // other instances (e.g. by-hand serve-cwd scatter) are intentionally absent.
  async getSessions(_key: SessionKey, workDir: string): Promise<AgentSession[]> {
    try {
      const apiSessions = await this.apiRequest<OpenCodeApiSession[]>(
        'GET',
        buildDirectoryScopedPath('/session', workDir),
      );

      if (!Array.isArray(apiSessions)) return [];

      return apiSessions.map(s => ({
        id: s.id,
        title: s.title || s.id,
        // `time.created`/`time.updated` are already epoch MILLISECONDS
        // (13-digit values verified live via GET /session). The old `* 1000`
        // pushed every date millennia into the future, so the /sessions list
        // showed "(just now)" for every entry (B13).
        createdAt: s.time?.created ? new Date(s.time.created) : new Date(),
        updatedAt: s.time?.updated ? new Date(s.time.updated) : new Date(),
      }));
    } catch (e) {
      console.error(`[OpenCode] Failed to get sessions:`, e);
      return [];
    }
  }

  /**
   * @description Read the last `limit` conversational turns of a session for the
   * resume context block via `GET /session/:id/message`. `key`/`workDir` are
   * unused — OpenCode scopes messages by session id, server-side. Maps the raw
   * records with the pure {@link mapOpenCodeMessagesToTurns}; a request failure
   * yields no turn of the history.
   *
   * Read for a hand-over to another agent too: what was taken for the conversation and is not posted yet belongs to it, as the last thing
   * said. The limit is for what was said; every message still to be posted goes along.
   */
  async getRecentTurns(key: SessionKey, _workDir: string, sessionId: string, limit: number): Promise<RecentTurn[]> {
    const waiting = this.listPromptsNotPostedTo(key, sessionId);
    let records: unknown = null;
    try {
      records = await this.apiRequest<unknown>('GET', `/session/${sessionId}/message`);
    } catch (e) {
      console.error(`[OpenCode] Failed to read recent turns:`, e);
    }
    return buildTurnsWithUnread(records, waiting, limit);
  }

  async getSessionCompactionSummary(_key: SessionKey, _workDir: string, sessionId: string): Promise<string | null> {
    return getLatestOpenCodeCompactionSummary(await this.apiRequest<unknown>('GET', `/session/${sessionId}/message`));
  }

  async readConversationForHandover(key: SessionKey, _workDir: string, sessionId: string, turnLimit: number): Promise<ConversationForHandover> {
    await this.ensureServerWithRetries('ifDown');
    const waiting = this.listPromptsNotPostedTo(key, sessionId);
    const records = await this.apiRequest<unknown>('GET', `/session/${sessionId}/message`);
    if (!Array.isArray(records)) throw new Error(`the messages of ${sessionId} came in no known shape`);
    const said = records.filter((record: OpenCodeMessageRecord | null) => record?.info?.summary !== true);
    return {
      turns: buildTurnsWithUnread(said, waiting, turnLimit),
      compactionSummary: getLatestOpenCodeCompactionSummary(records),
      model: getLatestOpenCodeAnswerModel(said),
    };
  }

  /** What was taken for the conversation `sessionId` and is not posted yet. */
  private listPromptsNotPostedTo(key: SessionKey, sessionId: string): TakenPrompt[] {
    const heldSessionId = this.sessions.get(keyToString(key))?.sessionId ?? sessionId;
    return heldSessionId === sessionId ? this.listPromptsNotPosted(key) : [];
  }

  /**
   * @description Assemble the silent-reattach recap for OpenCode: ONE
   * `GET /session/:id/message` read serves both the missed-message count (since
   * the watermark id) and the last-{@link resumeContextTurnLimit} turns. A read
   * failure degrades to an empty, watermark-unknown recap (the caller posts
   * nothing). The watermark only counts when its `sessionId` matches the session
   * being recapped — a stale watermark from a different session (`/new`,
   * `/sessions` resume keep the agent row) is treated as unknown. `isActive` is
   * derived from the fetched records (last record = an unfinished assistant
   * turn), never a blocking server probe.
   */
  async getReattachRecap(
    key: SessionKey,
    _workDir: string,
    sessionId: string,
    watermark: SeenWatermark | null,
  ): Promise<ReattachRecap> {
    let records: unknown;
    try {
      records = await this.apiRequest<unknown>('GET', `/session/${sessionId}/message`);
    } catch (e) {
      console.error(`[OpenCode] getReattachRecap read failed:`, e);
      return { missedCount: 0, turns: [], isWatermarkKnown: false, isActive: false };
    }
    // Only trust the watermark id when it was taken against THIS session.
    const watermarkId = watermark?.sessionId === sessionId ? watermark.opencodeMessageId : undefined;
    const { missedCount, isWatermarkKnown } = countOpenCodeAssistantMessagesSinceId(records, watermarkId);
    // A compaction summary is shown, or kept hidden, as the topic's setting says: never here.
    const answers = Array.isArray(records) ? records.filter((record: OpenCodeMessageRecord | null) => record?.info?.summary !== true) : records;
    const turns = mapOpenCodeMessagesToTurns(answers, resumeContextTurnLimit);
    const isActive = checkIsOpenCodeTurnInFlight(records);
    // Head watermark = the latest assistant message id, scoped to THIS session.
    // Omitted when none resolvable (head unknown → no idempotent advance).
    const latestId = getLatestOpenCodeAssistantMessageId(records);
    const headWatermark: SeenWatermark | undefined =
      latestId === undefined ? undefined : { sessionId, opencodeMessageId: latestId };
    const session = this.sessions.get(keyToString(key));
    if (session?.sessionId === sessionId && session.isMissedTextTold) return { missedCount: 0, turns: [], isWatermarkKnown: true, isActive, headWatermark };
    return { missedCount, turns, isWatermarkKnown, isActive, headWatermark };
  }

  async resumeSession(key: SessionKey, workDir: string, sessionId: string, options?: ResumeSessionOptions): Promise<void> {
    // `workDir` is now an explicit argument from the bot, sourced from the
    // thread's binding in state.json. The old code defaulted to
    // `process.env.WORK_DIR || '/workspace'`, which silently mis-routed
    // resumes to the wrong folder as soon as the bot started managing
    // multiple bindings (plan §10.3, fix to old openCodeAdapter.ts:599).
    const k = keyToString(key);
    await this.waitForServerRestart();
    return this.withLifecycleLock(k, () => this.resumeSessionInner(key, workDir, sessionId, options));
  }

  /**
   * @description Let a server restart in progress finish before a session start
   * or resume brings the server up on its own (it would race the restart's
   * attempts). Its outcome does not matter here: a failed restart leaves the
   * server down, and the caller's own attempts follow. Never called from inside
   * the restart, whose restore loop resumes through the inner body.
   */
  private async waitForServerRestart(): Promise<void> {
    if (this.serverRestart) await this.serverRestart;
  }

  /**
   * @description Fork the thread's CURRENT session into a new one that carries
   * the full conversation, and attach to it. Used by the bot's wedged-turn
   * recovery (tier 2) to restore the last dialog into a fresh, unwedged session
   * before replaying the prompt — so a stuck session doesn't lose context. The
   * new session's id is exposed via {@link getOpenCodeSessionId}, so the bot
   * persists it with the shared `persistAdapterSessionIds`. Returns the new
   * session id, or null when there is no active session or the fork failed.
   */
  async forkSession(key: SessionKey): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return null;
    const { workDir, sessionId } = session;
    try {
      const forked = await this.apiRequest<OpenCodeApiSession>('POST', `/session/${sessionId}/fork`);
      if (!forked?.id) return null;
      // resumeSession (locked) stops the wedged session and attaches to the fork
      // — same machinery as a /sessions pick, so SSE routing + watermarking are
      // re-seeded for the new id.
      await this.resumeSession(key, workDir, forked.id);
      console.log(`[OpenCode] Forked ${sessionId} -> ${forked.id} for ${keyToString(key)} (dialog preserved)`);
      return forked.id;
    } catch (e) {
      console.error(`[OpenCode] forkSession failed:`, e instanceof Error ? e.message : e);
      return null;
    }
  }

  /**
   * @description Detach any RUNNING sub-agent that is synchronously blocking the
   * thread's session, so a new prompt can be answered while the sub-agent keeps
   * working in the background (OpenCode injects its result back when it finishes).
   * No-op (returns false) when the session is inactive or has no busy sub-agent.
   * Needs the server started with `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`
   * (the bot always sets it); if not enabled the endpoint 400s and we swallow it.
   * Best-effort — a failure must never block the prompt that follows it.
   */
  async detachRunningSubagents(key: SessionKey): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive || session.busyChildSessionIds.size === 0) return false;
    try {
      const dir = encodeURIComponent(session.workDir);
      const result = await this.apiRequest<boolean>(
        'POST',
        `/experimental/session/${session.sessionId}/background?directory=${dir}`,
      );
      if (result) console.log(`[OpenCode] Backgrounded sub-agent(s) for ${keyToString(key)} to unblock the session`);
      return result === true;
    } catch (e) {
      console.warn(`[OpenCode] detachRunningSubagents failed:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

  private async resumeSessionInner(key: SessionKey, workDir: string, sessionId: string, options?: ResumeSessionOptions): Promise<void> {
    await this.stopSessionInner(key);

    const k = keyToString(key);
    await this.ensureServerForSession(key);

    console.log(`[OpenCode] Resuming session ${sessionId} for ${k} in ${workDir}`);

    try {
      // Verify session exists
      const apiSession = await this.apiRequest<OpenCodeApiSession>('GET', `/session/${sessionId}`);

      const session: OpenCodeSession = {
        key,
        sessionId: apiSession.id,
        workDir,
        isActive: true,
        currentResponseText: '',
        lastEmittedLength: 0,
        outputTimer: null,
        compactionSummaryMessageId: null,
        isBotCompactionInFlight: false,
        botCompactionOutcome: null,
        promptsHeldByCompaction: [],
        botCompactionSummaryMessageId: null,
        resumedAtMs: Date.now(),
        textProgress: new OpenCodeTextProgress(),
        isMissedTextTold: false,
        missedSummaryMessageId: null,
        wholeSummaryMessageId: null,
        unprovenSummaryParts: null,
        heldEvents: null,
        responseMessageId: null,
        isResponseCompactionSummary: false,
        childResponseText: '',
        childLastEmittedLength: 0,
        childOutputTimer: null,
        activeSubagentTitle: null,
        isModelInfoShown: false,
        modelOverride: null,
        currentModelLabel: null,
        latestParentRuntimeContext: null,
        parentAssistantObservationVersion: 0,
        partTypes: new Map(),
        statusDebounceTimer: null,
        pendingStatus: null,
        isSendFailureLatestStatus: false,
        reasoningText: '',
        reasoningStartedAt: null,
        reasoningTimer: null,
        emittedToolResultPartIds: new Set(),
        pendingQuestion: null,
        effortLevel: loadSavedEffort(key),
        isBusy: false,
        awaitingTurnResponse: false,
        sawTurnActivity: false,
        midTurnAnswerWatch: createIdleMidTurnAnswerWatch(),
        isAbortIdlePending: false,
        midTurnWatchedMessageId: null,
        newestMessageId: null,
        newestAnswerParentId: null,
        assistantMessageParentIds: new Map(),
        handledTurnErrorTexts: new Set(),
        unconsumedInputCount: 0,
        seenUserMessageIds: new Set(),
        providerRetrySignature: null,
        isAwaitingModelAfterProviderRetryAbort: false,
        isAwaitingProviderRetryAbortIdle: false,
        isAwaitingProviderRetryReplacementStart: false,
        providerRetryReplacementStartTimer: null,
        providerRetryAbortPromise: null,
        isCompacting: false,
        busyChildSessionIds: new Set(),
        // The watermark anchor is re-learned from the next finished turn; the
        // persisted watermark (read by the bot for the reattach recap) is
        // independent of this fresh-session field.
        lastMessageId: undefined,
        // A resumed session already has a name and history — never auto-rename.
        isAutoNamePending: false,
      };

      this.detachDuplicateSessionOwners(k, session.sessionId);
      this.sessions.set(k, session);
      const shownPosition = getShownPositionAtRestart(this.shownAnswers, key, sessionId, options);
      if (shownPosition !== null) session.heldEvents = [];
      // Nobody watched the conversation until now: a compaction may have been cut off meanwhile, e.g. the bot restarted during it.
      this.sessionIdsWithPendingCompaction.add(session.sessionId);
      this.connectSse(key);
      // Ready BEFORE model resolution (B18): a busy server can stall GET /config
      // for tens of seconds; the topic must not wait on it for the reattach
      // notice. Session + SSE are live here.
      this.emit('started', key);
      this.takeUpBotCompaction(session);
      // What came for the conversation before it was back, ahead of what comes from here on.
      this.ownerlessEvents.settle();
      void this.approveOpenPermissions(session).then((isRead) => { if (!isRead) this.scheduleOpenRequestsRead(); });
      if (shownPosition !== null) await this.tellMissedTexts(session, shownPosition);

      // History is only a fallback for context that predates this attachment.
      // It must not hold up the resumed session's ready signal or post a recap.
      void this.hydrateLatestParentAssistantContext(key, session);

      // Re-surface a question still open on the server (G1): this method runs on
      // BOTH silent restart re-attach AND explicit /sessions resume, so an
      // unanswered question is recovered in either case. Runs UNCONDITIONALLY
      // (not gated on isWithRecentContext) because the silent reattach — the
      // path that auto-unsticks a wedged topic after a hot rebuild — passes it
      // false. Awaited so the buttons re-post before model resolution; it
      // never throws (best-effort inside).
      const questionOutcome = await this.restoreOpenQuestion(session);
      if (questionOutcome === 'readFailed') this.scheduleOpenRequestsRead();

      // Post the short last-N-turn context block so a resume shows where the
      // conversation left off (parity with Claude — OpenCode has no flood, but
      // gets the same block). ONLY on the explicit user resume: this method
      // also runs on silent re-attach after every bot restart and on crash
      // recovery, and posting the block there spammed every active topic on
      // every hot rebuild. Best-effort: a read failure or empty history posts
      // nothing extra. Runs before model resolution for the same
      // responsiveness reason as `emit('started')` above.
      if (options?.isWithRecentContext) {
        try {
          const turns = await this.getRecentTurns(key, workDir, apiSession.id, resumeContextTurnLimit);
          const rendered = formatResumeContext(turns);
          // Complete one-shot block — post instantly, never via the dm draft
          // channel (its typing animation would "draw" this already-whole text).
          if (rendered) this.emit('output', key, rendered, { isComplete: true });
        } catch (e) {
          console.warn(`[OpenCode] resume context block failed:`, e instanceof Error ? e.message : e);
        }
      }
      // Re-resolve the model on every resume so a session that took its model
      // from the server default (no saved /model pref) keeps a populated
      // modelOverride/currentModelLabel after a bot restart — otherwise /effort
      // can't resolve the model and reports "levels unavailable" (B17).
      // Silent (emitOutput=false): the label is unchanged from the previous run
      // and already shown in the topic, so re-emitting on each restart is noise.
      await this.fetchModelInfo(key, false);

      // Re-establish the default effort on resume too (no explicit pref →
      // clamp xhigh to the re-resolved model's variants). Mirrors startSession.
      await this.applyDefaultEffortIfUnset(key);
    } catch (e) {
      console.error(`[OpenCode] Failed to resume session:`, e);
      throw e;
    }
  }

  /**
   * @description Tell the topic what the agent wrote behind `shownPosition` while the bot was away (`openCodeShownText.ts`). The history is
   * read once the event stream is open, so nothing falls between the two; the conversation's events wait meanwhile and are told after it.
   * One that cannot be read leaves what comes with the end of a text still being written.
   */
  private async tellMissedTexts(session: OpenCodeSession, shownPosition: AgentTextPosition): Promise<void> {
    await this.waitForGlobalStreamData();
    const readStartedAt = Date.now();
    let records = await this.readSessionMessages(session);
    for (let attempt = 2; attempt <= missedTextsReadAttempts && !Array.isArray(records) && Date.now() - readStartedAt < missedTextsReadRetryWithinMs; attempt += 1) {
      await sleep(missedTextsReadRetryMs);
      records = await this.readSessionMessages(session);
    }
    const heldEvents = session.heldEvents ?? [];
    session.heldEvents = null;
    if (this.sessions.get(keyToString(session.key)) !== session) return;
    if (Array.isArray(records)) this.tellUnshownTexts(session, getUnshownOpenCodeTexts(records, shownPosition));
    else session.textProgress.noteHistoryUnknown(shownPosition);
    for (const dispatchHeld of heldEvents) dispatchHeld();
  }

  private tellUnshownTexts(session: OpenCodeSession, unshown: UnshownText[]): void {
    const isTooMany = unshown.length > missedTextsMax;
    session.isMissedTextTold = !isTooMany;
    for (const text of unshown) {
      const toTell = session.textProgress.takeUnshown(text);
      if (toTell === null) continue;
      // Of a long absence the recap tells; the text the topic has the beginning of is told to its end all the same.
      if (isTooMany && text.shownLength === 0) this.shownAnswers?.passOver(session.key, this.getEndOfText(session, text));
      else this.emitUnshownText(session, toTell);
    }
  }

  private getEndOfText(session: OpenCodeSession, { messageId, partId, text }: UnshownText): AgentTextPosition {
    return { sessionId: session.sessionId, messageId, partId, length: text.length };
  }

  /** A text whose beginning was not streamed to this bot, told whole: behind what the topic has of it, or as a message of its own. */
  private emitUnshownText(session: OpenCodeSession, unshown: UnshownText): void {
    const { text, shownLength } = unshown;
    const rest = text.slice(shownLength);
    if (!rest.trim()) return;
    const place: OutboundHints = shownLength > 0
      ? { isContinuation: true, textShownBefore: text.slice(0, shownLength) }
      : { startsNewMessage: true };
    this.emit('output', session.key, rest, { ...place, isComplete: true, position: this.getEndOfText(session, unshown) });
  }

  /** Resolves with the first bytes of the event stream, or after a while without any. */
  private async waitForGlobalStreamData(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, globalStreamDataWaitMs); });
    await Promise.race([this.globalStream?.firstData, timeout]);
    clearTimeout(timer);
  }

  /**
   * @description Best-effort hydration for an idle resumed session's context
   * usage. A live SSE observation wins over this historical read even when the
   * history request resolves later.
   */
  private async hydrateLatestParentAssistantContext(key: SessionKey, session: OpenCodeSession): Promise<void> {
    // Snapshot before waiting: a queued read must never overwrite an SSE tuple
    // that arrives while the semaphore is occupied by other resumed sessions.
    const observationVersion = session.parentAssistantObservationVersion;
    await this.acquireRuntimeContextHydrationSlot();
    try {
      const currentSession = this.sessions.get(keyToString(key));
      if (
        currentSession !== session ||
        !currentSession.isActive ||
        currentSession.parentAssistantObservationVersion !== observationVersion
      ) {
        return;
      }

      const records = await this.apiRequest<unknown>('GET', `/session/${session.sessionId}/message`);
      const latestContext = getLatestOpenCodeParentAssistantContext(records, session.sessionId);
      if (!latestContext) return;

      const currentSessionAfterRead = this.sessions.get(keyToString(key));
      if (
        currentSessionAfterRead !== session ||
        !currentSessionAfterRead.isActive ||
        currentSessionAfterRead.parentAssistantObservationVersion !== observationVersion
      ) {
        return;
      }
      currentSessionAfterRead.latestParentRuntimeContext = latestContext;
    } catch (error) {
      console.warn(`[OpenCode] context hydration failed for ${keyToString(key)}:`, error instanceof Error ? error.message : error);
    } finally {
      this.releaseRuntimeContextHydrationSlot();
    }
  }

  /** @description Wait for a bounded slot before fetching optional history metadata. */
  private async acquireRuntimeContextHydrationSlot(): Promise<void> {
    if (this.runtimeContextHydrationCount < openCodeRuntimeContextHydrationConcurrency) {
      this.runtimeContextHydrationCount += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.runtimeContextHydrationWaiters.push(resolve);
    });
  }

  /** @description Hand a completed metadata-read slot to the next queued session. */
  private releaseRuntimeContextHydrationSlot(): void {
    const nextWaiter = this.runtimeContextHydrationWaiters.shift();
    if (nextWaiter) {
      nextWaiter();
      return;
    }
    this.runtimeContextHydrationCount -= 1;
  }

  /**
   * @description Ensure the single global SSE stream is open and the session's
   * directory has its scheduler MCP registered (plan 2026-06-17). Called after
   * a session is inserted active into `this.sessions` (start / resume / restart).
   * The stream is shared by ALL sessions, so it opens only for the FIRST active
   * session anywhere; later calls reuse it. Scheduler-MCP registration is per
   * directory (decoupled from the stream), gated to once per dir per server
   * generation. Keeps the `(key)` signature so the lifecycle paths and tests
   * (which stub `connectSse` / `pollSseStream`) are unchanged.
   */
  private connectSse(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    this.ensureGlobalStream();
    void this.registerSchedulerMcpForDirectory(session.workDir);
  }

  /**
   * Re-register active directories once the bot scheduler listener is ready,
   * for sessions that connected while injection was still inert. Boot binds
   * the listener before re-attaching sessions, so it does not call this.
   */
  registerSchedulerMcpForActiveSessions(): void {
    for (const session of this.sessions.values()) {
      if (session.isActive) {
        void this.registerSchedulerMcpForDirectory(session.workDir);
      }
    }
  }

  /**
   * @description Boot self-heal for the adopt path. When the bot restarts and
   * ADOPTS an already-running opencode (the server outlived the bot), that
   * server still holds the PREVIOUS bot generation's `charness` registration
   * pointing at a now-dead ephemeral port — so every session in the directory
   * reports the MCP `failed` and loses its scheduling / file-send tools. For
   * each active session's directory (de-duped — a folder can host several
   * threads), read the LIVE `GET /mcp` status and, when the `charness` entry
   * is missing or not `connected`, drop the Set gate and force a fresh POST (the
   * server overwrites a same-name registration with the current port). A dir
   * already `connected` is left alone with one exception: a folder whose OpenCode
   * config itself defines `charness` — the `connected` may be the operator's server —
   * gets the bot's own registered over it, once per server generation (the gate).
   * Best-effort per directory: a read /
   * registration error is logged and swallowed — it must never throw out of
   * boot. Supersedes {@link registerSchedulerMcpForActiveSessions} at the boot
   * call site (a not-yet-registered dir has no entry → treated as needing one).
   */
  async reconcileSchedulerMcpForActiveSessions(): Promise<void> {
    const directories = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.isActive) directories.add(session.workDir);
    }
    // Reconcile every directory concurrently so one slow/unresponsive dir can't
    // delay the others; each is best-effort (never rejects), so allSettled is
    // just a join point.
    await Promise.allSettled(
      Array.from(directories, (directory) => this.reconcileSchedulerMcpForDirectory(directory)),
    );
  }

  /**
   * @description Boot step that replaces a server started the wrong way, which a running server never corrects by itself:
   *  - the skills the bot gives its agents (`utils/agentPlugin.ts`): OpenCode reads its `OPENCODE_CONFIG_DIR` once, at start,
   *    so a server started the other way than the instance's «Bot skills» switch says — without the bot's folder while the
   *    switch is ON (an older bot, adopted ever since; the switch turned on since), with it while the switch is OFF — keeps
   *    offering the wrong thing; only the INSTANCE value counts: one server serves every topic. Replaced only when the bot
   *    owns it (its process record) AND `/proc` shows it is an `opencode … serve`, and the folder it would get is ready;
   *  - its password: a server that answers a request without one lets every local account drive its agents. Read the way such
   *    an account would, on every platform ({@link OpenCodeServerExposure}), and replaced whether the bot owns it or not — like a
   *    stale version — as long as it is an `opencode … serve` the bot may stop: one a bot from before passwords left running,
   *    and also one the operator runs on the bot's port (the idle check sees only the bot's sessions, so a turn of the
   *    operator's own in it ends; the docs tell them to start such a server with `OPENCODE_SERVER_PASSWORD`). A test's
   *    stand-in or another account's process never is.
   * The replacement is the controlled restart that restores the sessions, and only when no session is working: a busy
   * directory, or a status it cannot read, makes it look again after {@link mislaunchedServerRecheckDelayMs} (and at the
   * next boot). A server it leaves for another reason gets one log line per process. Best-effort, never rejects.
   */
  async replaceMislaunchedServer(): Promise<void> {
    if (this.profileServer) return this.replaceStaleProfileServer();
    try {
      const expectation = getOpenCodeAgentSkillsExpectation(process.env, resolveDataDir(), checkIsBotSkillsEnabled(null));
      const skillsAction = getOpenCodeAgentSkillsServerAction(await this.serverRestartOps.readServerLaunch(), expectation);
      const exposure = await this.serverRestartOps.readServerExposure();
      const faults: string[] = [];
      if (skillsAction === 'replace') {
        faults.push(expectation.kind === 'offered' ? `without the bot's skills` : `with the bot's skills, which the instance switched off`);
      }
      if (exposure === 'openStoppable') faults.push('without a password (every local account can drive its agents)');
      if (faults.length === 0) {
        const reasonsLeft: string[] = [];
        if (skillsAction === 'skipNotOwned') reasonsLeft.push(`is not owned by the bot, and offers the bot's skills only if it was started with them`);
        if (skillsAction === 'skipUnidentified') reasonsLeft.push(`cannot be identified as \`opencode serve\`, and offers the bot's skills only if it was started with them`);
        if (exposure === 'openUnstoppable') reasonsLeft.push('answers without a password, and is not an `opencode serve` of the bot\'s user it may stop');
        if (reasonsLeft.length > 0) this.announceMislaunchedServerSkipOnce(`the server ${reasonsLeft.join('; it ')}; it is left as is`);
        return;
      }
      const startedWith = faults.join(' and ');
      if (!(await this.checkIsEveryActiveSessionIdle())) {
        console.log(`[OpenCode] the server was started ${startedWith}; a session is working, looking again in ${Math.round(this.mislaunchedServerRecheckDelayMs / 60_000)} min`);
        this.scheduleMislaunchedServerRecheck();
        return;
      }
      console.log(`[OpenCode] the server was started ${startedWith}; replacing it`);
      await this.restartServer(true);
    } catch (e) {
      console.warn(`[OpenCode] could not check how the server was started:`, e instanceof Error ? e.message : e);
    }
  }

  /**
   * @description {@link replaceMislaunchedServer} for a named login's own server: the bot launches it itself, always with a password, and
   * one left on an older OpenCode is replaced when adopted (`openCodeProfileServer.ts`), so what can still be wrong with an adopted one is
   * its skills folder (the «Bot skills» switch moved since) — `getStaleness`. Replaced by the same controlled restart, only when no session
   * works; else looked at again later. Called by the boot repairs and when the server is adopted. Best-effort, never rejects.
   */
  private async replaceStaleProfileServer(): Promise<void> {
    try {
      const staleness = this.profileServer?.getStaleness() ?? null;
      if (staleness === null) return;
      const label = `the server of account ${this.profile?.id ?? '?'} (another skills setting)`;
      if (!(await this.checkIsEveryActiveSessionIdle())) {
        console.log(`[OpenCode] ${label}: a session is working, looking again in ${Math.round(this.mislaunchedServerRecheckDelayMs / 60_000)} min`);
        this.scheduleMislaunchedServerRecheck();
        return;
      }
      console.log(`[OpenCode] replacing ${label}`);
      await this.restartServer(true);
    } catch (e) {
      console.warn(`[OpenCode] could not replace the server of account ${this.profile?.id ?? '?'}:`, e instanceof Error ? e.message : e);
    }
  }

  /** @description Look again at the server once the delay is over; one pending look at a time, never holding the process open. */
  private scheduleMislaunchedServerRecheck(): void {
    if (this.mislaunchedServerRecheckTimer) return;
    this.mislaunchedServerRecheckTimer = setTimeout(() => {
      this.mislaunchedServerRecheckTimer = null;
      void this.replaceMislaunchedServer();
    }, this.mislaunchedServerRecheckDelayMs);
    this.mislaunchedServerRecheckTimer.unref();
  }

  /** @description Say once per process why {@link replaceMislaunchedServer} leaves the running server alone. */
  private announceMislaunchedServerSkipOnce(line: string): void {
    if (this.isMislaunchedServerSkipAnnounced) return;
    this.isMislaunchedServerSkipAnnounced = true;
    console.log(`[OpenCode] ${line}`);
  }

  /**
   * @description Whether no active session is working — by the adapter's own view and by each directory's status.
   *
   * The limit, known and accepted: only the folders of the bot's ACTIVE sessions are read. OpenCode offers no
   * server-wide busy reading — `GET /session/status` answers for one folder instance, `GET /project` lists git roots
   * (not the folders instances are keyed by), and the event stream reports only changes, so at boot it knows no
   * earlier state. A turn running in a folder no active bot session uses (another client on the bot's server) is not
   * seen and would end with the restart; the step runs once per bot start and only while a replacement is pending.
   */
  private async checkIsEveryActiveSessionIdle(): Promise<boolean> {
    const activeSessions = Array.from(this.sessions.values()).filter((session) => session.isActive);
    if (activeSessions.some((session) => session.isBusy)) return false;
    const directories = new Set(activeSessions.map((session) => session.workDir));
    for (const directory of directories) {
      const sessionStatus = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/session/status', directory));
      if (!checkIsOpenCodeSessionStatusIdle(sessionStatus)) return false;
    }
    return true;
  }

  /**
   * @description Boot step that makes every active directory's instance load the
   * bot's compaction plugin. OpenCode reads plugins once per directory instance,
   * so an instance created before the plugin file existed (a server that outlived
   * the bot, actagent's included) never gets it on its own, and one that loaded an
   * older version keeps the older text. Installs the file, then per directory
   * (de-duped, concurrently) recreates the instance when it lacks the current
   * plugin and nothing in it is running. A recreated directory loses
   * its runtime `charness` registration, so its Set gate is dropped here and
   * the boot caller reconciles the MCP right after.
   */
  async activateCompactionPluginForActiveSessions(): Promise<void> {
    const directories = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.isActive) directories.add(session.workDir);
    }
    if (directories.size === 0) return;
    if (installOpenCodeCompactPlugin() === 'failed') return;
    await Promise.allSettled(
      Array.from(directories, (directory) => this.activateCompactionPluginForDirectory(directory)),
    );
  }

  /**
   * @description One directory of {@link activateCompactionPluginForActiveSessions}:
   * read its instance's plugin list and session status, and recreate it
   * (`POST /instance/dispose`) only when the plugin is missing and every session
   * is idle. Best-effort — errors are logged and swallowed.
   */
  private async activateCompactionPluginForDirectory(directory: string): Promise<void> {
    try {
      const config = await this.apiRequest<{ plugin?: unknown } | null>(
        'GET',
        buildDirectoryScopedPath('/config', directory),
      );
      const sessionStatus = await this.apiRequest<unknown>(
        'GET',
        buildDirectoryScopedPath('/session/status', directory),
      );
      const activation = getCompactPluginActivation({ pluginSpecs: config?.plugin, sessionStatus });
      if (activation === 'loaded') return;
      if (activation === 'busy') {
        console.log(`[OpenCode] compaction plugin not loaded in ${directory} yet; it is busy, the next boot retries`);
        return;
      }
      await this.apiRequest('POST', buildDirectoryScopedPath('/instance/dispose', directory));
      this.registeredSchedulerMcpDirs.delete(directory);
      this.isBotMcpNameInConfigByDirectory.delete(directory);
      console.log(`[OpenCode] recreated the ${directory} instance so it loads the compaction plugin`);
    } catch (e) {
      console.warn(
        `[OpenCode] compaction plugin activation failed for ${directory}:`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  /**
   * @description Reconcile ONE directory: read the live `GET /mcp` status and,
   * when `charness` is missing or not `connected`, drop the Set gate and
   * force a fresh POST. A `connected` one is not simply trusted: the folder's
   * config is read ({@link readIsBotMcpNameInConfig}); where it defines `charness`
   * the bot's own is registered over it unless the gate shows this server generation
   * already has it, and a config that cannot be read arms a `configRead` retry.
   * Best-effort — a read/registration error is logged, scheduled for a retry, and swallowed so it never rejects out of
   * {@link reconcileSchedulerMcpForActiveSessions}.
   */
  private async reconcileSchedulerMcpForDirectory(directory: string): Promise<void> {
    try {
      const mcpStatus = await this.apiRequest<unknown>(
        'GET',
        buildDirectoryScopedPath('/mcp', directory),
      );
      if (!checkNeedsSchedulerMcpReregister(mcpStatus)) {
        // `connected` may be the operator's own server of the bot's name — a recreated instance brings the config's back and drops the
        // bot's runtime registration, and the status cannot tell the two apart. Where the config defines the name, register the bot's own.
        const isBotNameInConfig = await this.readIsBotMcpNameInConfig(directory);
        if (isBotNameInConfig === null) {
          // Whose the connected server is stays unknown until the config is read: try again rather than leave the folder on a guess
          // that, when wrong, leaves its agents without the bot's tools until the next boot. The bot's own is most likely in place,
          // and the retry's lines say it is the READ that is pending, not the registration.
          this.scheduleSchedulerMcpRetry(directory, 'configRead');
          return;
        }
        // Register the bot's own only when the gate shows no registration in this server generation: one that is there replaced the
        // operator's server and is still in place, and a second POST would replace the live connection under an agent's running call.
        // A server restart and an instance recreate drop the gate with the registration, and a fresh process starts with it empty.
        if (isBotNameInConfig && !this.registeredSchedulerMcpDirs.has(directory)) {
          await this.registerSchedulerMcpForDirectory(directory);
          return;
        }
        // A registration that timed out can still have landed on the server: the connected one ends its retry.
        this.clearSchedulerMcpRetry(directory);
        return;
      }
      // The live server contradicts the Set gate (stale entry from a prior
      // generation): clear it so the re-POST actually fires.
      this.registeredSchedulerMcpDirs.delete(directory);
      await this.registerSchedulerMcpForDirectory(directory);
    } catch (e) {
      console.warn(
        `[OpenCode] scheduler MCP reconcile failed for ${directory}:`,
        e instanceof Error ? e.message : e,
      );
      this.scheduleSchedulerMcpRetry(directory);
    }
  }

  /**
   * @description Retry a failed scheduler-MCP registration for `directory` after
   * the next pause of {@link schedulerMcpRetryDelaysMs}. The retry runs the
   * reconcile rather than a bare POST: a registration that timed out may have
   * landed after all, and then nothing needs sending. A retry already pending
   * covers a second failure, and one that fires after the folder's last session
   * ended does nothing.
   */
  private scheduleSchedulerMcpRetry(directory: string, pending?: SchedulerMcpPending): void {
    const retry = this.schedulerMcpRetries.get(directory) ?? { attempt: 0, timer: null, pending: pending ?? 'registration' };
    // The kind is stored on the entry when it is first armed. A caller that knows what is failing now says so; the reconcile's own
    // catch (a status read that failed) names nothing and keeps what the entry already says.
    if (pending !== undefined) retry.pending = pending;
    if (retry.timer) return;
    const delayMs = getSchedulerMcpRetryDelayMs(retry.attempt);
    if (delayMs === null) {
      this.schedulerMcpRetries.delete(directory);
      console.warn(describeSchedulerMcpPending(retry.pending, directory).gaveUp);
      return;
    }
    retry.attempt += 1;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      const hasActiveSession = Array.from(this.sessions.values()).some(
        (session) => session.isActive && session.workDir === directory,
      );
      if (!hasActiveSession) {
        this.schedulerMcpRetries.delete(directory);
        return;
      }
      void this.reconcileSchedulerMcpForDirectory(directory);
    }, delayMs);
    retry.timer.unref?.();
    this.schedulerMcpRetries.set(directory, retry);
    console.log(
      `[OpenCode] retrying ${describeSchedulerMcpPending(retry.pending, directory).retrying} ` +
        `in ${Math.round(delayMs / 1000)}s (${retry.attempt}/${schedulerMcpRetryDelaysMs.length})`,
    );
  }

  /**
   * @description Forget `directory`'s pending retry: the job it was for is done — `charness` is in place, and whose it is is known
   * (see {@link schedulerMcpRetries}).
   */
  private clearSchedulerMcpRetry(directory: string): void {
    const retry = this.schedulerMcpRetries.get(directory);
    if (!retry) return;
    if (retry.timer) clearTimeout(retry.timer);
    this.schedulerMcpRetries.delete(directory);
  }

  /**
   * @description Mark a session inactive and tear down the global SSE stream IFF
   * it was the LAST active session anywhere. The stream is reference-counted by
   * the TOTAL active-session count (recomputed from `this.sessions` so it can
   * never drift): any other active session — in any folder — keeps it open.
   *
   * Order-independent: callers vary in whether they pre-set `isActive = false`
   * (`stopSessionInner` does, before calling here), so the decision counts OTHER
   * active sessions and treats this one as departing. `before = other + 1`,
   * `after = other` → `close` exactly when no sibling keeps the stream alive.
   */
  private disconnectSse(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    session.isActive = false;
    // Count OTHER active sessions (excluding this departing one) — `before =
    // other + 1`, `after = other` → `close` exactly when no sibling anywhere
    // keeps the global stream alive.
    const otherActive = this.countActiveSessions(key);
    if (getSseStreamTransition(otherActive + 1, otherActive) === 'close') {
      this.closeGlobalStream();
    }
  }

  /**
   * @description Total count of currently-active sessions, optionally excluding
   * one key (the departing session in a teardown decision) — the reference count
   * the single global stream's lifecycle keys on.
   */
  private countActiveSessions(excludeKey?: SessionKey): number {
    const excludeKeyStr = excludeKey ? keyToString(excludeKey) : null;
    let count = 0;
    for (const [keyStr, session] of this.sessions) {
      if (keyStr === excludeKeyStr) continue;
      if (session.isActive) count += 1;
    }
    return count;
  }

  /**
   * @description Open the single `/global/event` stream if it is not already
   * open (plan 2026-06-17). Idempotent — a second active session finds the
   * stream present and no-ops. The reader runs detached; a fatal start error
   * surfaces to every active session so the user isn't left with a silently-dead
   * session (audit S10 / #43).
   */
  private ensureGlobalStream(): void {
    if (this.globalStream) return;

    let noteFirstData = (): void => {};
    const firstData = new Promise<void>((resolve) => { noteFirstData = resolve; });
    const stream: SseStreamState = {
      firstData,
      noteFirstData,
      directory: globalStreamLabel,
      controller: null,
      stallTimer: null,
      reconnectTimer: null,
      isClosed: false,
    };
    this.globalStream = stream;

    // `/global/event` multiplexes every project instance's events (each wrapped
    // in `payload`, tagged with a top-level `directory`), delivering reliably
    // regardless of connection age (plan 2026-06-17 S1: the per-directory
    // endpoint goes silent for an aged sole subscriber on opencode 1.14.41).
    // Each event is parsed once here and routed by envelope directory + sessionID.
    const sseUrl = `${this.getServerUrl()}/global/event`;
    console.log(`[OpenCode] Connecting global SSE: ${sseUrl}`);
    appendDiagLog(`sse open ${globalStreamLabel}`);

    this.pollSseStream(stream, sseUrl).catch((e) => {
      console.error(`[OpenCode] global SSE connection error:`, e);
      this.emitToAllActiveSessions('error', e instanceof Error ? e : new Error(String(e)));
    });
  }

  /**
   * @description Register the bot's scheduler MCP server for `directory`'s
   * OpenCode instance via the runtime `POST /mcp?directory=` endpoint (plan
   * 2026-06-17 S3). Idempotent on the server (re-POSTing the same `name`
   * overwrites/no-ops) and gated by `registeredSchedulerMcpDirs` so it runs once
   * per directory per server generation — `restartServer` clears the Set so a
   * dir is re-registered after the server's MCP table is wiped. Inert until
   * injection is configured — the builder returns `null` and this no-ops. A
   * registration FAILURE is logged, scheduled for a retry, and swallowed:
   * scheduling tools are an enhancement, the session must still start.
   */
  private async registerSchedulerMcpForDirectory(directory: string): Promise<void> {
    if (this.registeredSchedulerMcpDirs.has(directory)) return;
    const registration = await buildOpenCodeSchedulerMcpRegistration(directory);
    if (!registration) return;
    if (this.registeredSchedulerMcpDirs.has(directory)) return;
    try {
      await this.apiRequest<unknown>(
        'POST',
        buildDirectoryScopedPath('/mcp', directory),
        registration,
      );
      this.registeredSchedulerMcpDirs.add(directory);
      appendDiagLog(`scheduler mcp registered dir=${directory}`);
    } catch (e) {
      console.warn(
        `[OpenCode] scheduler MCP registration failed for ${directory}:`,
        e instanceof Error ? e.message : e,
      );
      this.scheduleSchedulerMcpRetry(directory, 'registration');
      return;
    }
    // The registration replaced a server of the same name that the operator's own config defines (measured against a live server); the
    // read warns, once per folder, when there is one.
    await this.readIsBotMcpNameInConfig(directory);
    this.clearSchedulerMcpRetry(directory);
  }

  /**
   * @description Whether the operator's own OpenCode config defines the bot's server name in `directory`'s instance, from the folder's
   * `GET /config`: asked once per folder and server generation, so a reconcile never repeats the request or its log line. The status map
   * cannot say it — it lists the operator's servers and runtime registrations alike, and a `connected` charness may be the operator's.
   * The first answer that defines the bot's name warns, once, what to rename: the name is the bot's, and the bot registers its own over
   * it. `null` when the config could not be read (logged): nothing is cached and nothing is decided on it.
   */
  private async readIsBotMcpNameInConfig(directory: string): Promise<boolean | null> {
    const known = this.isBotMcpNameInConfigByDirectory.get(directory);
    if (known !== undefined) return known;
    try {
      const config = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/config', directory));
      const lookup = getOpenCodeConfigMcpLookup(config, schedulerMcpServerName);
      if (lookup === 'unreadable') throw new Error('GET /config did not answer a config');
      const isBotNameInConfig = lookup === 'defined';
      this.isBotMcpNameInConfigByDirectory.set(directory, isBotNameInConfig);
      if (isBotNameInConfig) {
        console.warn(
          `[OpenCode] ${directory}: the OpenCode config defines an MCP server named ${schedulerMcpServerName} — that name belongs to the bot, ` +
            `so the bot registers its own over it; rename yours to keep it`,
        );
      }
      return isBotNameInConfig;
    } catch (e) {
      console.warn(`[OpenCode] reading the OpenCode config of ${directory} failed:`, e instanceof Error ? e.message : e);
      return null;
    }
  }

  /**
   * @description Tear down the global SSE stream: latch it closed, abort the
   * in-flight reader (unblocks `reader.read()` immediately — audit S7 / #12),
   * cancel its stall + reconnect timers, and drop the reference.
   */
  private closeGlobalStream(): void {
    const stream = this.globalStream;
    if (!stream) return;
    stream.isClosed = true;
    if (stream.controller) {
      stream.controller.abort();
      stream.controller = null;
    }
    this.clearStreamStallTimer(stream);
    if (stream.reconnectTimer) {
      clearTimeout(stream.reconnectTimer);
      stream.reconnectTimer = null;
    }
    this.globalStream = null;
    appendDiagLog(`sse close ${globalStreamLabel}`);
  }

  /** Emit an event to every active session. */
  private emitToAllActiveSessions(
    eventName: 'error',
    error: Error,
  ): void {
    for (const session of this.sessions.values()) {
      if (session.isActive) {
        this.emit(eventName, session.key, error);
      }
    }
  }

  /**
   * @description Resolve model for the session. Priority:
   * 1. Thread's saved preference (from previous /model selection)
   * 2. OpenCode server's defaultModel (config.model -> model.json recent -> first provider)
   * 3. "not set"
   *
   * `emitOutput` controls whether the resolved `Model: <label>` line is sent to
   * the topic. A fresh `startSession` emits it (the user just opened the
   * session); a `resumeSession` after a bot restart re-resolves the SAME model
   * silently — the label is already in the topic from the previous run, so
   * re-emitting on every hot-restart is noise (B17). Resolution must still run
   * to repopulate `modelOverride`/`currentModelLabel` so `/effort` can read them.
   */
  private async fetchModelInfo(key: SessionKey, emitOutput = true): Promise<void> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive || session.isModelInfoShown) return;

    // 1. Check this thread's saved model preference
    if (this.restoreSavedModel(key, session, emitOutput)) return;

    // 2. Ask OpenCode server for default model
    try {
      const config = await this.apiRequest<{
        model?: string;
        defaultModel?: { providerID: string; modelID: string };
      }>('GET', '/config');

      console.log(`[OpenCode] GET /config: model=${config?.model || 'unset'}, defaultModel=${config?.defaultModel ? `${config.defaultModel.providerID}/${config.defaultModel.modelID}` : 'unset'}`);

      if (config?.defaultModel?.providerID && config?.defaultModel?.modelID) {
        const label = `${config.defaultModel.providerID}/${config.defaultModel.modelID}`;
        session.currentModelLabel = label;
        session.modelOverride = {
          providerID: config.defaultModel.providerID,
          modelID: config.defaultModel.modelID,
        };
        session.isModelInfoShown = true;
        console.log(`[OpenCode] Default model: ${label}`);
        if (emitOutput) this.emit('output', key, `Model: ${label}`);
        return;
      }

      if (config?.model) {
        const slashIdx = config.model.indexOf('/');
        if (slashIdx > 0) {
          session.modelOverride = {
            providerID: config.model.slice(0, slashIdx),
            modelID: config.model.slice(slashIdx + 1),
          };
        }
        session.currentModelLabel = config.model;
        session.isModelInfoShown = true;
        console.log(`[OpenCode] Default model (config): ${config.model}`);
        if (emitOutput) this.emit('output', key, `Model: ${config.model}`);
        return;
      }
    } catch (e) {
      // Transient failure (server booting / sick). Do NOT claim "not set":
      // leave isModelInfoShown false and currentModelLabel untouched so the
      // next assistant message (handleMessageUpdate) corrects it with the
      // real model label.
      console.log(`[OpenCode] fetchModelInfo failed:`, e instanceof Error ? e.message : e);
      return;
    }

    // 3. Server answered but reported no default model — genuinely not set.
    console.log(`[OpenCode] No default model resolved`);
    session.currentModelLabel = 'not set';
    if (emitOutput) this.emit('output', key, `Model: not set (use /model to select)`);
  }

  /**
   * @description Fetch-based SSE reader for the single `/global/event` stream
   * (plan 2026-06-17). OpenCode sends every event as a `data:` line with a JSON
   * envelope `{ directory, payload: { type, properties } }`; this one stream
   * multiplexes every project instance, so each line is parsed once here and
   * routed by the envelope `directory` + `sessionID` to its owning session.
   *
   * On connection failure: checks if the server is alive, attempts a restart if
   * dead, and retries forever with capped exponential backoff until reconnect
   * succeeds — as long as the stream is still wanted (not closed).
   */
  private async pollSseStream(stream: SseStreamState, sseUrl: string, reconnectAttempt = 0, reconnectStartTs = Date.now()): Promise<void> {
    if (stream.isClosed) return;
    // The "directory" is the fixed `globalStreamLabel` — a log marker only; the
    // global stream has no per-folder scope (events carry their own directory).
    const streamLabel = stream.directory;

    const headers: Record<string, string> = {
      'Accept': 'text/event-stream',
      ...this.getServerAuthHeaders(),
    };

    // Audit S7 / #12: SSE was previously read with no abort path —
    // `await reader.read()` blocks until bytes arrive, so a teardown during a
    // silent server couldn't actually free the connection. The stream-scoped
    // controller is stored so `closeGlobalStream` can abort the in-flight
    // `fetch` and `reader.read` immediately.
    const controller = new AbortController();
    stream.controller = controller;

    let sawData = false;

    try {
      const response = await fetch(sseUrl, { headers, signal: controller.signal });

      if (!response.ok || !response.body) {
        console.error(`[OpenCode] SSE connection failed for ${streamLabel}: ${response.status}`);
        await response.body?.cancel().catch(() => {});
        await this.handleSseReconnect(stream, sseUrl, reconnectAttempt, reconnectStartTs, `HTTP ${response.status}`);
        return;
      }

      console.log(`[OpenCode] SSE connected for ${streamLabel}`);
      appendDiagLog(`sse connected dir=${streamLabel} attempt=${reconnectAttempt}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      // Arm the stall watchdog before the first read and re-arm on every chunk;
      // a silently dead stream (no bytes, not even a heartbeat) would otherwise
      // park `reader.read()` forever with no reconnect.
      this.armSseStallWatchdog(stream, controller);

      while (!stream.isClosed) {
        const { done, value } = await reader.read();
        if (done) break;
        this.armSseStallWatchdog(stream, controller);

        // Audit S7 / #12: a flapping server used to reset `reconnectAttempt`
        // on a *successful TCP connect*, so the 5-attempts ceiling never
        // bounded anything. Reset only once we observe actual application
        // data, and keep a wall-clock budget so even data-producing flaps
        // get capped.
        if (!sawData) {
          sawData = true;
          stream.noteFirstData();
          reconnectAttempt = 0;
          reconnectStartTs = Date.now();
          appendDiagLog(`sse first-data dir=${streamLabel}`);
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;

          const dataStr = line.slice(6);
          this.routeSseData(dataStr);
        }
      }

      // Leaving the read loop: disarm before any reconnect await so the
      // watchdog can't fire against this (now-finished) controller.
      this.clearStreamStallTimer(stream);
      reader.cancel().catch(() => {});

      // If the stream is still wanted but the server closed it, reconnect.
      if (!stream.isClosed) {
        console.log(`[OpenCode] SSE stream for ${streamLabel} ended while wanted, reconnecting...`);
        await this.handleSseReconnect(stream, sseUrl, reconnectAttempt, reconnectStartTs, 'stream ended');
      }
    } catch (e) {
      this.clearStreamStallTimer(stream);
      // An aborted controller means either `closeGlobalStream` (stream no
      // longer wanted → just exit) or the stall watchdog firing on a silently
      // dead stream (stream still wanted → reconnect).
      if (controller.signal.aborted) {
        if (!stream.isClosed) {
          await this.handleSseReconnect(stream, sseUrl, reconnectAttempt, reconnectStartTs, 'stall');
        }
        return;
      }
      if (!stream.isClosed) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        console.error(`[OpenCode] SSE error for ${streamLabel}:`, errorMessage);
        await this.handleSseReconnect(stream, sseUrl, reconnectAttempt, reconnectStartTs, errorMessage);
      }
    } finally {
      this.clearStreamStallTimer(stream);
      if (stream.controller === controller) stream.controller = null;
    }
  }

  /**
   * @description (Re)arm a stream's stall watchdog. OpenCode emits a
   * `server.heartbeat` every ~10 s, so a live stream always delivers bytes
   * within `sseStallTimeoutMs`; if none arrive the socket is silently dead
   * (open TCP, no FIN/RST) and `reader.read()` would park forever. Aborting the
   * controller unblocks the reader so `pollSseStream`'s catch path reconnects.
   * Re-armed on every chunk, so heartbeats keep a healthy stream alive.
   */
  private armSseStallWatchdog(stream: SseStreamState, controller: AbortController): void {
    this.clearStreamStallTimer(stream);
    stream.stallTimer = setTimeout(() => {
      stream.stallTimer = null;
      appendDiagLog(`sse stall dir=${stream.directory} idle>${sseStallTimeoutMs}ms`);
      controller.abort();
    }, sseStallTimeoutMs);
  }

  /** Cancel a stream's stall watchdog if armed. Idempotent. */
  private clearStreamStallTimer(stream: SseStreamState): void {
    if (stream.stallTimer) {
      clearTimeout(stream.stallTimer);
      stream.stallTimer = null;
    }
  }

  /**
   * @description Handle reconnection for the single global stream with server
   * health check, auto-restart, and exponential backoff. If the server is dead,
   * attempts a restart before reconnecting. Never gives up while the stream is
   * still wanted — reconnects until success — with backoff capped at
   * `maxSseReconnectDelayMs`. The only exits are an unrestartable server
   * (handled by `restartServer`) or a closed stream.
   */
  private async handleSseReconnect(
    stream: SseStreamState,
    sseUrl: string,
    attempt: number,
    reconnectStartTs: number,
    reason: string,
  ): Promise<void> {
    if (stream.isClosed) return;
    const streamLabel = stream.directory;

    const elapsed = Date.now() - reconnectStartTs;

    // Check if the server process is still alive
    const isServerAlive = await checkIsOpenCodeServerRunning();

    if (!isServerAlive) {
      console.log(`[OpenCode] Server is not responding, attempting restart before SSE reconnect...`);
      const restarted = await this.restartServer();
      if (!restarted) {
        // restartServer already notified threads and cleaned up sessions
        return;
      }
      // restartServer re-opens the global stream via the resume path; if this
      // stream was torn down in the process, stop here so we don't double-open it.
      if (stream.isClosed) return;
      // Server restarted — reset the attempt counter so backoff starts fresh.
      attempt = 0;
    }

    // Never give up while the stream is wanted: reconnect forever until
    // success. Cap the exponential backoff so steady-state retries settle at
    // `maxSseReconnectDelayMs` instead of growing without bound.
    const delay = Math.min(
      sseReconnectBaseDelayMs * Math.pow(2, Math.min(attempt, maxSseReconnectBackoffExponent)),
      maxSseReconnectDelayMs,
    );
    console.log(`[OpenCode] SSE reconnecting ${streamLabel} in ${delay}ms (attempt ${attempt + 1}, reason: ${reason}, elapsed: ${Math.round(elapsed / 1000)}s)`);
    appendDiagLog(`sse reconnect dir=${streamLabel} attempt=${attempt + 1} reason=${reason} delay=${delay}ms`);

    // Store the timer handle on the stream so `closeGlobalStream` can cancel
    // it; otherwise a `setTimeout` fired after the stream is gone re-enters
    // `pollSseStream` for a dead stream and keeps the event loop alive (audit
    // S8 / #14).
    await new Promise<void>(resolve => {
      stream.reconnectTimer = setTimeout(() => {
        stream.reconnectTimer = null;
        resolve();
      }, delay);
    });

    if (!stream.isClosed) {
      this.pollSseStream(stream, sseUrl, attempt + 1, reconnectStartTs).catch(() => {});
    }
  }

  /**
   * @description Route a single raw SSE `data:` line from the global stream: parsed ONCE, handed to the topic that holds its session, by the
   * session's id or by who started it. One no topic is known to hold waits until that is found out (`openCodeOwnerlessEvents.ts`): the folder
   * is no proof, two topics and a person's own OpenCode may share it. The envelope's `directory` tells the project instance the replies to
   * questions and permissions go to.
   *
   * Also the entry the SSE unit tests drive (a session injected into the map + synthesized payload-wrapped envelope), so the real
   * parse→route→dispatch path is exercised end to end.
   */
  private routeSseData(dataStr: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      return;
    }

    const event = normaliseOpenCodeSseEvent(parsed);
    if (!event) return;

    this.trackSessionLineage(event);

    // Server-wide by design: there is no owner to look up.
    if (event.type === 'server.connected' || event.type === 'server.heartbeat') {
      this.dispatchSessionLessEvent(event);
      return;
    }
    const sessionId = this.getSessionIdFromEvent(event);
    if (!sessionId) {
      console.warn(`[OpenCode] dropping ${event.type} without sessionID`);
      if (criticalSseEventTypes.has(event.type)) this.logSseDropOncePerWindow(event.type, '<no-session-id>');
      return;
    }
    if (this.dispatchToOwner(event) || ignoredSseEventTypes.has(event.type)) return;
    this.ownerlessEvents.take({ sessionId, event, isKept: waitedForSseEventTypes.has(event.type) });
  }

  /**
   * @description Hand an event to the ONE topic whose conversation it belongs to (B20): the session's own, else the nearest one above it.
   * `false` when no topic is known to hold it. The links walked are refreshed, so an actively-routing child is never the one forgotten.
   */
  private dispatchToOwner(event: OpenCodeSseEvent): boolean {
    const sessionId = this.getSessionIdFromEvent(event);
    const ownerKeyStr = sessionId === null ? null : this.resolveEventOwnerKey(sessionId, { refreshLineageOnUse: true });
    const ownerSession = ownerKeyStr === null ? undefined : this.sessions.get(ownerKeyStr);
    if (!ownerSession) return false;
    // The owning project instance is the envelope's `directory`, used for instance-scoped replies.
    this.dispatchSseEvent(ownerSession.key, event, event.directory);
    return true;
  }

  /** The session that started this one, as the server tells; `null` for none, and when the server has no such session. */
  private async readParentSessionId(sessionId: string): Promise<string | null> {
    try {
      const session = await this.apiRequest<OpenCodeApiSession>('GET', `/session/${sessionId}`);
      return session.parentID ?? null;
    } catch (e) {
      if (e instanceof OpenCodeApiStatusError && e.status === notFoundStatus) return null;
      throw e;
    }
  }

  setAwaitedSessions(sessionIds: readonly string[]): void {
    this.ownerlessEvents.setAwaited(sessionIds);
  }

  /**
   * @description Handle a session-less event (`server.connected` /
   * `server.heartbeat`) — server-wide by design, with no owning topic. Kept
   * separate from {@link dispatchSseEvent} so the latter always has a real
   * owner key.
   */
  private dispatchSessionLessEvent(event: OpenCodeSseEvent): void {
    if (event.type === 'server.connected') {
      console.log(`[OpenCode] SSE: server.connected`);
    }
    // server.heartbeat is intentionally silent — it only re-arms the watchdog.
  }

  /**
   * @description Dispatch a normalised, OWNED SSE event to its owning session's
   * handlers. `key` is the resolved single owner (B20); `directory` is the
   * owning project instance (the event envelope's `directory`), used for
   * instance-scoped question / permission replies.
   */
  private dispatchSseEvent(key: SessionKey, event: OpenCodeSseEvent, directory: string | undefined): void {
    const eventType = event.type;
    const eventSessionId = this.getSessionIdFromEvent(event);

    const session = this.sessions.get(keyToString(key));
    // A routed event whose session id is NOT the owner's own id reached us via
    // lineage descent → it belongs to a SUB-AGENT (child session). Computed
    // ONCE here and threaded into the part handlers — they must never
    // re-derive it (S4).
    const isSubagentEvent = Boolean(
      session?.isActive && eventSessionId && eventSessionId !== session.sessionId,
    );
    if (session && isSubagentEvent) {
      appendDiagLog(`sse route-descendant ${eventType} es=${eventSessionId} -> ${session.sessionId}`);
    }
    // A sub-agent's question comes behind the missed words of the conversation, as its own does.
    const isHeldWithConversation = !isSubagentEvent || (eventType === 'question.asked' && session?.heldEvents);
    if (session?.isActive && isHeldWithConversation && this.holdEvent(session, event, directory)) return;

    switch (eventType) {
      case 'message.part.updated':
      case 'message.part.delta':
        this.handlePartUpdate(key, event.properties, isSubagentEvent);
        break;

      case 'message.updated':
        this.handleMessageUpdate(key, event.properties);
        break;

      case 'session.idle':
        this.handleSessionIdle(key, event.properties);
        break;

      case 'session.status':
        this.handleSessionStatus(key, eventSessionId, event.properties);
        break;

      case 'session.next.compaction.started':
        this.setCompacting(key, true);
        break;

      case 'session.next.compaction.ended':
      case 'session.compacted':
        // A sub-agent's compaction is not the one the bot waits for.
        if (eventType === 'session.compacted' && !isSubagentEvent && session?.isBotCompactionInFlight) session.botCompactionOutcome = { isCompleted: true };
        this.noteOwnCompactionCompleted(key, eventType);
        this.setCompacting(key, false);
        break;

      case 'session.error':
        this.handleSessionError(key, eventSessionId, event.properties);
        break;

      case 'permission.asked':
        this.handlePermissionAsked(key, event.properties, directory);
        break;

      case 'question.asked':
        this.handleQuestionAsked(key, event.properties, directory);
        break;

      default:
        // Log unhandled event types for debugging, skipping the ones we
        // intentionally ignore (heartbeat + global-only bookkeeping) so the
        // multiplexed global stream doesn't spam stdout (plan 2026-06-17 S2).
        if (eventType !== 'server.heartbeat' && !ignoredSseEventTypes.has(eventType)) {
          console.log(`[OpenCode] SSE event: ${eventType}`);
        }
        break;
    }
  }

  /**
   * @description Whether an event of the conversation itself waits for a look at its history: one that needs the look starts it, and those
   * after it wait too, so they are told in their order.
   */
  private holdEvent(session: OpenCodeSession, event: OpenCodeSseEvent, directory: string | undefined): boolean {
    const dispatch = (): void => this.dispatchSseEvent(session.key, event, directory);
    if (session.heldEvents !== null) {
      session.heldEvents.push(dispatch);
      return true;
    }
    const readMissed = this.getMissedMessageRead(session, event);
    if (readMissed === null) return false;
    const heldEvents = [dispatch];
    session.heldEvents = heldEvents;
    void this.readSessionMessages(session).then((records) => {
      session.heldEvents = null;
      if (this.sessions.get(keyToString(session.key)) !== session) return;
      readMissed(records);
      for (const dispatchHeld of heldEvents) dispatchHeld();
    });
    return true;
  }

  /**
   * @description What the bot has to read of a message that was under way when it took the conversation up: OpenCode announces a message, and
   * the kind of each part, once, before the text. `null`: nothing for this event. Two looks at most:
   *  - at the first piece of a message nobody announced: whether it is a compaction summary, and which of its parts are the model's reasoning;
   *  - at the end of such a summary: its text, to be posted whole ({@link postWholeSummary}).
   */
  private getMissedMessageRead(session: OpenCodeSession, event: OpenCodeSseEvent): ((records: unknown) => void) | null {
    const info = event.type === 'message.updated' ? (event.properties.info as OpenCodeMessageInfo | undefined) : undefined;
    if (info?.role === 'assistant' && info.id && session.resumedAtMs !== null) {
      const isUnderWaySinceBefore = info.time?.created !== undefined && info.time.created < session.resumedAtMs;
      if (!isUnderWaySinceBefore) session.resumedAtMs = null;
      else if (info.summary === true) this.noteMissedSummary(session, info.id);
    }
    if (session.unprovenSummaryParts !== null && info?.id === session.missedSummaryMessageId) {
      if (info?.summary === true) session.unprovenSummaryParts = null;
      else this.takeBackMissedSummary(session, session.unprovenSummaryParts);
    }
    const missedSummaryId = session.missedSummaryMessageId;
    // What a summary that failed had written is told by nobody, also when a later compaction ends.
    if (missedSummaryId !== null && info?.id === missedSummaryId && info.error) session.wholeSummaryMessageId = missedSummaryId;
    const isSummaryOver = event.type === 'session.compacted' || (info?.id === missedSummaryId && Boolean(info?.finish));
    if (missedSummaryId !== null && isSummaryOver && session.wholeSummaryMessageId !== missedSummaryId) {
      return (records) => this.postWholeSummary(session, missedSummaryId, getOpenCodeMessageText(findOpenCodeMessageRecord(records, missedSummaryId)?.parts ?? []));
    }
    if (session.resumedAtMs === null || (event.type !== 'message.part.updated' && event.type !== 'message.part.delta')) return null;
    const messageId = (event.properties.messageID as string | undefined) || (event.properties.part as OpenCodePart | undefined)?.messageID;
    if (!messageId || session.seenUserMessageIds.has(messageId)) return null;
    return (records) => {
      session.resumedAtMs = null;
      const record = findOpenCodeMessageRecord(records, messageId);
      for (const part of record?.parts ?? []) {
        if (part.id && part.type) session.partTypes.set(part.id, part.type);
      }
      if (record?.info?.summary === true) this.noteMissedSummary(session, messageId);
      if (record !== null || !session.isBotCompactionInFlight) return;
      // The history did not tell: while the bot's compaction runs, what is written is most likely its summary.
      this.noteMissedSummary(session, messageId);
      session.unprovenSummaryParts = [];
    };
  }

  private noteMissedSummary(session: OpenCodeSession, messageId: string): void {
    session.resumedAtMs = null;
    session.missedSummaryMessageId = messageId;
    session.compactionSummaryMessageId = messageId;
    if (session.isBotCompactionInFlight) session.botCompactionSummaryMessageId = messageId;
  }

  /** The message taken for a missed summary is an ordinary answer: `parts`, held back until now, are told like those of any other. */
  private takeBackMissedSummary(session: OpenCodeSession, parts: ReadonlyArray<Record<string, unknown>>): void {
    session.missedSummaryMessageId = null;
    session.compactionSummaryMessageId = null;
    session.botCompactionSummaryMessageId = null;
    session.unprovenSummaryParts = null;
    // A part's kind comes with its end at the latest, which may be behind its text here.
    for (const properties of parts) {
      const part = properties.part as OpenCodePart | undefined;
      if (part?.id && part.type) session.partTypes.set(part.id, part.type);
    }
    for (const properties of parts) this.handlePartUpdate(session.key, properties, false);
  }

  private getSessionIdFromEvent(event: OpenCodeSseEvent): string | null {
    const props = event.properties;
    // Different events carry sessionID in different places
    if (typeof props.sessionID === 'string') return props.sessionID;
    if (props.part && typeof (props.part as OpenCodePart).sessionID === 'string') {
      return (props.part as OpenCodePart).sessionID!;
    }
    if (props.info && typeof (props.info as OpenCodeMessageInfo).sessionID === 'string') {
      return (props.info as OpenCodeMessageInfo).sessionID!;
    }
    return null;
  }

  /**
   * @description Record a child→parent session link from ANY event that exposes
   * `parentID`, so subagent (child-session) events route to the topic bound to
   * the parent. Reliably populated by `session.updated` (its `info` carries the
   * child id + `parentID`); also reads a top-level `properties.parentID`
   * (paired with the event's session id) when a build emits it on other events,
   * so a child's link is known BEFORE its first routed event instead of dropping
   * "no owner" until the next `session.updated` beat (S2 durability). Root
   * sessions (no `parentID`) and non-session ids are ignored by
   * {@link updateSessionLineage}; the map is bounded by
   * `maxTrackedSessionLineageEntries`.
   */
  private trackSessionLineage({ type, properties }: OpenCodeSseEvent): void {
    const info = properties.info as OpenCodeSessionUpdatedInfo | undefined;
    if (info?.id && !info.parentID && sessionInfoSseEventTypes.has(type)) this.ownerlessEvents.noteRoot(info.id);
    // `session.updated` shape: info.id is the CHILD, info.parentID its parent.
    this.recordSessionLineageLink(info?.id, info?.parentID);

    // Other events: a top-level parentID belongs to the event's OWN session id.
    const topLevelParentId = properties.parentID;
    if (typeof topLevelParentId === 'string') {
      this.recordSessionLineageLink(this.getSessionIdFromEvent({ type: '', properties }), topLevelParentId);
    }
  }

  /** @description Store one child→parent link and diag-log it when it is new. */
  private recordSessionLineageLink(childSessionId: string | null | undefined, parentSessionId: string | undefined): void {
    const recorded = updateSessionLineage(
      this.sessionLineage,
      childSessionId ?? undefined,
      parentSessionId,
      maxTrackedSessionLineageEntries,
    );
    if (recorded) {
      appendDiagLog(`sse lineage child=${childSessionId} parent=${parentSessionId}`);
    }
  }

  /**
   * @description Tear down any OTHER active thread already bound to
   * `sessionId` before `keyStr` adopts it (B20 prevention). One server-side
   * OpenCode session belongs to exactly one thread; if two threads held the
   * same id (e.g. resuming a session already live in another topic), the
   * server's multiplexed events would match BOTH and the same answer would
   * land in two topics. Detaching the stale owner keeps the single-owner
   * invariant true at the source, not just in dispatch.
   */
  private detachDuplicateSessionOwners(keyStr: string, sessionId: string): void {
    for (const [otherKeyStr, otherSession] of this.sessions) {
      if (otherKeyStr === keyStr) continue;
      if (!otherSession.isActive || otherSession.sessionId !== sessionId) continue;
      console.warn(
        `[OpenCode] session ${sessionId} already owned by ${otherKeyStr}; detaching it before ${keyStr} adopts it`,
      );
      appendDiagLog(`sse dup-owner-detach session=${sessionId} from=${otherKeyStr} to=${keyStr}`);
      // SOFT detach: tear down the stale thread's local tracking (SSE, timers,
      // map entry) and announce `stopped`, but do NOT abort the server session
      // — the new thread is adopting that exact live session, so aborting it
      // would kill the generation the new owner wants to keep streaming.
      this.softDetachSession(otherSession.key);
    }
  }

  /**
   * @description Tear down a thread's local session tracking WITHOUT aborting
   * the server-side session. Used when another thread is adopting the same
   * server session (B20 prevention) — a normal `stopSessionInner` would abort
   * the shared generation. Mirrors `stopSessionInner` minus the abort POST.
   */
  private softDetachSession(key: SessionKey): void {
    const k = keyToString(key);
    const session = this.sessions.get(k);
    if (!session) return;

    session.isActive = false;
    if (session.outputTimer) {
      clearTimeout(session.outputTimer);
      session.outputTimer = null;
    }
    if (session.childOutputTimer) {
      clearTimeout(session.childOutputTimer);
      session.childOutputTimer = null;
    }
    if (session.statusDebounceTimer) {
      clearTimeout(session.statusDebounceTimer);
      session.statusDebounceTimer = null;
    }
    // The adopting thread owns this server session now; a bound left running
    // here would report a missing turn on behalf of the detached owner.
    this.clearProviderRetryReplacementStartTimer(session);
    // Tear down the directory's SSE stream if this was its last active session.
    this.disconnectSse(key);
    this.dropSession(k);
    this.emit('stopped', key);
  }

  /**
   * @description Resolve the SINGLE active thread that owns an SSE event for
   * `eventSessionId` (single-owner delivery, B20). Direct session-id match wins
   * over lineage descent; ties resolve deterministically. Returns the owning
   * thread's serialised key, or `null` if no active thread owns it.
   *
   * `refreshLineageOnUse` marks the lineage links walked to reach the owner as
   * most-recently-used, so an actively-routing child can never be the eviction
   * victim of the bounded lineage map (S2 durability) — only set on the live
   * routing path, never when merely probing.
   */
  private resolveEventOwnerKey(
    eventSessionId: string,
    options?: { refreshLineageOnUse: boolean },
  ): string | null {
    const boundSessions = this.getActiveBoundSessions();
    const ownerKeyStr = getEventOwnerKey(eventSessionId, boundSessions, this.sessionLineage);
    if (ownerKeyStr !== null && options?.refreshLineageOnUse) {
      const ownerSessionId = boundSessions.find((bound) => bound.keyStr === ownerKeyStr)?.sessionId;
      // Only a descendant (event id ≠ owner id) walked the lineage chain; a
      // direct id match used no links to refresh.
      if (ownerSessionId !== undefined && ownerSessionId !== eventSessionId) {
        touchLineageOnUse(this.sessionLineage, eventSessionId, ownerSessionId);
      }
    }
    return ownerKeyStr;
  }

  /** @description Every currently-active session as a routing `BoundSessionRef`. */
  private getActiveBoundSessions(): BoundSessionRef[] {
    const boundSessions: BoundSessionRef[] = [];
    for (const [keyStr, session] of this.sessions) {
      if (session.isActive) boundSessions.push({ keyStr, sessionId: session.sessionId });
    }
    return boundSessions;
  }

  /**
   * @description Diag-log one "sse drop" line for an event no thread owns,
   * throttled to at most once per (eventType, eventSessionId) per
   * `sseDropLogThrottleMs`. Without throttling an orphaned session's delta
   * firehose floods the diag log — once per delta per bound thread (B19).
   */
  private logSseDropOncePerWindow(eventType: string, eventSessionId: string): void {
    const shouldLog = checkShouldLogDrop(
      this.sseDropLogThrottle,
      eventType,
      eventSessionId,
      Date.now(),
      sseDropLogThrottleMs,
      maxSseDropThrottleEntries,
    );
    if (shouldLog) {
      appendDiagLog(`sse drop ${eventType} es=${eventSessionId} (no owner)`);
    }
  }

  /**
   * @description Handle streaming part updates from assistant response.
   * Two event formats:
   *   message.part.updated: { part: OpenCodePart, delta?: string }
   *   message.part.delta:   { sessionID, messageID, partID, field, delta }
   *
   * Text parts are accumulated and emitted as 'output' (permanent messages).
   * Tool, reasoning, step-* parts are emitted as 'status' (transient messages).
   *
   * `isSubagent` (resolved ONCE in `dispatchSseEvent`) marks parts streamed by
   * a CHILD session (sub-agent); they are routed per the
   * {@link getSubagentPartAction} matrix instead of the parent's handlers, so
   * a child transcript can never merge unmarked into the parent's reply (S4).
   */
  private handlePartUpdate(key: SessionKey, properties: Record<string, unknown>, isSubagent: boolean): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;

    const part = properties.part as OpenCodePart | undefined;
    const delta = properties.delta as string | undefined;
    const field = properties.field as string | undefined;
    const partId = (properties.partID as string) || part?.id;
    const messageId = (properties.messageID as string | undefined) || part?.messageID;
    if (messageId !== undefined && !isSubagent && messageId === session.missedSummaryMessageId) {
      session.unprovenSummaryParts?.push(properties);
      return;
    }

    // Track part type from message.part.updated events (full part object)
    if (part?.type && partId) {
      session.partTypes.set(partId, part.type);
    }

    // Resolve the part type: from the part object or from our tracking map
    const partType = part?.type || (partId ? session.partTypes.get(partId) : undefined) || 'text';

    // Reasoning end signal #1: the first NON-reasoning part after reasoning was
    // streaming (the answer or a tool call begins). The most responsive of the
    // three end signals; `endReasoning` is idempotent so the later
    // `message.updated` finish / `session.idle` signals are harmless no-ops.
    // Child parts are excluded: a sub-agent streaming must not collapse the
    // PARENT's thinking indicator (its own first non-reasoning part — e.g. the
    // `task` tool call — already ended it).
    if (partType !== 'reasoning' && !isSubagent) this.endReasoning(key, session);

    switch (partType) {
      case 'text':
        if (isSubagent) {
          this.handleSubagentTextPart(key, session, delta, field);
          break;
        }
        this.handleOwnTextPart(key, session, properties, delta, field, messageId, partId);
        break;
      case 'tool':
        this.handleToolPart(key, session, part, isSubagent);
        break;
      case 'reasoning':
        // Child chain-of-thought is never rendered in ANY mode (locked
        // decision — `getSubagentPartAction` returns 'ignore' for reasoning):
        // it must not feed the parent's thinking channel.
        if (isSubagent) break;
        this.handleReasoningPart(key, session, part, delta, field);
        break;
      case 'step-start':
      case 'step-finish':
        // Silently skip step markers — tool parts provide better status info
        break;
      default:
        // Log unknown part types for future debugging
        if (part?.type) {
          console.log(`[OpenCode] Unhandled part type: ${part.type}`);
        }
        break;
    }
  }

  /** A text part of the conversation itself: streamed on, unless its beginning went past the bot ({@link OpenCodeTextProgress}). */
  private handleOwnTextPart(
    key: SessionKey,
    session: OpenCodeSession,
    properties: Record<string, unknown>,
    delta: string | undefined,
    field: string | undefined,
    messageId: string | undefined,
    partId: string | undefined,
  ): void {
    const isText = field === undefined || field === 'text';
    const action = session.textProgress.takePartEvent({ messageId, partId, delta: isText && delta ? delta : '', part: properties.part as OpenCodePart | undefined });
    if (action.kind === 'ignore') return;
    if (action.kind === 'tellWhole') this.emitUnshownText(session, action.text);
    else this.handleTextDelta(key, session, delta, field, messageId);
  }

  /**
   * @description Handle text delta — accumulate and emit as 'output'. Text of the
   * compaction summary message marks the accumulated response as that summary.
   */
  private handleTextDelta(
    key: SessionKey,
    session: OpenCodeSession,
    delta: string | undefined,
    field: string | undefined,
    messageId: string | undefined,
  ): void {
    // For message.part.delta: only process text field deltas
    if (field && field !== 'text') return;

    const text = delta || '';
    if (!text) return;

    if (messageId !== undefined) this.followResponseMessage(key, session, messageId);
    session.currentResponseText += text;

    // Debounce: batch rapid SSE deltas before emitting
    if (session.outputTimer) {
      clearTimeout(session.outputTimer);
    }

    session.outputTimer = setTimeout(() => this.emitResponseTail(key, session), sseOutputBatchMs);
  }

  /**
   * @description Keep the buffer's text and its tails to ONE message at the edge of a compaction summary. The buffer holds
   * whatever arrives until a turn flush, so without this a tail could carry the agent's words and the first words of a
   * summary (tagged as the summary, and dropped with it when the summary is hidden), and the agent's answer after a summary
   * in the same turn would be tagged as the summary too. When the deltas move from one message to another and either of the
   * two is a summary, the pending tail is sent as it is and the buffer starts afresh: the next tail is the first of a message
   * of its own, not a continuation of the one before. Messages that are no summary share the buffer as they always did.
   */
  private followResponseMessage(key: SessionKey, session: OpenCodeSession, messageId: string): void {
    const isSummaryMessage = messageId === session.compactionSummaryMessageId;
    const isNewMessage = session.responseMessageId !== null && messageId !== session.responseMessageId;
    if (isNewMessage && (isSummaryMessage || session.isResponseCompactionSummary)) {
      this.emitResponseTail(key, session);
      session.currentResponseText = '';
      session.lastEmittedLength = 0;
    }
    session.responseMessageId = messageId;
    session.isResponseCompactionSummary = isSummaryMessage;
  }

  /**
   * @description Emit only the part of `currentResponseText` not yet sent as
   * an `output` event, then advance `lastEmittedLength`. The bot does not
   * delta-render OpenCode output (`outputsDeltas` is unset), so each emit is a
   * raw tail of the in-flight response — possibly cut mid-word.
   *
   * Every tail except the FIRST of a response carries `isContinuation: true`
   * (a {@link OutboundHints}). The bot appends a continuation tail to the
   * same growing Telegram message instead of starting a new one, so the long
   * reply reads as one message rather than each edit replacing the previous
   * text. `lastEmittedLength === 0` means this is the first tail of a fresh
   * response (nothing emitted yet), so it is NOT a continuation. `flushOutput`
   * resets `lastEmittedLength` to 0 after the final tail, so the next response
   * again starts with a non-continuation first tail.
   *
   * It clears the batch-window timer first, so no window stays armed after an early emit (a flush, a post, a summary's edge); the
   * timer's own call finds it already fired.
   */
  private emitResponseTail(key: SessionKey, session: OpenCodeSession, isFinal = false): void {
    if (session.outputTimer) {
      clearTimeout(session.outputTimer);
      session.outputTimer = null;
    }
    const tail = session.currentResponseText.slice(session.lastEmittedLength);
    if (!tail.trim()) return;
    const isContinuation = session.lastEmittedLength > 0;
    // `isFinal` rides only the idle-triggered flush so the bot can skip the
    // possibly-429-stretched debounce for the turn's last frame.
    const meta: OutboundHints = { isContinuation, isFinal, ...getOpenCodeBlockField(getCodeBlockState(session.currentResponseText.slice(0, session.lastEmittedLength))) };
    if (session.isResponseCompactionSummary && session.responseMessageId !== null) {
      meta.isCompactionSummary = true;
      meta.compactionSummaryMessageId = session.responseMessageId;
      meta.isBotIssuedCompaction = session.responseMessageId === session.botCompactionSummaryMessageId;
    } else {
      const position = session.textProgress.getStreamedPosition(session.sessionId);
      if (position) meta.position = position;
    }
    this.emit('output', key, tail, meta);
    session.lastEmittedLength = session.currentResponseText.length;
  }

  /**
   * @description Handle a SUB-AGENT (child session) text part per the
   * mode×kind matrix ({@link getSubagentPartAction}):
   *
   * - `compact` → never touch any accumulator; signal the dedicated
   *   `subagentStatus` event instead (the bot owns a single self-updating
   *   "🤖 sub-agent: <title> · m:ss" message + elapsed timer). This replaced
   *   the old shared-status refresh, whose lost single-message identity between
   *   sparse bursts re-`sendMessage`d a new message each time (the flood bug).
   * - `full` → accumulate into the SEPARATE child accumulator and flush via
   *   the same debounce discipline as {@link handleTextDelta} — never through
   *   `currentResponseText` (a child transcript in the parent accumulator
   *   would corrupt the parent reply's continuation accounting).
   */
  private handleSubagentTextPart(
    key: SessionKey,
    session: OpenCodeSession,
    delta: string | undefined,
    field: string | undefined,
  ): void {
    if (field && field !== 'text') return;

    const text = delta || '';
    if (!text) return;

    if (getSubagentPartAction(this.getSubagentMode(key), 'text') === 'status') {
      // Dedicated channel (NOT the shared transient status): the bot keeps ONE
      // self-updating message with a ticking elapsed counter, edited in place.
      this.emit('subagentStatus', key, { active: true, title: session.activeSubagentTitle });
      return;
    }

    session.childResponseText += text;
    if (session.childOutputTimer) {
      clearTimeout(session.childOutputTimer);
    }
    session.childOutputTimer = setTimeout(() => this.emitChildResponseTail(key, session), sseOutputBatchMs);
  }

  /**
   * @description Emit the unsent tail of the CHILD (sub-agent) accumulator as
   * a marked `output` event (`meta.isSubagent`, `/subagent full` mode only).
   * Mirrors {@link emitResponseTail} over the dedicated child fields so the
   * parent's emit cursor is never advanced by child text. Carries NO
   * `isContinuation`: the bot renders every sub-agent chunk as its own marked
   * message outside the parent's edit-in-place chain (acceptable v1 — `full`
   * is opt-in). The empty-string guard doubles as runtime tolerance for test
   * fixtures that inject minimal session shapes. Like {@link emitResponseTail} it clears its own batch-window timer first.
   */
  private emitChildResponseTail(key: SessionKey, session: OpenCodeSession): void {
    if (session.childOutputTimer) {
      clearTimeout(session.childOutputTimer);
      session.childOutputTimer = null;
    }
    if (!session.childResponseText) return;
    const tail = session.childResponseText.slice(session.childLastEmittedLength);
    if (!tail.trim()) return;
    const meta: OutboundHints = { isSubagent: true };
    this.emit('output', key, tail, meta);
    session.childLastEmittedLength = session.childResponseText.length;
  }

  /**
   * @description Is this part the delegation (`task`) tool still in flight
   * (pending/running)? Drives both the delegation-title tracking and the
   * dedicated "🤖 Delegating: <title> …" activity status (S5) — once the
   * delegation completes/errors the generic ✅/❌ status forms take over.
   */
  private checkIsDelegationInFlight(part: OpenCodePart, toolState: OpenCodeToolState): boolean {
    return part.tool === delegationToolName
      && (toolState.status === 'pending' || toolState.status === 'running');
  }

  /**
   * @description Read the delegation's title off a `task` tool part's state:
   * the explicit `title` when present, else the prompt `description` from the
   * tool input. `null` when the part carries neither (the status builders fall
   * back to a localized generic label).
   */
  private getDelegationTitle(toolState: OpenCodeToolState): string | null {
    const inputDescription = typeof toolState.input?.description === 'string' ? toolState.input.description : null;
    return toolState.title || inputDescription;
  }

  /**
   * @description Record / clear the CURRENT delegation's title from the
   * PARENT's `task` tool part: stored while the delegation is pending/running
   * (feeds the dedicated sub-agent status message; S5's "Delegating" activity
   * status reuses this field), cleared once it completes/errors. Only ever
   * called for the parent's own parts — a child's nested `task` must not
   * overwrite the parent-level title.
   *
   * The title is STICKY (D2 fix): while in-flight we only OVERWRITE it with a
   * non-null title — a beat where the `task` part momentarily lacks
   * title/description leaves the last known title intact, instead of clobbering
   * it to `null` mid-run (which made the line read "sub-agent: sub-agent").
   * It is cleared to `null` only on the terminal (completed/error) part.
   */
  private trackDelegationTitle(session: OpenCodeSession, part: OpenCodePart, toolState: OpenCodeToolState): void {
    if (part.tool !== delegationToolName) return;
    if (this.checkIsDelegationInFlight(part, toolState)) {
      const title = this.getDelegationTitle(toolState);
      if (title) session.activeSubagentTitle = title;
      return;
    }
    session.activeSubagentTitle = null;
  }

  /**
   * @description Handle tool part — format and emit as 'status'.
   */
  private handleToolPart(
    key: SessionKey,
    session: OpenCodeSession,
    part: OpenCodePart | undefined,
    isSubagent = false,
  ): void {
    if (!part) return;

    const toolName = part.tool || 'tool';
    const state = part.state;
    if (!state) return;
    const isAnswerTool = checkIsAnswerTool(toolName);
    // A send tool counts as the answer once it delivered (`completed`, never `error`); the agent's own call only.
    if (!isSubagent && state.status === 'completed' && isAnswerTool) this.noteDeliveredAnswerStep(session, part.messageID);

    // Whether THIS part is the PARENT's own in-flight delegation whose
    // "working" indicator is owned by the dedicated `subagentStatus` message
    // (minimal/short) — in that case the shared-status "Delegating…" emit below
    // must be SUPPRESSED so the two lines don't compete. Full mode keeps the
    // shared-status behaviour (the streamed child transcript is the indicator).
    let suppressSharedDelegatingStatus = false;

    if (isSubagent) {
      // Child tool part: `ignore` in compact (a generic 🔧 status would
      // overwrite the sub-agent status line); transient `status` in full.
      // Child toolResult BODIES are suppressed in both modes (the return at
      // the bottom never runs `maybeEmitToolResult` for a child): the
      // parent's `task` output already carries the child's final result.
      if (getSubagentPartAction(this.getSubagentMode(key), 'tool') === 'ignore') return;
    } else {
      this.trackDelegationTitle(session, part, state);
      // Parent's own `task` part drives the dedicated sub-agent status message
      // (minimal/short modes): open/refresh while in flight, close on
      // completed/error. Full mode keeps the old shared "Delegating…" status.
      if (part.tool === delegationToolName && this.getSubagentMode(key) !== 'full') {
        if (this.checkIsDelegationInFlight(part, state)) {
          this.emit('subagentStatus', key, {
            active: true,
            title: this.getDelegationTitle(state) ?? session.activeSubagentTitle,
          });
          suppressSharedDelegatingStatus = true;
        } else if (state.status === 'completed' || state.status === 'error') {
          this.emit('subagentStatus', key, { active: false, title: null });
        }
      }
    }

    let statusText: string;
    if (this.checkIsDelegationInFlight(part, state)) {
      // An in-flight delegation mirrors the terminal's "~ Delegating…" line
      // instead of the generic 🔄/🔧 forms (S5) — the parent-side counterpart
      // of the compact "🤖 sub-agent: …" status, same style. The title comes
      // off THIS part's state, so a child's own nested `task` (full mode)
      // renders its own title, never the parent's tracked one. In minimal/short
      // the dedicated `subagentStatus` message already owns this indicator, so
      // skip the competing shared-status emit.
      if (suppressSharedDelegatingStatus) {
        if (!isSubagent) this.maybeEmitToolResult(key, session, part);
        return;
      }
      statusText = this.tl(key, () => buildDelegatingStatusText(this.getDelegationTitle(state)));
    } else {
      statusText = buildOpenCodeToolStatusText(toolName, state);
    }

    // What a send tool posted is what the topic sees of the call. Its «✅» would land under the answer and stay there: the turn's
    // `Answered via MCP.` is hidden, so no text follows to replace it; a «🔧» that comes late would land between the messages.
    if (!isAnswerTool || state.status === 'error') this.emitStatus(key, session, statusText, isAnswerTool);
    else if (state.status === 'completed') this.withdrawSendFailure(key, session);
    if (!isSubagent) this.maybeEmitToolResult(key, session, part);
  }

  /**
   * @description Emit the dedicated MODE-AGNOSTIC `toolResult` event once a
   * tool part reaches `completed` with a non-empty output (S3). The bot
   * resolves the per-thread tool-results mode (`minimal` drops it there) — the
   * adapter emits every result exactly once, guarded by
   * {@link OpenCodeSession.emittedToolResultPartIds} against the re-sent part
   * shapes. The output is kept strictly OUT of `currentResponseText` so it can
   * never pollute the answer or its continuation accounting.
   */
  private maybeEmitToolResult(key: SessionKey, session: OpenCodeSession, part: OpenCodePart): void {
    const toolState = part.state;
    if (toolState?.status !== 'completed') return;
    if (typeof toolState.output !== 'string' || !toolState.output.trim()) return;
    // A part id is required for the double-emit guard. Only full
    // `message.part.updated` part objects reach handleToolPart, and those
    // always carry an id — an id-less shape is safer dropped than duplicated.
    if (!part.id || session.emittedToolResultPartIds.has(part.id)) return;
    session.emittedToolResultPartIds.add(part.id);

    const payload: ToolResultEvent = { tool: part.tool || 'tool', output: toolState.output };
    if (toolState.title) payload.title = toolState.title;
    this.emit('toolResult', key, payload);
  }

  /**
   * @description Handle a reasoning (chain-of-thought) part.
   *
   * Reasoning text is accumulated into {@link OpenCodeSession.reasoningText}
   * — kept STRICTLY separate from `currentResponseText` so it never leaks into
   * the answer — and surfaced through the DEDICATED `thinking` event (not the
   * generic `status` coalescer), so the thinking indicator can persist
   * independently of tool status. The adapter stays MODE-AGNOSTIC: it emits the
   * raw accumulated text + phase, and the bot applies the per-thread mode.
   *
   * On the FIRST reasoning delta of a response we record `reasoningStartedAt`
   * (drives the "thought for {N}s" duration on the eventual `done` emit). Live
   * emits are debounced.
   */
  private handleReasoningPart(
    key: SessionKey,
    session: OpenCodeSession,
    part: OpenCodePart | undefined,
    delta: string | undefined,
    field: string | undefined,
  ): void {
    // For message.part.delta only the reasoning `text` field carries content.
    if (field && field !== 'text') return;

    const text = delta || part?.text || '';
    if (!text) return;

    if (session.reasoningStartedAt === null) {
      session.reasoningStartedAt = Date.now();
    }
    session.reasoningText += text;

    // Debounce the live emit — newest accumulated text always wins.
    if (session.reasoningTimer) clearTimeout(session.reasoningTimer);
    session.reasoningTimer = setTimeout(() => {
      session.reasoningTimer = null;
      this.emitThinking(key, session, 'live');
    }, reasoningLiveEmitMs);
  }

  /**
   * @description Emit the `thinking` event for the current phase. `live` carries
   * the accumulated reasoning text so far; `done` adds the elapsed `durationMs`.
   */
  private emitThinking(key: SessionKey, session: OpenCodeSession, phase: ThinkingEvent['phase']): void {
    const payload: ThinkingEvent = { phase, text: session.reasoningText };
    if (phase === 'done' && session.reasoningStartedAt !== null) {
      payload.durationMs = Date.now() - session.reasoningStartedAt;
    }
    this.emit('thinking', key, payload);
  }

  /**
   * @description End the current response's reasoning stream, if one is active.
   * Flushes any pending live frame, emits the `thinking` `done` event (so the
   * bot can collapse / persist per mode), and resets the per-response reasoning
   * accumulator. Idempotent — a no-op when no reasoning is in flight, so it can
   * be called from every "reasoning end" signal (first non-reasoning part,
   * `message.updated` finish, `session.idle`) without double-emitting.
   */
  private endReasoning(key: SessionKey, session: OpenCodeSession): void {
    if (session.reasoningStartedAt === null) return;
    if (session.reasoningTimer) {
      clearTimeout(session.reasoningTimer);
      session.reasoningTimer = null;
    }
    this.emitThinking(key, session, 'done');
    session.reasoningText = '';
    session.reasoningStartedAt = null;
  }

  /**
   * @description Debounced emit of 'status' event.
   * Rapid status updates (e.g. multiple tool state changes) are batched —
   * only the latest status text is emitted after a quiet period.
   */
  private emitStatus(key: SessionKey, session: OpenCodeSession, text: string, isSendFailure = false): void {
    session.pendingStatus = text;
    session.isSendFailureLatestStatus = isSendFailure;

    if (session.statusDebounceTimer) {
      clearTimeout(session.statusDebounceTimer);
    }

    session.statusDebounceTimer = setTimeout(() => {
      session.statusDebounceTimer = null;
      if (session.pendingStatus) {
        this.emit('status', key, session.pendingStatus);
        session.pendingStatus = null;
      }
    }, statusDebounceMs);
  }

  /**
   * @description A send tool delivered: take back the «❌» of the failed one before it, unless another tool's line replaced it. The bot
   * drops the status line of the topic a send posts into, so only a retry that went to ANOTHER topic (`threadKey`) leaves the caller's
   * «❌» up — and one still in the debounce would appear after the retry in any topic. The event goes out for a pending line too: an
   * earlier «❌» may be on the screen under it.
   */
  private withdrawSendFailure(key: SessionKey, session: OpenCodeSession): void {
    if (!session.isSendFailureLatestStatus) return;
    session.isSendFailureLatestStatus = false;
    if (session.statusDebounceTimer) {
      clearTimeout(session.statusDebounceTimer);
      session.statusDebounceTimer = null;
    }
    session.pendingStatus = null;
    this.emit('statusWithdrawn', key);
  }

  /**
   * @description Handle message completion.
   * Event properties: { info: OpenCodeMessageInfo }
   */
  private handleMessageUpdate(key: SessionKey, properties: Record<string, unknown>): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;

    const info = properties.info as OpenCodeMessageInfo | undefined;
    if (!info) return;

    const isParentAssistantMessage = info.role === 'assistant' && (!info.sessionID || info.sessionID === session.sessionId);
    const modelLabel = info.modelID
      ? (info.providerID ? `${info.providerID}/${info.modelID}` : info.modelID)
      : null;
    const selectedModelLabel = session.modelOverride
      ? `${session.modelOverride.providerID}/${session.modelOverride.modelID}`
      : null;
    const isCompleteConflictingModel = Boolean(
      selectedModelLabel !== null
      && info.providerID
      && info.modelID
      && modelLabel !== selectedModelLabel,
    );
    const isAbortedRetryMessage = isParentAssistantMessage
      && session.isAwaitingModelAfterProviderRetryAbort
      && (
        (info.error !== undefined && checkIsOpenCodeAbortError(getOpenCodeErrorMessage(info.error)))
        || isCompleteConflictingModel
      );
    if (isAbortedRetryMessage) {
      // The event is stale for this turn, but newer than any reattach history.
      // Record that ordering without retaining the aborted runtime tuple.
      session.parentAssistantObservationVersion += 1;
      console.log(`[OpenCode] Ignoring model from aborted provider retry: ${modelLabel ?? 'unknown'}`);
      return;
    }

    // An assistant message (own or sub-agent child) means the turn genuinely
    // started — the SOLE wedged-turn activity signal. Must be assistant-only:
    // `prompt_async` also emits message/part events for the ECHOED USER PROMPT,
    // and counting those (the old unconditional set in handlePartUpdate) marked
    // every wedge as "active" and masked it (live miss 2026-08-16).
    if (info.role === 'assistant') session.sawTurnActivity = true;
    if (isParentAssistantMessage && info.id && info.parentID) this.noteAssistantMessageParent(session, info.id, info.parentID);
    if (info.id && (!info.sessionID || info.sessionID === session.sessionId)) this.noteSessionMessageId(session, info.id);
    // The summary message is stored (and announced here) before its text streams.
    if (isParentAssistantMessage && info.summary === true && info.id) {
      session.compactionSummaryMessageId = info.id;
      // A summary announced while the bot's own compaction call is open is that call's: it, not the server, started it.
      if (session.isBotCompactionInFlight) session.botCompactionSummaryMessageId = info.id;
    }
    if (info.role === 'user' && (!info.sessionID || info.sessionID === session.sessionId)) {
      this.noteUserMessageSeen(session, info.id);
    }
    if (isParentAssistantMessage) {
      // The first non-stale parent assistant event marks the replacement turn's
      // boundary, even when it lacks the optional runtime token tuple.
      session.isAwaitingModelAfterProviderRetryAbort = false;
      this.clearProviderRetryReplacementBoundary(session);
      session.isAwaitingProviderRetryAbortIdle = false;
      const contextUsedTokens = getOpenCodeContextUsedTokens(info.tokens);
      if (
        typeof info.id === 'string'
        && info.id.trim()
        && contextUsedTokens !== null
        && !checkIsOpenCodePendingContextPlaceholder(info.finish, contextUsedTokens)
      ) {
        session.parentAssistantObservationVersion += 1;
        const model = getOpenCodeRuntimeModel(info.providerID, info.modelID);
        session.latestParentRuntimeContext = {
          messageId: info.id,
          ...(model ? { model } : {}),
          contextUsedTokens,
        };
      }
    }

    // Track and show model info on first assistant message (or after model change)
    if (info.role === 'assistant' && modelLabel !== null) {
      session.currentModelLabel = modelLabel;

      if (!session.isModelInfoShown) {
        session.isModelInfoShown = true;
        console.log(`[OpenCode] Using model: ${modelLabel}`);
        this.emit('output', key, `Model: ${modelLabel}`);
      }
    }

    // When assistant message completes (has finish reason), flush output
    if (info.finish && info.role === 'assistant') {
      // A CHILD (sub-agent) assistant message finishing must NOT close the
      // dedicated sub-agent status — the parent's delegation is still in flight.
      // Only the PARENT's own finishing message ends the delegation defensively.
      const isParentMessage = !info.sessionID || info.sessionID === session.sessionId;
      if (isParentMessage) {
        // Anchor the seen-watermark on the PARENT turn's final assistant message
        // id (a child's id must never become the watermark).
        if (info.id) session.lastMessageId = info.id;
        this.closeSubagentStatusOnParentTurnEnd(key);
        // S7: advance the persisted watermark on EACH parent-message `finish`,
        // not only at turn-end idle. The bot relays every completed assistant
        // message live (`flushOutput` below), so tracking each finished parent id
        // keeps `missedCount` at what was genuinely unseen — a mid-turn restart
        // after these messages already landed re-shows nothing (the false
        // "missed N" fix, live 2026-07-04). The `session.idle` advance stays as
        // the final safety net (a dropped `finish`); child messages never reach
        // here (the `isParentMessage` guard).
        this.advanceSeenWatermark(key, { sessionId: session.sessionId, opencodeMessageId: session.lastMessageId });
      }
      this.flushOutput(key);
    }

    // Surface errors to the user — except a bot-issued abort ("Aborted"), which
    // the aborted turn's assistant message also carries in `info.error`. It is
    // swallowed for the same reason as the `session.error` twin above (the
    // question-cancel / `/esc` / provider-retry interrupt is ours, not a fault).
    if (info.error) {
      const errorMsg = getOpenCodeErrorMessage(info.error);
      if (isParentAssistantMessage && info.summary === true) {
        // Also one the bot does not wait for: started before a restart of the bot, or by OpenCode itself.
        this.sessionIdsWithPendingCompaction.add(session.sessionId);
        if (session.isBotCompactionInFlight) session.botCompactionOutcome = { isCompleted: false, reason: errorMsg };
      }
      if (checkIsOpenCodeAbortError(errorMsg)) {
        console.log(`[OpenCode] Swallowed bot-issued abort (message.error "Aborted") for ${keyToString(key)}`);
      } else if (info.sessionID && info.sessionID !== session.sessionId) {
        // A sub-agent's failed step reaches the parent as a failed tool call; it is not the topic's failure.
        console.log(`[OpenCode] ${keyToString(key)}: message error of session ${info.sessionID}, not the topic's own:`, getOpenCodeErrorLogText(info.error));
      } else {
        this.handleOwnTurnFailure(key, info.error, 'message.error');
      }
    }
  }

  /**
   * @description One failure of the topic's OWN turn, from either channel OpenCode reports it on: `session.error` and the
   * failed assistant message (`message.updated` with `info.error`). OpenCode publishes most failures on both, in either
   * order, and may update the message more than once — so a failure is handled ONCE per turn
   * ({@link OpenCodeSession.handledTurnErrorTexts}); one that comes only on the message (a compaction, a structured-output
   * step) is handled all the same. Handled = posted (`OpenCode error: …` / `Error: …` by the channel that came first)
   * and, when the classifier knows it, handed to the
   * bot's auto-retry (`apiError`). A conversation-tail refusal is not posted: the retry's own notice is its one line.
   *
   * Classified from the RAW payload, not from the surfaced text: that collapses an unrecognised shape to a constant
   * that carries no marker to classify. The raw text stops here — the classifier returns only a class.
   */
  private handleOwnTurnFailure(key: SessionKey, error: unknown, channel: OpenCodeFailureChannel): void {
    const errorMsg = getOpenCodeErrorMessage(error);
    const session = this.sessions.get(keyToString(key));
    if (session?.handledTurnErrorTexts.has(errorMsg)) {
      console.log(`[OpenCode] ${keyToString(key)}: the turn's failure came again on ${channel} — already handled, not posted again`);
      return;
    }
    session?.handledTurnErrorTexts.add(errorMsg);
    console.error(`[OpenCode] ${keyToString(key)}: turn failure (${channel}):`, getOpenCodeErrorLogText(error));
    if (session) {
      // A failed turn owes no reminder for a message it took in.
      session.midTurnAnswerWatch = createIdleMidTurnAnswerWatch();
      // OpenCode said why the turn did not run (a model it no longer has), so the conversation is not stuck: its idle must
      // not start the recovery of a stuck one, which ends in a new, empty conversation.
      session.sawTurnActivity = true;
    }

    // A PARENT-session error aborts the current turn/generation, so the
    // delegation the dedicated sub-agent status describes is no longer running:
    // close it defensively (mirrors the parent-idle / parent-finish closes) so
    // an error that never reaches a clean idle can't leave the "working" frame
    // and its self-re-arming tick wedged, flooding the topic (live 2026-08-03).
    // If an auto-retry re-delegates, a fresh `subagentStatus{active:true}` re-opens it.
    if (session?.isActive) this.closeSubagentStatusOnParentTurnEnd(key);

    // Provider-side API error at the proxy boundary → emit `apiError`. transient / usageLimit / conversationTail arm
    // the auto-retry (the session stays active after the error, so the kick reuses it); `auth` (logged out / bad
    // credentials) is SURFACED as a pinned notice by the bot, never retried. Unrecognised errors classify to `null`.
    const now = Date.now();
    const apiError: AgentApiErrorClass | null = classifyAgentApiError(getOpenCodeErrorClassificationText(error), now);
    if (apiError?.kind !== 'conversationTail') this.emit('output', key, `${openCodeFailurePrefixes[channel]}${errorMsg}`);
    if (!apiError) return;
    // A usage limit whose text names no reset takes the provider's Retry-After, read as a field — unless it is a
    // short retry hint (a daily quota comes with Google's 40-second one), which is not the window's reset.
    const retryAfterAt = apiError.kind === 'usageLimit' && apiError.resetAt === undefined ? getOpenCodeErrorRetryAfterAt(error, now) : undefined;
    const limitRetryAfterAt = retryAfterAt !== undefined && !checkIsShortStatedReset(retryAfterAt, now) ? retryAfterAt : undefined;
    const resetAt = apiError.kind === 'usageLimit' ? apiError.resetAt ?? limitRetryAfterAt : undefined;
    this.emit('apiError', key, apiError.kind === 'usageLimit' ? { ...apiError, resetAt } : apiError);
  }

  /**
   * @description Handle session becoming idle (AI done processing).
   * Flush any remaining accumulated output.
   */
  private handleSessionIdle(key: SessionKey, properties: Record<string, unknown>): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;

    const sessionId = properties.sessionID as string | undefined;
    if (sessionId && !checkIsEventForSession(sessionId, session.sessionId, this.sessionLineage)) return;

    const isOwnIdle = !sessionId || sessionId === session.sessionId;
    if (isOwnIdle) {
      session.isAbortIdlePending = false;
      session.textProgress.noteTurnEnded();
    }
    if (
      isOwnIdle &&
      // A turn we are actively waiting on owns its idle: the abort guard may
      // still be armed when the replacement bound expired without the aborted
      // retry's idle ever arriving, and the recovery prompt that follows would
      // otherwise have ITS idle swallowed — hanging the topic one prompt later
      // and stalling the escalation. During the legitimate swallow window this
      // flag is false by construction (a retry replacement defers arming it to
      // its own `busy`, which clears the guards as it arms).
      !session.awaitingTurnResponse &&
      (session.isAwaitingProviderRetryAbortIdle || session.isAwaitingProviderRetryReplacementStart)
    ) {
      // The abort completes the old retry turn asynchronously. Its idle must not
      // settle or recover the replacement prompt that was posted after the abort.
      // Swallowing is bounded on both flags: this one is a one-shot cleared right
      // here, and the replacement boundary is released by its own `busy` or, if
      // that never comes, by `providerRetryReplacementStartTimer`. Neither can
      // latch idle handling off for the rest of the session.
      session.isAwaitingProviderRetryAbortIdle = false;
      console.log(`[OpenCode] Ignoring idle from aborted provider retry`);
      return;
    }
    // Snapshot the wedged-turn guards BEFORE the own-idle clears below reset
    // them: a legitimate compaction cycle and a still-pending provider retry
    // both idle without assistant text and must NOT be flagged as wedged.
    // `Boolean(...)` (not `!== null`) so a reattached session whose field is
    // `undefined` — never set by the resume path — reads as "no retry" instead
    // of silently suppressing the wedge notice (live miss 2026-08-16).
    const wasCompacting = session.isCompacting;
    const hadPendingProviderRetry = Boolean(session.providerRetrySignature);

    // Idle = busy/idle transition to idle; also a defensive clear if a
    // `session.status` idle was missed. Own idle also ends any compaction
    // (the `.ended` / `session.compacted` event may be lost) — without this the
    // latched flag would force every later prompt down the queue path.
    if (isOwnIdle) {
      session.isCompacting = false;
      session.providerRetrySignature = null;
    }
    applyOpenCodeStatusEvent(
      session,
      session.sessionId,
      sessionId ?? null,
      false,
      this.checkIsVerifiedDescendant(sessionId ?? null, session.sessionId),
    );

    // The PARENT going idle ends the turn → defensively close the sub-agent
    // status. A CHILD (sub-agent) idle (routed here via lineage) must NOT close
    // it — the delegation is still in flight, only the child finished a step.
    if (!sessionId || sessionId === session.sessionId) {
      this.closeSubagentStatusOnParentTurnEnd(key);
    }

    console.log(`[OpenCode] Session idle`);
    // The turn just ended: mark this flush final so the bot delivers the last
    // frame promptly instead of letting it sit out a stretched 429 debounce.
    this.flushOutput(key, true);
    // A turn that closed with a text the bot hides, or with none, leaves its thinking indicator and its last tool's line to this.
    if (isOwnIdle) this.emit('thinking', key, { phase: 'turnEnd', text: '' } satisfies ThinkingEvent);

    // Advance the seen-watermark only on the PARENT's own idle — a sub-agent
    // child idle (routed here via lineage) leaves the parent turn in flight.
    // Anchored on the last completed parent assistant message id (captured in
    // handleMessageUpdate); a missing anchor is skipped (recap falls back).
    // S7: this is now the SAFETY NET — the primary advance runs per parent
    // `finish` in handleMessageUpdate, so a mid-turn restart already sees the
    // relayed tail; idle still fires in case a `finish` was dropped.
    if (isOwnIdle) {
      this.advanceSeenWatermark(key, { sessionId: session.sessionId, opencodeMessageId: session.lastMessageId });
      this.takeSkillsGivenTwiceNote(key, session.sessionId);
    }

    // Wedged-turn detection: a delivered prompt that produced NO assistant
    // activity before idling means OpenCode accepted it but never ran a turn
    // (a bloated / stuck session — live 2026-08-15/16). Emit `noResponse` so the
    // bot can auto-recover (fresh session + replay); the session is
    // unrecoverable in place, so a notice alone leaves the topic dead. Resolved
    // once per prompt: the pending flag is cleared on this own idle regardless.
    let isWedged = false;
    if (isOwnIdle && session.awaitingTurnResponse) {
      isWedged = checkIsWedgedTurn({
        awaitingResponse: true,
        sawActivity: session.sawTurnActivity,
        wasCompacting,
        hadPendingProviderRetry,
      });
      session.awaitingTurnResponse = false;
      if (isWedged) this.reportNoTurnResponse(key, session, 'wedgedIdle');
    }

    // Decided after the wedge check: a wedged idle is a failed turn (its recovery replays the person's prompt, which a reminder written
    // first would replace). A failure or an abort already cleared the watch. Only a message a step of this turn READ is owed an answer:
    // one posted just as the server ended the turn (its idle still on its way) opens a turn of its own instead — a lost event of the only
    // step that read it costs a missed reminder instead of a false one.
    if (isOwnIdle) {
      const isMidTurnAnswerReminderDue = checkIsMidTurnAnswerReminderDue(session.midTurnAnswerWatch, { isFailedOrInterrupted: isWedged })
        && this.checkIsWatchedMessageRead(session);
      session.midTurnAnswerWatch = createIdleMidTurnAnswerWatch();
      session.newestAnswerParentId = null;
      if (isMidTurnAnswerReminderDue) this.emit('midTurnAnswerMissing', key);
    }
  }

  /**
   * @description At the end of a turn, take the note the bot's compaction plugin left when a compaction of the session gave the agent a
   * skill's full text twice (`utils/openCodeSkillsGivenTwiceNote.ts`) and tell the bot (`skillsGivenTwice`) — once per summary: the
   * plugin writes the note again for the same summary after a server restart. No note: one failed read, nothing else.
   */
  private takeSkillsGivenTwiceNote(key: SessionKey, sessionId: string): void {
    const conversationKey = keyToString(key);
    const note = takeNewOpenCodeSkillsGivenTwiceNote(this.skillsGivenTwiceDir, sessionId, this.skillsNoteSummaryIds.get(conversationKey));
    if (note === null) return;
    this.skillsNoteSummaryIds.set(conversationKey, note.summaryId);
    this.emit('skillsGivenTwice', key, note.skills);
  }

  /**
   * @description Track live busy/idle/retry from `session.status`. The own
   * session's status drives {@link OpenCodeSession.isBusy}; provider-managed
   * retry remains busy and is surfaced once, because OpenCode otherwise accepts
   * later prompts into an unread queue with no user-visible explanation. A
   * lineage-verified child
   * (sub-agent) status maintains {@link OpenCodeSession.busyChildSessionIds}
   * so a new prompt never aborts a running sub-agent. A foreign non-descendant
   * session's busy=true (a wedged sibling) is ignored —
   * see {@link applyOpenCodeStatusEvent}.
   */
  private handleSessionStatus(
    key: SessionKey,
    eventSessionId: string | null,
    properties: Record<string, unknown>,
  ): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;

    const status = properties.status as OpenCodeSessionStatus | undefined;
    const isProviderRetry = status?.type === 'retry';
    const wasBusy = session.isBusy;
    const wasForeignBusyIgnored = applyOpenCodeStatusEvent(
      session,
      session.sessionId,
      eventSessionId,
      status?.type === 'busy' || isProviderRetry,
      this.checkIsVerifiedDescendant(eventSessionId, session.sessionId),
    );
    if (wasForeignBusyIgnored && eventSessionId) {
      this.logForeignBusyIgnoredOncePerWindow(eventSessionId, session.sessionId);
    }

    const isOwnSession = !eventSessionId || eventSessionId === session.sessionId;
    if (
      isOwnSession
      && isProviderRetry
      && (
        session.providerRetryAbortPromise
        || (
          session.isAwaitingProviderRetryReplacementStart
          && (session.isAwaitingProviderRetryAbortIdle || session.isAwaitingModelAfterProviderRetryAbort)
        )
      )
    ) {
      // A retry status that races the abort belongs to the cancelled turn. It
      // must not restore the retry guard for the prompt we are about to send.
      console.log(`[OpenCode] Ignoring retry status from aborted provider retry`);
      return;
    }
    if (!isOwnSession) return;
    // A turn the bot did not start with a prompt (`/compact`'s summarize, one started outside the bot) begins here:
    // the previous turn's handled failures must not silence its own, and no abort is waiting for its idle any more.
    if (status?.type === 'busy' && !wasBusy) {
      session.handledTurnErrorTexts.clear();
      session.isAbortIdlePending = false;
    }
    if (status?.type === 'busy' && session.isAwaitingProviderRetryReplacementStart) {
      // `busy` is the observable boundary for the replacement request. Older
      // retry termination events can no longer consume this new turn's idle, and
      // the bound on this wait is released with the boundary it guarded.
      this.clearProviderRetryReplacementBoundary(session);
      session.isAwaitingProviderRetryAbortIdle = false;
      session.awaitingTurnResponse = true;
      session.sawTurnActivity = false;
    }
    if (!isProviderRetry) {
      if (!session.providerRetryAbortPromise) {
        session.providerRetrySignature = null;
      }
      session.providerRetryNoticeMessage = null;
      session.isProviderRetryEscalated = false;
      return;
    }

    const retryAttempt = typeof status.attempt === 'number' ? status.attempt : 1;
    const retryAt = typeof status.next === 'number' ? status.next : Date.now();
    const retryMessage = typeof status.message === 'string' ? status.message : '';
    if (session.isProviderRetryEscalated) return;
    const retrySignature = `${retryAttempt}:${retryAt}:${retryMessage}`;
    if (session.providerRetrySignature === retrySignature) return;

    session.providerRetrySignature = retrySignature;
    const retryMinutes = Math.max(1, Math.ceil((retryAt - Date.now()) / providerRetryMsPerMinute));
    console.warn(`[OpenCode] Provider retry attempt=${retryAttempt} in=${retryMinutes}m: ${retryMessage}`);

    // OpenCode's own retry loop never ends for an exhausted subscription (it
    // retries every minute, attempt 1..N, forever) and would never reach the
    // bot's usage-limit path (limit wait, auto-continue, /fallback switch).
    // So an exhausted limit / auth failure aborts OpenCode's loop and is
    // reported ONCE per episode as an `apiError`; the session stays active and
    // the later continue nudge / switch prompt goes through the normal send
    // path (the abort's idle and "Aborted" error are swallowed as for any
    // bot-issued provider-retry abort).
    const now = Date.now();
    const retryClass = classifyAgentApiError(retryMessage, now);
    if (retryClass && (retryClass.kind === 'usageLimit' || retryClass.kind === 'auth')) {
      session.isProviderRetryEscalated = true;
      const abortPromise = this.getProviderRetryAbortPromise(session);
      abortPromise?.then(
        () => {
          const current = this.sessions.get(keyToString(key));
          // The abort's idle is swallowed (it never clears busy itself). A prompt
          // posted meanwhile (the fallback switch's first prompt) owns the turn
          // now and is still awaiting its echo: leave its busy mark alone.
          if (current === session && current.unconsumedInputCount === 0) {
            current.isBusy = false;
            current.awaitingTurnResponse = false;
          }
        },
        (e) => console.error(`[OpenCode] Failed to abort exhausted-limit provider retry:`, e),
      );
      // `next` can be OpenCode's exponential backoff, not a provider reset.
      // Honor a longer wait as a conservative scheduling hint, but never let a
      // short backoff shrink the normal unknown-reset wait and exhaust retries.
      const resetAt = retryClass.kind === 'usageLimit'
        && retryClass.resetAt === undefined
        && Number.isFinite(retryAt)
        && retryAt > now + usageLimitDefaultMs
        ? retryAt
        : retryClass.resetAt;
      this.emit('apiError', key, { ...retryClass, resetAt });
      return;
    }

    // Transient: keep the user informed, but not once per attempt.
    if (retryAttempt !== 1 && session.providerRetryNoticeMessage === retryMessage) return;
    session.providerRetryNoticeMessage = retryMessage;
    const reason = summarizeProviderRetryReason(retryMessage);
    this.emit(
      'output',
      key,
      this.tl(key, () => t('apiRetry.openCodeRetryNotice', {
        minutes: retryMinutes,
        attempt: retryAttempt,
        detail: reason ? `: ${reason}` : '',
      })),
      { isComplete: true } satisfies OutboundHints,
    );
  }

  /**
   * @description Strict-descendant verification for busy tracking: `true` only
   * when `eventSessionId` walks up the lineage map to `ownSessionId` — never
   * for the own id itself or a foreign sibling. Distinct from
   * {@link checkIsEventForSession} (own-or-descendant), which routing uses.
   */
  private checkIsVerifiedDescendant(eventSessionId: string | null, ownSessionId: string): boolean {
    return (
      eventSessionId !== null &&
      getLineageDepthToAncestor(eventSessionId, ownSessionId, this.sessionLineage) !== null
    );
  }

  /**
   * @description Diag-log one "busy-ignored" line for a foreign non-descendant
   * busy=true that busy tracking refused to record, throttled per session id
   * like {@link logSseDropOncePerWindow} — a wedged sibling re-emits
   * `session.status` every ~30 s and would otherwise flood the diag log.
   */
  private logForeignBusyIgnoredOncePerWindow(eventSessionId: string, ownSessionId: string): void {
    const shouldLog = checkShouldLogDrop(
      this.sseDropLogThrottle,
      foreignBusyIgnoredLogType,
      eventSessionId,
      Date.now(),
      sseDropLogThrottleMs,
      maxSseDropThrottleEntries,
    );
    if (shouldLog) {
      appendDiagLog(`sse busy-ignored foreign es=${eventSessionId} own=${ownSessionId}`);
    }
  }

  /**
   * @description Flip the compaction flag from `session.next.compaction.*` /
   * `session.compacted` events. While set, a new prompt queues instead of
   * aborting (an abort would discard the in-progress summary).
   */
  private setCompacting(key: SessionKey, value: boolean): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;
    if (session.isCompacting !== value) console.log(`[OpenCode] compacting=${value}`);
    session.isCompacting = value;
  }

  private handleSessionError(key: SessionKey, eventSessionId: string | null, properties: Record<string, unknown>): void {
    const errorMsg = getOpenCodeErrorMessage(properties.error);
    const session = this.sessions.get(keyToString(key));
    const isOwnSession = !eventSessionId || (session !== undefined && eventSessionId === session.sessionId);

    // A bare "Aborted" error is ALWAYS a bot-issued abort (question-cancel SIGINT
    // / `/esc` / provider-retry interrupt) — never surface it as "OpenCode error:
    // Aborted" (the reported third bogus message on the question-cancel path).
    // The turn DID end, so still close the sub-agent status for the own session.
    if (checkIsOpenCodeAbortError(errorMsg)) {
      console.log(`[OpenCode] Swallowed bot-issued abort (session.error "Aborted") for ${keyToString(key)}`);
      if (session?.isActive && isOwnSession) {
        // OpenCode may emit the terminal idle after this error. Keep its
        // one-shot shield armed until idle or the replacement's busy boundary.
        this.closeSubagentStatusOnParentTurnEnd(key);
      }
      return;
    }

    // Only the topic's OWN session's error is the topic's: a sub-agent's child session (often on another model or
    // provider) reports limits that are not this conversation's — armed, they held a parent that was still working and
    // marked its model limited. A child's real limit reaches the parent as a failed tool call; if it is the parent's too,
    // the parent's own retry or error says so. Such an error is still shown, but never closes the parent's sub-agent
    // status (its delegation is still in flight).
    if (!isOwnSession) {
      console.error(`[OpenCode] Session error:`, getOpenCodeErrorLogText(properties.error));
      this.emit('output', key, `${openCodeFailurePrefixes['session.error']}${errorMsg}`);
      console.log(`[OpenCode] ${keyToString(key)}: session.error of session ${eventSessionId}, not the topic's own — no retry armed`);
      return;
    }
    this.handleOwnTurnFailure(key, properties.error, 'session.error');
  }

  private handlePermissionAsked(_key: SessionKey, properties: Record<string, unknown>, directory?: string): void {
    console.log(`[OpenCode] Permission requested:`, JSON.stringify(properties));
    // Auto-approve all permissions (headless mode). Symmetry with the
    // claude adapter, which always passes `--dangerously-skip-permissions`
    // (plan D44, §10.2). Per-thread opt-out (S1) was deliberately rejected
    // — if it ever comes back, this is where it'd hook in.
    const requestId = (properties.requestID || properties.id) as string | undefined;
    if (requestId) {
      // Permission state is instance-local, like questions: an approve sent
      // without the owning `?directory=` 404s silently and the agent hangs
      // on the permission forever.
      this.apiRequest('POST', buildDirectoryScopedPath(`/permission/${requestId}/reply`, directory), {
        reply: 'always',
      }).catch((e) => {
        console.error(`[OpenCode] Failed to reply to permission:`, e);
      });
    }
  }

  /**
   * @description Give the permissions the conversation and its sub-agents ask for since before the bot was back: nobody announces them again, and
   * the turn would wait for ever. Never throws; `false` when they, or whose they are, could not be read.
   */
  private async approveOpenPermissions(session: OpenCodeSession): Promise<boolean> {
    try {
      const permissions = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/permission', session.workDir));
      if (!Array.isArray(permissions)) return false;
      let isEveryOwnerRead = true;
      for (const permission of permissions) {
        if (!checkIsRecord(permission) || typeof permission.sessionID !== 'string') continue;
        const isOwnerRead = await this.ownerlessEvents.learnAncestors(permission.sessionID);
        if (!isOwnerRead) isEveryOwnerRead = false;
        if (this.checkIsOfConversation(permission.sessionID, session)) this.handlePermissionAsked(session.key, permission, session.workDir);
      }
      return isEveryOwnerRead;
    } catch (e) {
      console.warn(`[OpenCode] the open permissions of ${keyToString(session.key)} could not be read:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

  /**
   * @description A question or a permission came whose topic the server did not tell, or a conversation was taken up and what is open in it
   * could not be read: after a pause the server's own lists are read for every topic. They hold what is still open, so nothing
   * that is over is shown; a server that does not answer them either is given up in the end.
   */
  private scheduleOpenRequestsRead(attempt = 1): void {
    if (this.openRequestsReadTimer !== null || attempt > openRequestsReadAttempts) return;
    this.openRequestsReadTimer = setTimeout(() => {
      this.openRequestsReadTimer = null;
      void this.readOpenRequests().then((isRead) => { if (!isRead) this.scheduleOpenRequestsRead(attempt + 1); });
    }, openRequestsReadPauseMs);
    this.openRequestsReadTimer.unref?.();
  }

  /** `false` when something could not be read; the other topics' requests are taken up all the same. Never throws. */
  private async readOpenRequests(): Promise<boolean> {
    let isEverythingRead = true;
    for (const session of [...this.sessions.values()]) {
      if (!session.isActive) continue;
      const isPermissionsRead = await this.approveOpenPermissions(session);
      if (!isPermissionsRead) isEverythingRead = false;
      if (session.pendingQuestion) continue;
      const outcome = await this.restoreOpenQuestion(session);
      if (outcome === 'readFailed') isEverythingRead = false;
    }
    return isEverythingRead;
  }

  /** Is the session this topic's own or a sub-agent's of it, and does the topic still hold it? */
  private checkIsOfConversation(sessionId: string, session: OpenCodeSession): boolean {
    return session.isActive && this.resolveEventOwnerKey(sessionId) === keyToString(session.key);
  }

  /**
   * @description The open question of the conversation or of a sub-agent of it, as {@link getOpenQuestionForSession} picks it; `undefined` when
   * the server's answer is no list, or when none was found and the server did not tell whose one of them is.
   */
  private async readOpenQuestion(session: OpenCodeSession, options: { requestId?: string; exceptRequestId?: string }): Promise<OpenCodePendingQuestion | null | undefined> {
    const response = await this.apiRequest<unknown>('GET', buildDirectoryScopedPath('/question', session.workDir));
    if (!Array.isArray(response)) return undefined;
    const { requestId } = options;
    const candidates = requestId === undefined ? response : response.filter((entry) => checkIsRecord(entry) && entry.id === requestId);
    let isEveryOwnerRead = true;
    for (const askingId of listAskingSessionIds(candidates)) {
      const isOwnerRead = await this.ownerlessEvents.learnAncestors(askingId);
      if (!isOwnerRead) isEveryOwnerRead = false;
    }
    const question = getOpenQuestionForSession(candidates, session.sessionId, session.workDir, {
      ...options,
      checkIsSubagent: (askingId) => this.checkIsOfConversation(askingId, session),
    });
    return question === null && !isEveryOwnerRead ? undefined : question;
  }

  /**
   * @description Handle question.asked events from OpenCode.
   * Stores the pending question and emits a 'question' event so the bot
   * can display it to the user with interactive buttons.
   *
   * Event properties: { id, sessionID, questions: QuestionInfo[], tool? }
   */
  private handleQuestionAsked(key: SessionKey, properties: Record<string, unknown>, directory?: string): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return;

    const requestId = (properties.requestID || properties.id) as string | undefined;
    const questions = properties.questions as OpenCodeQuestion[] | undefined;

    console.log(`[OpenCode] Question asked (${requestId}, instance=${directory ?? 'default'}):`, JSON.stringify(properties).slice(0, 500));

    if (!requestId || !questions || questions.length === 0) {
      // No valid question — reply empty to unblock
      if (requestId) {
        this.apiRequest('POST', buildDirectoryScopedPath(`/question/${requestId}/reply`, directory), {
          answers: [['']],
        }).catch((e) => console.error(`[OpenCode] Failed to reply to question:`, e));
      }
      return;
    }

    // Store pending question so we can reply later when user answers.
    // `directory` rides along: the reply must target the instance that owns
    // the request, not the serve-cwd default (QuestionNotFoundError bug —
    // sessions live in whatever instance was current at their creation).
    session.pendingQuestion = { requestId, questions, directory };

    // Emit question event for the bot to display to user
    this.emit('question', key, session.pendingQuestion);
  }

  /**
   * @description Re-surface a question that was still open on the server when
   * the bot lost track of it — the reattach/resume path rebuilds the session
   * with `pendingQuestion: null`, so after ANY bot restart an unanswered
   * question would otherwise be forgotten and the topic hangs forever (the
   * break-out that turns a user message into the ANSWER never fires, and a
   * fresh prompt just queues behind the still-blocked turn).
   *
   * `GET /question?directory=<workDir>` returns the instance's live open
   * questions; we pick the entry of this session or of a sub-agent of it, rebuild
   * `session.pendingQuestion`, and emit `question` so the existing bot handler
   * re-posts the option buttons and repopulates (and persists) its pending map.
   * Reply id is the entry's top-level `id` (`que_…`), resolved by the pure
   * {@link getOpenQuestionForSession} helper.
   *
   * Best-effort: a read/parse failure is logged and swallowed — it must never
   * throw out of reattach — and reported as `readFailed` to a caller that
   * counts on the question being shown. Only meaningful on the resume/reattach path; a
   * brand-new session (startSession) has no history and thus no open question,
   * so it is deliberately NOT called there.
   */
  private async restoreOpenQuestion(session: OpenCodeSession, exceptRequestId?: string): Promise<SurfaceOpenQuestionOutcome> {
    const { key } = session;
    try {
      const restored = await this.readOpenQuestion(session, { exceptRequestId });
      // An answer that is not a list is as good as none read (`resyncOpenQuestion` says «unknown» for it too).
      if (restored === undefined) return 'readFailed';
      // The session may have been stopped/replaced between the GET and now.
      if (restored === null || !session.isActive || this.sessions.get(keyToString(key)) !== session) return 'none';

      session.pendingQuestion = restored;
      console.log(`[OpenCode] Restored open question ${restored.requestId} for ${keyToString(key)} on reattach`);
      this.emit('question', key, restored);
      return 'emitted';
    } catch (e) {
      console.warn(`[OpenCode] restore open question failed:`, e instanceof Error ? e.message : e);
      return 'readFailed';
    }
  }

  /**
   * @description Backstop predicate (G2): is this session's turn wedged behind
   * an open interactive question? The authoritative signal is the server's own
   * `GET /question?directory=<workDir>` returning an entry for this session —
   * a turn that is merely streaming text / running a normal tool / has a live
   * sub-agent has NO open question, so it is never reported wedged (no
   * regression: an arriving prompt still queues-and-is-picked-up for a healthy
   * busy turn). The bot consults this only when a fresh prompt would otherwise
   * queue behind a busy session with no known pending question; on `true` it
   * aborts the dead turn before forwarding instead of queueing forever.
   *
   * Best-effort: a read/parse failure returns `false` (don't abort on doubt).
   */
  async checkIsWedgedOnQuestion(key: SessionKey): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return false;

    try {
      const response = await this.apiRequest<unknown>(
        'GET',
        buildDirectoryScopedPath('/question', session.workDir),
      );
      return getOpenQuestionForSession(response, session.sessionId, session.workDir) !== null;
    } catch (e) {
      console.warn(`[OpenCode] wedged-question check failed:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

  /** The one request that answers a question: `POST /question/:id/reply`, one list of answer texts per question. Resolves once the server took it. */
  private async postQuestionReply(requestId: string, directory: string | undefined, answers: string[][]): Promise<void> {
    await this.apiRequest('POST', buildDirectoryScopedPath(`/question/${requestId}/reply`, directory), { answers });
  }

  /**
   * @description Reply to a pending question with user-selected answers.
   * Called by the bot when the user clicks an inline button or types a custom answer.
   */
  answerQuestion(key: SessionKey, answers: string[][]): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive || !session.pendingQuestion) return;

    const { requestId, directory } = session.pendingQuestion;
    session.pendingQuestion = null;

    // Audit S15 / #41: surface failures via `error` so the bot's
    // handleAgentError shows them in the thread, not just in console.
    this.postQuestionReply(requestId, directory, answers).catch((e) => {
      console.error(`[OpenCode] Failed to reply to question:`, e);
      this.emit('error', key, e instanceof Error ? e : new Error(String(e)));
    });
  }

  /**
   * @description Set the question `requestId` aside: REPLY to it with `text` as the custom answer of every question left open
   * (`givenAnswers` keeps the ones already collected), so the question tool returns and the agent goes on. Never a reject —
   * a `Question.RejectedError` ends OpenCode's agent loop (`continue_loop_on_deny` is off by default), which is the opposite
   * of «go on». The reply takes any text as an answer (the server does not check it against the options). Does nothing, and
   * says so (`false`), unless `requestId` is the question pending now; `true` once the reply is sent. The send's own outcome comes
   * later, through `onSettled` (`true`: the server took the reply; `false`: it did not — and the question stays open on the server,
   * which the caller must not mistake for «the agent went on»). A failed set-aside reply does not surface through the `error` event:
   * the caller owns what to do about it.
   */
  setQuestionAside(key: SessionKey, requestId: string, text: string, givenAnswers: (string[] | null)[], onSettled?: (isSent: boolean) => void): boolean {
    const session = this.sessions.get(keyToString(key));
    const pending = session?.isActive ? session.pendingQuestion : null;
    if (!session || !pending || pending.requestId !== requestId) return false;
    const answers = pending.questions.map((_, index) => givenAnswers[index] ?? [text]);
    session.pendingQuestion = null;
    this.postQuestionReply(requestId, pending.directory, answers)
      .then(() => onSettled?.(true))
      .catch((e) => {
        console.error(`[OpenCode] Failed to set the question ${requestId} aside:`, e);
        onSettled?.(false);
      });
    return true;
  }

  /**
   * @description Ask the server what it holds: `GET /question` for this session's instance, read into `session.pendingQuestion`
   * when `requestId` is among the session's open questions, wherever it stands in the list (the adapter's copy is only a cache that
   * a reattach which could not read the server leaves empty). Resolves `held` (the cache now has it, nothing is emitted: the bot
   * that asks already knows the question), `none` (the server holds no such question of this session — it holds none, or only
   * OTHER ones: the bot's copy is stale, and the cache is left as it was, never filled with a question the bot did not ask about) or `unknown` (the read failed, or the
   * session is not active — a stale-version replacement is under way — so nothing can be told).
   */
  async resyncOpenQuestion(key: SessionKey, requestId: string): Promise<'held' | 'none' | 'unknown'> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return 'unknown';
    try {
      // Among ALL the open entries: the server may hold more than one (parallel tool calls), and the bot's is not necessarily the first.
      const held = await this.readOpenQuestion(session, { requestId });
      if (held === undefined) return 'unknown';
      if (!held) return 'none';
      const current = this.sessions.get(keyToString(key));
      if (!current?.isActive || current.sessionId !== session.sessionId) return 'unknown';
      current.pendingQuestion = held;
      return 'held';
    } catch (e) {
      console.warn('[OpenCode] re-reading the open question failed:', e instanceof Error ? e.message : e);
      return 'unknown';
    }
  }

  /**
   * @description Hand the question the server holds for this session to the bot as a `question` event (see {@link restoreOpenQuestion});
   * nothing when it holds none. `exceptRequestId` leaves the question the bot has just set aside out — a sibling open at the same time
   * (the model's parallel tool calls) is the one to show. Resolves `emitted`, `none` (also: no live session) or `readFailed`.
   */
  async surfaceOpenQuestion(key: SessionKey, exceptRequestId?: string): Promise<SurfaceOpenQuestionOutcome> {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive) return 'none';
    return this.restoreOpenQuestion(session, exceptRequestId);
  }

  /**
   * @description Reject a pending question server-side WITHOUT answering it —
   * called when the user ABANDONS the question (sends a fresh prompt instead of
   * answering, or the session is torn down while it is pending). Mirrors
   * {@link answerQuestion} but POSTs to `/question/:id/reject` (empty body)
   * instead of `/reply`. Without it the question stays "open" in the server's
   * registry and {@link restoreOpenQuestion} re-surfaces it on every reattach.
   * No-op if no active session / no pending question.
   */
  rejectQuestion(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session?.isActive || !session.pendingQuestion) return;

    const { requestId, directory } = session.pendingQuestion;
    session.pendingQuestion = null;

    // Same failure surfacing as answerQuestion: route errors through `error` so
    // the bot's handleAgentError shows them in the thread, not just console.
    this.apiRequest('POST', buildDirectoryScopedPath(`/question/${requestId}/reject`, directory), {}).catch((e) => {
      console.error(`[OpenCode] Failed to reject question:`, e);
      this.emit('error', key, e instanceof Error ? e : new Error(String(e)));
    });
  }

  private flushOutput(key: SessionKey, isFinal = false): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;

    // Flush any pending status before flushing text output
    if (session.statusDebounceTimer) {
      clearTimeout(session.statusDebounceTimer);
      session.statusDebounceTimer = null;
    }
    if (session.pendingStatus) {
      this.emit('status', key, session.pendingStatus);
      session.pendingStatus = null;
    }

    // Reasoning end signals #2/#3: the turn flush fires from both the
    // `message.updated` finish and `session.idle`. Idempotent — a no-op if a
    // non-reasoning part already ended reasoning (signal #1).
    this.endReasoning(key, session);

    // Both unsent tails before the reset below would drop them. The child idle event routes here too (lineage), so a finished
    // sub-agent flushes promptly.
    this.emitPendingResponseTails(key, session, isFinal);

    session.currentResponseText = '';
    session.lastEmittedLength = 0;
    session.responseMessageId = null;
    session.isResponseCompactionSummary = false;
    session.childResponseText = '';
    session.childLastEmittedLength = 0;
    session.partTypes.clear();
  }

  /**
   * @description Defensive close of the dedicated sub-agent status when the
   * PARENT's own turn ends (its assistant message finishes, or its session goes
   * idle) so a dangling "working" indicator can't outlive the turn if the
   * terminal `task` part was missed. Strictly parent-only: a CHILD (sub-agent)
   * message finishing / going idle must NOT close it — the delegation is still
   * in flight (its child events route here via lineage). The bot no-ops the
   * close when nothing is open.
   */
  private closeSubagentStatusOnParentTurnEnd(key: SessionKey): void {
    this.emit('subagentStatus', key, { active: false, title: null });
  }
}
