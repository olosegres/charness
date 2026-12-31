import { promises as fsp, readFileSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomBytes } from 'node:crypto';
import {
  type ApiRetryState,
  type LimitWaitNoticeRecord,
  type JsonStreamTailOffset,
  type LimitEpisodeMarker,
  type PendingQuestionState,
  type ReAskedQuestionRecord,
  type OpenQuestionRecord,
  type QuestionStoreChanges,
  type UnclosedQuestionMessage,
UntoldQuestionRecord,
  type WithdrawnQuestionRecord,
  type ToolRequestRecord,
  type WebSearchConsentRecord,
  type ResolvedThreadDisplayPrefs,
  type SeenWatermark,
  type ThreadDisplayPrefs,
} from './types';
import { keyToString, tryKeyFromString, type SessionKey } from './sessionKey';
import { claudeTmuxAdapterName } from './adapters/adapterNames';
import { checkIsTelegramKey } from './connectors/telegram/sessionKeyCodec';
import {
  buildTopicChoicesFromOldState,
  openCodeModelPrefsFileName,
  type OpenCodeChoice,
  type TopicChoices,
  type TopicDefaults,
  type TopicSetting,
} from './topicChoices';
import { resolveDefaultDataDir } from './legacyNames';
import { stateFileName } from './stateFile';
import { defaultDisplayVerbosityMode, normalizeDisplayVerbosityMode } from './utils/displayVerbosity';
import { addAgentMessageIds, getValidAgentMessageIds } from './utils/agentMessageIds';
import { addMediaGroupItems, getValidMediaGroupRecords, type MediaGroupItem, type MediaGroupRecord } from './utils/mediaGroupRecords';
import { defaultTopicView, parseTopicView } from './utils/topicView';
import {
  defaultCompactGrowthTokens,
  maxUserIdleCompactionMinutes,
  minContextCapTokens,
  maxContextCapTokens,
  getContextBaselineAfterReading,
  resolveCompactGrowthTokens,
  resolveCompactOnIdleEnabled,
  resolveCompactSelfReviewEnabled,
  resolveCompactSummaryEnabled,
} from './utils/compactOnIdle';
import { resolveAutoContinueOnLimitEnabled, resolveClaudeAutoSwitchOnLimitEnabled } from './utils/autoContinueOnLimit';
import { defaultClaudeProfileName, resolveClaudeProfileName as resolveClaudeProfileNameFromSelection, type ClaudeProfileBilling } from './utils/claudeProfiles';
import type { ClaudeUsageSnapshot } from './utils/claudeUsage';
import type { ClaudeApiSpend, ClaudeCostBaseline } from './utils/claudeApiSpend';
import type { ClaudeApiCreditSpend } from './utils/claudeApiCredit';
import type { ClaudeAuthRefusal, ClaudeAuthRefusalStatusCheckEnd } from './utils/claudeAuthRefusal';
import type { ClaudeAccountAlertState } from './utils/claudeAccountAlert';
import type { TopicIsolation } from './utils/topicIsolation';
import { resolveClaudeProfileOverrideSource, type ClaudeProfileOverrideSource } from './accountLoad/wakeAdmission';
import type { OpenCodeProviderUsageRecord } from './utils/openCodeUsage';
import type { OpenCodeAccountUsageRecord } from './utils/openCodeProfiles';
import { pushRecentModel } from './utils/modelRecentPlan';
import { checkIsQuestionWithdrawHours } from './utils/questionWithdrawHours';
import { checkIsLimitReminderChoice, type LimitReminderChoice } from './limitNotes/reminderChoices';
import type { LimitNoteRecord } from './limitNotes/plan';
import { topicIndicatorSwitches, type TopicStatusPrefs } from './utils/topicIndicatorPlan';
import { normaliseFallbackChain, type FallbackChainEntry } from './utils/fallbackChain';
import { getClaudeAccountHolder, getStoreAfterClaudeModelPick, getStoreAfterClaudeModelRefusal, listRefusedClaudeModels, normaliseClaudeModelStore, type ClaudeModelStore } from './utils/claudeModelVersions';
import type { OpenCodeAccountTarget } from './utils/openCodePendingMoves';
import type { TodoProjectOverride } from './todos/projects';
import type { ScheduleRecord } from './scheduler/types';
import type { OpenRequestState, UnreleasedRequestAlert } from './requests/types';
import type { StoredTrackerPriority, TaskAgentWaitEntry } from './trackers/types';
import type { LostWorkRecord } from './utils/lostWork';
import type { SleepNoteRecord } from './utils/sleepPlan';
import {
  carryOpenCodeConversationsOver, listOpenCodePlaces, type OpenCodeCarryOver, type OpenCodeHandoverRecord, type OpenCodeSwitchRecord,
} from './utils/openCodeCarryOver';
import { requestGroupKeyToString, type RequestGroupKey } from './requests/requestGroup';
import type { Locale } from './i18n';
import type { LimitHeldPrompt } from './utils/limitHeldPrompts';
import type { LostInputRecord } from './utils/lostInputs';
import type { LastRunVersion, SelfUpdateRecord } from './selfUpdate/types';
import type { VoiceOutcomeRecord } from './utils/voiceOutcome';
import {
  addInviteToMap,
  addTalkerToMap,
  type AddInviteResult,
  type AddTalkerResult,
  dropOtherSpacesFromMap,
  getEffectiveTalkerIdsInMap,
  getTalkerScopeInMap,
  getTopicReachCountInMap,
  pruneExpiredInvitesInMap,
  refreshIdentityInMap,
  removeInviteFromMap,
  removeTalkerFromMap,
  removeUserFromMap,
  resolveInvitesInMap,
  type ResolvedTopicInvite,
  type TalkerScope,
  type TopicGranter,
  type TopicTalkersEntry,
  type TopicTalkersMap,
  type TopicTalkerUser,
} from './topicTalkers';
import { checkMayWriteAt, dataDirFs } from './dataDirFs';

/**
 * @description On-disk state for the multi-thread telegram bot.
 *
 * Replaces the legacy `~/.telegram-bot-messages.json` (which only persisted
 * `messageIds` per user) with a richer per-`SessionKey` schema:
 *
 *   - `bindings[key]`  → thread is attached to a subdir under `WORK_ROOT`
 *   - `agents[key]`    → which adapter the thread is using, model, session ids
 *   - `messages[key]`  → message ids tracked by `/clear`
 *
 * Schema source: plan §9. Field additions for D14 (`claudeSessionId`), §13.19
 * (`opencodeSessionId`) and D49 (`bindings[key].closed`) are inlined here.
 *
 * The file is rewritten atomically (`writeFile(tmp) → fsync(fd) → rename →
 * fsync(parentDir)`, plan §13.14, T4). Concurrent mutations to the same
 * `SessionKey` are serialised by a per-key async lock (plan §13.15, E3).
 *
 * **This module is intentionally NOT yet imported from `bot.ts`.** Plan §11
 * Этап 2 wires state in only on the following commit (Этап 3) — keeping the
 * landing surgical.
 */

/** Current schema version stamped into `state.json`. Bump on breaking layout changes. */
export const STATE_SCHEMA_VERSION = 1;

/** Default debounce window (ms) for batched saves. Overridable via the store constructor for tests. */
export const DEFAULT_SAVE_DEBOUNCE_MS = 500;

/**
 * The longest a change waits for its save while newer changes keep putting the save off. A busy bot changes its state more often than
 * the debounce window, and without this limit a kill lost everything since the last pause.
 */
const longestSaveDelayMs = 2_000;

// The locked display-preference default (`minimal` for all three prefs) lives
// in `utils/displayVerbosity.ts` (`defaultDisplayVerbosityMode`) — one place
// shared with the adapters' pre-wiring fallback.

/** @name SttInstallProgressMessage @description The topic message the local engine's install progress is edited into. */
export interface SttInstallProgressMessage {
  /** The topic's serialised session key. */
  threadKey: string;
  messageId: number;
  /**
   * The install was started from `/stt` ("Add engine → GigaAM (local)"): when it ends, the local engine joins the
   * chain. Kept with the message so a reload — or a restart the install outlives — still finishes the job; an
   * install that `stt.json` itself asked for needs no such step.
   */
  shouldEnableOnDone?: boolean;
}

export interface BindingData {
  /** Subdirectory under `WORK_ROOT` this thread is attached to. */
  subdir: string;
  /** ISO timestamp the binding was first created. */
  createdAt: string;
  /**
   * Whether the forum topic is currently marked closed in Telegram.
   * Toggled by `forum_topic_closed` / `forum_topic_reopened` events
   * (plan §13.10, D49). Closed binding is preserved on purpose — closing
   * is reversible, deletion isn't.
   */
  closed?: boolean;
  /**
   * Telegram message id of the per-thread pinned status banner, if any.
   * Set on first `/bind`, edited on every agent state change, unpinned +
   * cleared on `/unbind`. Plan §11 Этап 7 / §20.5 / D52 area. Persisting
   * the id lets a bot restart re-find the pinned message instead of
   * pinning a fresh banner above it (which Telegram allows, producing a
   * stack of stale pins).
   */
  pinnedStatusMessageId?: number;
  /**
   * Last banner text we successfully sent/edited for {@link pinnedStatusMessageId}.
   * The in-memory `pinnedStatusTextCache` is rebuilt from this at boot so the
   * startup banner-refresh wave skips the `editMessageText` round-trip when the
   * computed banner equals what is already displayed (B8) — every restart
   * otherwise re-edits ~9 identical banners, each a wasted "message is not
   * modified" 400 burning the chat-wide send budget. Cleared whenever the
   * banner message is unpinned/deleted or its id is nulled, so a stale text
   * can never suppress a needed edit for a fresh banner message.
   */
  pinnedStatusText?: string;
  /**
   * Forum-topic display name, when known. The Bot API can't query a topic
   * title on demand — the bot only learns it from events (`forum_topic_created`
   * / `forum_topic_edited`) or when it creates the topic itself (`/new`).
   * Persisted so the thread-context preamble (see `threadContextPreamble.ts`)
   * can tell the agent which topic it works in across restarts. Absent for
   * pre-existing topics until a rename event reveals the name.
   *
   * It is the owner's OWN name — the base of the status mark the bot may write after it (`utils/topicIndicatorPlan.ts`) — never the name
   * a topic shows with the mark.
   */
  topicName?: string;
  /**
   * The name the topic was CREATED with, kept while {@link topicName} is unknown (`topicIndicatorPlan` never writes a name it does not
   * know). It rides on the root message a client attaches to the owner's plain messages; the topic may have been renamed since, so it is
   * only offered ("Is it «Deploy»?") and applied when the owner taps «Yes».
   */
  topicNameCandidate?: string;
  /**
   * The name the bot last wrote to the topic (the base plus its status mark), or — after the owner's own rename — the name the topic
   * shows. Persisted so a restart renames only a topic whose name must change. Absent: the topic shows the owner's own name.
   */
  indicatorAppliedName?: string;
  /**
   * The trailing mark the owner typed as part of a name and the bot took for its own and dropped from {@link topicName} (`Release 🟢`).
   * Kept until `/topic_status` has told the owner so once.
   */
  indicatorDroppedMark?: string;
  /**
   * Telegram refused to rename this topic for want of the «Manage topics» right. Kept so a restart does not try every such topic of the chat
   * again (one failing call each, on the shared send gate): only the sweep's probe does. Cleared by the next rename that is written.
   */
  indicatorRenameRefused?: true;
}

/** The naming fields of a binding a patch may clear (`null`). */
const bindingNullableNamingFields = ['topicNameCandidate', 'indicatorAppliedName', 'indicatorDroppedMark'] as const;

/**
 * @name BindingTopicNamingPatch
 * @description A change of what the bot knows of a topic's name (see {@link BindingData}): a field left out stays, `null` clears it.
 */
export interface BindingTopicNamingPatch {
  topicName?: string;
  topicNameCandidate?: string | null;
  indicatorAppliedName?: string | null;
  indicatorDroppedMark?: string | null;
  /** `true` sets the refusal flag, `null` clears it. */
  indicatorRenameRefused?: true | null;
}

export interface AgentData {
  /** Adapter name, e.g. `'claude'` or `'opencode'`. */
  name: string;
  /** Optional model override (e.g. `'sonnet'`, `'anthropic/claude-3-5-sonnet'`). */
  model?: string;
  /**
   * UUID we pass via `claude --session-id <uuid>` on a fresh start and via
   * `claude --resume <uuid>` on later attaches (plan §13.1, D14). Lets two
   * threads share one `workDir` without their histories cross-contaminating.
   */
  claudeSessionId?: string;
  /**
   * Server-assigned OpenCode session id. Used to re-attach the SSE stream
   * after a bot restart (plan §13.19).
   */
  opencodeSessionId?: string;
  /** Named ChatGPT login for this topic's OpenCode session; absent uses the regular server. */
  openCodeProfileId?: string;
  /**
   * Per-thread "seen" watermark advanced at each turn end (see
   * {@link SeenWatermark}). Lets a bot restart compute how much output the agent
   * produced WHILE the bot was down and recover it via the reattach recap,
   * instead of silently dropping it. Optional so older state files stay valid —
   * a missing value means "watermark unknown" → the recap uses its fallback
   * (no-count) path. Backend-specific representation; only one sub-field is set.
   */
  seenWatermark?: SeenWatermark;
  /**
   * The digest of the bot-MCP tool definitions the json-stream process was
   * started with (`SchedulerMcpHandle.getToolDigest`). Compared at adopt after a
   * bot restart: a process whose tools are stale is logged and follows the idle
   * lifecycle (never stopped early); its next resume gets the current ones
   * (lifecycle plan L4). Absent for a row written before the digest was
   * tracked — read as stale.
   */
  mcpToolDigest?: string;
  /**
   * json-stream stdout tail position (line-boundary byte offset into the
   * external session's `stdout.jsonl`), advanced as the tail consumes lines.
   * Lets a restarted bot resume the surviving process's output exactly where
   * processing stopped and replay only the downtime gap (plan
   * 2026-07-05-jsonstream-restart-isolation). Optional so older state files
   * stay valid — a missing value seeds the adopt tail to the current EOF.
   * Cleared together with the session ids on explicit release.
   */
  jsonStreamTail?: JsonStreamTailOffset;
  /**
   * When THIS thread's current agent session began, as a local-offset ISO
   * string (`2026-06-27T19:42:10+04:00`, same shape `/timestamps` uses — never
   * `Z`). Set to "now" on a FRESH start (`startAgentSession`) and on a
   * `/sessions` resume PICK (when the thread began using that session — the
   * original transcript creation time isn't cheaply recoverable). PRESERVED
   * across a bot restart (reattach never overwrites an existing value; only
   * backfills a missing one, e.g. an older state file) and across an adapter
   * switch (`/claude_mode`, same conversation). Cleared together with the
   * session ids on explicit release (`/quit`, `/new`, `/unbind`). Surfaced by
   * `/status`. Optional so older state files stay valid.
   */
  startedAt?: string;
}

/**
 * One conversation stopped because a sign-in of its OpenCode 2 account was lost (`StateV1.openCodeSignInWaits`,
 * `openCodeSignInWaits.ts`): what it waits to have signed in, and the notice that asks for it.
 */
export interface OpenCodeSignInWaitRecord {
  key: string;
  /** The model's provider the sign-in is for. */
  provider: string;
  /** The account's id; absent: OpenCode's own store login. */
  account?: string;
  sinceMs: number;
  /** The pinned notice; absent while its post is under way, and after a post of unknown outcome. */
  noticeMessageId?: number;
  /** The notice without its promise to go on: what it reads once the wait ends some other way. */
  noticeLine: string;
  /** A turn that ran was refused, so the agent is told to continue; `false`: the message is still with the bot and goes alone. */
  isTurnRefused: boolean;
  /** Whether the notice says that the topic goes on by itself. */
  isGoingOnPromised: boolean;
  /** The account is signed in, and the topic has not gone on yet. */
  isSignedIn?: boolean;
}

/** What the end of a wait for a Claude account keeps to ({@link ClaudeAccountWaitRecord}). */
export interface ClaudeAccountWaitRule {
  /** The account the work stopped on: it goes on there once that can work, when the account picked since is one of `failedStarts`. */
  stoppedOn?: string;
  /** The place a person picked for the work failed, and the topic was told that the bot goes to no account paid per request by itself. */
  isFreeOnly?: boolean;
  /** The accounts on which no agent started, each with when: left out for a while (`accountLoad/wakeAdmission.ts` `checkIsStartHeld`). */
  failedStarts?: Record<string, number>;
}

/** One conversation waiting for a Claude account that can work (`StateV1.claudeAccountWaits`): its key, when the wait began, its rule. */
export interface ClaudeAccountWaitRecord extends ClaudeAccountWaitRule {
  key: string;
  sinceMs: number;
}

/**
 * One added Claude account profile (`/account add <name>`): the directory is
 * `DATA_DIR/claude-profiles/<name>/`; this record is what the picker shows about it
 * plus room for the balancing phases. All fields but `createdAt` are optional —
 * a record is written the moment the directory exists, before any login.
 */
export interface ClaudeProfileRecord {
  /** ISO instant the profile was added. */
  createdAt: string;
  /**
   * The account's display name (`utils/claudeProfileLabels.ts`): free text the operator gave at ➕ or with ✏️ «Rename», shown wherever
   * the account is named; the record's key stays its fixed id. Absent = none of its own: the screens show the id (`default`: «Main»).
   * On the hidden `default` record too.
   */
  label?: string;
  /** From the last `claude auth status --json` read under the profile's directory. */
  loggedIn?: boolean;
  email?: string;
  /** `pro` / `max` / `team` / `enterprise` — whatever the CLI reports. */
  subscriptionType?: string;
  orgName?: string;
  /**
   * How the account pays (`utils/claudeProfiles.ts` `ClaudeProfileBilling`): `api` when the operator added it as an API
   * account (Claude Console login or a pasted key), then whatever a signed-in probe reports (the CLI's truth wins both
   * ways). Absent = a subscription account added before billing was recorded.
   */
  billing?: ClaudeProfileBilling;
  /** ISO instant of that read. */
  statusCheckedAt?: string;
  /**
   * Until this instant the profile is known to be at a usage limit (a json-stream session of it was REJECTED
   * on a window; the mark is the window's reset) and the `claude_profiles` ranking leaves it out. The
   * auto-switch phase will act on it; nothing else writes it.
   */
  limitedUntil?: string;
  /**
   * When {@link limitedUntil} was set: the 30-minute re-check (`accountLoad/limitRecheck.ts`) clears a mark only on figures read
   * after it. Absent for a mark set before it was kept.
   */
  limitedAt?: string;
  /**
   * An API account only: until this instant `claude_profiles` does not point AGENTS at it (a worker's stop report the bot could
   * not prove a used-up balance for, `utils/claudeApiAgentStop.ts`). Deliberately not `limitedUntil`: that mark is the topics' —
   * the fallback chain, the unconfirmed-limit probe and the status screens read it — and an unproven report must not move a topic.
   */
  agentHoldUntil?: string;
  /**
   * ISO instant the account's prepaid API credit balance was found used up («Credit balance is too low» — normally an
   * account billed to API credits, but set on whichever account the refusal came from). No window resets it: it holds until the operator acts — picks the account again or signs it
   * in again — or a billed turn on it goes through (the balance is back), and keeps the account out of the fallback chain and
   * the ranking till then.
   */
  creditExhaustedAt?: string;
  /**
   * An API account only: the refusal the operator acted on (picked the account again, signed it in again). The mark above
   * ended — the account is usable — but the refusal is kept here so the first billed turn that goes through, or the daily
   * recheck, still records the renewal and starts the spend counter over. A new refusal replaces it with the mark again.
   */
  creditUnconfirmedSince?: string;
  /**
   * From the last auth probe: the account's sessions run on the key a Console login stored in its `.claude.json`
   * (`apiKeySource` «/login managed key») — not on an `apiKeyHelper` or a variable, which the CLI prefers over that key. Only then
   * is the `primaryApiKey` there the key the daily credit recheck may ask on (`readDefaultClaudeProfileApiKey`).
   */
  isConsoleLoginKey?: boolean;
  /** What an account billed to API credits spent through the bot (`utils/claudeApiSpend.ts`); absent before its first counted turn. */
  apiSpend?: ClaudeApiSpend;
  /** What an account billed to API credits spent through the bot since its credit period began: the operator's figure or the last renewal (`utils/claudeApiCredit.ts`). */
  creditSpend?: ClaudeApiCreditSpend;
  /** ISO instant the bot detected that an API account's used-up credit was back (the daily recheck, or a billed turn that went through); the credit period starts there. */
  creditRenewedAt?: string;
  /** ISO instant of the last daily recheck ATTEMPT on an API account marked used up (`utils/claudeApiCreditRecheck.ts`): written before the request, so a restart never brings it round sooner. */
  creditRecheckedAt?: string;
  /** The last usage snapshot read for the profile (`utils/claudeUsage.ts`): the endpoint poll or a stream frame. */
  usage?: ClaudeUsageSnapshot;
  /**
   * The CLI refused the account on a turn — signed out, its login expired or revoked, its organization turned Claude
   * subscription use in Claude Code off, a bare 401 / 403 (`utils/claudeAuthRefusal.ts`). While it stands the account counts as
   * not signed in everywhere: no conversation starts or resumes on it, the rankings leave it out. It ends when the account is
   * signed in again (the stored login changed), when a turn of a process started after it ends on a real model answer under the
   * same login (a signed-out or bare 401 / 403 refusal only), or for a bare 401 / 403 when a status probe after it finds the account
   * signed in.
   */
  authRefusal?: ClaudeAuthRefusal;
  /**
   * The last bare 401 / 403 refusal a status check ended — no sign-in — with when and the login it was of: the same login refused that
   * way again soon after is held until a new login, and the account's quiet return is not told as «signed in again». Cleared by a new
   * login (`setClaudeProfileAuthRefusal(name, null)`).
   */
  authRefusalEndedByStatusCheck?: ClaudeAuthRefusalStatusCheckEnd;
  /**
   * Only on the hidden `default` record: the operator signed `~/.claude` out through `/accounts`. The account
   * is left out of the list and every ranking until a probe finds it signed in again.
   */
  isRemoved?: boolean;
}

/** @name AgentSessionIds @description The agent session ids of one thread, by backend (see `StateStore.getAgentSessionIds`). */
export interface AgentSessionIds {
  claudeSessionIds: string[];
  opencodeSessionIds: string[];
}

/** The session id of the backend family a thread switched away from, kept for a switch back. */
export interface ParkedSession {
  /** The adapter the id belongs to. */
  adapterName: string;
  claudeSessionId?: string;
  opencodeSessionId?: string;
  /** The named OpenCode login the parked OpenCode session ran on (absent: OpenCode's own store login); restored with it. */
  openCodeProfileId?: string;
  /** ISO instant of the switch. */
  parkedAt: string;
  /**
   * The agent's own pending work the switch cut off in the parked conversation (`utils/lostWork.ts`): when the topic
   * comes back to it, its first prompt tells its agent.
   */
  lostWork?: LostWorkRecord;
}

/**
 * Per-thread compact-on-idle bookkeeping (F2), persisted so a bot restart does
 * not erase the evidence the idle watchdog reasons about. The three instants are
 * epoch ms; each is optional and reads back as `0` when absent, so a state file
 * written before this existed behaves exactly like an untracked thread.
 *
 * The entry is bound to the agent SESSION it describes (`sessionId`), not merely
 * to the thread: the instants mean "THIS session has had a turn since ITS last
 * compaction", so the moment the thread's session is replaced (`/new`, `/quit`
 * then start, a backend switch to a different agent, a `/sessions` resume of an
 * older session) the old marker is meaningless and must read as the initial state.
 * Teardown DOES clear the entry, but that depends on a `stopped`/`closed` event
 * actually firing — a killed or crashed process, or any future path that swaps a
 * session without it, would silently inherit the previous session's marker.
 * Keying on the session id makes the reset self-enforcing regardless of which
 * lifecycle events fired. Deliberate consequence: `/claude_mode` switches the
 * Claude backend by RESUMING the same conversation and keeps `claudeSessionId`, so
 * the marker survives that switch — correct, since the context really is the same
 * and really does have something to compress.
 *
 *  - `lastActivityAt`  — last REAL activity (user message, command, forwarded
 *    prompt, agent output). The countdown is armed from this, so a restart
 *    continues where it left off instead of re-arming a flat 55 minutes.
 *  - `lastTurnEndAt`   — last agent output or completed json-stream turn (including a tool-only reply).
 *  - `lastCompactionAt` — last compaction of this thread (any trigger: manual
 *    `/compact`, the F1 tool, or an F2 idle fire).
 *  - `lastHeldMarkAt`  — last idle mark that found the process WORKING and forwent its compaction. The compaction belongs
 *    to the idle mark (the prompt cache is cold later), so while this is newer than `lastActivityAt` — no activity has
 *    re-warmed the cache since — no later fire compacts, and the topic is not told again. Persisted, so a restart (hot
 *    reload) during the hold neither repeats the notice nor compacts late.
 *  - `lastPersonActivityAt` — the last time a PERSON wrote to the conversation (a message, a command, a voice, a file; a
 *    tracker requester's comment or hand-over): the user-idle mark's clock (`getUserIdleCompactionDecision`). Never moved by the
 *    agent's own output, a scheduled run or a worker's wake. FROZEN, never derived from `lastActivityAt` later: the first boot that
 *    knows it gives every existing entry `lastActivityAt` once ({@link StateV1.personActivityTrackingSince}), and an entry made
 *    later for a new session starts with the moment it was made, unless a person's stamp comes first.
 *
 * The fire guard is `lastTurnEndAt > lastCompactionAt`, which used to live in a
 * process-local map: after a restart both were `0`, the comparison was false, and
 * (there being no reschedule by D2) the feature stayed dead in every quiet topic
 * until the operator wrote there.
 */
export interface CompactIdleTrackingEntry {
  /**
   * The agent session these instants describe (`claudeSessionId` /
   * `opencodeSessionId` of the thread's {@link AgentData} at stamping time). A
   * read whose current session id differs — or is unknown — yields all zeros.
   */
  sessionId?: string;
  lastActivityAt?: number;
  lastTurnEndAt?: number;
  lastCompactionAt?: number;
  lastHeldMarkAt?: number;
  /** A silent hold still needs an explanation at sleep; an announced hold already has one. */
  isHeldMarkAnnounced?: boolean;
  /** The idle attempt is stamped before it starts; only a known failure needs a correction. */
  isLastCompactionFailed?: boolean;
  uncompactedSleepMessageId?: number;
  lastPersonActivityAt?: number;
  /**
   * The context size, in tokens, of the conversation's FIRST model call after its last compaction (input + cache read + cache write
   * of that call: the compacted summary, every instruction and skill loaded again and the prompt — not the compaction's own `post=`
   * figure, and not the end of a turn that may have read half a repository) — what the idle compaction measures growth from
   * ({@link getContextGrowthTokens}). Read from the conversation's history at the first turn's end after a compaction (or at the
   * first turn the bot reads, from the history: a conversation that already had turns is not measured from now); for a conversation
   * never compacted, its first call. Dropped by every compaction; replaced when the CLI's or the server's own compaction replaced the epoch
   * (`AgentAdapter.getOwnCompactionCount`, a per-conversation count within one bot lifetime, differs from the last reading's); replaced
   * by the first call read AGAIN at the first reading of a bot lifetime and at every read of a sleeping conversation (a compaction around
   * a restart is not in the count; the re-read keeps the baseline when it gives none); dropped when a later context is smaller than it
   * (a compaction nothing counted) to be read again from the new epoch.
   */
  baselineContextTokens?: number;
  /** The context size after the newest turn read, in tokens (the last call's input, cache and output): what the growth is measured up to. */
  lastContextTokens?: number;
}

/**
 * Coarse step (ms) the activity/turn stamps must move past the last PERSISTED
 * value before a save is scheduled. Load-bearing for cost, not correctness:
 * those two stamps are written on EVERY agent output chunk, and `state.json` is
 * rewritten WHOLE (atomically, with fsync) per save — so a `scheduleSave()` per
 * chunk would turn a streaming turn into a debounced disk-rewrite loop. A
 * 60-second granularity is irrelevant against the 55-minute idle threshold.
 */
export const compactIdleTrackingPersistStepMs = 60_000;

export interface StateV1 {
  version: number;
  bindings: Record<string, BindingData>;
  agents: Record<string, AgentData>;
  messages: Record<string, number[]>;
  /**
   * Numeric chat id of the forum supergroup discovered via auto-pairing,
   * persisted so the operator doesn't have to look up the `-100…` id by
   * hand. Only consulted when `ALLOWED_GROUP_ID` env is unset; a numeric
   * env value always wins and disables pairing.
   */
  pairedGroupId?: number;
  /**
   * Epoch milliseconds of the last successful heartbeat write — the bot
   * stamps this every ~10s while running. On boot we compare `now -
   * lastHeartbeatAt` against {@link HOT_RELOAD_THRESHOLD_MS}: small gaps
   * are a hot reload (quiet reattach, keep buffered updates), large gaps
   * (or `undefined` for fresh installs / older state files) are a cold
   * start (allow the per-thread reattach ERROR notice — workDir vanished —
   * optionally drop the stale update backlog).
   *
   * Optional so old `state.json` files (created before heartbeats existed)
   * remain valid — `loadStateFile`'s shape check doesn't require it, and
   * a missing value is interpreted as "treat as cold start", which is the
   * conservative default we want.
   */
  lastHeartbeatAt?: number;
  /**
   * Output-trace toggle (`/trace`). `tracedThreads` holds the {@link SessionKey}
   * strings explicitly opted into tracing; `traceAllThreads` traces every
   * thread (cross-thread forensics). Persisted so the toggle survives a hot
   * rebuild mid-debug — the writer state in `outputTrace.ts` is re-seeded from
   * these at boot. `traceAllThreads` defaults to ON when absent (always-on
   * observability); it is stored EXPLICITLY (incl. `false`) so a `/trace off
   * all` is durable and not re-enabled by the default on the next boot.
   * Lifecycle-independent: only `/trace` mutates them, never session teardown.
   */
  tracedThreads?: string[];
  traceAllThreads?: boolean;
  /**
   * Explicit `/language` overrides, keyed by Telegram chat id (DM chat or whole
   * forum supergroup). These beat Telegram's `from.language_code` until changed
   * or reset to auto. Optional so older state files stay valid.
   */
  chatLocaleOverrides?: Record<string, Locale>;
  /**
   * Last supported Telegram client language seen in each chat, keyed by chat id.
   * Used for bot-originated async events (agent output, scheduled runs) where no
   * live Telegram update carries `from.language_code`. Optional for old state.
   */
  chatTelegramLocales?: Record<string, Locale>;
  /**
   * Threads with the `/timestamps` prompt-injection toggle ON (default OFF —
   * absent list means no thread injects). When ON, every forwarded prompt gets
   * the send-time prepended as a local-offset ISO top line (agent-facing only,
   * never posted to the topic). Same persistence shape as `tracedThreads`
   * (deduped/sorted {@link SessionKey} strings, dropped when empty) and equally
   * lifecycle-independent: only `/timestamps` mutates it, never session
   * teardown. Optional so older state files stay valid.
   *
   * Written by releases before topics followed General: the first boot that keeps
   * {@link StateV1.topicChoices} reads it once, and nothing writes it since.
   */
  timestampThreads?: string[];
  /**
   * The operator's timezone, GLOBAL for the whole bot instance (not per-chat —
   * the mechanism is `process.env.TZ`, which is process-global by nature). Holds
   * either an IANA name (`Europe/Moscow`) or a fixed offset (`+04:00`), as
   * written by `/timezone`. Absent means "use the host zone", so an install that
   * never ran `/timezone` behaves exactly as it did before the setting existed —
   * which is why the field is optional rather than defaulted on disk.
   * Lifecycle-independent: only `/timezone` mutates it, never session teardown.
   */
  timezone?: string;
  /**
   * Providers the operator hid from the `/model` picker, GLOBAL for the whole
   * bot instance (not per-topic). The only lever that works for a provider
   * OpenCode enables from an environment variable (`openrouter` ←
   * `OPENROUTER_API_KEY`), which `DELETE /auth/:id` cannot remove. Hiding
   * filters the PICKER only — an explicit `/model <provider/model>` still
   * resolves a hidden provider, so a saved model pref never breaks. Same
   * persistence shape as `tracedThreads` (deduped/sorted, dropped when empty)
   * and equally lifecycle-independent: only `/model` mutates it, never session
   * teardown. Optional so older state files stay valid.
   */
  hiddenModelProviders?: string[];
  /**
   * `provider/model` ids picked through `/model` on OpenCode topics, most
   * recent first, deduplicated and capped (`utils/modelRecentPlan.ts`). GLOBAL
   * for the whole bot instance: the "Recently used" shortcut of the `/model`
   * picker exists to hop between favourite models of DIFFERENT providers, and
   * a favourite is a favourite in every topic. Entries whose provider or model
   * left the server's catalog are kept on disk (the provider may come back)
   * and filtered at render time. Dropped when empty so a default install
   * leaves no trace; only `/model` mutates it, never session teardown.
   * Optional so older state files stay valid.
   */
  recentModels?: string[];
  /**
   * The shared todo lists' project overrides (`/todo` → Project): conversation key → "own project" or "join the
   * project of conversation X" (`todos/projects.ts`). Absent = automatic for every topic; dropped when empty.
   */
  todoProjectOverrides?: Record<string, TodoProjectOverride>;
  /**
   * Compact-on-idle toggle (`/compact_on_idle`). `compactOnIdleEnabled` is the
   * INSTANCE-WIDE default, driven from the General topic; absent ⇒ ON (the
   * feature ships enabled, mirroring `traceAllThreads`), stored EXPLICITLY (incl.
   * `false`) so a General «Disable» is durable and not re-enabled by the default
   * on the next boot. `compactOnIdleOverrides` holds per-thread explicit
   * overrides keyed by {@link SessionKey} string — a present entry (true OR false)
   * wins over the global default; absent ⇒ follow the default. Both optional so
   * older state files stay valid; lifecycle-independent (only `/compact_on_idle`
   * mutates them, never session teardown).
   */
  compactOnIdleEnabled?: boolean;
  compactOnIdleOverrides?: Record<string, boolean>;
  /**
   * Full-compaction-summary toggle (`/compact_summary`). Same shape and discipline
   * as the `compactOnIdle*` pair above: `compactSummaryEnabled` is the
   * INSTANCE-WIDE default driven from General (absent ⇒ OFF — the operator wants a
   * compaction to end in one short line; stored EXPLICITLY incl. `false` so a General
   * choice is durable), and `compactSummaryOverrides` holds per-thread explicit
   * overrides keyed by {@link SessionKey} string, a present entry winning over the
   * default. Both optional so older state files stay valid; lifecycle-independent
   * (only `/compact_summary` mutates them, never session teardown).
   */
  compactSummaryEnabled?: boolean;
  compactSummaryOverrides?: Record<string, boolean>;
  /**
   * Agent self-review toggle (`/compact_self_review`): whether a compaction asks the agent for the section and the bot
   * posts it. Same pair as the `compactSummary*` one, except that an absent `compactSelfReviewEnabled` reads ON — the section
   * shipped enabled, so nothing changes until somebody turns it off. Stored EXPLICITLY incl. `false`, so a General choice
   * is durable; `compactSelfReviewOverrides` holds the topics' own choices keyed by {@link SessionKey} string.
   */
  compactSelfReviewEnabled?: boolean;
  compactSelfReviewOverrides?: Record<string, boolean>;
  /**
   * The self-review items each topic was already shown, keyed by {@link SessionKey} string, the ones not seen for longest first:
   * fingerprints, never the text (`utils/selfReviewPost.ts`, which also caps the list). Absent ⇒ nothing posted yet.
   */
  postedSelfReviewItems?: Record<string, string[]>;
  /**
   * «Bot skills» switch (`/bot_skills`, `utils/botSkills.ts`): whether the skills and the manager hint the bot ships reach an
   * agent. Same pair as the `compactOnIdle*` one, except that `botSkillsEnabled` — the General value — has NO default here:
   * absent means General never chose, and then `settings.json`'s `botSkills` and finally ON apply (an instance without
   * General sets it in the file). `botSkillsOverrides` holds the topics' own choices keyed by {@link SessionKey} string.
   */
  botSkillsEnabled?: boolean;
  botSkillsOverrides?: Record<string, boolean>;
  /**
   * The cap on tracker task agents running at once (`/task_agents`, `trackers/taskAgentLimit.ts`): the General value, `0` = no
   * limit. Absent means General never chose — then `settings.json`'s `taskAgents.maxConcurrent` and finally the built-in default
   * apply (an instance without General sets it in the file). One cap for the whole bot, so there are no per-topic overrides.
   */
  taskAgentsMaxConcurrent?: number;
  /**
   * The tracker conversations waiting for a task-agent slot, oldest first (`trackers/taskAgentSlots.ts`): ONE list for every
   * tracker connector, so a restart keeps the order. Optional — absent when nobody waits.
   */
  taskAgentWaitList?: TaskAgentWaitEntry[];
  /**
   * Per tracker conversation (serialized {@link SessionKey}), the priority its tracker last gave it (`trackers/priority.ts`): what
   * orders the task-agent wait list before the first poll after a restart, and what the conversation keeps while a poll does not
   * return its issue. Written only when it changes; absent = no priority (rank 0). Pruned at boot of the conversations with no wait
   * place, no open request and no session record. Optional — absent when no conversation has one.
   */
  trackerPriorities?: Record<string, StoredTrackerPriority>;
  /**
   * Retired: the compact-on-idle user-latch (D2) that let an idle compaction run at most once per user-active period. The growth
   * threshold ({@link compactGrowthTokens}) took its job, so the field is no longer read or written; it stays in the type only so
   * a load can drop the dead key from an older state file.
   */
  compactIdleLatchedThreads?: string[];
  /**
   * The growth, in context tokens, that makes an idle compaction worth running (`/compact_on_idle`): the conversation must have
   * grown by at least this much since its first model call after the last compaction. `compactGrowthTokens` is the INSTANCE-WIDE
   * default, driven from the General topic; absent ⇒ {@link defaultCompactGrowthTokens}. `compactGrowthOverrides` holds the topics'
   * own values keyed by {@link SessionKey} string; a present entry wins over the default. Both optional so older state files stay
   * valid; lifecycle-independent (only `/compact_on_idle` mutates them).
   */
  compactGrowthTokens?: number;
  compactGrowthOverrides?: Record<string, number>;
  compactIdleMinutesOverrides?: Record<string, number>;
  compactContextCapOverrides?: Record<string, number>;

  /**
   * Per-thread compact-on-idle bookkeeping keyed by {@link SessionKey} string —
   * the idle COUNTDOWN's restart guard (see {@link CompactIdleTrackingEntry} for
   * the three instants and why losing them disabled the feature after every
   * restart). Entries are dropped on session teardown (a fresh session must get
   * the full window) and the whole map is dropped once empty, so an idle bot
   * leaves a clean `state.json`. Optional so older state files stay valid.
   */
  compactIdleTracking?: Record<string, CompactIdleTrackingEntry>;
  /**
   * When this state file first got the person clock ({@link CompactIdleTrackingEntry.lastPersonActivityAt}): the one-time
   * migration at that boot gave every existing entry its `lastActivityAt` as the clock, so a conversation nobody writes to is due
   * one window after the release — never at once, never never. Absent ⇒ the migration has not run yet.
   */
  personActivityTrackingSince?: number;
  /**
   * Limit auto-continue toggle («wait for the reset», `/limits_autoswitch`; the old `/auto_continue_limits` is its alias). `autoContinueOnLimitEnabled` is
   * the INSTANCE-WIDE default, driven from the General topic; absent ⇒ ON (the
   * behaviour was unconditional before the toggle existed), stored EXPLICITLY
   * (incl. `false`) so a General «Disable» is durable and not re-enabled by the
   * default on the next boot. `autoContinueOnLimitOverrides` holds per-thread
   * explicit overrides keyed by {@link SessionKey} string — a present entry (true
   * OR false) wins over the global default. Both optional so older state files
   * stay valid; lifecycle-independent (only `/limits_autoswitch` and its alias mutate them, never
   * session teardown). Same shape discipline as the `compactOnIdle*` pair.
   */
  autoContinueOnLimitEnabled?: boolean;
  autoContinueOnLimitOverrides?: Record<string, boolean>;
  /**
   * Claude account profiles (`/account`, `utils/claudeProfiles.ts`). `claudeProfiles` is the registry of the
   * profiles the operator ADDED, keyed by name, plus ONE hidden record for `default` (`~/.claude` itself) that
   * carries only its probe result, usage snapshot and limit mark — the registry getters never list it, the
   * usage readers (`getClaudeProfileInfo`) do. A record holds what the picker shows (the last `claude auth
   * status` read), the usage snapshot and the limit mark. `claudeProfileDefault` is the INSTANCE-WIDE pick driven from General
   * (absent ⇒ `default`); `claudeProfileOverrides` the per-thread picks keyed by {@link SessionKey} string, a
   * present entry winning over the default. Same discipline as the `autoContinueOnLimit*` pair: optional so
   * older state files stay valid, lifecycle-independent (only `/account` mutates them).
   */
  claudeProfiles?: Record<string, ClaudeProfileRecord>;
  claudeProfileDefault?: string;
  claudeProfileOverrides?: Record<string, string>;
  /**
   * Who made each per-thread pick of {@link claudeProfileOverrides}, keyed alike (`accountLoad/wakeAdmission.ts`): only the operator's
   * pick pins a conversation to its account; the bot's own moves (a limit move, a sign-in move, the wake queue's) do not. Absent for a
   * pick made before the sources were kept: read as the operator's in a Telegram topic, the bot's in a tracker conversation.
   */
  claudeProfileOverrideSources?: Record<string, ClaudeProfileOverrideSource>;
  /**
   * What a topic takes from General until a person chooses its own value there (`topicChoices.ts`): General's values here (its Claude
   * account is {@link claudeProfileDefault}), what a person chose in each topic in {@link topicChoices}. A topic with nothing chosen
   * has no entry there, but the map itself is never dropped, empty or not: its presence says the one-time reading of an older state
   * (`buildTopicChoicesFromOldState`) is done. General's own entry holds only what that reading left there, until its next pick.
   */
  topicDefaults?: TopicDefaults;
  topicChoices?: Record<string, TopicChoices>;
  /** The topics General's last OpenCode change has still to reach. */
  openCodeOwed?: string[];
  /** The topics that could not go to General's OpenCode account: they try again after its next sign-in through the bot. */
  openCodeRefused?: string[];
  /** The OpenCode accounts picked while the agent worked, which wait for the end of that work (`utils/openCodePendingMoves.ts`). */
  openCodeWaitingMoves?: Record<string, OpenCodeAccountTarget>;
  /** The Claude model a limit move brought to a topic: dropped by a new conversation, by a choice there, and by General's pick. */
  claudeModelRuns?: Record<string, string>;
  /** The Claude models a person had picked for a topic before the present one, newest first, by topic. */
  claudeModelsBefore?: Record<string, string[]>;
  /** Where General's Claude model was picked, and what stood before it ({@link ClaudeModelForAllOrigin}); absent while Claude decides. */
  claudeModelForAllOrigin?: ClaudeModelForAllOrigin;
  /** What the starts and answers of Claude Code told of its models, by account (`utils/claudeModelVersions.ts`). */
  claudeModels?: ClaudeModelStore;
  /**
   * The topic isolation of the last valid `settings.json` (`utils/topicIsolation.ts`): it stays in force when a restart finds the file
   * broken. Absent until an isolation was set once.
   */
  topicIsolationInForce?: TopicIsolation;
  /**
   * What the operator was told about the Claude accounts that cannot work (`utils/claudeAccountAlert.ts`): every account's last
   * state, the accounts told unusable and the alert pinned in General — kept so a restart never tells it again.
   */
  claudeAccountAlerts?: ClaudeAccountAlertState;
  /**
   * The conversations (keyed by {@link SessionKey} string) a refused turn left with no Claude account to move to: their requests are
   * not woken meanwhile, and they go on by themselves once an account can work again (`bot.ts` `resumeConversationsWaitingForAccount`),
   * through the wake queue in the order their waits began — so each keeps when its wait began, and its record stays until the queue
   * admits it. A bare key (written before the moment was kept) reads as a wait begun at the boot.
   */
  claudeAccountWaits?: Array<ClaudeAccountWaitRecord | string>;
  /**
   * The conversations (keyed by {@link SessionKey} string) a lost OpenCode 2 sign-in stopped: kept so that the sign-in makes them go
   * on, after a restart too. Ended in one place (`openCodeSignInWaits.ts`).
   */
  openCodeSignInWaits?: OpenCodeSignInWaitRecord[];
  /**
   * Auto-switch of the Claude account on a usage limit (`/account`, `utils/claudeLimitSwitch.ts`): whether a
   * topic whose profile hits a limit is moved to the next entry of the fallback list with room by itself (another signed-in
   * profile, or an OpenCode entry). The same instance-default + per-thread-override pair as `autoContinueOnLimit*`; absent ⇒ ON
   * (also with a single account), only an explicit `false` turns it off.
   */
  claudeAutoSwitchOnLimitEnabled?: boolean;
  claudeAutoSwitchOnLimitOverrides?: Record<string, boolean>;
  /**
   * The fallback chain (`/fallback`, `utils/fallbackChain.ts`): the instance-wide priority list of backend +
   * account / provider + model a topic continues on when its own hits a usage limit. Validated on read
   * (`normaliseFallbackChain`), so a hand edit never breaks the boot. `openCodeModelLimits` are the limit marks
   * of OpenCode models (ISO instants) by `buildOpenCodeLimitKey` — `provider/model` on the store login, `<login>:provider/model`
   * on a named one —, the twin of `ClaudeProfileRecord.limitedUntil`.
   * `parkedSessions` keep, per thread, the session id of the backend family the thread LEFT (a cross-backend
   * fallback switch, a `/claude` ↔ `/opencode` change), so a later switch back resumes that conversation; a
   * release (`/new`, `/quit`) drops the parked id with the live ones.
   */
  fallbackChain?: FallbackChainEntry[];
  /**
   * The message the local speech engine's install edits with its progress (`stt/sttAutoInstall.ts`): runtime
   * state, set while an install job reports and dropped when it ends, so a reloaded bot re-attaches to the SAME
   * message. `threadKey` is the topic's serialised session key.
   */
  sttInstallProgress?: SttInstallProgressMessage;
  openCodeModelLimits?: Record<string, string>;
  /**
   * How each OpenCode provider is signed in and, for a ChatGPT subscription, its usage windows
   * (`utils/openCodeUsage.ts`), keyed by provider id — the twin of `ClaudeProfileRecord.usage` for `/limits` and
   * `/accounts`. A provider absent here shows nothing beyond its name.
   */
  openCodeProviderUsage?: Record<string, OpenCodeProviderUsageRecord>;
  /**
   * The usage of each NAMED OpenCode login (`DATA_DIR/opencode-profiles/<id>/`, `utils/openCodeProfiles.ts`) by its id — the
   * twin of `openCodeProviderUsage`, with the sign-in the figures were read for.
   */
  openCodeAccountUsage?: Record<string, OpenCodeAccountUsageRecord>;
  /** The operator's names for the accounts in OpenCode's own sign-in store, by provider id; absent = named by the provider id. */
  openCodeDefaultLabels?: Record<string, string>;
  parkedSessions?: Record<string, ParkedSession>;
  /** The update engine's bookkeeping (`selfUpdate/updateEngine.ts`): check times, first-seen times, failed and announced targets. */
  selfUpdate?: SelfUpdateRecord;
  /** The version (commit) of the previous boot; a difference at boot is a version change to announce. */
  lastRunVersion?: LastRunVersion;
  /** How the instance's last voice note ended, for `/doctor` (`utils/voiceOutcome.ts`); the error is stored cleaned. */
  lastVoiceOutcome?: VoiceOutcomeRecord;
  /**
   * Per thread, the last `total_cost_usd` its Claude conversation reported (`utils/claudeApiSpend.ts`): the baseline a
   * turn's spend is the delta against. Kept for every account — a conversation that moves from a subscription to an
   * API account must count only the API turns — and persisted, so a restart never counts a conversation twice.
   */
  claudeCostBaselines?: Record<string, ClaudeCostBaseline>;
  /**
   * Persisted scheduled jobs, keyed by {@link ScheduleRecord.id}. Optional so
   * older state files (created before the scheduler feature) stay valid —
   * `loadStateFile`'s shape check doesn't require it and a missing value is an
   * empty schedule set. The crash-critical `nextRunAt` inside each record is
   * why the engine calls {@link StateStore.flush} after every fire rather than
   * relying on the debounced save.
   */
  schedules?: Record<string, ScheduleRecord>;
  /**
   * Secret keying the HMAC tokens the bot mints for its own scheduler MCP
   * server (see `scheduler/mcpSurface.ts`). Generated once on first use
   * (`getSchedulerMcpSecret`) and persisted so the tokens injected into agent
   * sessions stay valid across restarts. Optional so older state files stay
   * valid — a missing value is created lazily on the first read.
   */
  schedulerMcpSecret?: string;
  /**
   * The loopback port the bot's scheduler MCP server bound on a prior boot (see
   * `scheduler/mcpSurface.ts`). The listen port is EPHEMERAL by default (`0` →
   * an OS-assigned port), which changes on every restart; persisting the bound
   * port lets a later boot reuse it so the `charness` registrations injected
   * into agent sessions (which embed `http://127.0.0.1:<port>/mcp`) stay valid
   * across restarts instead of pointing at a dead port. Not written when the
   * operator fixes the port via `SCHEDULER_MCP_PORT`. Optional so older state
   * files stay valid — a missing value means "no port to reuse, pick fresh".
   */
  schedulerMcpPort?: number;
  /**
   * Questions an agent of an OLDER version of the bot stood on, keyed by {@link SessionKey} string. This version never writes them:
   * the first start turns each into an open question (`openQuestions.ts` `convertSavedQuestions`) and clears it.
   */
  pendingQuestions?: Record<string, PendingQuestionState>;
  /** The questions an older version asked again after an idle compaction: turned into open questions like {@link pendingQuestions}. */
  reAskedQuestions?: Record<string, ReAskedQuestionRecord>;
  /**
   * The open questions of each conversation, oldest first (at most `maxOpenQuestions`): the agent was told to go on without the answer,
   * and each keeps its message, buttons and pin, so an answer given later still reaches the agent. Kept over a restart. The fields keep
   * the names they had when only a question nobody answered in time was put here: a rename would drop what is saved.
   */
  setAsideQuestions?: Record<string, OpenQuestionRecord[]>;
  /**
   * How many open questions a conversation ever had: the counter their record ids come from. Only goes up and is
   * never reset — not by closing a record, an eviction or the end of a conversation — so an id is never reused and an old
   * keyboard that stayed live can never answer a newer question (`createOpenQuestionId`).
   */
  setAsideQuestionSequences?: Record<string, number>;
  /** The questions of each conversation nobody answered in time, oldest first (at most `maxWithdrawnQuestions`): a late answer still finds its question. */
  withdrawnQuestions?: Record<string, WithdrawnQuestionRecord[]>;
  /** The questions of each conversation whose agent did not confirm yet that it goes on, oldest first (at most `maxUntoldQuestions`). */
  untoldQuestions?: Record<string, UntoldQuestionRecord[]>;
  /** The messages of each conversation's ended questions that may still look open, oldest first (at most `maxUnclosedQuestionMessages`). */
  unclosedQuestionMessages?: Record<string, UnclosedQuestionMessage[]>;
  /** When a person last wrote or tapped in a conversation that has open or withdrawn questions, epoch ms: the note about a withdrawal says whether anybody did. */
  questionPersonWroteAt?: Record<string, number>;
  /** When the bot learned that a person had written or tapped beside a conversation's questions and it had to drop that, epoch ms. */
  questionPersonWordsMissedAt?: Record<string, number>;
  /** Until when people may have written without the bot taking it in: a start after a long stop drops what waited, epoch ms. */
  questionWordsMissedTill?: number;
  /** The first start of a version that withdraws questions, epoch ms: no question's time counts from before it. */
  questionWithdrawSince?: number;
  /** The open requests of tool servers (OpenCode 2) per conversation, oldest first: their messages go on after a restart. */
  toolRequests?: Record<string, ToolRequestRecord[]>;
  /** The web search question the server waits a choice for, one for the server. */
  webSearchConsent?: WebSearchConsentRecord;
  /** The counter behind the ids of tool requests and web search questions: never reset, so an old keyboard acts on nothing newer. */
  requestSequence?: number;
  /**
   * Retired: the topics' choice of how long an agent waited on its question. It stays in the type only so a load can drop the dead
   * key from an older state file.
   */
  questionWaitOverrides?: Record<string, string>;
  /**
   * After how many hours an unanswered question is withdrawn in a topic that chose its own value (`/question_wait`; `0` = never), keyed by
   * {@link SessionKey} string. A topic with no entry follows General (`settings.json` `questionWithdrawHours`, else the built-in default).
   */
  questionWithdrawOverrides?: Record<string, number>;
  /**
   * What the bot remembers of the accounts notes (`limitNotes/`) the agent of a conversation got, keyed by {@link SessionKey}
   * string: when the last note reached it, the fingerprint of the limits picture that note showed, when it last called
   * `claude_profiles` or armed a worker watch (it orchestrates workers) and when it last called `claude_profiles` (it looked).
   * Epoch ms. Survives a restart, so a restart never bursts reminders; a fresh context clears only the fingerprint. Optional so
   * older state files stay valid — absent for a conversation that never orchestrated.
   */
  limitNotes?: Record<string, LimitNoteRecord>;
  /**
   * The limit-reminder interval (`/limits_reminders`, `limitNotes/reminderChoices.ts`) a topic chose for itself, keyed by
   * {@link SessionKey} string: minutes, `0` = Off. A topic with no entry follows the instance value (`settings.json`
   * `limitReminders`, else the built-in default). Optional so older state files stay valid.
   */
  limitRemindersOverrides?: Record<string, LimitReminderChoice>;
  /**
   * The status marks (`/topic_status`, `utils/topicIndicatorPlan.ts`) a topic chose for itself, keyed by {@link SessionKey} string: its
   * whole set of switches (a tap copies the instance's set into the topic first). A topic with no entry follows the instance value
   * (`settings.json` `topicStatus` over the defaults). Optional so older state files stay valid.
   */
  topicStatusOverrides?: Record<string, TopicStatusPrefs>;
  /**
   * Armed auto-retries after a provider-side API error, keyed by
   * {@link SessionKey} string. Persisted so a pending retry survives a bot
   * restart / hot reload: the in-memory `apiRetries` map (see `bot.ts`) is
   * otherwise lost, so an agent that died on a rate-limit / usage-limit error
   * would never get its scheduled nudge — especially a multi-hour usage-limit
   * wait. The persisted `fireAt` lets boot re-arm the timer (or fire one
   * immediate catch-up when the time already passed). A record means ARMED: it is
   * cleared once the retry's kick has run its course (its nudge forwarded, or dropped
   * for good), else every restart would fire the kick again — but kept while the nudge
   * only waits in the in-memory startup buffer, which a restart loses. Optional so
   * older state files stay valid — a missing value is an empty set. Restored at boot
   * only after sessions are reattached, so the kick lands in a live session.
   */
  apiRetries?: Record<string, ApiRetryState>;
  /**
   * When the probe retry of an UNCONFIRMED usage limit last FIRED, per {@link SessionKey} string (epoch ms). Its record
   * leaves `apiRetries` as it fires (a record means ARMED), but the same error on the probe's resume confirms the
   * limit — and a restart in between used to forget the probe and probe again. Boot puts a recent one back into the
   * bot's retry map; arming another retry or cancelling drops it. Optional — absent when empty.
   */
  limitProbesFired?: Record<string, number>;
  /**
   * The agent's own pending work a json-stream process took with it when it ended anyway, per {@link SessionKey}
   * string, until the agent is told (`utils/lostWork.ts`): the bot's automatic resume, or the next prompt, carries the
   * note and drops the record. Optional — absent when empty.
   */
  lostWork?: Record<string, LostWorkRecord>;
  /**
   * When the bot last resumed a conversation with a lost-work note, per {@link SessionKey} string (epoch ms): the loop
   * guard (`lostWorkResumeCooldownMs`) holds across restarts. Optional — absent when empty.
   */
  lostWorkResumedAt?: Record<string, number>;
  /**
   * The lost-work resumes in flight, per {@link SessionKey} string: when the resume began (epoch ms). Set while the bot's resume of a
   * conversation with its lost-work note runs (it may wait long in the wake queue) and dropped when it ends, whatever the outcome — so a boot
   * redoes exactly a resume a restart cut short (`utils/lostWorkResume.ts`). Optional — absent when empty.
   */
  lostWorkResumesInFlight?: Record<string, number>;
  /**
   * The silent «Waiting for a free account» line the wake queue posted in a topic (`accountLoad/`), per {@link SessionKey} string: its
   * message id, so the line is edited in place and removed once the wait ends — after a restart too. Optional — absent when empty.
   */
  wakeWaitNotices?: Record<string, number>;
  /**
   * What `/sleep` did, per {@link SessionKey} string, until the agent is told with the prompt that wakes it (`utils/sleepPlan.ts`):
   * when, the jobs removed, the workers stopped and those left running. Optional — absent when empty.
   */
  sleepNotes?: Record<string, SleepNoteRecord>;
  /**
   * That the topics went over to OpenCode 2, and what each one's agent is still to be told of the conversation it cannot see, per
   * {@link SessionKey} string (`utils/openCodeCarryOver.ts`). Optional — absent when the bot never switched, the map absent when empty.
   */
  openCodeSwitch?: OpenCodeSwitchRecord;
  openCodeHandovers?: Record<string, OpenCodeHandoverRecord>;
  /**
   * The messages that told of an armed usage-limit wait and promise its resume (the plain notice, a request's answer), per
   * {@link SessionKey} string, with the text `/sleep` rewrites them into when it cancels the wait. Dropped with the saved retry. Optional.
   */
  limitWaitNotices?: Record<string, LimitWaitNoticeRecord>;
  /**
   * Prompts held during an armed usage-limit wait (Jira plan R23), keyed by
   * {@link SessionKey} string, oldest first. Kept apart from `apiRetries`: the
   * wait can end without its resume (the operator writes, skips or disables it,
   * the session ends), and the prompts must outlive it until they reach a
   * session (`utils/limitHeldPromptQueue.ts`). Optional — absent when empty.
   */
  limitHeldPrompts?: Record<string, LimitHeldPrompt[]>;
  /**
   * The messages a stop of the bot lost, until their senders are told to send them again (`utils/lostInputs.ts`): ids, no words. Optional —
   * absent when nobody is left to tell.
   */
  lostInputs?: LostInputRecord[];
  /**
   * Open requests of the request ledger (`requests/requestLedger.ts`), keyed by
   * the serialized request GROUP (conversation + requester, `requests/requestGroup.ts`)
   * — at most ONE per group (a new request of the group supersedes the open one;
   * another requester's request in the same conversation stays open beside it).
   * Persisted so an unanswered request, its counters
   * and its next wake-up survive a bot restart. Closed requests move to the
   * append-only `DATA_DIR/requests.jsonl`. Optional so older state files stay
   * valid — a missing value is an empty set.
   */
  openRequests?: Record<string, OpenRequestState>;
  /**
   * Per conversation (serialized {@link SessionKey}), the message id of the
   * LATEST pinned `answer_request` answer (request/answer plan S8): a new answer
   * unpins it and takes its place, so a topic never keeps two answers pinned —
   * across restarts too. Optional, dropped when empty.
   */
  answerPins?: Record<string, number>;
  /**
   * Per conversation (serialized {@link SessionKey}), the albums (Telegram media groups) the bot sent there or a person sent to it,
   * newest last and capped (`utils/mediaGroupRecords.ts`): a reply to one album item names its place in the album and carries the
   * album's caption, which Telegram's reply alone does not tell. Optional, dropped when empty and with the thread's binding.
   */
  mediaGroups?: Record<string, MediaGroupRecord[]>;
  /**
   * Per conversation (serialized {@link SessionKey}), the ids of the messages the bot posted for the agent there, oldest first and
   * capped (`utils/agentMessageIds.ts`): the only messages the send tools' `reply_to` may name. Optional, dropped when empty and with
   * the thread's binding.
   */
  agentMessageIds?: Record<string, number[]>;
  /**
   * Alerts of CLOSED requests that are not released yet (Telegram: still
   * pinned), keyed by request id. A request that closes while it holds an alert
   * lands here in the same save as its close, and leaves only once the release
   * succeeded — so a crash between the close and the unpin re-releases at the
   * next boot instead of leaving the pin forever. Optional — absent when empty.
   */
  unreleasedRequestAlerts?: Record<string, UnreleasedRequestAlert>;
  /**
   * Boot-recovery markers: per {@link SessionKey} string, the `stdout.jsonl`
   * identity the recovery last armed a limit wait from (see
   * {@link LimitEpisodeMarker}). It is what stops a hot reload from resurrecting a
   * wait that was already settled — «⏭ Skip once», a user takeover, or a give-up
   * all clear `apiRetries`, leaving the same trailing error in the log. Optional so
   * older state files stay valid; dropped when the thread's session ids are
   * released or its binding goes away.
   */
  limitEpisodesRecovered?: Record<string, LimitEpisodeMarker>;
  /**
   * Per-thread OpenCode output-verbosity rendering preferences (thinking /
   * tool-results / sub-agent display), keyed by {@link SessionKey} string. Each
   * record only stores NON-default overrides — an absent field (or absent
   * record) means "use the locked default" (see {@link StateStore.getDisplayPrefs}),
   * which keeps `state.json` clean (same delete-when-default idiom as `/trace`).
   * Optional so older state files stay valid — a missing value is "all threads
   * on defaults". Lifecycle-independent: only `/thinking` / `/tool-results` /
   * `/subagent` mutate it, never session teardown. These are bot-side rendering
   * concerns, NOT agent behavior — they never change what is sent to OpenCode.
   *
   * Written by releases before topics followed General: the first boot that keeps
   * {@link StateV1.topicChoices} reads it once, and nothing writes it since.
   */
  displayPrefs?: Record<string, ThreadDisplayPrefs>;
  /**
   * Per-thread TRANSIENT status-frame message ids currently on screen (the
   * "✽ working…" liveness frame, the live thinking indicator, the dedicated
   * sub-agent status), keyed by {@link SessionKey} string. Persisted ONLY so an
   * UNGRACEFUL exit (crash / SIGKILL — the graceful shutdown sweep in `bot.ts`
   * never ran) can delete whatever frame was on screen on the NEXT boot, after
   * reattach (the reattached session is idle, so a leftover frame is stale by
   * definition). Cosmetic, so it rides the debounced save — losing the last
   * <=500ms window before a crash just falls back to the pre-fix orphan for that
   * one frame (S1 covers every graceful path exactly). Optional so older state
   * files stay valid — a missing value is an empty set; an empty list drops the
   * key so an idle bot leaves a clean `state.json`.
   */
  transientFrames?: Record<string, number[]>;
  /**
   * The per-topic talker lists (`/access`, `topicTalkers.ts`): who besides the group's admins may talk to the agent in a
   * topic, keyed by the topic's {@link SessionKey} string; General's list is group-wide. Each list carries a `revision`
   * that never restarts (an emptied list, a re-pair's included, stays as a tombstone). Every change is flushed at once — a revoke a crash could
   * undo is a security hole. Optional so older state files stay valid; absent until somebody is added.
   */
  topicTalkers?: TopicTalkersMap;
}

/** Empty state used both for fresh installs and after a corruption-archive event. */
function emptyState(): StateV1 {
  return {
    version: STATE_SCHEMA_VERSION,
    bindings: {},
    agents: {},
    messages: {},
    topicChoices: {},
  };
}

/** The saved OpenCode model of each conversation (`utils/openCodePrefs.ts`), for the one-time reading of an older state; none when unreadable. */
function readOpenCodeModelPrefs(filePath: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[state] the saved OpenCode models cannot be read:', e instanceof Error ? e.message : e);
    return {};
  }
}

/**
 * What a conversation's Claude account and model are made of: the account it runs on and who put it there, what a person chose, and the
 * models behind a choice. A field left out has no record.
 */
export interface ClaudePlaceRecord {
  account?: string;
  accountSource?: ClaudeProfileOverrideSource;
  chosenAccount?: string;
  chosenModel?: string;
  modelRun?: string;
  modelsBefore?: string[];
}

/** The one record beside General's Claude model, which every chat's General shares. */
export interface ClaudeModelForAllOrigin {
  /** The conversation key of the General it was picked in: the one that hears when an account is refused it. */
  pickedIn: string;
  /** The models General had before, newest first: what the topics on such an account run instead. */
  before: string[];
  /** The accounts General heard of already. */
  toldAccounts: string[];
}

/** How many earlier Claude models are kept behind a pick. */
const claudeModelsBeforeLimit = 5;

/** The models to go back to behind the new pick `model`, newest first. */
function getClaudeModelsBefore(model: string, replaced: string | undefined, before: readonly string[] = []): string[] {
  return [...(replaced === undefined ? [] : [replaced]), ...before].filter((earlier) => earlier !== model).slice(0, claudeModelsBeforeLimit);
}

/** Per-thread message-id cap — older ids beyond this are dropped to keep state small. */
const MESSAGE_ID_RING_CAP = 500;

/** Byte length of the lazily-minted scheduler MCP HMAC secret (32 bytes → 64 hex chars). */
const schedulerMcpSecretByteLength = 32;

/**
 * The optional `state.json` maps keyed by a serialized {@link SessionKey} that
 * are dropped as a whole once empty — see `StateStore.dropOptionalMapEntry`.
 */
type OptionalConversationMapField = 'agentMessageIds' | 'answerPins' | 'claudeModelsBefore' | 'limitEpisodesRecovered' | 'limitNotes' | 'limitProbesFired' | 'limitWaitNotices' | 'lostWork' | 'lostWorkResumedAt' | 'lostWorkResumesInFlight' | 'mediaGroups' | 'openCodeHandovers' | 'openCodeWaitingMoves' | 'openRequests' | 'questionPersonWordsMissedAt' | 'questionPersonWroteAt' | 'setAsideQuestions' | 'sleepNotes' | 'unclosedQuestionMessages' | 'untoldQuestions' | 'wakeWaitNotices' | 'withdrawnQuestions';

/** A stored time (epoch ms) when it is a finite number; a hand-edited file may hold anything. */
function getValidStoredStamp(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `record` with only its valid fields; `undefined` when none is left (a hand-edited file may hold anything). */
function getValidLimitNoteRecord(record: LimitNoteRecord): LimitNoteRecord | undefined {
  const lastNoteAt = getValidStoredStamp(record.lastNoteAt);
  const lastOrchestratedAt = getValidStoredStamp(record.lastOrchestratedAt);
  const lastProfilesCallAt = getValidStoredStamp(record.lastProfilesCallAt);
  const fingerprint = typeof record.fingerprint === 'string' && record.fingerprint !== '' ? record.fingerprint : undefined;
  const clean: LimitNoteRecord = {
    ...(lastNoteAt === undefined ? {} : { lastNoteAt }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(lastOrchestratedAt === undefined ? {} : { lastOrchestratedAt }),
    ...(lastProfilesCallAt === undefined ? {} : { lastProfilesCallAt }),
  };
  return Object.keys(clean).length === 0 ? undefined : clean;
}

/**
 * @description Promise-chain per-key lock. The map holds the tail of each
 * key's queue; new callers attach to the tail and append themselves. Errors
 * in one task don't poison followers — the chain only carries scheduling,
 * not values. See plan §13.15 (E3).
 *
 * Exported for unit tests (plan §11 Этап 7, R5).
 */
export class KeyLock {
  private chains = new Map<string, Promise<unknown>>();

  async withLock<T>(keyStr: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(keyStr);

    const run = async (): Promise<T> => {
      if (prev) {
        try {
          await prev;
        } catch {
          // Swallow predecessor failures — they shouldn't cascade to followers.
        }
      }
      return fn();
    };

    const current: Promise<T> = run();
    // Store a swallowed-error variant so this.chains.get() always resolves.
    const tracked = current.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(keyStr, tracked);

    try {
      return await current;
    } finally {
      // If no follower has overwritten our slot, drop the entry to avoid leaks.
      if (this.chains.get(keyStr) === tracked) {
        this.chains.delete(keyStr);
      }
    }
  }
}

/**
 * @description Best-effort atomic write of `content` to `finalPath`.
 *
 * Sequence: `writeFile(tmp)` → `fsync(tmp)` → `rename(tmp, final)` →
 * `fsync(parentDir)`. The last step is critical: without it, `rename`
 * survives crashes but the new directory entry can be lost on a power
 * cut on ext4 (plan §13.14, fix to T4).
 *
 * Tmp files are colocated with the final file so `rename` stays on the
 * same filesystem (cross-fs rename would degrade to copy+unlink and break
 * atomicity). Permissions on the tmp default to `0600` so a state file
 * containing model preferences / session ids isn't world-readable on a
 * shared host.
 *
 * Directory `fsync` is wrapped in a soft try/catch: on Windows opening a
 * directory for read isn't supported and would throw. Our deployment
 * target is Linux/Mac (plan §17.4 «Windows: not our case»), so logging
 * and continuing is the right trade.
 */
export async function writeFileAtomic(
  finalPath: string,
  content: string,
  options: { mode?: number } = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  const dir = path.dirname(finalPath);
  const tmp = path.join(
    dir,
    `.${path.basename(finalPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  // 1. write + fsync the tmp file
  const fh = await dataDirFs.promises.open(tmp, 'w', mode);
  try {
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }

    // 2. atomic rename
    await dataDirFs.promises.rename(tmp, finalPath);
  } catch (e) {
    // Try to clean up the tmp so we don't litter the dir: on a full disk every further save would add one.
    await dataDirFs.promises.unlink(tmp).catch(() => {});
    throw e;
  }

  // 3. fsync the parent directory so the rename hits disk
  try {
    const dh = await fsp.open(dir, 'r');
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch (e) {
    // EISDIR / ENOTSUP on Windows, AIX etc. We document Linux/Mac so this is benign.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EISDIR' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EINVAL') {
      console.warn(`[state] parent dir fsync failed (${code}):`, e);
    }
  }
}

/**
 * @description Try to load the state file. On a successful parse return the
 * structured state. On parse failure archive the broken file to
 * `state.json.corrupted-<iso>` and return `null` so the caller can start fresh.
 *
 * Three cases the caller cares about:
 *
 *   1. File doesn't exist → `null`, no archive. Fresh install.
 *   2. File exists, parses → state object.
 *   3. File exists, parses fails → archived, `null` returned.
 *      We also handle EPERM / EACCES on read here for completeness — same
 *      treatment: archive (if possible) and start fresh.
 *
 * `isArchiveAllowed: false` (a data dir another running instance holds) reads only: a file that does not parse is left where it is.
 *
 * Exported for unit tests (plan §11 Этап 7, R6).
 */
export async function loadStateFile(filePath: string, options: { isArchiveAllowed?: boolean } = {}): Promise<
  | { ok: true; state: StateV1 }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'corrupted'; archivedTo: string | null; error: string }
> {
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf-8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing' };
    // Unreadable (perms, disk error) — treat like corruption so the bot can boot.
    return {
      ok: false,
      reason: 'corrupted',
      archivedTo: null,
      error: `read failed (${code}): ${(e as Error).message}`,
    };
  }

  try {
    const parsed = JSON.parse(raw) as StateV1;
    // Light shape validation — full migrations would land here on a version bump.
    if (
      typeof parsed === 'object' && parsed !== null &&
      typeof parsed.version === 'number' &&
      parsed.bindings && typeof parsed.bindings === 'object' &&
      parsed.agents && typeof parsed.agents === 'object' &&
      parsed.messages && typeof parsed.messages === 'object'
    ) {
      return { ok: true, state: parsed };
    }
    throw new Error('shape mismatch');
  } catch (e) {
    const archivedTo = options.isArchiveAllowed === false ? null : await archiveCorruptedFile(filePath);
    return {
      ok: false,
      reason: 'corrupted',
      archivedTo,
      error: (e as Error).message,
    };
  }
}

/**
 * @description Rename a corrupted state file out of the way so the bot
 * can boot with a fresh state without losing forensic evidence.
 *
 * Returns the archive path on success, `null` if archival itself failed
 * (in which case we'll log and the caller proceeds with fresh state anyway).
 */
async function archiveCorruptedFile(filePath: string): Promise<string | null> {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const archive = `${filePath}.corrupted-${ts}`;
  try {
    await dataDirFs.promises.rename(filePath, archive);
    return archive;
  } catch (e) {
    console.error(`[state] failed to archive corrupted file ${filePath}:`, e);
    return null;
  }
}

/**
 * @description Migrate the legacy single-folder bot's message-id file.
 *
 * Old layout: `~/.telegram-bot-messages.json` keyed by raw user id.
 * The 2.0 release intentionally doesn't try to merge those ids into the
 * new `SessionKey`-keyed schema — the routing model changed too much for
 * a clean mapping (plan §9). We just rename the file so it's preserved
 * for the user's records and so it stops being read on every boot.
 *
 * Returns the archive path if migration happened, `null` otherwise.
 */
export async function migrateLegacyMessageIdsFile(): Promise<string | null> {
  const legacy = path.join(os.homedir(), '.telegram-bot-messages.json');
  try {
    await fsp.access(legacy);
  } catch {
    return null;
  }
  const backup = `${legacy}.bak`;
  try {
    await dataDirFs.promises.rename(legacy, backup);
    return backup;
  } catch (e) {
    console.warn(`[state] failed to archive legacy ${legacy}:`, e);
    return null;
  }
}

export interface StateStoreOptions {
  /** Override the debounce window for tests. */
  saveDebounceMs?: number;
}

/**
 * @description Stateful, async-safe store for `state.json`.
 *
 * Construction is cheap (no I/O). Call `init()` once at boot before any
 * setters fire; init loads or initialises the file, performs the legacy
 * migration, and resolves. Setters return promises so callers can await
 * the resulting persisted state when correctness matters more than
 * throughput; non-critical writes are debounced.
 */
export class StateStore {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly saveDebounceMs: number;

  private state: StateV1 = emptyState();
  /** Told which conversation's schedules or open questions just changed (the status mark of a topic's name is built from them). */
  private statusSourceChangeListener: ((key: SessionKey) => void) | null = null;
  /** True if the previous on-disk state file was unreadable / corrupt. */
  private corruptedOnLoad = false;
  /** Archive path if the previous on-disk state was corrupted. */
  private corruptedArchivePath: string | null = null;
  /** Backup path if the legacy file was migrated. */
  private legacyMigrationPath: string | null = null;

  private saveTimer: NodeJS.Timeout | null = null;
  /** Runs from the first unsaved change and is not put off by newer ones ({@link longestSaveDelayMs}). */
  private saveLimitTimer: NodeJS.Timeout | null = null;
  /** Tail of the chained writes so two flushes don't try to rename simultaneously. */
  private writeChain: Promise<unknown> = Promise.resolve();

  /**
   * Last compact-on-idle activity/turn stamp each thread actually asked to
   * PERSIST, used to apply {@link compactIdleTrackingPersistStepMs}. In-memory
   * only and deliberately NOT written to disk — it is bookkeeping ABOUT the
   * bookkeeping, and after a restart the first stamp simply schedules one save.
   */
  private readonly compactIdleTrackingSavedAt = new Map<string, number>();

  private readonly keyLock = new KeyLock();

  /** Whether the "another instance holds this data dir" notice was printed: once per store, not per save. */
  private isHeldDataDirReported = false;

  /** When this store was made: the boot an old account wait without its own moment is read as begun at. */
  private readonly bootAtMs = Date.now();

  constructor(dataDir: string, options: StateStoreOptions = {}) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, stateFileName);
    this.saveDebounceMs = options.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS;
  }

  /** @description Create the data dir owner-only (or heal its mode) and move the legacy message-id file aside: the boot's changes. */
  private async prepareDataDir(): Promise<void> {
    await dataDirFs.promises.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    // `mkdir`'s mode applies only when the dir is CREATED — an existing deploy
    // (or a dir created earlier in this boot by the console tap / trace writer)
    // keeps its old bits. Heal to owner-only: DATA_DIR holds state.json, traces
    // and console logs that quote prompts/session ids. Best-effort — an exotic
    // filesystem may refuse chmod, which must not block boot.
    try {
      await dataDirFs.promises.chmod(this.dataDir, 0o700);
    } catch (e) {
      console.warn(
        `[state] could not chmod DATA_DIR to owner-only:`,
        e instanceof Error ? e.message : e,
      );
    }
    this.legacyMigrationPath = await migrateLegacyMessageIdsFile();
  }

  /**
   * @description One-shot boot. Creates `dataDir` if missing, performs
   * legacy migration, loads the existing state file (or starts fresh on
   * corruption). In a data dir another running instance holds it only reads.
   */
  async init(): Promise<void> {
    // Another running instance's data dir (a test or a script from an agent's shell): its state is read, nothing in it is changed.
    const isHeldByOtherInstance = !checkMayWriteAt(this.dataDir);
    if (!isHeldByOtherInstance) await this.prepareDataDir();

    const loaded = await loadStateFile(this.statePath, { isArchiveAllowed: !isHeldByOtherInstance });
    if (loaded.ok) {
      this.state = loaded.state;
      // Top up missing fields if loaded from an older v1 file.
      this.state.bindings ??= {};
      this.state.agents ??= {};
      this.state.messages ??= {};
      // The idle-compaction user-latch is retired: drop its dead key from an older file.
      delete this.state.compactIdleLatchedThreads;
      delete this.state.questionWaitOverrides;
      if (!isHeldByOtherInstance) {
        this.migratePersonActivityTracking();
        this.migrateTopicChoices();
      }
    } else if (loaded.reason === 'missing') {
      this.state = emptyState();
      // No save: nothing yet to persist. First setter will trigger a debounce.
    } else {
      this.corruptedOnLoad = true;
      this.corruptedArchivePath = loaded.archivedTo;
      console.error(
        `[state] previous state.json was corrupted (${loaded.error}); ` +
          `archived to ${loaded.archivedTo ?? (isHeldByOtherInstance ? '(nowhere: another running instance holds the data dir)' : '(archive failed)')}, starting fresh`,
      );
      this.state = emptyState();
      await this.flush();
    }
  }

  /**
   * @description The person clock's one-time migration: the first boot that knows {@link CompactIdleTrackingEntry.lastPersonActivityAt}
   * gives every entry without it its `lastActivityAt` as of now (the boot itself when it has none), FROZEN from then on. Guarded by
   * {@link StateV1.personActivityTrackingSince}, so a later boot never moves a clock again.
   */
  private migratePersonActivityTracking(now: number = Date.now()): void {
    if (this.state.personActivityTrackingSince !== undefined) return;
    for (const entry of Object.values(this.state.compactIdleTracking ?? {})) {
      entry.lastPersonActivityAt ??= entry.lastActivityAt !== undefined && entry.lastActivityAt > 0 ? entry.lastActivityAt : now;
    }
    this.state.personActivityTrackingSince = now;
    this.scheduleSave();
  }

  /**
   * @description The one-time reading of which stored values a person chose in each topic ({@link buildTopicChoicesFromOldState}), by the
   * first boot that keeps them. Guarded by {@link StateV1.topicChoices} itself, so a later boot never turns the bot's records into choices.
   */
  private migrateTopicChoices(): void {
    if (this.state.topicChoices !== undefined) return;
    this.state.topicChoices = buildTopicChoicesFromOldState({
      state: this.state,
      openCodeModels: readOpenCodeModelPrefs(path.join(this.dataDir, openCodeModelPrefsFileName)),
      checkIsTelegramKeyString: (keyString) => {
        const key = tryKeyFromString(keyString);
        return key !== null && checkIsTelegramKey(key);
      },
    });
    this.scheduleSave();
  }

  /** Path of the live state file (for logging / docs / smoke-tests). */
  get stateFilePath(): string {
    return this.statePath;
  }

  /** True iff the previous boot's state file was unreadable on this start. */
  wasCorruptedOnLoad(): boolean {
    return this.corruptedOnLoad;
  }

  /** Where the previous corrupted file was moved, if archival succeeded. */
  getCorruptedArchivePath(): string | null {
    return this.corruptedArchivePath;
  }

  /** Where the legacy `~/.telegram-bot-messages.json` was archived, if it existed. */
  getLegacyMigrationPath(): string | null {
    return this.legacyMigrationPath;
  }

  // ── locking ──

  /**
   * @description Run `fn` while holding the per-key lock for `key`. Concurrent
   * calls for the SAME key are serialised; calls for different keys run in
   * parallel. Failure in one holder does NOT propagate to followers (the lock
   * is for serialisation only; error handling is each caller's job).
   */
  withLock<T>(key: SessionKey, fn: () => Promise<T>): Promise<T> {
    return this.keyLock.withLock(keyToString(key), fn);
  }

  // ── bindings ──

  /**
   * @description Register the one listener told when a conversation's schedules (a watched worker created, cancelled, paused, its check
   * failing) or open questions change. It runs after the change is made, outside the conversation's lock, and must not throw.
   */
  setStatusSourceChangeListener(listener: ((key: SessionKey) => void) | null): void {
    this.statusSourceChangeListener = listener;
  }

  getBinding(key: SessionKey): BindingData | null {
    return this.state.bindings[keyToString(key)] ?? null;
  }

  async setBinding(
    key: SessionKey,
    subdir: string,
    options: { closed?: boolean; topicName?: string } = {},
  ): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.bindings[k];
      // Audit S20 / #44: previous code path used `existing?.closed ? …`,
      // which falsy-collapsed an explicit `closed: false` and dropped
      // the field entirely. Now we carry `closed` through verbatim,
      // letting `false` and `true` round-trip independently.
      const next: BindingData = {
        subdir,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
      };
      if (options.closed !== undefined) {
        next.closed = options.closed;
      } else if (existing?.closed !== undefined) {
        next.closed = existing.closed;
      }
      if (existing?.pinnedStatusMessageId !== undefined) {
        next.pinnedStatusMessageId = existing.pinnedStatusMessageId;
      }
      // Carry the known topic name through a re-bind. A caller that learned
      // the name (e.g. `/new`, deferred pending-name copy) passes it
      // explicitly; otherwise we keep whatever was already stored.
      if (options.topicName !== undefined) {
        next.topicName = options.topicName;
      } else if (existing?.topicName !== undefined) {
        next.topicName = existing.topicName;
      }
      // A re-bind (another folder) leaves the topic's name — and the mark the bot wrote to it — as it is.
      if (existing?.topicNameCandidate !== undefined) next.topicNameCandidate = existing.topicNameCandidate;
      if (existing?.indicatorAppliedName !== undefined) next.indicatorAppliedName = existing.indicatorAppliedName;
      if (existing?.indicatorDroppedMark !== undefined) next.indicatorDroppedMark = existing.indicatorDroppedMark;
      if (existing?.indicatorRenameRefused !== undefined) next.indicatorRenameRefused = existing.indicatorRenameRefused;
      this.state.bindings[k] = next;
      this.scheduleSave();
    });
  }

  /**
   * @description Change what the bot knows of a topic's name (the owner's own name, the candidate, the name the bot applied, a dropped
   * mark) in ONE write. No-op (no save) when the binding is absent or nothing changes.
   */
  async setBindingTopicNaming(key: SessionKey, patch: BindingTopicNamingPatch): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.bindings[k];
      if (!existing) return;
      const next: BindingData = { ...existing };
      let isChanged = false;
      if (patch.topicName !== undefined && patch.topicName !== existing.topicName) {
        next.topicName = patch.topicName;
        isChanged = true;
      }
      for (const field of bindingNullableNamingFields) {
        const value = patch[field];
        if (value === undefined || value === (existing[field] ?? null)) continue;
        if (value === null) delete next[field];
        else next[field] = value;
        isChanged = true;
      }
      if (patch.indicatorRenameRefused !== undefined && (patch.indicatorRenameRefused === true) !== (existing.indicatorRenameRefused === true)) {
        if (patch.indicatorRenameRefused === null) delete next.indicatorRenameRefused;
        else next.indicatorRenameRefused = true;
        isChanged = true;
      }
      if (!isChanged) return;
      this.state.bindings[k] = next;
      this.scheduleSave();
    });
  }

  async setBindingClosed(key: SessionKey, closed: boolean): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.bindings[k];
      if (!existing) return;
      this.state.bindings[k] = { ...existing, closed };
      this.scheduleSave();
    });
  }

  /**
   * @description Persist the pinned status banner's message id for a thread,
   * or clear it (pass `null`). Skipped if the binding doesn't exist — we
   * don't ever want a pinned-message row dangling without a parent binding.
   *
   * Caller is expected to actually pin / unpin in Telegram around this
   * call; this method only updates the on-disk pointer. Plan §20.5.
   */
  async setBindingPinnedStatusMessageId(
    key: SessionKey,
    messageId: number | null,
  ): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.bindings[k];
      if (!existing) return;
      if (messageId === null) {
        if (existing.pinnedStatusMessageId === undefined) return;
        const { pinnedStatusMessageId: _drop, ...rest } = existing;
        this.state.bindings[k] = rest;
      } else {
        if (existing.pinnedStatusMessageId === messageId) return;
        this.state.bindings[k] = { ...existing, pinnedStatusMessageId: messageId };
      }
      this.scheduleSave();
    });
  }

  /**
   * @description Persist the last banner text sent/edited for a thread, or
   * clear it (pass `null`). Mirrors {@link setBindingPinnedStatusMessageId}:
   * skipped if the binding doesn't exist, and a no-op (no save) when the value
   * is unchanged. Read back at boot to seed `pinnedStatusTextCache` so the
   * startup refresh wave skips identical-banner edits (B8).
   */
  async setBindingPinnedStatusText(
    key: SessionKey,
    text: string | null,
  ): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.bindings[k];
      if (!existing) return;
      if (text === null) {
        if (existing.pinnedStatusText === undefined) return;
        const { pinnedStatusText: _drop, ...rest } = existing;
        this.state.bindings[k] = rest;
      } else {
        if (existing.pinnedStatusText === text) return;
        this.state.bindings[k] = { ...existing, pinnedStatusText: text };
      }
      this.scheduleSave();
    });
  }

  async removeBinding(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      delete this.state.bindings[k];
      delete this.state.agents[k];
      delete this.state.messages[k];
      // The thread is gone (unbind / deleted topic) → so is anything a boot
      // recovery could resume for it, the record of its pinned answer and what
      // the accounts notes remembered of it.
      this.dropLimitEpisodeRecovered(k);
      this.dropOptionalMapEntry('agentMessageIds', k);
      this.dropOptionalMapEntry('answerPins', k);
      this.dropOptionalMapEntry('limitNotes', k);
      this.dropOptionalMapEntry('mediaGroups', k);
      this.dropPersonBesideQuestions(k);
      this.scheduleSave();
    });
  }

  listBindings(): Array<{ key: SessionKey; data: BindingData }> {
    const out: Array<{ key: SessionKey; data: BindingData }> = [];
    for (const [keyStr, data] of Object.entries(this.state.bindings)) {
      const key = tryKeyFromString(keyStr);
      if (key) out.push({ key, data });
    }
    return out;
  }

  /**
   * @description Find every thread currently bound to a given subdir.
   * Plan §10.6 names this for `/bind` UX warning «📁 уже работают треды: ...»
   * — one folder may be reached from several threads (D7).
   */
  listKeysForSubdir(subdir: string): SessionKey[] {
    const out: SessionKey[] = [];
    for (const [keyStr, data] of Object.entries(this.state.bindings)) {
      if (data.subdir === subdir) {
        const key = tryKeyFromString(keyStr);
        if (key) out.push(key);
      }
    }
    return out;
  }

  // ── agents ──

  getAgent(key: SessionKey): AgentData | null {
    return this.state.agents[keyToString(key)] ?? null;
  }

  /**
   * @description Upsert agent state for a thread. `name` is required (we
   * don't keep an agent record without a backend choice); the rest of the
   * fields are patched onto whatever exists.
   */
  async setAgent(
    key: SessionKey,
    data: { name: string } & Partial<Omit<AgentData, 'name'>>,
  ): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      this.state.agents[k] = { ...existing, ...data };
      this.scheduleSave();
    });
  }

  async removeAgent(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      delete this.state.agents[k];
      this.scheduleSave();
    });
  }

  /**
   * @description The agent session ids a thread holds, by backend: the current ones and the PARKED ones (the other backend
   * family's, kept for a switch back). What the compaction hook and plugin flags (`utils/compactSelfReviewFlags.ts`) are kept
   * in step with: a parked conversation is resumed with its own id, and must find the setting of its topic as it is then.
   */
  getAgentSessionIds(key: SessionKey): AgentSessionIds {
    return this.collectAgentSessionIds(this.state.agents[keyToString(key)], this.state.parkedSessions?.[keyToString(key)]);
  }

  /** @description {@link getAgentSessionIds} for every thread that holds an agent record or a parked session. */
  listAgentSessionIds(): Array<{ key: SessionKey } & AgentSessionIds> {
    const keyStrings = new Set([...Object.keys(this.state.agents), ...Object.keys(this.state.parkedSessions ?? {})]);
    const out: Array<{ key: SessionKey } & AgentSessionIds> = [];
    for (const keyStr of keyStrings) {
      const key = tryKeyFromString(keyStr);
      if (key) out.push({ key, ...this.collectAgentSessionIds(this.state.agents[keyStr], this.state.parkedSessions?.[keyStr]) });
    }
    return out;
  }

  private collectAgentSessionIds(agent: AgentData | undefined, parked: ParkedSession | undefined): AgentSessionIds {
    const pickIds = (...ids: Array<string | undefined>): string[] => [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))];
    return {
      claudeSessionIds: pickIds(agent?.claudeSessionId, parked?.claudeSessionId),
      opencodeSessionIds: pickIds(agent?.opencodeSessionId, parked?.opencodeSessionId),
    };
  }

  getClaudeSessionId(key: SessionKey): string | null {
    return this.state.agents[keyToString(key)]?.claudeSessionId ?? null;
  }

  /**
   * @description Persist the Claude `--session-id` UUID for `key`.
   *
   * If the thread already has an agent record, only the `claudeSessionId`
   * field is patched — we keep whatever `name` was previously chosen so a
   * thread currently set to `opencode` doesn't get silently flipped to
   * `claude` just because we recorded a UUID. The bot picks the adapter
   * via {@link setAgent} or `setThreadAdapter` — those are the right
   * places to change `name`.
   */
  async setClaudeSessionId(key: SessionKey, uuid: string): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      this.state.agents[k] = existing
        ? { ...existing, claudeSessionId: uuid }
        : { name: claudeTmuxAdapterName, claudeSessionId: uuid };
      this.scheduleSave();
    });
  }

  getOpenCodeSessionId(key: SessionKey): string | null {
    return this.state.agents[keyToString(key)]?.opencodeSessionId ?? null;
  }

  /** Symmetric to {@link setClaudeSessionId} — does not flip `agent.name`. */
  async setOpenCodeSessionId(key: SessionKey, id: string): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      this.state.agents[k] = existing
        ? { ...existing, opencodeSessionId: id }
        : { name: 'opencode', opencodeSessionId: id };
      this.scheduleSave();
    });
  }

  /**
   * @description Advance the per-thread {@link SeenWatermark} (set at each turn
   * end by the adapters via the injected writer). Merges onto the EXISTING agent
   * row only — never flips `agent.name` (symmetric to
   * {@link setClaudeSessionId} / {@link setOpenCodeSessionId}) and, unlike them,
   * never CREATES a row: a watermark is meaningless without a live agent session
   * (which always recorded its row first), so a write for an unknown thread is a
   * no-op, not a dangling agent row.
   */
  async setSeenWatermark(key: SessionKey, watermark: SeenWatermark): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      if (!existing) return;
      this.state.agents[k] = { ...existing, seenWatermark: watermark };
      this.scheduleSave();
    });
  }

  /**
   * @description Drop the per-thread {@link SeenWatermark}: the conversation it measured is gone and the one begun
   * under the same id has taken no turn yet. Left in place, it would pass for proof that the new conversation took
   * turns (`checkIsConversationRecorded`). No-op when the thread has no watermark.
   */
  async clearSeenWatermark(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      if (existing?.seenWatermark === undefined) return;
      const { seenWatermark: _drop, ...rest } = existing;
      this.state.agents[k] = rest;
      this.scheduleSave();
    });
  }

  /**
   * @description Persist the json-stream stdout tail offset (advanced by the
   * adapter's tail poller through the injected writer, sealed by the shutdown
   * `flush()`). Merge-only like {@link setSeenWatermark}: never flips
   * `agent.name` and never creates a row — an offset is meaningless without
   * the agent row its session recorded first.
   */
  async setJsonStreamTail(key: SessionKey, tail: JsonStreamTailOffset): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      if (!existing) return;
      this.state.agents[k] = { ...existing, jsonStreamTail: tail };
      this.scheduleSave();
    });
  }

  /**
   * @description Persist the session-start timestamp (a local-offset ISO string;
   * see {@link AgentData.startedAt}). Merge-only like {@link setSeenWatermark}:
   * never flips `agent.name` and never CREATES a row — the caller records the
   * agent row (via `setAgent` / `persistAdapterSessionIds`) first, so a write
   * for an unknown thread is a no-op rather than a dangling agent row.
   */
  async setAgentStartedAt(key: SessionKey, startedAt: string): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      if (!existing) return;
      this.state.agents[k] = { ...existing, startedAt };
      this.scheduleSave();
    });
  }

  /** Persist the tool digest a json-stream process was started with (see {@link AgentData.mcpToolDigest}); merge-only. */
  async setAgentMcpToolDigest(key: SessionKey, mcpToolDigest: string): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.agents[k];
      if (!existing) return;
      this.state.agents[k] = { ...existing, mcpToolDigest };
      this.scheduleSave();
    });
  }

  /**
   * @description Release both persisted session ids (and the json-stream tail
   * offset, which is meaningless without its session; plus the session-start
   * timestamp, which belongs to the session going away) for `key` while keeping
   * `name` / `model`. Called on explicit user stop (`/quit`, `/quitall`,
   * `/new`, `/unbind`) so a later bot restart won't auto-reattach a session
   * the user deliberately ended. No-op when the thread has no agent record.
   */
  async clearAgentSessionIds(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      // A released session can never be the one a boot recovery resumes (it checks
      // `checkIsActive` + the persisted session id), so its handled-limit-episode
      // marker becomes a dead key — drop it with the ids instead of letting
      // `state.json` accumulate one per retired session.
      const droppedMarker = this.dropLimitEpisodeRecovered(k);
      // The model a limit move brought belongs to the conversation that goes away.
      const droppedModelRun = this.deleteClaudeModelRunOfKey(k);
      // Nothing is told of a conversation that was let go.
      const droppedOpenCodeHandover = this.dropOptionalMapEntry('openCodeHandovers', k);
      const existing = this.state.agents[k];
      if (!existing) {
        if (droppedMarker || droppedModelRun || droppedOpenCodeHandover) this.scheduleSave();
        return;
      }
      const { claudeSessionId, opencodeSessionId, jsonStreamTail, startedAt, mcpToolDigest, ...rest } = existing;
      this.state.agents[k] = rest;
      // A released conversation is gone for this thread: the other family's parked id goes with it, and so does a loss
      // its agent was never told about.
      this.dropParkedSession(k);
      this.dropOptionalMapEntry('lostWork', k);
      this.dropOptionalMapEntry('lostWorkResumedAt', k);
      this.dropOptionalMapEntry('lostWorkResumesInFlight', k);
      // A `/sleep` of the conversation ends with it: its note, and the quiet its watches were put under (a still-running watch would
      // otherwise never wake the NEXT conversation of the topic).
      this.dropOptionalMapEntry('sleepNotes', k);
      this.dropWakeQuietFlags(k);
      this.scheduleSave();
    });
  }

  // ── parked session ids (a thread's other backend family, `utils/fallbackChain.ts`) ──

  getParkedSession(key: SessionKey): ParkedSession | null {
    return this.state.parkedSessions?.[keyToString(key)] ?? null;
  }

  /** Park the id of the family the thread leaves (`null` clears). Debounced. */
  async setParkedSession(key: SessionKey, parked: ParkedSession | null): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (parked === null) this.dropParkedSession(k);
      else (this.state.parkedSessions ??= {})[k] = parked;
      this.scheduleSave();
    });
  }

  private dropParkedSession(k: string): void {
    if (!this.state.parkedSessions) return;
    delete this.state.parkedSessions[k];
    if (Object.keys(this.state.parkedSessions).length === 0) delete this.state.parkedSessions;
  }

  // ── the change of the OpenCode version (`utils/openCodeCarryOver.ts`) ──

  getOpenCodeSwitch(): OpenCodeSwitchRecord | null {
    return this.state.openCodeSwitch ?? null;
  }

  /** @description The conversations that have an OpenCode conversation now, set aside behind another agent or not. */
  listOpenCodeConversations(): Array<{ key: SessionKey; sessionId: string; account: string | undefined }> {
    return listOpenCodePlaces(this.state).flatMap(({ keyString, sessionId, record }) => {
      const key = tryKeyFromString(keyString);
      return key === null ? [] : [{ key, sessionId, account: record.openCodeProfileId }];
    });
  }

  /**
   * @description Take every conversation over to OpenCode 2 (`carryOpenCodeConversationsOver`). In memory only: the caller saves it with
   * {@link flush}, and the returned function puts everything back when that fails.
   */
  carryOpenCodeConversationsOver(carryOver: OpenCodeCarryOver): () => void {
    return carryOpenCodeConversationsOver(this.state, carryOver);
  }

  /** @description What the topic's agent is still to be told of the conversation before the change; `null`: nothing. */
  getOpenCodeHandover(key: SessionKey): OpenCodeHandoverRecord | null {
    return this.state.openCodeHandovers?.[keyToString(key)] ?? null;
  }

  /** @description The files of everything an agent is still to be told. */
  listOpenCodeUntoldFiles(): string[] {
    return Object.values(this.state.openCodeHandovers ?? {}).flatMap(({ file }) => file ?? []);
  }

  /** @description The topic has its line about the change. Synchronous in memory. */
  markOpenCodeHandoverTold(key: SessionKey): void {
    const handover = this.state.openCodeHandovers?.[keyToString(key)];
    if (handover === undefined || handover.isTold) return;
    handover.isTold = true;
    this.scheduleSave();
  }

  /** @description The agent never read the prompt that told it `handover` (`/sleep` took it back): the next one tells it. */
  restoreOpenCodeHandover(key: SessionKey, handover: OpenCodeHandoverRecord): void {
    this.state.openCodeHandovers = { ...this.state.openCodeHandovers, [keyToString(key)]: handover };
    this.scheduleSave();
  }

  /**
   * @description Leave `rest` of `handover` once the agent has it, `null`: nothing. One that took its place meanwhile stays. Synchronous
   * in memory, for one save with what it rode on.
   */
  settleOpenCodeHandover(key: SessionKey, handover: OpenCodeHandoverRecord, rest: OpenCodeHandoverRecord | null): void {
    const handovers = this.state.openCodeHandovers;
    const k = keyToString(key);
    if (handovers?.[k] !== handover) return;
    if (rest === null) this.dropOptionalMapEntry('openCodeHandovers', k);
    else handovers[k] = rest;
    this.scheduleSave();
  }

  // ── messages (`/clear` support) ──

  getMessageIds(key: SessionKey): number[] {
    return this.state.messages[keyToString(key)]?.slice() ?? [];
  }

  /** Append IDs to the bounded in-memory ring while the caller holds the key lock. */
  private appendMessageIds(keyStr: string, messageIds: number[]): void {
    const list = (this.state.messages[keyStr] ??= []);
    list.push(...messageIds);
    if (list.length > MESSAGE_ID_RING_CAP) {
      this.state.messages[keyStr] = list.slice(-MESSAGE_ID_RING_CAP);
    }
  }

  /**
   * @description Append a message id to the per-thread tracking list and
   * trim to the most recent `MESSAGE_ID_RING_CAP`. Anything older falls off
   * the end — Telegram won't let `deleteMessages` touch messages older than
   * 48h anyway (plan §11 Этап 3, U2).
   */
  async pushMessageId(key: SessionKey, msgId: number): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      this.appendMessageIds(k, [msgId]);
      this.scheduleSave();
    });
  }

  /** Atomically append and durably persist one Telegram response's message IDs. */
  async pushMessageIds(key: SessionKey, messageIds: number[]): Promise<void> {
    if (messageIds.length === 0) return;
    const k = keyToString(key);
    await this.withLock(key, async () => {
      this.appendMessageIds(k, messageIds);
      await this.flush();
    });
  }

  /** Atomically hand tracked IDs to `/clear_messages` while later pushes remain tracked. */
  async takeMessageIds(key: SessionKey, additionalIds: number[] = []): Promise<number[]> {
    const k = keyToString(key);
    return this.withLock(key, async () => {
      const messageIds = [...(this.state.messages[k] ?? []), ...additionalIds];
      if (this.state.messages[k] !== undefined) {
        delete this.state.messages[k];
        this.scheduleSave();
      }
      return messageIds;
    });
  }

  // ── heartbeat (hot-reload vs cold-start detection) ──

  /**
   * @description Stamp `lastHeartbeatAt = now` (ms) and schedule a debounced
   * save. Called by the bot on a ~10s interval while running so the next
   * boot can tell a hot reload (gap < threshold) from a real cold start
   * (gap large, or no stamp at all on a fresh install).
   *
   * Cheap by design: a one-field mutation that piggy-backs on the existing
   * debounced save loop. We don't `flush()` here — losing the last 10s
   * heartbeat on a hard crash just biases the next boot toward
   * "cold start", which is the conservative direction.
   */
  touchHeartbeat(now: number = Date.now()): void {
    this.state.lastHeartbeatAt = now;
    this.scheduleSave();
  }

  /**
   * @description Time since the last persisted heartbeat in ms, or `null`
   * if the state file has no heartbeat stamp (fresh install, or pre-feature
   * state file). `null` should be treated as "unknown → assume cold start".
   *
   * Read at boot to decide hot-vs-cold-start, ideally BEFORE the first
   * `touchHeartbeat()` call or `state.flush()` (otherwise the value
   * compares against ourselves and always looks like a hot reload).
   */
  getDowntimeMs(now: number = Date.now()): number | null {
    const last = this.state.lastHeartbeatAt;
    if (typeof last !== 'number' || !Number.isFinite(last)) return null;
    return Math.max(0, now - last);
  }

  // ── paired group id (auto-pairing) ──

  /** The auto-paired forum supergroup id, or `null` if never paired. */
  getPairedGroupId(): number | null {
    return this.state.pairedGroupId ?? null;
  }

  /**
   * @description Persist the auto-paired group id and flush immediately.
   *
   * Unlike per-thread mutations this is a rare, one-shot critical write:
   * if the process dies right after pairing we must not lose the id and
   * fall back into pairing mode on the next boot. So we `flush()` rather
   * than debounce.
   */
  async setPairedGroupId(groupId: number): Promise<void> {
    this.state.pairedGroupId = groupId;
    await this.flush();
  }

  // ── per-topic talkers (`/access`) ──

  /**
   * @description The talker list of one topic (a copy), after dropping its expired invitations — an expiry bumps the
   * revision like any change. An empty list when the topic never had one.
   */
  getTopicTalkers(key: SessionKey, now: number = Date.now()): TopicTalkersEntry {
    if (this.state.topicTalkers && pruneExpiredInvitesInMap(this.state.topicTalkers, now)) this.scheduleSave();
    const entry = this.state.topicTalkers?.[keyToString(key)];
    if (!entry) return { revision: 0, talkers: [], invites: [] };
    return {
      revision: entry.revision,
      talkers: entry.talkers.map((talker) => ({ ...talker })),
      invites: entry.invites.map((invite) => ({ ...invite })),
    };
  }

  /** @description Ids that may talk in `key`: its own list and the group-wide list of `generalKey`. Cheap: read on every update of a non-admin. */
  getEffectiveTalkerIds(key: SessionKey, generalKey: SessionKey): Set<string> {
    return getEffectiveTalkerIdsInMap(this.state.topicTalkers ?? {}, keyToString(key), keyToString(generalKey));
  }

  /** @description How many people reach the folder `key` is bound to through its list, General's and the waiting invitations of both (the bind note). */
  getTopicReachCount(key: SessionKey, generalKey: SessionKey, now: number = Date.now()): number {
    return getTopicReachCountInMap(this.state.topicTalkers ?? {}, keyToString(key), keyToString(generalKey), now);
  }

  /** @description Where `userId`'s right to talk in `key` comes from (its own list or General's), `null` for nobody. */
  getTalkerScope(key: SessionKey, generalKey: SessionKey, userId: string): TalkerScope | null {
    return getTalkerScopeInMap(this.state.topicTalkers ?? {}, keyToString(key), keyToString(generalKey), userId);
  }

  /** @description The topics that list at least one talker, with how many (General's own list included): the summary General's `/access` shows. */
  getTopicTalkerCounts(): { key: SessionKey; talkerCount: number }[] {
    const counts: { key: SessionKey; talkerCount: number }[] = [];
    for (const [threadKey, entry] of Object.entries(this.state.topicTalkers ?? {})) {
      const key = tryKeyFromString(threadKey);
      if (key && entry.talkers.length > 0) counts.push({ key, talkerCount: entry.talkers.length });
    }
    return counts;
  }

  /** @description Add a talker to a topic's list and flush. `already` when their id is listed. */
  async addTopicTalker(key: SessionKey, user: TopicTalkerUser, granter: TopicGranter): Promise<AddTalkerResult> {
    const result = addTalkerToMap((this.state.topicTalkers ??= {}), keyToString(key), user, granter, Date.now());
    if (result === 'added') await this.flush();
    return result;
  }

  /** @description Take a talker off a topic's list and flush. `false` when they were not on it. */
  async removeTopicTalker(key: SessionKey, userId: string): Promise<boolean> {
    if (!this.state.topicTalkers) return false;
    const isRemoved = removeTalkerFromMap(this.state.topicTalkers, keyToString(key), userId);
    if (isRemoved) await this.flush();
    return isRemoved;
  }

  /** @description Add a username invitation (waits for the person's first message) and flush. `now` is for tests. */
  async addTopicInvite(key: SessionKey, username: string, granter: TopicGranter, now: number = Date.now()): Promise<AddInviteResult> {
    const result = addInviteToMap((this.state.topicTalkers ??= {}), keyToString(key), username, granter, now);
    if (result === 'added') await this.flush();
    return result;
  }

  /** @description Cancel a waiting invitation and flush. `false` when none waits for the name. */
  async removeTopicInvite(key: SessionKey, username: string): Promise<boolean> {
    if (!this.state.topicTalkers) return false;
    const isRemoved = removeInviteFromMap(this.state.topicTalkers, keyToString(key), username);
    if (isRemoved) await this.flush();
    return isRemoved;
  }

  /**
   * @description `user` wrote: every invitation that waits for their username becomes an entry by their id (all topics at
   * once), flushed. Returns the topics newly listing them so the caller can announce each grant. Cheap when nobody waits.
   */
  async resolveTopicInvites(user: TopicTalkerUser, now: number = Date.now()): Promise<ResolvedTopicInvite[]> {
    if (!user.username || !this.state.topicTalkers) return [];
    const { resolved, isChanged } = resolveInvitesInMap(this.state.topicTalkers, user, now);
    if (isChanged) await this.flush();
    return resolved;
  }

  /**
   * @description The person left the group or was banned: drop them and the invitations for their username from every
   * topic's list, flushed. Returns the topics where anything was dropped.
   */
  async removeUserFromAllTopics(user: TopicTalkerUser): Promise<string[]> {
    if (!this.state.topicTalkers) return [];
    const topics = removeUserFromMap(this.state.topicTalkers, user);
    if (topics.length > 0) await this.flush();
    return topics;
  }

  /** @description Refresh the name and @username the lists show of a person the bot just saw write. Writes (debounced) only on a change. */
  updateTalkerIdentity(user: TopicTalkerUser): void {
    if (this.state.topicTalkers && refreshIdentityInMap(this.state.topicTalkers, user)) this.scheduleSave();
  }

  /**
   * @description The served group changed: empty the lists of every other chat, flushed. The emptied entries stay, so a
   * revision never repeats if the bot is paired back to that group.
   */
  async dropTopicTalkersOfOtherChats(chatId: number): Promise<void> {
    if (!this.state.topicTalkers) return;
    const dropped = dropOtherSpacesFromMap(this.state.topicTalkers, chatId.toString());
    if (dropped.length > 0) await this.flush();
  }

  // ── output-trace toggle (`/trace`) ──

  /**
   * @description Current persisted trace toggle. `threadKeys` are the
   * {@link SessionKey} strings opted into tracing; `allThreads` traces
   * everything. `allThreads` defaults to TRUE on a fresh or pre-feature state
   * file (always-on observability — only an explicit `/trace off all` turns it
   * off, stored as a durable `false`); `threadKeys` defaults empty. Read at boot
   * to seed `outputTrace.ts`.
   */
  getTraceConfig(): { allThreads: boolean; threadKeys: string[] } {
    return {
      allThreads: this.state.traceAllThreads ?? true,
      threadKeys: this.state.tracedThreads?.slice() ?? [],
    };
  }

  /**
   * @description Persist the trace toggle. Not crash-critical (a debug aid), so
   * it rides the debounced save loop rather than an immediate `flush()`. The
   * `tracedThreads` array is normalised to a deduped, sorted form so the
   * on-disk shape is stable across toggles; an empty list is dropped.
   *
   * `traceAllThreads` is stored EXPLICITLY as a boolean (including `false`):
   * the all-threads default is now ON ({@link getTraceConfig}), so a `/trace
   * off all` must be DURABLE and distinguishable from "never set" (which reads
   * back as the ON default). Dropping it on `false` would silently re-enable
   * tracing on the next boot.
   */
  async setTraceConfig(config: { allThreads: boolean; threadKeys: string[] }): Promise<void> {
    const uniqueKeys = [...new Set(config.threadKeys)].sort();
    if (uniqueKeys.length > 0) this.state.tracedThreads = uniqueKeys;
    else delete this.state.tracedThreads;
    this.state.traceAllThreads = config.allThreads;
    this.scheduleSave();
  }

  // ── per-chat locale (`/language`) ──

  getChatLocaleOverride(chatId: number): Locale | null {
    return this.state.chatLocaleOverrides?.[chatId.toString()] ?? null;
  }

  getChatTelegramLocale(chatId: number): Locale | null {
    return this.state.chatTelegramLocales?.[chatId.toString()] ?? null;
  }

  async setChatLocaleOverride(chatId: number, locale: Locale | null): Promise<void> {
    const chatIdKey = chatId.toString();
    if (locale === null) {
      if (!this.state.chatLocaleOverrides?.[chatIdKey]) return;
      delete this.state.chatLocaleOverrides[chatIdKey];
      if (Object.keys(this.state.chatLocaleOverrides).length === 0) {
        delete this.state.chatLocaleOverrides;
      }
      this.scheduleSave();
      return;
    }
    if (this.state.chatLocaleOverrides?.[chatIdKey] === locale) return;
    (this.state.chatLocaleOverrides ??= {})[chatIdKey] = locale;
    this.scheduleSave();
  }

  async setChatTelegramLocale(chatId: number, locale: Locale): Promise<void> {
    const chatIdKey = chatId.toString();
    if (this.state.chatTelegramLocales?.[chatIdKey] === locale) return;
    (this.state.chatTelegramLocales ??= {})[chatIdKey] = locale;
    this.scheduleSave();
  }

  // ── per-thread prompt-timestamp toggle (`/timestamps`) ──

  /**
   * @description Whether `/timestamps` is ON for `key` (default OFF): the topic's
   * choice, else General's value. When ON, `forwardPromptToAgent` prepends the
   * send-time as a local-offset ISO top line to every forwarded prompt.
   */
  checkIsTimestampsEnabled(key: SessionKey): boolean {
    return this.getTopicSetting(key, 'timestamps') ?? false;
  }

  // ── hidden `/model` providers (global, not per-thread) ──

  /**
   * @description Providers currently hidden from the `/model` picker, in the
   * stable sorted on-disk order. Empty when nothing is hidden (the default).
   */
  getHiddenModelProviders(): string[] {
    return this.state.hiddenModelProviders?.slice() ?? [];
  }

  /**
   * @description Hide/show one provider in the `/model` picker. Mirrors
   * {@link setTimestampsEnabled}'s shape discipline: deduped + sorted so the
   * on-disk form is stable across toggles, and an empty list is dropped (a
   * default install leaves no trace in `state.json`). A picker preference is
   * not crash-critical, so it rides the debounced save loop.
   */
  async setModelProviderHidden(provider: string, isHidden: boolean): Promise<void> {
    const current = new Set(this.state.hiddenModelProviders ?? []);
    if (isHidden) current.add(provider);
    else current.delete(provider);
    const uniqueProviders = [...current].sort();
    if (uniqueProviders.length > 0) this.state.hiddenModelProviders = uniqueProviders;
    else delete this.state.hiddenModelProviders;
    this.scheduleSave();
  }

  // ── recently used `/model` picks (global, not per-thread) ──

  /**
   * @description The recently used `provider/model` ids, most recent first.
   * Empty on a fresh install. Unfiltered — the picker drops the entries the
   * live catalog no longer serves (`getRecentModelsInCatalog`).
   */
  getRecentModels(): string[] {
    return this.state.recentModels?.slice() ?? [];
  }

  /**
   * @description Record a successful model pick: `modelId` moves to the head of
   * the list (deduplicated, capped by {@link pushRecentModel}). Same shape
   * discipline as {@link setModelProviderHidden} — an empty list is dropped —
   * and, like it, a picker preference rides the debounced save loop.
   */
  async addRecentModel(modelId: string): Promise<void> {
    const next = pushRecentModel(this.state.recentModels ?? [], modelId);
    if (next.length > 0) this.state.recentModels = next;
    else delete this.state.recentModels;
    this.scheduleSave();
  }

  // ── shared todo lists: project overrides (`/todo` → Project) ──

  /** The topics' project overrides, by conversation key; a malformed hand edit reads as automatic. */
  getTodoProjectOverrides(): Readonly<Record<string, TodoProjectOverride>> {
    const valid: Record<string, TodoProjectOverride> = {};
    for (const [conversationKey, override] of Object.entries(this.state.todoProjectOverrides ?? {})) {
      if (override?.kind === 'own' || (override?.kind === 'join' && typeof override.conversationKey === 'string')) valid[conversationKey] = override;
    }
    return valid;
  }

  /** @description Set `key`'s project override; `null` = automatic (the entry is dropped). */
  async setTodoProjectOverride(key: SessionKey, override: TodoProjectOverride | null): Promise<void> {
    const overrides = { ...(this.state.todoProjectOverrides ?? {}) };
    if (override === null) delete overrides[keyToString(key)];
    else overrides[keyToString(key)] = override;
    if (Object.keys(overrides).length > 0) this.state.todoProjectOverrides = overrides;
    else delete this.state.todoProjectOverrides;
    this.scheduleSave();
  }

  // ── compact-on-idle toggle (`/compact_on_idle`) ──

  /**
   * @description The instance-wide compact-on-idle default (driven from the
   * General topic). ON when unset — same always-on default as
   * {@link getTraceConfig}'s `allThreads`.
   */
  getCompactOnIdleGlobalDefault(): boolean {
    return this.state.compactOnIdleEnabled ?? true;
  }

  /**
   * @description The per-thread compact-on-idle override, or `undefined` when the
   * thread follows the instance default. A present value (true OR false) wins.
   */
  getCompactOnIdleOverride(key: SessionKey): boolean | undefined {
    return this.state.compactOnIdleOverrides?.[keyToString(key)];
  }

  /**
   * @description Whether compact-on-idle is effectively enabled for `key`: the
   * per-thread override if set, else the instance default (OFF when unset).
   */
  checkIsCompactOnIdleEnabled(key: SessionKey): boolean {
    return resolveCompactOnIdleEnabled(
      this.state.compactOnIdleEnabled,
      this.getCompactOnIdleOverride(key),
    );
  }

  /**
   * @description Set the instance-wide compact-on-idle default (from General).
   * Stored EXPLICITLY as a boolean (incl. `false`) so a «Disable» is durable and
   * distinguishable from "never set" (which reads back as the ON default) —
   * mirrors {@link setTraceConfig}'s `traceAllThreads` discipline. Debounced (a
   * preference, not crash-critical).
   */
  async setCompactOnIdleGlobalDefault(enabled: boolean): Promise<void> {
    if (this.state.compactOnIdleEnabled === enabled) return;
    this.state.compactOnIdleEnabled = enabled;
    this.scheduleSave();
  }

  /**
   * @description Set the per-thread compact-on-idle override (from a regular
   * topic). Stored explicitly (a present true/false wins over the global
   * default); the whole map is dropped once empty so an all-default instance
   * leaves a clean `state.json`. Debounced.
   */
  async setCompactOnIdleOverride(key: SessionKey, enabled: boolean): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (this.state.compactOnIdleOverrides?.[k] === enabled) return;
      (this.state.compactOnIdleOverrides ??= {})[k] = enabled;
      this.scheduleSave();
    });
  }

  // ── full-summary toggle (`/compact_summary`) ──

  /**
   * @description The instance-wide full-compaction-summary default (driven from the
   * General topic). OFF when unset, unlike {@link getCompactOnIdleGlobalDefault}:
   * a compaction ends in one short line unless the summary is turned on.
   */
  getCompactSummaryGlobalDefault(): boolean {
    return this.state.compactSummaryEnabled ?? false;
  }

  /**
   * @description The per-thread full-summary override, or `undefined` when the
   * thread follows the instance default. A present value (true OR false) wins.
   */
  getCompactSummaryOverride(key: SessionKey): boolean | undefined {
    return this.state.compactSummaryOverrides?.[keyToString(key)];
  }

  /**
   * @description Whether the full compaction summary is posted for `key`: the
   * per-thread override if set, else the instance default (ON when unset).
   */
  checkIsCompactSummaryEnabled(key: SessionKey): boolean {
    return resolveCompactSummaryEnabled(
      this.state.compactSummaryEnabled,
      this.getCompactSummaryOverride(key),
    );
  }

  /**
   * @description Set the instance-wide full-summary default (from General). Stored
   * EXPLICITLY as a boolean (incl. `false`) so a choice is durable and
   * distinguishable from "never set", which reads back as the OFF default. Debounced
   * (a preference, not crash-critical) — mirrors
   * {@link setCompactOnIdleGlobalDefault}.
   */
  async setCompactSummaryGlobalDefault(enabled: boolean): Promise<void> {
    if (this.state.compactSummaryEnabled === enabled) return;
    this.state.compactSummaryEnabled = enabled;
    this.scheduleSave();
  }

  /**
   * @description Set the per-thread full-summary override (from a regular topic).
   * Stored explicitly (a present true/false wins over the global default).
   * Debounced — mirrors {@link setCompactOnIdleOverride}.
   */
  async setCompactSummaryOverride(key: SessionKey, enabled: boolean): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (this.state.compactSummaryOverrides?.[k] === enabled) return;
      (this.state.compactSummaryOverrides ??= {})[k] = enabled;
      this.scheduleSave();
    });
  }

  // ── self-review-section toggle (`/compact_self_review`) ──

  /**
   * @description The instance-wide default of the self-review section (driven from the General topic). ON when unset:
   * unlike {@link getCompactSummaryGlobalDefault}, the section was always there before the switch existed.
   */
  getCompactSelfReviewGlobalDefault(): boolean {
    return this.state.compactSelfReviewEnabled ?? true;
  }

  /** @description The per-thread override of the section, or `undefined` when the thread follows the instance default. */
  getCompactSelfReviewOverride(key: SessionKey): boolean | undefined {
    return this.state.compactSelfReviewOverrides?.[keyToString(key)];
  }

  /** @description Whether a compaction of `key` asks for the section and posts it: the per-thread override, else the instance default (ON when unset). */
  checkIsCompactSelfReviewEnabled(key: SessionKey): boolean {
    return resolveCompactSelfReviewEnabled(this.state.compactSelfReviewEnabled, this.getCompactSelfReviewOverride(key));
  }

  /**
   * @description Set the instance-wide default (from General). Stored EXPLICITLY as a boolean, `false` included, so a
   * choice is durable and distinguishable from «never set». Debounced — a preference, not crash-critical.
   */
  async setCompactSelfReviewGlobalDefault(enabled: boolean): Promise<void> {
    if (this.state.compactSelfReviewEnabled === enabled) return;
    this.state.compactSelfReviewEnabled = enabled;
    this.scheduleSave();
  }

  /** @description Set the per-thread override (from a regular topic); a present true/false wins over the instance default. */
  async setCompactSelfReviewOverride(key: SessionKey, enabled: boolean): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (this.state.compactSelfReviewOverrides?.[k] === enabled) return;
      (this.state.compactSelfReviewOverrides ??= {})[k] = enabled;
      this.scheduleSave();
    });
  }

  /** @description The fingerprints of the self-review items `key`'s topic was already shown (`utils/selfReviewPost.ts`). */
  getPostedSelfReviewItems(key: SessionKey): readonly string[] {
    return this.state.postedSelfReviewItems?.[keyToString(key)] ?? [];
  }

  /** @description Replace the fingerprints of the self-review items `key`'s topic was shown; an empty list drops the record. Debounced. */
  async setPostedSelfReviewItems(key: SessionKey, postedItems: readonly string[]): Promise<void> {
    await this.setTopicChoiceOverride<'postedSelfReviewItems', string[]>('postedSelfReviewItems', key, postedItems.length > 0 ? [...postedItems] : null, this.state);
  }

  // ── idle-compaction growth threshold (`/compact_on_idle`) ──

  /**
   * @description The instance-wide growth threshold (driven from the General topic), in context tokens:
   * {@link defaultCompactGrowthTokens} when General never set one.
   */
  getCompactGrowthGlobalDefault(): number {
    return this.state.compactGrowthTokens ?? defaultCompactGrowthTokens;
  }

  /** @description The topic's own growth threshold, or `undefined` when it follows the instance default. */
  getCompactGrowthOverride(key: SessionKey): number | undefined {
    return this.state.compactGrowthOverrides?.[keyToString(key)];
  }

  /** @description The growth threshold in force for `key`: its own value, else the instance default. */
  getCompactGrowthTokens(key: SessionKey): number {
    return resolveCompactGrowthTokens(this.state.compactGrowthTokens, this.getCompactGrowthOverride(key));
  }

  /** @description Set the instance-wide growth threshold (from General). Stored explicitly, so a chosen value is durable whatever the default becomes. Debounced. */
  async setCompactGrowthGlobalDefault(tokens: number): Promise<void> {
    if (this.state.compactGrowthTokens === tokens) return;
    this.state.compactGrowthTokens = tokens;
    this.scheduleSave();
  }

  /** @description Set the topic's own growth threshold (from a regular topic); a present value wins over the default. Debounced. */
  async setCompactGrowthOverride(key: SessionKey, tokens: number): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (this.state.compactGrowthOverrides?.[k] === tokens) return;
      (this.state.compactGrowthOverrides ??= {})[k] = tokens;
      this.scheduleSave();
    });
  }

  getCompactIdleMinutesOverride(key: SessionKey): number | undefined {
    const minutes = this.state.compactIdleMinutesOverrides?.[keyToString(key)];
    return minutes !== undefined && Number.isInteger(minutes) && minutes >= 0 && minutes <= maxUserIdleCompactionMinutes ? minutes : undefined;
  }

  async setCompactIdleMinutesOverride(key: SessionKey, minutes: number | null): Promise<void> {
    await this.setTopicChoiceOverride<'compactIdleMinutesOverrides', number>('compactIdleMinutesOverrides', key, minutes, this.state);
  }

  getCompactContextCapOverride(key: SessionKey): number | undefined {
    const tokens = this.state.compactContextCapOverrides?.[keyToString(key)];
    return tokens !== undefined && Number.isInteger(tokens) && tokens >= minContextCapTokens && tokens <= maxContextCapTokens ? tokens : undefined;
  }

  async setCompactContextCapOverride(key: SessionKey, tokens: number | null): Promise<void> {
    await this.setTopicChoiceOverride<'compactContextCapOverrides', number>('compactContextCapOverrides', key, tokens, this.state);
  }

  /** Drop all six together, including choices hidden by the current backend. */
  async clearCompactionOverrides(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      for (const field of ['compactIdleMinutesOverrides', 'compactContextCapOverrides', 'compactOnIdleOverrides',
        'compactGrowthOverrides', 'compactSummaryOverrides', 'compactSelfReviewOverrides'] as const) {
        const choices = this.state[field];
        if (!choices || !(k in choices)) continue;
        delete choices[k];
        if (!Object.keys(choices).length) delete this.state[field];
        this.scheduleSave();
      }
    });
  }

  // ── compact-on-idle per-thread bookkeeping (the countdown's restart guard) ──

  /**
   * @description `key`'s persisted compact-on-idle instants, with every absent
   * field read back as `0`. `0` is the explicit "no history" value both readers
   * rely on: the arming path takes it as "use the full idle window" and the fire
   * guard's `lastTurnEndAt > lastCompactionAt` as "nothing to compress" — so a
   * pre-feature state file behaves exactly like an untracked thread.
   *
   * All zeros are ALSO returned whenever the entry does not belong to the thread's
   * CURRENT agent session (a different `sessionId`, or either id unknown): the
   * instants describe one session's context, so a session swap must reset the
   * marker, and deciding that here — rather than in a teardown handler — makes it
   * true regardless of which lifecycle events fired (a killed process emits none).
   * Unknown-means-zero is conservative in the right direction: at worst the topic
   * waits one more full idle window.
   */
  getCompactIdleTracking(key: SessionKey): {
    lastActivityAt: number;
    lastTurnEndAt: number;
    lastCompactionAt: number;
    lastHeldMarkAt: number;
    isHeldMarkAnnounced?: boolean;
    isLastCompactionFailed?: boolean;
    uncompactedSleepMessageId?: number;
    /** The user-idle mark's clock (see {@link CompactIdleTrackingEntry.lastPersonActivityAt}); `0` = not known. */
    lastPersonActivityAt: number;
    /** `null`: no turn since the last compaction has been read yet (the context sizes have no zero: 0 tokens is no reading). */
    baselineContextTokens: number | null;
    lastContextTokens: number | null;
  } {
    const k = keyToString(key);
    const entry = this.state.compactIdleTracking?.[k];
    const sessionId = this.getAgentSessionId(k);
    if (!entry || !sessionId || entry.sessionId !== sessionId) {
      return { lastActivityAt: 0, lastTurnEndAt: 0, lastCompactionAt: 0, lastHeldMarkAt: 0, lastPersonActivityAt: 0, baselineContextTokens: null, lastContextTokens: null };
    }
    return {
      lastActivityAt: entry.lastActivityAt ?? 0,
      lastTurnEndAt: entry.lastTurnEndAt ?? 0,
      lastCompactionAt: entry.lastCompactionAt ?? 0,
      lastHeldMarkAt: entry.lastHeldMarkAt ?? 0,
      ...(entry.isHeldMarkAnnounced && { isHeldMarkAnnounced: true }),
      ...(entry.isLastCompactionFailed && { isLastCompactionFailed: true }),
      ...(entry.uncompactedSleepMessageId && { uncompactedSleepMessageId: entry.uncompactedSleepMessageId }),
      lastPersonActivityAt: entry.lastPersonActivityAt ?? 0,
      baselineContextTokens: entry.baselineContextTokens ?? null,
      lastContextTokens: entry.lastContextTokens ?? null,
    };
  }

  /**
   * @description Stamp `key`'s last REAL activity — the instant the idle
   * countdown is measured from. Called on every agent output chunk, so the write
   * is COARSE: the in-memory value is always assigned (readers are exact), but a
   * save is scheduled only once the value has moved a full
   * {@link compactIdleTrackingPersistStepMs} past what was last persisted. The
   * assigned value also rides along for free on the next save the ~10s
   * {@link touchHeartbeat} loop schedules, so the coarse step costs nothing in
   * correctness — at worst the persisted stamp trails the live one by under a
   * minute, against a 55-minute threshold.
   */
  noteCompactIdleActivity(key: SessionKey, now: number = Date.now()): void {
    this.stampCompactIdleTracking(key, 'lastActivityAt', now);
  }

  /**
   * @description Stamp that a PERSON wrote to `key`'s conversation now: the user-idle mark's clock
   * ({@link CompactIdleTrackingEntry.lastPersonActivityAt}). Rare — a person's message, not an output chunk — so it always
   * schedules a save: a restart must keep the clock.
   */
  noteCompactIdlePersonActivity(key: SessionKey, now: number = Date.now()): void {
    const k = keyToString(key);
    const sessionId = this.getAgentSessionId(k);
    if (!sessionId) return; // the entry the conversation's session will get starts with its own moment — see `createCompactIdleEntry`
    const tracking = (this.state.compactIdleTracking ??= {});
    const existing = tracking[k];
    const entry = existing?.sessionId === sessionId ? existing : this.createCompactIdleEntry(sessionId, now);
    entry.lastPersonActivityAt = now;
    tracking[k] = entry;
    this.scheduleSave();
  }

  /**
   * @description Stamp agent output or a completed json-stream turn for `key` — the proof
   * there is something to compress (the fire guard compares this against
   * `lastCompactionAt`). Same per-chunk call frequency and therefore the same
   * coarse-save rule as {@link noteCompactIdleActivity}.
   */
  noteCompactIdleTurnEnd(key: SessionKey, now: number = Date.now()): void {
    this.stampCompactIdleTracking(key, 'lastTurnEndAt', now);
  }

  /**
   * @description Stamp that `key` was just compacted (any trigger: manual
   * `/compact`, the F1 tool, an F2 idle fire), closing the fire guard until the
   * next turn produces output. Rare, so it always schedules a save — persisting it
   * is what stops a restart from re-compacting a session nothing has touched
   * since.
   */
  async setCompactIdleCompactedAt(key: SessionKey, now: number = Date.now()): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const sessionId = this.getAgentSessionId(k);
      if (!sessionId) return; // nothing to bind the marker to — see `getAgentSessionId`
      const tracking = (this.state.compactIdleTracking ??= {});
      const existing = tracking[k];
      // A stamp under a DIFFERENT session starts the entry fresh: the previous
      // session's instants describe a context this one no longer has.
      const base: CompactIdleTrackingEntry = existing?.sessionId === sessionId ? existing : this.createCompactIdleEntry(sessionId, now);
      // The context sizes of before the compaction are no longer the conversation's: the next turn that ends starts the baseline over.
      const { baselineContextTokens: droppedBaseline, lastContextTokens: droppedLast, isLastCompactionFailed: droppedFailure, ...kept } = base;
      tracking[k] = { ...kept, sessionId, lastCompactionAt: now };
      this.scheduleSave();
    });
  }

  /**
   * @description Record what was read at the end of a turn of `key`: the context size after it (`lastContextTokens`, the growth's
   * upper end) and, when the conversation had no baseline, the size its epoch's FIRST model call saw (`firstCallContextTokens`, `null`
   * while it cannot be told). The baseline is then that figure; one that is already there stays, unless a compaction the bot did not
   * issue replaced the epoch since the last reading (`isNewEpoch`) or the context is now smaller than it — it is replaced or dropped
   * to be read from the new epoch; a RECHECK (`isBaselineRecheck`, the first call read again beside a baseline) replaces it with a
   * figure that was read and keeps it when none was ({@link getContextBaselineAfterReading}). Rare — once per turn — so it always
   * schedules a save: a restart must keep the baseline.
   */
  noteCompactIdleContext(key: SessionKey, reading: { lastContextTokens: number; firstCallContextTokens: number | null; isNewEpoch?: boolean; isBaselineRecheck?: boolean }): void {
    const k = keyToString(key);
    const sessionId = this.getAgentSessionId(k);
    if (!sessionId) return; // nothing to bind the figures to — see `getAgentSessionId`
    const tracking = (this.state.compactIdleTracking ??= {});
    const existing = tracking[k];
    const entry: CompactIdleTrackingEntry = existing?.sessionId === sessionId ? existing : this.createCompactIdleEntry(sessionId, Date.now());
    const baseline = getContextBaselineAfterReading({
      baselineContextTokens: entry.baselineContextTokens ?? null,
      lastContextTokens: reading.lastContextTokens,
      firstCallContextTokens: reading.firstCallContextTokens,
      isNewEpoch: reading.isNewEpoch ?? false,
      isBaselineRecheck: reading.isBaselineRecheck ?? false,
    });
    if (reading.isNewEpoch) delete entry.isLastCompactionFailed;
    if (baseline === null) delete entry.baselineContextTokens;
    else entry.baselineContextTokens = baseline;
    entry.lastContextTokens = reading.lastContextTokens;
    tracking[k] = entry;
    this.scheduleSave();
  }

  /**
   * @description Stamp that the idle mark of `key` found its process working and forwent the compaction (see
   * {@link CompactIdleTrackingEntry.lastHeldMarkAt}). Rare — once per held idle period — so it always schedules a save: a
   * restart right after must still know the mark was spent. Returns the session that owns the stamp.
   */
  async setCompactIdleMarkHeldAt(key: SessionKey, now: number = Date.now(), isHeldMarkAnnounced = false): Promise<string | undefined> {
    const k = keyToString(key);
    return this.withLock(key, async () => {
      const sessionId = this.getAgentSessionId(k);
      if (!sessionId) return; // nothing to bind the marker to — see `getAgentSessionId`
      const tracking = (this.state.compactIdleTracking ??= {});
      const existing = tracking[k];
      const base = existing?.sessionId === sessionId ? existing : this.createCompactIdleEntry(sessionId, now);
      tracking[k] = { ...base, sessionId, lastHeldMarkAt: now, isHeldMarkAnnounced };
      this.scheduleSave();
      return sessionId;
    });
  }

  /** A refused send leaves the mark spent. Only its own pause still needs a sleep explanation. */
  async noteHeldNoticeFailure(key: SessionKey, sessionId: string, heldAt: number): Promise<void> {
    const k = keyToString(key);
    const entry = this.state.compactIdleTracking?.[k];
    if (entry?.sessionId !== sessionId || this.getAgentSessionId(k) !== sessionId || entry.lastHeldMarkAt !== heldAt) return;
    entry.isHeldMarkAnnounced = false;
    this.scheduleSave();
    await this.flush();
  }

  /** A newer compaction or a session change can overtake the result. */
  noteCompactIdleFailure(key: SessionKey, attemptedAt: number): void {
    const k = keyToString(key);
    const entry = this.state.compactIdleTracking?.[k];
    if (!entry || entry.sessionId !== this.getAgentSessionId(k) || entry.lastCompactionAt !== attemptedAt) return;
    entry.isLastCompactionFailed = true;
    this.scheduleSave();
  }

  /** A paced send can finish after /new. Never carry its id into the new conversation. */
  noteUncompactedSleepMessage(key: SessionKey, sessionId: string, messageId: number): void {
    const k = keyToString(key);
    if (sessionId !== this.getAgentSessionId(k)) return;
    const tracking = (this.state.compactIdleTracking ??= {});
    if (tracking[k]?.sessionId !== sessionId) tracking[k] = this.createCompactIdleEntry(sessionId, Date.now());
    tracking[k].uncompactedSleepMessageId = messageId;
    this.scheduleSave();
  }

  /**
   * @description Drop `key`'s compact-on-idle bookkeeping (session teardown:
   * `/new`, `/quit`, unbind). Deliberately a full delete rather than a reset —
   * with no entry the next session start finds `lastActivityAt === 0` and gets
   * the FULL idle window, which is exactly the wanted behaviour for a fresh
   * session, so no special case is needed on the start path. The whole map is
   * dropped once empty so an idle bot leaves a clean `state.json`.
   */
  async clearCompactIdleTracking(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    this.compactIdleTrackingSavedAt.delete(k);
    await this.withLock(key, async () => {
      if (!this.state.compactIdleTracking?.[k]) return;
      delete this.state.compactIdleTracking[k];
      if (Object.keys(this.state.compactIdleTracking).length === 0) {
        delete this.state.compactIdleTracking;
      }
      this.scheduleSave();
    });
  }

  /**
   * Assign one high-frequency compact-on-idle stamp in memory and schedule a save
   * only past the coarse step (see {@link noteCompactIdleActivity}). Synchronous
   * (no key lock) on purpose: it runs on the output hot path, and a single-field
   * assignment cannot interleave with another write the way a read-modify-write
   * of a whole record can.
   */
  private stampCompactIdleTracking(
    key: SessionKey,
    field: 'lastActivityAt' | 'lastTurnEndAt',
    now: number,
  ): void {
    const k = keyToString(key);
    const sessionId = this.getAgentSessionId(k);
    if (!sessionId) return; // nothing to bind the marker to — see `getAgentSessionId`
    const tracking = (this.state.compactIdleTracking ??= {});
    const existing = tracking[k];
    // A stamp under a DIFFERENT session REPLACES the entry rather than merging
    // into it — the old session's instants must not survive the swap.
    const isFreshSession = !existing || existing.sessionId !== sessionId;
    const entry: CompactIdleTrackingEntry = existing && !isFreshSession ? existing : this.createCompactIdleEntry(sessionId, now);
    tracking[k] = entry;
    entry[field] = now;
    // A fresh session's first stamp always persists, so the new binding reaches
    // disk instead of waiting out the coarse step behind a stale one.
    const savedAt = isFreshSession ? 0 : this.compactIdleTrackingSavedAt.get(k) ?? 0;
    if (now - savedAt < compactIdleTrackingPersistStepMs) return;
    this.compactIdleTrackingSavedAt.set(k, now);
    this.scheduleSave();
  }

  /**
   * A new entry for `sessionId`, made at `now`: its person clock starts at that moment
   * ({@link CompactIdleTrackingEntry.lastPersonActivityAt}) — a session nobody has written to yet (a scheduled run started it) is
   * due one window after it started, never at once and never never.
   */
  private createCompactIdleEntry(sessionId: string, now: number): CompactIdleTrackingEntry {
    return { sessionId, lastPersonActivityAt: now };
  }

  /**
   * The thread's CURRENT agent session id — `claudeSessionId` else
   * `opencodeSessionId` from the persisted {@link AgentData} — or `undefined` when
   * the thread has neither. A raw `/terminal` shell has no session id and cannot be
   * compacted anyway, so "no id" means the compact-on-idle marker has nothing to
   * bind to: reads return zeros and stamps are skipped, keeping `state.json` clean.
   */
  private getAgentSessionId(keyStr: string): string | undefined {
    const agent = this.state.agents[keyStr];
    return agent?.claudeSessionId ?? agent?.opencodeSessionId;
  }

  // ── limit auto-continue toggle (`/limits_autoswitch`, alias `/auto_continue_limits`) ──

  /**
   * @description The instance-wide limit-auto-continue default (driven from the
   * General topic). ON when unset — the auto-resume was unconditional before the
   * toggle, so the default must preserve it.
   */
  getAutoContinueOnLimitGlobalDefault(): boolean {
    return this.state.autoContinueOnLimitEnabled ?? true;
  }

  /**
   * @description The per-thread limit-auto-continue override, or `undefined` when
   * the thread follows the instance default. A present value (true OR false) wins.
   */
  getAutoContinueOnLimitOverride(key: SessionKey): boolean | undefined {
    return this.state.autoContinueOnLimitOverrides?.[keyToString(key)];
  }

  /**
   * @description Whether limit auto-continue is effectively enabled for `key`: the
   * per-thread override if set, else the instance default (ON when unset).
   */
  checkIsAutoContinueOnLimitEnabled(key: SessionKey): boolean {
    return resolveAutoContinueOnLimitEnabled(
      this.state.autoContinueOnLimitEnabled,
      this.getAutoContinueOnLimitOverride(key),
    );
  }

  /**
   * @description Set the instance-wide limit-auto-continue default (from General).
   * Stored EXPLICITLY as a boolean (incl. `false`) so a «Disable» is durable and
   * distinguishable from "never set" (which reads back as the ON default) —
   * mirrors {@link setCompactOnIdleGlobalDefault}. Debounced (a preference, not
   * crash-critical).
   */
  async setAutoContinueOnLimitGlobalDefault(enabled: boolean): Promise<void> {
    if (this.state.autoContinueOnLimitEnabled === enabled) return;
    this.state.autoContinueOnLimitEnabled = enabled;
    this.scheduleSave();
  }

  /**
   * @description Set the per-thread limit-auto-continue override (from a regular
   * topic). Stored explicitly (a present true/false wins over the global
   * default); the map is created lazily on the first override, so an all-default
   * instance leaves a clean `state.json`. Debounced.
   */
  async setAutoContinueOnLimitOverride(key: SessionKey, enabled: boolean | null): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (enabled === null) {
        this.dropToggleOverride(this.state.autoContinueOnLimitOverrides, k, () => { delete this.state.autoContinueOnLimitOverrides; });
        return;
      }
      if (this.state.autoContinueOnLimitOverrides?.[k] === enabled) {
        return;
      }
      (this.state.autoContinueOnLimitOverrides ??= {})[k] = enabled;
      this.scheduleSave();
    });
  }

  /** Remove one thread's override from a toggle map (`null` enabled = back to the instance default); drops an emptied map. */
  private dropToggleOverride(map: Record<string, boolean> | undefined, k: string, dropMap: () => void): void {
    if (!map || !(k in map)) return;
    delete map[k];
    if (Object.keys(map).length === 0) dropMap();
    this.scheduleSave();
  }

  /**
   * Set one topic's own choice in an optional `state.json` map of such choices (`field` of `this.state`, keyed by {@link SessionKey}
   * string), or, with `null`, drop it — the map with its last entry. Under the topic's lock, saved debounced; writing the value
   * already stored is no write. ONE body for the choice-typed overrides (`/question_wait`, `/limits_reminders`, `/topic_status`),
   * so they can never drift apart; the boolean toggles keep {@link dropToggleOverride}.
   */
  private async setTopicChoiceOverride<TField extends string, TChoice>(
    field: TField,
    key: SessionKey,
    choice: TChoice | null,
    overrides: Partial<Record<TField, Record<string, TChoice>>>,
  ): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const map = overrides[field];
      if (choice === null) {
        if (!map || !(k in map)) return;
        delete map[k];
        if (Object.keys(map).length === 0) delete overrides[field];
        this.scheduleSave();
        return;
      }
      if (map?.[k] === choice) return;
      const target = map ?? {};
      target[k] = choice;
      overrides[field] = target;
      this.scheduleSave();
    });
  }

  // ── «Bot skills» switch (`/bot_skills`) ──

  /**
   * @description The General value of the switch, or `undefined` while General never chose (then `settings.json` and the
   * built-in ON apply: `utils/botSkills.ts` holds the whole precedence).
   */
  getBotSkillsGlobalValue(): boolean | undefined {
    return this.state.botSkillsEnabled;
  }

  /** @description The topic's own choice, or `undefined` when it follows General. A present value (true OR false) wins. */
  getBotSkillsOverride(key: SessionKey): boolean | undefined {
    return this.state.botSkillsOverrides?.[keyToString(key)];
  }

  /**
   * @description Set the General value (from General). Stored EXPLICITLY (`false` included), so a choice is durable and stays
   * distinguishable from «never chose», which lets `settings.json` decide. Debounced.
   */
  async setBotSkillsGlobalValue(enabled: boolean): Promise<void> {
    if (this.state.botSkillsEnabled === enabled) return;
    this.state.botSkillsEnabled = enabled;
    this.scheduleSave();
  }

  /** @description Set the topic's own choice (`null` = follow General again; an emptied map is dropped). Debounced. */
  async setBotSkillsOverride(key: SessionKey, enabled: boolean | null): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (enabled === null) {
        this.dropToggleOverride(this.state.botSkillsOverrides, k, () => { delete this.state.botSkillsOverrides; });
        return;
      }
      if (this.state.botSkillsOverrides?.[k] === enabled) return;
      (this.state.botSkillsOverrides ??= {})[k] = enabled;
      this.scheduleSave();
    });
  }

  // ── The question withdrawal time (`/question_wait`) ──

  /** @description The topic's own hours until an unanswered question is withdrawn (`0` = never), or `undefined` when it follows General (a value out of range counts as none). */
  getQuestionWithdrawOverride(key: SessionKey): number | undefined {
    const hours = this.state.questionWithdrawOverrides?.[keyToString(key)];
    return checkIsQuestionWithdrawHours(hours) ? hours : undefined;
  }

  /** @description Set the topic's own hours (`null` = follow General again; an emptied map is dropped). Debounced. */
  async setQuestionWithdrawOverride(key: SessionKey, hours: number | null): Promise<void> {
    await this.setTopicChoiceOverride<'questionWithdrawOverrides', number>('questionWithdrawOverrides', key, hours, this.state);
  }

  // ── The limit reminders (`/limits_reminders`) and the accounts notes (`limitNotes/`) ──

  /** @description The topic's own limit-reminder interval (`0` = Off), or `undefined` when it follows the instance value (a value no choice names counts as none). */
  getLimitRemindersOverride(key: SessionKey): LimitReminderChoice | undefined {
    const choice = this.state.limitRemindersOverrides?.[keyToString(key)];
    return checkIsLimitReminderChoice(choice) ? choice : undefined;
  }

  /** @description Set the topic's own limit-reminder interval (`null` = follow the instance value again; an emptied map is dropped). Debounced. */
  async setLimitRemindersOverride(key: SessionKey, choice: LimitReminderChoice | null): Promise<void> {
    await this.setTopicChoiceOverride<'limitRemindersOverrides', LimitReminderChoice>('limitRemindersOverrides', key, choice, this.state);
  }

  /**
   * @description What the bot remembers of `key`'s accounts notes ({@link StateV1.limitNotes}), or `undefined` when nothing valid is
   * stored. A copy; a field of the wrong type (a hand-edited file) counts as absent.
   */
  getLimitNoteRecord(key: SessionKey): LimitNoteRecord | undefined {
    const stored = this.state.limitNotes?.[keyToString(key)];
    return stored === undefined ? undefined : getValidLimitNoteRecord(stored);
  }

  /**
   * @description Replace `key`'s note record (`null`, or a record with nothing valid in it, drops it and, with the last entry, the
   * map). Synchronous in memory — the caller reads the record, works out the next one and writes it in one tick, so two
   * recordings never interleave — and saved debounced.
   */
  setLimitNoteRecord(key: SessionKey, record: LimitNoteRecord | null): void {
    const k = keyToString(key);
    const clean = record === null ? undefined : getValidLimitNoteRecord(record);
    if (clean === undefined) {
      if (this.dropOptionalMapEntry('limitNotes', k)) this.scheduleSave();
      return;
    }
    (this.state.limitNotes ??= {})[k] = clean;
    this.scheduleSave();
  }

  /**
   * @description The agent of `key` lost its context (a fresh session, a stop, `/clear`, a completed compaction, a lost
   * transcript): it no longer holds the picture its last note showed, so the next summary is «changed» whatever it was. Clears the
   * fingerprint ONLY — the time of the last note and of the last `claude_profiles` call keep the reminder clock, so a fresh context
   * is never a reason for an early reminder. No-op (no save) without a fingerprint.
   */
  clearLimitNoteFingerprint(key: SessionKey): void {
    const record = this.getLimitNoteRecord(key);
    if (record?.fingerprint === undefined) return;
    const { fingerprint: _forgotten, ...rest } = record;
    this.setLimitNoteRecord(key, rest);
  }

  // ── The status marks of a topic's name (`/topic_status`) ──

  /** @description The topic's own set of status switches, or `undefined` when it follows the instance value (a set that is not whole booleans counts as none). */
  getTopicStatusOverride(key: SessionKey): TopicStatusPrefs | undefined {
    const stored = this.state.topicStatusOverrides?.[keyToString(key)];
    return stored !== undefined && topicIndicatorSwitches.every((name) => typeof stored[name] === 'boolean') ? { ...stored } : undefined;
  }

  /** @description Set the topic's own set of status switches (`null` = follow the instance value again; an emptied map is dropped). Debounced. */
  async setTopicStatusOverride(key: SessionKey, prefs: TopicStatusPrefs | null): Promise<void> {
    // A copy: the stored set is never the caller's object, and it never equals the one stored before, so a set always writes.
    await this.setTopicChoiceOverride<'topicStatusOverrides', TopicStatusPrefs>('topicStatusOverrides', key, prefs === null ? null : { ...prefs }, this.state);
  }

  // ── The cap on tracker task agents (`/task_agents`) and its wait list ──

  /** @description The General value of the cap (`0` = no limit), or `undefined` while General never chose (then `settings.json` and the built-in default apply). */
  getTaskAgentsMaxConcurrentGlobalValue(): number | undefined {
    return this.state.taskAgentsMaxConcurrent;
  }

  /** @description Set the General value (from General). Stored explicitly (`0` included), so it stays distinguishable from «never chose». Debounced. */
  async setTaskAgentsMaxConcurrentGlobalValue(maxConcurrent: number): Promise<void> {
    if (this.state.taskAgentsMaxConcurrent === maxConcurrent) return;
    this.state.taskAgentsMaxConcurrent = maxConcurrent;
    this.scheduleSave();
  }

  /** @description The tracker conversations waiting for a slot, oldest first (a copy). */
  getTaskAgentWaitList(): TaskAgentWaitEntry[] {
    return (this.state.taskAgentWaitList ?? []).map((entry) => ({ ...entry }));
  }

  /** @description Replace the wait list (an empty one drops the field, so an idle bot leaves a clean `state.json`). Debounced: the caller flushes where a restart right after must not lose it. */
  setTaskAgentWaitList(waitList: readonly TaskAgentWaitEntry[]): void {
    if (waitList.length === 0) delete this.state.taskAgentWaitList;
    else this.state.taskAgentWaitList = waitList.map((entry) => ({ ...entry }));
    this.scheduleSave();
  }

  /** @description The tracker conversations' priorities by conversation key (a copy). */
  getTrackerPriorities(): Record<string, StoredTrackerPriority> {
    return Object.fromEntries(Object.entries(this.state.trackerPriorities ?? {}).map(([conversationKey, priority]) => [conversationKey, { ...priority }]));
  }

  /** @description Replace the priorities (none drops the field). Debounced: the caller flushes where a restart right after must not lose them. */
  setTrackerPriorities(priorities: Readonly<Record<string, StoredTrackerPriority>>): void {
    const entries = Object.entries(priorities);
    if (entries.length === 0) delete this.state.trackerPriorities;
    else this.state.trackerPriorities = Object.fromEntries(entries.map(([conversationKey, priority]) => [conversationKey, { ...priority }]));
    this.scheduleSave();
  }

  // ── Claude account auto-switch on a usage limit (`/account`) ──

  /** The instance-wide auto-switch default (driven from General). ON when unset; an explicit OFF is stored and kept. */
  getClaudeAutoSwitchOnLimitGlobalDefault(): boolean {
    return this.state.claudeAutoSwitchOnLimitEnabled ?? true;
  }

  /** The per-thread auto-switch override, or `undefined` when the thread follows the instance default. */
  getClaudeAutoSwitchOnLimitOverride(key: SessionKey): boolean | undefined {
    return this.state.claudeAutoSwitchOnLimitOverrides?.[keyToString(key)];
  }

  /** Whether the bot may move `key` to another Claude account by itself when its own hits a usage limit. */
  checkIsClaudeAutoSwitchOnLimitEnabled(key: SessionKey): boolean {
    return resolveClaudeAutoSwitchOnLimitEnabled(
      this.state.claudeAutoSwitchOnLimitEnabled,
      this.getClaudeAutoSwitchOnLimitOverride(key),
    );
  }

  /** Set the instance-wide auto-switch default (from General); stored explicitly, like {@link setAutoContinueOnLimitGlobalDefault}. */
  async setClaudeAutoSwitchOnLimitGlobalDefault(enabled: boolean): Promise<void> {
    if (this.state.claudeAutoSwitchOnLimitEnabled === enabled) return;
    this.state.claudeAutoSwitchOnLimitEnabled = enabled;
    this.scheduleSave();
  }

  /** Set the per-thread auto-switch override (from a regular topic; `null` = follow the instance default again); the map is created on the first override. */
  async setClaudeAutoSwitchOnLimitOverride(key: SessionKey, enabled: boolean | null): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (enabled === null) {
        this.dropToggleOverride(this.state.claudeAutoSwitchOnLimitOverrides, k, () => { delete this.state.claudeAutoSwitchOnLimitOverrides; });
        return;
      }
      if (this.state.claudeAutoSwitchOnLimitOverrides?.[k] === enabled) return;
      (this.state.claudeAutoSwitchOnLimitOverrides ??= {})[k] = enabled;
      this.scheduleSave();
    });
  }

  // ── the local speech engine's install message (`/stt`) ──

  getSttInstallProgressMessage(): SttInstallProgressMessage | null {
    const message = this.state.sttInstallProgress;
    if (!message || typeof message.threadKey !== 'string' || !Number.isInteger(message.messageId)) return null;
    return { threadKey: message.threadKey, messageId: message.messageId, ...(message.shouldEnableOnDone === true ? { shouldEnableOnDone: true } : {}) };
  }

  /** Remember (or, with `null`, forget) the message an install job edits. */
  async setSttInstallProgressMessage(message: SttInstallProgressMessage | null): Promise<void> {
    if (message === null) delete this.state.sttInstallProgress;
    else this.state.sttInstallProgress = message;
    await this.flush();
  }

  // ── automatic updates (`selfUpdate/`) ──

  /** The engine's record; an empty one when nothing was recorded yet. */
  getSelfUpdateRecord(): SelfUpdateRecord {
    return this.state.selfUpdate ?? {};
  }

  /** Replace the engine's record. Debounced; the engine flushes where a restart right after must not lose it. */
  setSelfUpdateRecord(record: SelfUpdateRecord): void {
    this.state.selfUpdate = record;
    this.scheduleSave();
  }

  getLastRunVersion(): LastRunVersion | undefined {
    return this.state.lastRunVersion;
  }

  /** Record the version this boot runs. Flushed at once: the next boot compares against it. */
  async setLastRunVersion(lastRun: LastRunVersion): Promise<void> {
    this.state.lastRunVersion = lastRun;
    await this.flush();
  }

  // ── the last voice note (`/doctor`) ──

  getLastVoiceOutcome(): VoiceOutcomeRecord | undefined {
    return this.state.lastVoiceOutcome;
  }

  /** Replace the record of the last voice note. Debounced: losing it to a crash costs only `/doctor` a line. */
  setLastVoiceOutcome(record: VoiceOutcomeRecord): void {
    this.state.lastVoiceOutcome = record;
    this.scheduleSave();
  }

  // ── the fallback chain (`/fallback`) ──

  /** The chain as persisted, validated entry by entry; `[]` when none was set. */
  getFallbackChain(): FallbackChainEntry[] {
    return normaliseFallbackChain(this.state.fallbackChain);
  }

  /** Replace the chain (an empty one is removed from the file). Flushed at once: the picker re-reads it right after. */
  async setFallbackChain(chain: readonly FallbackChainEntry[]): Promise<void> {
    const next = normaliseFallbackChain(chain);
    if (next.length === 0) delete this.state.fallbackChain;
    else this.state.fallbackChain = next;
    await this.flush();
  }

  /** The limit marks of OpenCode models (`buildOpenCodeLimitKey`: `provider/model`, `<login>:provider/model` → ISO instant), expired ones included. */
  getOpenCodeModelLimits(): Readonly<Record<string, string>> {
    return this.state.openCodeModelLimits ?? {};
  }

  getOpenCodeModelLimitedUntil(label: string): string | undefined {
    return this.state.openCodeModelLimits?.[label];
  }

  /** The picked OpenCode accounts that wait, each with its conversation. */
  listOpenCodeWaitingMoves(): Array<{ key: SessionKey; to: OpenCodeAccountTarget }> {
    return Object.entries(this.state.openCodeWaitingMoves ?? {}).flatMap(([keyStr, to]) => {
      const key = tryKeyFromString(keyStr);
      return key === null ? [] : [{ key, to }];
    });
  }

  /** The picked OpenCode account that waits in the conversation (`null`: none any more). Debounced. */
  setOpenCodeWaitingMove(key: SessionKey, to: OpenCodeAccountTarget | null): void {
    const keyStr = keyToString(key);
    if (to !== null) (this.state.openCodeWaitingMoves ??= {})[keyStr] = to;
    else if (!this.dropOptionalMapEntry('openCodeWaitingMoves', keyStr)) return;
    this.scheduleSave();
  }

  /** Mark an OpenCode model limited until the instant (`null` clears). Debounced. */
  setOpenCodeModelLimitedUntil(label: string, limitedUntil: string | null): void {
    if (limitedUntil === null) {
      if (!this.state.openCodeModelLimits?.[label]) return;
      delete this.state.openCodeModelLimits[label];
      if (Object.keys(this.state.openCodeModelLimits).length === 0) delete this.state.openCodeModelLimits;
    } else {
      (this.state.openCodeModelLimits ??= {})[label] = limitedUntil;
    }
    this.scheduleSave();
  }

  /** The recorded sign-in kind and usage of an OpenCode provider the poller has seen (`utils/openCodeUsage.ts`). */
  getOpenCodeProviderUsage(providerId: string): OpenCodeProviderUsageRecord | undefined {
    return this.state.openCodeProviderUsage?.[providerId];
  }

  /** Store a provider's record (debounced: the poller writes on a timer and on every screen open). */
  setOpenCodeProviderUsage(providerId: string, record: OpenCodeProviderUsageRecord): void {
    (this.state.openCodeProviderUsage ??= {})[providerId] = record;
    this.scheduleSave();
  }

  /** The recorded usage of every named OpenCode login (`utils/openCodeProfiles.ts`), by its id. */
  getOpenCodeAccountUsages(): Readonly<Record<string, OpenCodeAccountUsageRecord>> {
    return this.state.openCodeAccountUsage ?? {};
  }

  /** Store a named login's record (debounced, like {@link setOpenCodeProviderUsage}). */
  setOpenCodeAccountUsage(id: string, record: OpenCodeAccountUsageRecord): void {
    (this.state.openCodeAccountUsage ??= {})[id] = record;
    this.scheduleSave();
  }

  /** Drop a removed named login's record. */
  deleteOpenCodeAccountUsage(id: string): void {
    if (!this.state.openCodeAccountUsage?.[id]) return;
    delete this.state.openCodeAccountUsage[id];
    if (Object.keys(this.state.openCodeAccountUsage).length === 0) delete this.state.openCodeAccountUsage;
    this.scheduleSave();
  }

  /** The operator's names for OpenCode's own sign-in store accounts, by provider id. */
  getOpenCodeDefaultLabels(): Readonly<Record<string, string>> {
    return this.state.openCodeDefaultLabels ?? {};
  }

  /** Name a store account; `null` (or its provider id) gives it back its provider id as its name. Flushed at once: the operator just typed it. */
  async setOpenCodeDefaultLabel(providerId: string, label: string | null): Promise<void> {
    if (label === null || label === providerId) {
      if (!this.state.openCodeDefaultLabels?.[providerId]) return;
      delete this.state.openCodeDefaultLabels[providerId];
      if (Object.keys(this.state.openCodeDefaultLabels).length === 0) delete this.state.openCodeDefaultLabels;
    } else {
      (this.state.openCodeDefaultLabels ??= {})[providerId] = label;
    }
    await this.flush();
  }

  // ── Claude account profiles (`/account`) ──

  /** The added profiles by name — `default` is never among them (its hidden record is `getClaudeProfileInfo`'s). */
  getClaudeProfileRecords(): Readonly<Record<string, ClaudeProfileRecord>> {
    const records: Record<string, ClaudeProfileRecord> = {};
    for (const [name, record] of Object.entries(this.state.claudeProfiles ?? {})) {
      if (name !== defaultClaudeProfileName) records[name] = record;
    }
    return records;
  }

  /** An ADDED profile's record; `undefined` for an unknown name and for `default`. */
  getClaudeProfileRecord(name: string): ClaudeProfileRecord | undefined {
    return name === defaultClaudeProfileName ? undefined : this.state.claudeProfiles?.[name];
  }

  /** The names the resolver treats as known: the added profiles (`default` is implicit). */
  getClaudeProfileNames(): Set<string> {
    return new Set(Object.keys(this.getClaudeProfileRecords()));
  }

  /** What is known about ANY profile, `default` included (its probe result, usage snapshot, limit mark). */
  getClaudeProfileInfo(name: string): ClaudeProfileRecord | undefined {
    return this.state.claudeProfiles?.[name];
  }

  /** Every record, the hidden `default` one included — the usage ranking's input. */
  getAllClaudeProfileInfos(): Readonly<Record<string, ClaudeProfileRecord>> {
    return this.state.claudeProfiles ?? {};
  }

  /**
   * @description Store a profile's usage snapshot (debounced: a stream frame may update it every API request).
   * `default` gets its hidden record on first write; an unknown added name is ignored (removed meanwhile).
   */
  setClaudeProfileUsage(name: string, usage: ClaudeUsageSnapshot): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    record.usage = usage;
    this.scheduleSave();
  }

  /** The limit mark (`null` clears it) and when it was set ({@link ClaudeProfileRecord.limitedAt}); same record rules as the usage. Debounced. */
  setClaudeProfileLimitedUntil(name: string, limitedUntil: string | null): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    if (limitedUntil === null) {
      delete record.limitedUntil;
      delete record.limitedAt;
    } else if (record.limitedUntil !== limitedUntil) {
      record.limitedUntil = limitedUntil;
      record.limitedAt = new Date().toISOString();
    }
    this.scheduleSave();
  }

  /**
   * The CLI's refusal of the account (`null` ends it; see {@link ClaudeProfileRecord.authRefusal}); same record rules as the usage.
   * Flushed at once, not debounced: the next conversation's launch reads it, and a refusal lost to a crash would send the
   * conversations after a restart back into it.
   */
  async setClaudeProfileAuthRefusal(name: string, refusal: ClaudeAuthRefusal | null): Promise<void> {
    const record = this.touchClaudeProfileInfo(name);
    if (!record || (refusal === null && record.authRefusal === undefined && record.authRefusalEndedByStatusCheck === undefined)) return;
    if (refusal === null) {
      // `null` is a new login or proven recovery: real model output from a later process on the same login stamp ends only
      // signedOut/rejected, never orgDisabled. The caller runs the usable-again admission pass; the old probe's end no longer counts.
      delete record.authRefusal;
      delete record.authRefusalEndedByStatusCheck;
    } else {
      record.authRefusal = refusal;
    }
    await this.flush();
  }

  /**
   * End a bare 401 / 403 refusal because a status check found the account signed in at `atIso` — no sign-in: the end is kept
   * ({@link ClaudeProfileRecord.authRefusalEndedByStatusCheck}) with the refused login, so a repeat of that refusal is held. Flushed at once.
   */
  async endClaudeProfileAuthRefusalByStatusCheck(name: string, atIso: string): Promise<void> {
    const record = this.touchClaudeProfileInfo(name);
    const refusal = record?.authRefusal;
    if (!record || !refusal) return;
    delete record.authRefusal;
    record.authRefusalEndedByStatusCheck = { at: atIso, ...(refusal.login !== undefined ? { login: refusal.login } : {}) };
    await this.flush();
  }

  /** The topic isolation of the last valid `settings.json` (see the persisted field); `null` when none was ever set. */
  getTopicIsolationInForce(): TopicIsolation | null {
    return this.state.topicIsolationInForce ?? null;
  }

  /** Keep the isolation just read. Flushed at once: a crash right after must not forget which topics are closed. */
  async setTopicIsolationInForce(isolation: TopicIsolation): Promise<void> {
    this.state.topicIsolationInForce = isolation;
    await this.flush();
  }

  /** What the operator was told about the Claude accounts (see the persisted field); `undefined` before the first round. */
  getClaudeAccountAlertState(): ClaudeAccountAlertState | undefined {
    return this.state.claudeAccountAlerts;
  }

  /** Keep what the operator was told. Flushed at once: an alert told twice after a crash is what the record exists to prevent. */
  async setClaudeAccountAlertState(alertState: ClaudeAccountAlertState): Promise<void> {
    this.state.claudeAccountAlerts = alertState;
    await this.flush();
  }

  /**
   * Change ONLY the pinned alert of the record as it is now (`null` drops it), never the rest: a post that waited on Telegram must
   * not write back what it read before — a round in between may have told another account. Flushed at once.
   */
  async setClaudeAccountAlertPinnedMessageId(messageId: number | null): Promise<void> {
    const current = this.state.claudeAccountAlerts;
    if (!current || (current.pinnedMessageId ?? null) === messageId) return;
    if (messageId === null) delete current.pinnedMessageId;
    else current.pinnedMessageId = messageId;
    await this.flush();
  }

  /**
   * Keep (`messageId`) or drop (`null`) ONE account's private sign-out message in the record as it is now, never the rest — the send
   * waited on Telegram, and a round in between may have told another account. Flushed at once; nothing when no round has run yet.
   */
  async setClaudeAccountAlertSignOutMessageId(name: string, messageId: number | null): Promise<void> {
    const current = this.state.claudeAccountAlerts;
    if (!current) return;
    const messageIds = { ...(current.signOutMessageIds ?? {}) };
    if (messageId === null) delete messageIds[name];
    else messageIds[name] = messageId;
    if (Object.keys(messageIds).length === 0) delete current.signOutMessageIds;
    else current.signOutMessageIds = messageIds;
    await this.flush();
  }

  /**
   * The conversations waiting for a Claude account that can work (see the persisted field), each with the moment its wait began — its
   * place in the wake queue's order. A wait stored before the moment was kept (a bare key) reads as begun at this store's boot.
   */
  listClaudeAccountWaits(): Array<{ key: SessionKey; sinceMs: number }> {
    return this.readClaudeAccountWaits().flatMap((wait) => {
      const key = tryKeyFromString(wait.key);
      return key === null ? [] : [{ key, sinceMs: wait.sinceMs }];
    });
  }

  /** Whether the conversation waits for a Claude account that can work. */
  checkIsWaitingForClaudeAccount(key: SessionKey): boolean {
    return this.getClaudeAccountWait(key) !== undefined;
  }

  /** The conversation's wait for a Claude account; `undefined` when it waits for none. */
  getClaudeAccountWait(key: SessionKey): ClaudeAccountWaitRecord | undefined {
    const k = keyToString(key);
    return this.readClaudeAccountWaits().find((wait) => wait.key === k);
  }

  /**
   * Mark (`true`, the wait beginning now) or end (`false`) the conversation's wait for a Claude account; a wait already marked keeps the
   * moment it began, and `rule` is added to its own. Flushed at once: a restart must still resume it.
   */
  async setWaitingForClaudeAccount(key: SessionKey, isWaiting: boolean, rule: ClaudeAccountWaitRule = {}): Promise<void> {
    const k = keyToString(key);
    const waits = this.readClaudeAccountWaits();
    const known = waits.find((wait) => wait.key === k);
    if ((known !== undefined) === isWaiting && Object.keys(rule).length === 0) return;
    const others = waits.filter((wait) => wait.key !== k);
    const failedStarts = { ...known?.failedStarts, ...rule.failedStarts };
    const wait: ClaudeAccountWaitRecord = { key: k, sinceMs: known?.sinceMs ?? Date.now(), ...known, ...rule, ...(Object.keys(failedStarts).length === 0 ? {} : { failedStarts }) };
    const next = isWaiting ? [...others, wait] : others;
    if (next.length === 0) delete this.state.claudeAccountWaits;
    else this.state.claudeAccountWaits = next;
    await this.flush();
  }

  /** The conversations a lost OpenCode 2 sign-in stopped, each with its key read. */
  listOpenCodeSignInWaits(): Array<{ key: SessionKey; wait: OpenCodeSignInWaitRecord }> {
    return (this.state.openCodeSignInWaits ?? []).flatMap((wait) => {
      const key = tryKeyFromString(wait.key);
      return key === null ? [] : [{ key, wait }];
    });
  }

  /** The sign-in wait of the conversation, `null` when it waits for none. */
  getOpenCodeSignInWait(key: SessionKey): OpenCodeSignInWaitRecord | null {
    const k = keyToString(key);
    return this.state.openCodeSignInWaits?.find((wait) => wait.key === k) ?? null;
  }

  /**
   * Set the conversation's sign-in wait, or end it (`null`). What is read right after sees it; flushed at once: a restart must still
   * go on after the sign-in.
   */
  async setOpenCodeSignInWait(key: SessionKey, wait: Omit<OpenCodeSignInWaitRecord, 'key'> | null): Promise<void> {
    const k = keyToString(key);
    const waits = this.state.openCodeSignInWaits ?? [];
    if (wait === null && !waits.some((other) => other.key === k)) return;
    const next = [...waits.filter((other) => other.key !== k), ...(wait === null ? [] : [{ ...wait, key: k }])];
    if (next.length === 0) delete this.state.openCodeSignInWaits;
    else this.state.openCodeSignInWaits = next;
    await this.flush();
  }

  /** The stored account waits, an old bare key read as a wait begun at this store's boot. */
  private readClaudeAccountWaits(): ClaudeAccountWaitRecord[] {
    return (this.state.claudeAccountWaits ?? []).map((wait) => (typeof wait === 'string' ? { key: wait, sinceMs: this.bootAtMs } : wait));
  }

  /** The agents-only hold (`null` clears it; see {@link ClaudeProfileRecord.agentHoldUntil}); same record rules as the usage. Debounced. */
  setClaudeProfileAgentHoldUntil(name: string, agentHoldUntil: string | null): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    if (agentHoldUntil === null) delete record.agentHoldUntil;
    else record.agentHoldUntil = agentHoldUntil;
    this.scheduleSave();
  }

  /** Store an API account's spend (`utils/claudeApiSpend.ts` computes it); same record rules as the usage. Debounced. */
  setClaudeProfileApiSpend(name: string, spend: ClaudeApiSpend): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    record.apiSpend = spend;
    this.scheduleSave();
  }

  /** Store what an API account spent since its credit period began (`utils/claudeApiCredit.ts`); same record rules as the usage. Debounced. */
  setClaudeProfileCreditSpend(name: string, spend: ClaudeApiCreditSpend): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    record.creditSpend = spend;
    this.scheduleSave();
  }

  /**
   * An API account's used-up credit is back at `renewedAt`: the mark ends, the renewal is recorded and the spend counter
   * starts over from zero at that instant. Refused (`false`, nothing changes) when a refusal newer than `renewedAt` is
   * recorded — a turn on the account failed while the answer that says «renewed» was on its way (and the operator may have
   * picked the account since), and the newer news wins.
   * Debounced.
   */
  setClaudeProfileCreditRenewed(name: string, renewedAt: string): boolean {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return false;
    // A refusal the operator already acted on is still a refusal: either kind newer than the answer wins over it.
    if ([record.creditExhaustedAt, record.creditUnconfirmedSince].some((refusedAt) => refusedAt !== undefined && Date.parse(refusedAt) > Date.parse(renewedAt))) return false;
    delete record.creditExhaustedAt;
    delete record.creditUnconfirmedSince;
    record.creditRenewedAt = renewedAt;
    record.creditSpend = { since: renewedAt, usd: 0 };
    this.scheduleSave();
    return true;
  }

  /** That a daily recheck of an API account was attempted at `recheckedAt` (`utils/claudeApiCreditRecheck.ts`). Debounced. */
  setClaudeProfileCreditRechecked(name: string, recheckedAt: string): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    record.creditRecheckedAt = recheckedAt;
    this.scheduleSave();
  }

  /** The last conversation cost the thread's Claude session reported, `undefined` when none was seen. */
  getClaudeCostBaseline(key: SessionKey): ClaudeCostBaseline | undefined {
    return this.state.claudeCostBaselines?.[keyToString(key)];
  }

  /** Remember the thread's conversation cost (written on every Claude turn end — debounced). */
  setClaudeCostBaseline(key: SessionKey, baseline: ClaudeCostBaseline): void {
    const k = keyToString(key);
    const previous = this.state.claudeCostBaselines?.[k];
    if (previous?.sessionId === baseline.sessionId && previous.totalCostUsd === baseline.totalCostUsd) return;
    (this.state.claudeCostBaselines ??= {})[k] = baseline;
    this.scheduleSave();
  }

  /** A refusal for a used-up balance at `exhaustedAt` marks the account (and replaces the evidence of an older, acted-on one); same record rules as the usage. Debounced. */
  setClaudeProfileCreditExhausted(name: string, exhaustedAt: string): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return;
    record.creditExhaustedAt = exhaustedAt;
    delete record.creditUnconfirmedSince;
    this.scheduleSave();
  }

  /**
   * The operator acted on an account marked used up (picked it again, signed it in again, pasted a key): the mark ends and
   * the account is usable. An API account keeps the refusal as `creditUnconfirmedSince`, so the first billed turn that goes
   * through still records the renewal (and starts the spend counter over); any other account loses the mark AND any refusal
   * it kept while it was an API account (a sign-in that turned it into a subscription must not leave the field behind: nothing
   * else would ever clear it). A pick with nothing to lift changes nothing. Debounced.
   */
  liftClaudeProfileCreditExhaustion(name: string): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record || (record.creditExhaustedAt === undefined && record.creditUnconfirmedSince === undefined)) return;
    if (record.billing === 'api') {
      if (record.creditExhaustedAt !== undefined) record.creditUnconfirmedSince = record.creditExhaustedAt;
    } else {
      delete record.creditUnconfirmedSince;
    }
    delete record.creditExhaustedAt;
    this.scheduleSave();
  }

  /** The operator's newer figure supersedes the refusal: the mark and the acted-on refusal both end, no renewal is implied. Debounced. */
  clearClaudeProfileCreditEvidence(name: string): void {
    const record = this.touchClaudeProfileInfo(name);
    if (!record || (record.creditExhaustedAt === undefined && record.creditUnconfirmedSince === undefined)) return;
    delete record.creditExhaustedAt;
    delete record.creditUnconfirmedSince;
    this.scheduleSave();
  }

  /**
   * @description Set (or, with `null`, drop) an account's display name — the record's key, its id, never changes. `default` gets its
   * hidden record on first write; an unknown added name is refused (`false`). Flushed at once: the operator just typed it.
   */
  async setClaudeProfileLabel(name: string, label: string | null): Promise<boolean> {
    const record = this.touchClaudeProfileInfo(name);
    if (!record) return false;
    if (label === null) delete record.label;
    else record.label = label;
    await this.flush();
    return true;
  }

  /** The mutable record behind `name`: created for `default`, `null` for an added name that is not registered. */
  private touchClaudeProfileInfo(name: string): ClaudeProfileRecord | null {
    const existing = this.state.claudeProfiles?.[name];
    if (existing) return existing;
    if (name !== defaultClaudeProfileName) return null;
    const created: ClaudeProfileRecord = { createdAt: new Date().toISOString() };
    (this.state.claudeProfiles ??= {})[name] = created;
    return created;
  }

  /**
   * @description Add or update a profile record (merge; `createdAt` is kept once written). Flushed
   * immediately rather than debounced: the record is the registry entry of a directory that already holds
   * a login, and a crash between the two would leave an orphan directory the picker never shows.
   */
  async upsertClaudeProfileRecord(name: string, patch: Partial<ClaudeProfileRecord>): Promise<void> {
    const existing = this.state.claudeProfiles?.[name];
    (this.state.claudeProfiles ??= {})[name] = {
      ...existing,
      ...patch,
      createdAt: existing?.createdAt ?? patch.createdAt ?? new Date().toISOString(),
    };
    await this.flush();
  }

  /**
   * @description Drop a profile from the registry together with every per-thread pick of it (those threads
   * return to the instance default) and the instance default itself when it named this profile. Returns the
   * threads whose pick was dropped, so the caller can re-point their live sessions.
   */
  async removeClaudeProfileRecord(name: string): Promise<SessionKey[]> {
    if (this.state.claudeProfiles) {
      delete this.state.claudeProfiles[name];
      if (Object.keys(this.state.claudeProfiles).length === 0) delete this.state.claudeProfiles;
    }
    if (this.state.claudeProfileDefault === name) delete this.state.claudeProfileDefault;
    // An account added under the same name later is another one.
    const claudeModels = this.getClaudeModels();
    if (claudeModels.accounts[name] !== undefined) {
      delete claudeModels.accounts[name];
      this.setClaudeModels(claudeModels);
    }
    const origin = this.state.claudeModelForAllOrigin;
    if (origin !== undefined) origin.toldAccounts = origin.toldAccounts.filter((account) => account !== name);
    const droppedKeyStrings = this.listKeyStringsOfClaudeProfile(name);
    for (const keyStr of droppedKeyStrings) {
      if (this.state.claudeProfileOverrides?.[keyStr] === name) this.deleteClaudeProfileRecordOfKey(keyStr);
      if (this.state.topicChoices?.[keyStr]?.claudeAccount === name) this.writeTopicChoice(keyStr, 'claudeAccount', null);
    }
    await this.flush();
    // A key of an unregistered platform is dropped from the maps; there is nothing to re-point.
    return droppedKeyStrings.map((keyStr) => tryKeyFromString(keyStr)).filter((key): key is SessionKey => key !== null);
  }

  /** The conversations that run on `name` or have it chosen, as stored (General's default is not one). */
  private listKeyStringsOfClaudeProfile(name: string): string[] {
    const running = Object.entries(this.state.claudeProfileOverrides ?? {}).filter(([, picked]) => picked === name);
    const chosen = Object.entries(this.state.topicChoices ?? {}).filter(([, choices]) => choices.claudeAccount === name);
    return [...new Set([...running.map(([keyStr]) => keyStr), ...chosen.map(([keyStr]) => keyStr)])];
  }

  /** The instance-wide profile pick (General), `default` when none was ever set. */
  getClaudeProfileGlobalDefault(): string {
    return resolveClaudeProfileNameFromSelection({
      globalDefault: this.state.claudeProfileDefault,
      threadOverride: undefined,
      knownNames: this.getClaudeProfileNames(),
    });
  }

  /** The account record the thread runs on as stored (a person's pick or the bot's move), or `undefined` with none. */
  getClaudeProfileOverride(key: SessionKey): string | undefined {
    return this.state.claudeProfileOverrides?.[keyToString(key)];
  }

  /** The profile the thread effectively uses — its record, then what a person chose there, then General's, then `default`. */
  resolveClaudeProfileName(key: SessionKey): string {
    return resolveClaudeProfileNameFromSelection({
      globalDefault: this.state.claudeProfileDefault,
      threadOverride: this.getClaudeProfileOverride(key),
      threadChoice: this.getTopicChoices(key).claudeAccount,
      knownNames: this.getClaudeProfileNames(),
    });
  }

  /**
   * @description Who put the thread on the account it has of its own: the record's source, else the person who chose it (a choice
   * whose record is gone), else `null` — the thread follows General.
   */
  getClaudeAccountSource(key: SessionKey): ClaudeProfileOverrideSource | null {
    if (this.getClaudeProfileOverride(key) !== undefined) {
      return resolveClaudeProfileOverrideSource(this.getClaudeProfileOverrideSource(key), checkIsTelegramKey(key));
    }
    return this.getTopicChoices(key).claudeAccount === undefined ? null : 'operator';
  }

  /** Threads that run on `name` or have it chosen (General's default is not a thread). */
  listClaudeProfileOverrideKeys(name: string): SessionKey[] {
    return this.listKeyStringsOfClaudeProfile(name).map((keyStr) => tryKeyFromString(keyStr)).filter((key): key is SessionKey => key !== null);
  }

  /**
   * @description General's pick of the account for all topics: every conversation where nobody chose an account loses the bot's record,
   * so it takes General's — General's own agent too (`generalKey`, whose pick is never a choice).
   */
  async setClaudeAccountForAllTopics(generalKey: SessionKey, name: string): Promise<void> {
    const generalKeyString = keyToString(generalKey);
    this.writeTopicChoice(generalKeyString, 'claudeAccount', null);
    for (const keyStr of Object.keys(this.state.claudeProfileOverrides ?? {})) {
      if (this.state.topicChoices?.[keyStr]?.claudeAccount === undefined) this.deleteClaudeProfileRecordOfKey(keyStr);
    }
    this.scheduleSave();
    await this.setClaudeProfileGlobalDefault(name);
  }

  /** «As in General» in `/accounts`: the topic drops what a person chose there and its record, and follows General from now on. */
  async followGeneralClaudeAccount(key: SessionKey): Promise<void> {
    await this.withLock(key, async () => {
      const k = keyToString(key);
      this.writeTopicChoice(k, 'claudeAccount', null);
      this.deleteClaudeProfileRecordOfKey(k);
      this.scheduleSave();
    });
  }

  /**
   * The Claude model the conversation starts and wakes on, `null` for Claude's own choice: the first one its account is not refused now, of
   * the one a limit move brought, the topic's pick and those before it, and, in Telegram, General's pick and those before it.
   */
  getClaudeModel(key: SessionKey): string | null {
    const keyStr = keyToString(key);
    const own = [this.state.claudeModelRuns?.[keyStr], this.getTopicChoices(key).claudeModel, ...(this.state.claudeModelsBefore?.[keyStr] ?? [])];
    const all = [...own, ...(checkIsTelegramKey(key) ? this.listClaudeModelsForAll() : [])];
    return this.findClaudeModelToRun(this.resolveClaudeProfileName(key), all);
  }

  /** What a topic without a pick of its own runs on the Claude account `account`: General's pick, else what stood before it. */
  getClaudeModelForAllOn(account: string): string | null {
    return this.findClaudeModelToRun(account, this.listClaudeModelsForAll());
  }

  private listClaudeModelsForAll(): string[] {
    const { claudeModel } = this.getTopicDefaults();
    return claudeModel === undefined ? [] : [claudeModel, ...(this.state.claudeModelForAllOrigin?.before ?? [])];
  }

  private findClaudeModelToRun(account: string, models: ReadonlyArray<string | undefined>): string | null {
    const refused = this.listRefusedClaudeModels(account);
    return models.find((model) => model !== undefined && !refused.includes(model)) ?? null;
  }

  /** The models the account is refused now. */
  listRefusedClaudeModels(account: string): string[] {
    return listRefusedClaudeModels(this.getClaudeModels().accounts[account], getClaudeAccountHolder(this.getClaudeProfileInfo(account)), Date.now());
  }

  /** The person's pick, the topic's own or General's, that the conversation does not run because its account is refused it. */
  getPassedOverClaudeModel(key: SessionKey): string | null {
    const pick = this.getTopicChoices(key).claudeModel ?? (checkIsTelegramKey(key) ? this.getTopicDefaults().claudeModel : undefined);
    return pick !== undefined && this.listRefusedClaudeModels(this.resolveClaudeProfileName(key)).includes(pick) ? pick : null;
  }

  /** The General that General's Claude model was picked in; `null` while Claude decides, and for a pick from before this was noted. */
  getClaudeModelForAllPickedIn(): SessionKey | null {
    const pickedIn = this.state.claudeModelForAllOrigin?.pickedIn;
    return pickedIn === undefined ? null : tryKeyFromString(pickedIn);
  }

  /** General is about to hear that `account` is refused its model; whether it has not heard yet. */
  noteClaudeModelForAllTold(account: string): boolean {
    const origin = this.state.claudeModelForAllOrigin;
    if (origin === undefined || origin.toldAccounts.includes(account)) return false;
    origin.toldAccounts.push(account);
    this.scheduleSave();
    return true;
  }

  /** Whether a person picked a Claude model for the topic itself, so General's never reaches it. */
  checkHasClaudeModelChoice(keyStr: string): boolean {
    return this.state.topicChoices?.[keyStr]?.claudeModel !== undefined;
  }

  /**
   * A person's model for the topic (`null`: it follows General again): tried on its account, refused there before or not. What a limit move
   * brought gives way to it.
   */
  async setClaudeModelChoice(key: SessionKey, model: string | null): Promise<void> {
    await this.withLock(key, async () => {
      const keyStr = keyToString(key);
      this.writeClaudeModelsBefore(keyStr, model === null ? [] : getClaudeModelsBefore(model, this.getTopicChoices(key).claudeModel, this.state.claudeModelsBefore?.[keyStr]));
      this.writeTopicChoice(keyStr, 'claudeModel', model);
      if (model !== null) this.state.claudeModels = getStoreAfterClaudeModelPick(this.getClaudeModels(), [this.resolveClaudeProfileName(key)], model);
      this.deleteClaudeModelRunOfKey(keyStr);
      this.scheduleSave();
    });
  }

  /**
   * @description General's Claude model for all topics (`null`: Claude decides). Every conversation without a model of its own loses
   * what a limit move brought it, General's own agent too. A person picked it, so it is tried on every account, refused there before or not.
   */
  async setClaudeModelForAllTopics(generalKey: SessionKey, model: string | null): Promise<void> {
    if (model === null) {
      delete this.state.claudeModelForAllOrigin;
    } else {
      const known = this.getClaudeModels();
      const before = getClaudeModelsBefore(model, this.getTopicDefaults().claudeModel, this.state.claudeModelForAllOrigin?.before);
      this.state.claudeModelForAllOrigin = { pickedIn: keyToString(generalKey), before, toldAccounts: [] };
      this.state.claudeModels = getStoreAfterClaudeModelPick(known, Object.keys(known.accounts), model);
    }
    await this.setTopicDefault(generalKey, 'claudeModel', model);
    for (const keyStr of Object.keys(this.state.claudeModelRuns ?? {})) {
      if (!this.checkHasClaudeModelChoice(keyStr)) this.deleteClaudeModelRunOfKey(keyStr);
    }
    this.scheduleSave();
  }

  /** `account` was refused `model`: nothing there runs it until {@link listRefusedClaudeModels} says otherwise. */
  noteClaudeModelRefusal(account: string, model: string): void {
    this.setClaudeModels(getStoreAfterClaudeModelRefusal(this.getClaudeModels(), account, model, { at: Date.now(), holder: getClaudeAccountHolder(this.getClaudeProfileInfo(account)) }));
  }

  /**
   * @description `model` was refused in the conversation on `account`, and never answered on any: what a limit move brought goes, and the
   * topic's own pick gives way to the one before it. A pick that did answer stays and is only passed over ({@link getClaudeModel}); so
   * does one on an account the bot took the topic to by itself, as it was picked for another one, and General's. Nothing is taken once the
   * refusal is over (a person picked the model again) or the topic is on another account.
   */
  async takeBackClaudeModel(key: SessionKey, model: string, account: string): Promise<void> {
    const isProven = Object.values(this.getClaudeModels().accounts).some(({ answered }) => answered?.includes(model));
    if (isProven || this.resolveClaudeProfileName(key) !== account || !this.listRefusedClaudeModels(account).includes(model)) return;
    const keyStr = keyToString(key);
    await this.withLock(key, async () => {
      if (this.state.claudeModelRuns?.[keyStr] === model) this.deleteClaudeModelRunOfKey(keyStr);
      const isPlacedByPerson = [null, 'operator'].includes(this.getClaudeAccountSource(key));
      if (this.getTopicChoices(key).claudeModel === model && isPlacedByPerson) {
        const [previous = null, ...before] = this.state.claudeModelsBefore?.[keyStr] ?? [];
        this.writeTopicChoice(keyStr, 'claudeModel', previous);
        this.writeClaudeModelsBefore(keyStr, before);
      }
      this.scheduleSave();
    });
  }

  /** The model a limit move brought to the conversation: no one's choice, a new conversation drops it. A tracker conversation keeps none. */
  async setClaudeModelRun(key: SessionKey, model: string): Promise<void> {
    if (!checkIsTelegramKey(key)) return;
    await this.withLock(key, async () => {
      (this.state.claudeModelRuns ??= {})[keyToString(key)] = model;
      this.scheduleSave();
    });
  }

  /** The records of the conversation's Claude account and model, for {@link restoreClaudePlace}. */
  getClaudePlace(key: SessionKey): ClaudePlaceRecord {
    const keyStr = keyToString(key);
    const { claudeAccount, claudeModel } = this.getTopicChoices(key);
    return {
      account: this.getClaudeProfileOverride(key),
      accountSource: this.getClaudeProfileOverrideSource(key),
      chosenAccount: claudeAccount,
      chosenModel: claudeModel,
      modelRun: this.state.claudeModelRuns?.[keyStr],
      modelsBefore: this.state.claudeModelsBefore?.[keyStr],
    };
  }

  /**
   * A move of the conversation came to nothing: its Claude account and model are again what {@link getClaudePlace} read before it, so what
   * a person picked stays their pick, and a topic that followed General follows it. `isModelKept`: a person picked a model since.
   */
  async restoreClaudePlace(key: SessionKey, place: ClaudePlaceRecord, { isModelKept = false }: { isModelKept?: boolean } = {}): Promise<void> {
    const keyStr = keyToString(key);
    await this.withLock(key, async () => {
      this.writeTopicChoice(keyStr, 'claudeAccount', place.chosenAccount ?? null);
      this.deleteClaudeProfileRecordOfKey(keyStr);
      if (place.account !== undefined) {
        (this.state.claudeProfileOverrides ??= {})[keyStr] = place.account;
        this.setClaudeProfileOverrideSource(keyStr, place.accountSource);
      }
      if (!isModelKept) {
        this.writeTopicChoice(keyStr, 'claudeModel', place.chosenModel ?? null);
        this.writeClaudeModelsBefore(keyStr, place.modelsBefore ?? []);
        this.deleteClaudeModelRunOfKey(keyStr);
        if (place.modelRun !== undefined) (this.state.claudeModelRuns ??= {})[keyStr] = place.modelRun;
      }
      this.scheduleSave();
    });
  }

  private writeClaudeModelsBefore(keyStr: string, models: string[]): void {
    if (models.length === 0) this.dropOptionalMapEntry('claudeModelsBefore', keyStr);
    else (this.state.claudeModelsBefore ??= {})[keyStr] = models;
  }

  getClaudeModels(): ClaudeModelStore {
    return normaliseClaudeModelStore(this.state.claudeModels);
  }

  setClaudeModels(models: ClaudeModelStore): void {
    this.state.claudeModels = models;
    this.scheduleSave();
  }

  // ── OpenCode account and model (`openCodeForAllTopics.ts`) ──

  /** A person's OpenCode account and model for the topic (`null`: it follows General again); no move of General's waits or is retried. */
  async setOpenCodeChoice(key: SessionKey, choice: OpenCodeChoice | null): Promise<void> {
    await this.withLock(key, async () => {
      this.writeTopicChoice(keyToString(key), 'openCode', choice);
      this.deleteOpenCodeOwedOfKey(keyToString(key));
      this.deleteOpenCodeRefusedOfKey(keyToString(key));
      this.scheduleSave();
    });
  }

  /** General's OpenCode account and model for all topics (`null`: none), and the topics that change has still to reach. */
  async setOpenCodeForAllTopics(generalKey: SessionKey, choice: OpenCodeChoice | null, owed: readonly SessionKey[]): Promise<void> {
    // Ahead of the await: nothing may read the new value without the topics it has still to reach.
    if (owed.length === 0) delete this.state.openCodeOwed;
    else this.state.openCodeOwed = owed.map(keyToString);
    delete this.state.openCodeRefused;
    await this.setTopicDefault(generalKey, 'openCode', choice);
  }

  checkIsOpenCodeOwed(key: SessionKey): boolean {
    return this.state.openCodeOwed?.includes(keyToString(key)) === true;
  }

  addOpenCodeOwed(key: SessionKey): void {
    if (this.checkIsOpenCodeOwed(key)) return;
    this.state.openCodeOwed = [...(this.state.openCodeOwed ?? []), keyToString(key)];
    this.deleteOpenCodeRefusedOfKey(keyToString(key));
    this.scheduleSave();
  }

  deleteOpenCodeOwed(key: SessionKey): void {
    this.deleteOpenCodeOwedOfKey(keyToString(key));
  }

  private deleteOpenCodeOwedOfKey(keyStr: string): void {
    const owed = this.state.openCodeOwed;
    if (owed === undefined || !owed.includes(keyStr)) return;
    const rest = owed.filter((candidate) => candidate !== keyStr);
    if (rest.length === 0) delete this.state.openCodeOwed;
    else this.state.openCodeOwed = rest;
    this.scheduleSave();
  }

  addOpenCodeRefused(key: SessionKey): void {
    if (this.checkIsOpenCodeRefused(key)) return;
    this.state.openCodeRefused = [...(this.state.openCodeRefused ?? []), keyToString(key)];
    this.scheduleSave();
  }

  checkIsOpenCodeRefused(key: SessionKey): boolean {
    return this.state.openCodeRefused?.includes(keyToString(key)) === true;
  }

  /** The topics General's OpenCode account could not take, which are none from here on. */
  takeOpenCodeRefused(): SessionKey[] {
    const refused = (this.state.openCodeRefused ?? []).flatMap((keyStr) => tryKeyFromString(keyStr) ?? []);
    if (this.state.openCodeRefused !== undefined) {
      delete this.state.openCodeRefused;
      this.scheduleSave();
    }
    return refused;
  }

  private deleteOpenCodeRefusedOfKey(keyStr: string): void {
    const rest = this.state.openCodeRefused?.filter((candidate) => candidate !== keyStr);
    if (rest === undefined) return;
    if (rest.length === 0) delete this.state.openCodeRefused;
    else this.state.openCodeRefused = rest;
  }

  /** Forget the OpenCode account a conversation runs on, the parked one too (its model is the preference file's, `utils/openCodePrefs.ts`). */
  async deleteOpenCodeAccountRecord(key: SessionKey): Promise<void> {
    await this.withLock(key, async () => {
      const keyStr = keyToString(key);
      delete this.state.agents[keyStr]?.openCodeProfileId;
      delete this.state.parkedSessions?.[keyStr]?.openCodeProfileId;
      this.scheduleSave();
    });
  }

  /**
   * @description An OpenCode 2 account is removed and its conversations are elsewhere: nothing names it any more — General's value and
   * every topic's choice, its rungs of the fallback chain, the waits that would go on there, its usage and the usage-limit marks of its
   * models (its id is free again: a new account may get it), and the record of each topic that runs on it or has set a conversation
   * aside on it. Such a topic takes the setting that is left for it, its own or General's (`takingSetting`: what else is recorded for
   * it, its model, has to go too), else the default login. In memory only: the caller saves it with {@link flush}, and `undo` puts back
   * what this took and nobody has set anew.
   */
  removeOpenCodeAccountRecords(accountId: string): { takingSetting: SessionKey[]; undo: () => void } {
    const undos: Array<() => void> = [];
    const { topicDefaults, openCodeRefused } = this.state;
    if (topicDefaults?.openCode?.account === accountId) {
      const { openCode: removed, ...others } = topicDefaults;
      this.state.topicDefaults = others;
      if (Object.keys(others).length === 0) delete this.state.topicDefaults;
      delete this.state.openCodeRefused;
      undos.push(() => {
        this.state.topicDefaults = { openCode: removed, ...this.state.topicDefaults };
        if (openCodeRefused !== undefined) this.state.openCodeRefused ??= openCodeRefused;
      });
    }
    for (const [keyStr, choices] of Object.entries(this.state.topicChoices ?? {})) {
      const removed = choices.openCode;
      if (removed?.account !== accountId) continue;
      this.writeTopicChoice(keyStr, 'openCode', null);
      undos.push(() => {
        if (this.state.topicChoices?.[keyStr]?.openCode === undefined) this.writeTopicChoice(keyStr, 'openCode', removed);
      });
    }
    for (const [limitKey, limitedUntil] of Object.entries(this.state.openCodeModelLimits ?? {})) {
      if (!limitKey.startsWith(`${accountId}:`)) continue;
      this.setOpenCodeModelLimitedUntil(limitKey, null);
      undos.push(() => {
        if (this.getOpenCodeModelLimitedUntil(limitKey) === undefined) this.setOpenCodeModelLimitedUntil(limitKey, limitedUntil);
      });
    }
    const chain = this.state.fallbackChain;
    const chainLeft = chain?.filter((entry) => entry.backend !== 'opencode' || entry.account !== accountId);
    if (chain !== undefined && chainLeft?.length !== chain.length) {
      if (chainLeft?.length === 0) delete this.state.fallbackChain;
      else this.state.fallbackChain = chainLeft;
      const written = this.state.fallbackChain;
      undos.push(() => {
        if (this.state.fallbackChain === written) this.state.fallbackChain = chain;
      });
    }
    for (const retry of Object.values(this.state.apiRetries ?? {})) {
      const { resumeOn } = retry;
      if (resumeOn?.backend !== 'opencode' || resumeOn.account !== accountId) continue;
      delete retry.resumeOn;
      undos.push(() => {
        retry.resumeOn ??= resumeOn;
      });
    }
    const usage = this.state.openCodeAccountUsage?.[accountId];
    if (usage !== undefined) {
      this.deleteOpenCodeAccountUsage(accountId);
      undos.push(() => {
        if (this.state.openCodeAccountUsage?.[accountId] === undefined) this.setOpenCodeAccountUsage(accountId, usage);
      });
    }
    const topics = new Set<string>();
    for (const records of [this.state.agents, this.state.parkedSessions ?? {}]) {
      for (const [keyStr, record] of Object.entries(records)) {
        if (record.openCodeProfileId !== accountId) continue;
        delete record.openCodeProfileId;
        topics.add(keyStr);
        undos.push(() => {
          record.openCodeProfileId ??= accountId;
        });
      }
    }
    const takingSetting = [...topics].flatMap((keyStr) => tryKeyFromString(keyStr) ?? []).filter((key) => this.getTopicSetting(key, 'openCode') !== undefined);
    for (const key of takingSetting) {
      const isOwed = this.checkIsOpenCodeOwed(key);
      const isRefused = this.checkIsOpenCodeRefused(key);
      this.deleteOpenCodeOwed(key);
      this.deleteOpenCodeRefusedOfKey(keyToString(key));
      undos.push(() => {
        if (isOwed) this.addOpenCodeOwed(key);
        if (isRefused) this.addOpenCodeRefused(key);
      });
    }
    this.scheduleSave();
    return {
      takingSetting,
      undo: () => {
        for (const undo of undos.reverse()) undo();
        this.scheduleSave();
      },
    };
  }

  /**
   * An OpenCode account was removed: General's value and every topic's choice that name it go (`checkIsRemoved`). Resolves whether there
   * was one.
   */
  async clearOpenCodeAccountChoices(checkIsRemoved: (choice: OpenCodeChoice) => boolean): Promise<boolean> {
    let isAnyCleared = false;
    const defaults = this.state.topicDefaults;
    if (defaults?.openCode !== undefined && checkIsRemoved(defaults.openCode)) {
      isAnyCleared = true;
      delete defaults.openCode;
      delete this.state.openCodeRefused;
      if (Object.keys(defaults).length === 0) delete this.state.topicDefaults;
    }
    for (const [keyStr, choices] of Object.entries(this.state.topicChoices ?? {})) {
      if (choices.openCode === undefined || !checkIsRemoved(choices.openCode)) continue;
      isAnyCleared = true;
      this.writeTopicChoice(keyStr, 'openCode', null);
    }
    await this.flush();
    return isAnyCleared;
  }

  private deleteClaudeModelRunOfKey(keyStr: string): boolean {
    if (this.state.claudeModelRuns?.[keyStr] === undefined) return false;
    delete this.state.claudeModelRuns[keyStr];
    if (Object.keys(this.state.claudeModelRuns).length === 0) delete this.state.claudeModelRuns;
    return true;
  }

  private deleteClaudeProfileRecordOfKey(keyStr: string): void {
    delete this.state.claudeProfileOverrides?.[keyStr];
    if (this.state.claudeProfileOverrides && Object.keys(this.state.claudeProfileOverrides).length === 0) {
      delete this.state.claudeProfileOverrides;
    }
    this.setClaudeProfileOverrideSource(keyStr, undefined);
  }

  // ── what a topic takes from General (`topicChoices.ts`) ──

  /** What a person chose in the topic. */
  getTopicChoices(key: SessionKey): TopicChoices {
    return this.state.topicChoices?.[keyToString(key)] ?? {};
  }

  /** General's values for all topics. */
  getTopicDefaults(): TopicDefaults {
    return this.state.topicDefaults ?? {};
  }

  /**
   * @description The value of a setting where no record says otherwise: what a person chose in the topic, else General's — for
   * Telegram topics only, a tracker conversation takes none of General's new values.
   */
  getTopicSetting<TSetting extends keyof TopicDefaults>(key: SessionKey, setting: TSetting): TopicChoices[TSetting] {
    return this.getTopicChoices(key)[setting] ?? (checkIsTelegramKey(key) ? this.getTopicDefaults()[setting] : undefined);
  }

  /** A person's pick: in a topic it is that topic's choice, in General the value for all topics. */
  async pickTopicSetting<TSetting extends keyof TopicDefaults>(key: SessionKey, isGeneral: boolean, setting: TSetting, value: NonNullable<TopicDefaults[TSetting]>): Promise<void> {
    if (isGeneral) await this.setTopicDefault(key, setting, value);
    else await this.setTopicChoice(key, setting, value);
  }

  /** Keep (`value`) or forget (`null`) what a person chose in the topic. A choice is stored even when it equals General's value. */
  async setTopicChoice<TSetting extends TopicSetting>(key: SessionKey, setting: TSetting, value: NonNullable<TopicChoices[TSetting]> | null): Promise<void> {
    await this.withLock(key, async () => {
      this.writeTopicChoice(keyToString(key), setting, value);
      this.scheduleSave();
    });
  }

  /** General's value of a setting for all topics (`null`: none); what General's own agent kept of its own gives way to it. */
  async setTopicDefault<TSetting extends keyof TopicDefaults>(generalKey: SessionKey, setting: TSetting, value: NonNullable<TopicDefaults[TSetting]> | null): Promise<void> {
    this.writeTopicChoice(keyToString(generalKey), setting, null);
    const defaults: TopicDefaults = { ...this.state.topicDefaults };
    if (value === null) delete defaults[setting];
    else defaults[setting] = value;
    if (Object.keys(defaults).length === 0) delete this.state.topicDefaults;
    else this.state.topicDefaults = defaults;
    this.scheduleSave();
  }

  /** The one write of a topic's choices: a topic with nothing chosen has no entry, the map stays ({@link StateV1.topicChoices}). */
  private writeTopicChoice<TSetting extends TopicSetting>(keyStr: string, setting: TSetting, value: NonNullable<TopicChoices[TSetting]> | null): void {
    const choicesByKey = (this.state.topicChoices ??= {});
    const choices: TopicChoices = { ...choicesByKey[keyStr] };
    if (value === null) delete choices[setting];
    else choices[setting] = value;
    if (Object.keys(choices).length === 0) delete choicesByKey[keyStr];
    else choicesByKey[keyStr] = choices;
  }

  /** Set the instance-wide pick from General (`default` clears it). Debounced — a preference. */
  async setClaudeProfileGlobalDefault(name: string): Promise<void> {
    const next = name === defaultClaudeProfileName ? undefined : name;
    if (this.state.claudeProfileDefault === next) return;
    if (next === undefined) delete this.state.claudeProfileDefault;
    else this.state.claudeProfileDefault = next;
    this.scheduleSave();
  }

  /**
   * @description Set the account record the thread runs on and who made it (`source`, {@link StateV1.claudeProfileOverrideSources});
   * `null` drops the record. A record of `default` is stored EXPLICITLY (it must win over a non-default instance default). The same
   * account set again by someone else changes only who made it. A person's pick (`operator`) is also kept as the topic's choice,
   * which the bot's later moves never erase. Debounced.
   */
  async setClaudeProfileOverride(key: SessionKey, name: string | null, source?: ClaudeProfileOverrideSource): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (name !== null && source === 'operator' && this.state.topicChoices?.[k]?.claudeAccount !== name) {
        this.writeTopicChoice(k, 'claudeAccount', name);
        this.scheduleSave();
      }
      const isSameName = (this.state.claudeProfileOverrides?.[k] ?? null) === name;
      if (isSameName && (name === null || this.state.claudeProfileOverrideSources?.[k] === source)) return;
      if (name === null) {
        delete this.state.claudeProfileOverrides?.[k];
        if (this.state.claudeProfileOverrides && Object.keys(this.state.claudeProfileOverrides).length === 0) {
          delete this.state.claudeProfileOverrides;
        }
      } else {
        (this.state.claudeProfileOverrides ??= {})[k] = name;
      }
      this.setClaudeProfileOverrideSource(k, name === null ? undefined : source);
      this.scheduleSave();
    });
  }

  /** Who made the thread's own pick, as stored; `undefined` for no pick, or one made before the sources were kept. */
  getClaudeProfileOverrideSource(key: SessionKey): ClaudeProfileOverrideSource | undefined {
    const k = keyToString(key);
    return this.state.claudeProfileOverrides?.[k] === undefined ? undefined : this.state.claudeProfileOverrideSources?.[k];
  }

  /** Keep (`source`) or drop (`undefined`) who made the pick stored under `keyStr`; the map goes once empty. */
  private setClaudeProfileOverrideSource(keyStr: string, source: ClaudeProfileOverrideSource | undefined): void {
    if (source === undefined) delete this.state.claudeProfileOverrideSources?.[keyStr];
    else (this.state.claudeProfileOverrideSources ??= {})[keyStr] = source;
    if (this.state.claudeProfileOverrideSources && Object.keys(this.state.claudeProfileOverrideSources).length === 0) {
      delete this.state.claudeProfileOverrideSources;
    }
  }

  // ── instance-wide timezone (`/timezone`) ──

  /**
   * @description The stored operator timezone, or `null` when none is set (the
   * caller then falls back to the host zone — see `utils/timezone.ts`
   * `getEffectiveTimezone`). Deliberately NOT defaulted here: the store reports
   * what is on disk, the resolution rule lives in one place outside it.
   */
  getTimezone(): string | null {
    return this.state.timezone ?? null;
  }

  /**
   * @description Store the operator timezone, or drop the field on `null`
   * (reset to the host zone) so a default install leaves no trace in
   * `state.json` — same shape discipline as {@link setModelProviderHidden}.
   *
   * Flushed eagerly rather than riding the debounced save loop: a zone change
   * immediately recomputes every schedule's `nextRunAt`, and losing the zone
   * while keeping the recomputed fire times would leave the two disagreeing
   * after a crash.
   */
  async setTimezone(timezone: string | null): Promise<void> {
    if (timezone === null) delete this.state.timezone;
    else this.state.timezone = timezone;
    await this.flush();
  }

  // ── per-thread display preferences (`/thinking`, `/tool-results`, `/subagent`) ──

  /**
   * @description The display preferences `key` renders with: each one the topic's
   * choice, else General's value, else the built-in default.
   *
   * Read-time normalization: a value written before the vocabulary was unified
   * may still be a legacy name (`detailed`/`brief`/`hide`/`compact`) — those map
   * onto the new vocabulary here, and an unrecognized value falls back to the
   * default, so old files keep working.
   */
  getDisplayPrefs(key: SessionKey): ResolvedThreadDisplayPrefs {
    return {
      thinking: normalizeDisplayVerbosityMode(this.getTopicSetting(key, 'thinking')) ?? defaultDisplayVerbosityMode,
      toolResults: normalizeDisplayVerbosityMode(this.getTopicSetting(key, 'toolResults')) ?? defaultDisplayVerbosityMode,
      subagent: normalizeDisplayVerbosityMode(this.getTopicSetting(key, 'subagent')) ?? defaultDisplayVerbosityMode,
      view: parseTopicView(this.getTopicSetting(key, 'view')) ?? defaultTopicView,
    };
  }

  // ── scheduled jobs (`/schedule`) ──

  /**
   * @description Every persisted schedule across all threads, keyed by id.
   * Read at boot by the engine to re-arm timers. Returns a shallow copy of the
   * map so callers can't mutate the live state object.
   */
  getSchedules(): Record<string, ScheduleRecord> {
    return { ...(this.state.schedules ?? {}) };
  }

  /** Schedules owned by `key`, in insertion order. Empty array when none. */
  getThreadSchedules(key: SessionKey): ScheduleRecord[] {
    const target = keyToString(key);
    const all = this.state.schedules ?? {};
    return Object.values(all).filter(record => record.threadKey === target);
  }

  /**
   * @description Upsert a schedule by its id. The record's `threadKey` is the
   * source of truth for ownership; callers build it via the scheduler module's
   * `createScheduleRecord`. Crash-critical fields (`nextRunAt`) ride the
   * debounced save like every other mutation — the engine calls
   * {@link flush} explicitly after a fire when the new `nextRunAt` must hit disk
   * before the process can die.
   */
  async upsertSchedule(record: ScheduleRecord): Promise<void> {
    const target = tryKeyFromString(record.threadKey);
    if (!target) return;
    await this.withLock(target, async () => {
      (this.state.schedules ??= {})[record.id] = record;
      this.scheduleSave();
    });
    this.statusSourceChangeListener?.(target);
  }

  /**
   * @description Rewrite a schedule that is still there: `update` gets the record as it stands INSIDE the owner's lock and
   * returns its replacement — or `null` to refuse the change, which leaves the record as it is — so the existence check, the
   * decision and the write are one step and a concurrent {@link removeSchedule} (a cancel) or pause can never be undone by a
   * stale read of the record. Resolves `false`, writing nothing, when the schedule is gone or the update was refused — the
   * caller then knows its work has nothing to belong to.
   */
  async updateScheduleIfPresent(id: string, update: (current: ScheduleRecord) => ScheduleRecord | null): Promise<boolean> {
    const existing = this.state.schedules?.[id];
    if (!existing) return false;
    const owner = tryKeyFromString(existing.threadKey);
    let isUpdated = false;
    const run = async () => {
      const current = this.state.schedules?.[id];
      if (!current) return;
      const replacement = update(current);
      if (replacement === null) return;
      (this.state.schedules ??= {})[id] = replacement;
      this.scheduleSave();
      isUpdated = true;
    };
    if (owner) await this.withLock(owner, run);
    else await run();
    if (isUpdated && owner) this.statusSourceChangeListener?.(owner);
    return isUpdated;
  }

  /** Remove a schedule by id. No-op (no save) when absent. */
  async removeSchedule(id: string): Promise<void> {
    const existing = this.state.schedules?.[id];
    if (!existing) return;
    const owner = tryKeyFromString(existing.threadKey);
    const run = async () => {
      if (this.state.schedules) {
        delete this.state.schedules[id];
        if (Object.keys(this.state.schedules).length === 0) delete this.state.schedules;
      }
      this.scheduleSave();
    };
    if (owner) await this.withLock(owner, run);
    else await run();
    if (owner) this.statusSourceChangeListener?.(owner);
  }

  /**
   * @description Set the paused flag for a schedule (used by /unbind pause and
   * /bind resume in S8). Clearing the pause drops both `isPaused` and
   * `pauseReason` so the on-disk shape stays clean. No-op when the id is absent.
   */
  async setSchedulePaused(
    id: string,
    paused: boolean,
    reason?: ScheduleRecord['pauseReason'],
  ): Promise<void> {
    const existing = this.state.schedules?.[id];
    if (!existing) return;
    const owner = tryKeyFromString(existing.threadKey);
    const run = async () => {
      const current = this.state.schedules?.[id];
      if (!current) return;
      if (paused) {
        current.isPaused = true;
        if (reason !== undefined) current.pauseReason = reason;
      } else {
        delete current.isPaused;
        delete current.pauseReason;
      }
      current.updatedAt = new Date().toISOString();
      this.scheduleSave();
    };
    if (owner) await this.withLock(owner, run);
    else await run();
    if (owner) this.statusSourceChangeListener?.(owner);
  }

  // ── scheduler MCP secret ──

  /**
   * @description The HMAC secret keying the scheduler MCP tokens, created lazily
   * on first read and persisted immediately. Generated once with
   * `crypto.randomBytes` (32 bytes, hex) so the tokens the bot injects into
   * agent sessions survive restarts. The first-time write is flushed eagerly
   * (not debounced) so a crash right after minting the first token can't lose
   * the secret that token was signed with.
   */
  async getSchedulerMcpSecret(): Promise<string> {
    if (this.state.schedulerMcpSecret) return this.state.schedulerMcpSecret;
    const secret = randomBytes(schedulerMcpSecretByteLength).toString('hex');
    this.state.schedulerMcpSecret = secret;
    await this.flush();
    return secret;
  }

  // ── scheduler MCP port (reuse across restarts) ──

  /**
   * @description The scheduler MCP listen port persisted from a prior boot, or
   * `undefined` if never persisted (fresh / pre-feature state file). Reused so an
   * ephemeral port keeps its value across restarts (see
   * {@link StateV1.schedulerMcpPort}).
   */
  getPersistedSchedulerMcpPort(): number | undefined {
    return this.state.schedulerMcpPort;
  }

  /**
   * @description Persist the actually-bound scheduler MCP port and flush eagerly.
   * Eager (not debounced) mirrors {@link getSchedulerMcpSecret}: the injected
   * registrations point at this port, so a crash right after binding must not lose
   * it and hand the next boot a stale port. Called once at boot, only when the
   * value changed and the operator did not fix the port via env.
   */
  async setSchedulerMcpPort(port: number): Promise<void> {
    this.state.schedulerMcpPort = port;
    await this.flush();
  }

  // ── what an older version of the bot saved of a question (read and cleared at boot, never written) ──

  /** @description Every question an agent stood on in an older version, keyed by {@link SessionKey} string (a copy of the map). */
  getPendingQuestions(): Record<string, PendingQuestionState> {
    return { ...(this.state.pendingQuestions ?? {}) };
  }

  /** @description Remove the saved waiting question of `key`; the map goes once empty, so an idle bot leaves a clean `state.json`. */
  async clearPendingQuestion(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (!this.state.pendingQuestions?.[k]) return;
      delete this.state.pendingQuestions[k];
      if (Object.keys(this.state.pendingQuestions).length === 0) delete this.state.pendingQuestions;
      this.scheduleSave();
    });
  }

  /** @description Every question an older version asked again after an idle compaction, keyed by {@link SessionKey} string (a copy of the map). */
  getReAskedQuestions(): Record<string, ReAskedQuestionRecord> {
    return { ...(this.state.reAskedQuestions ?? {}) };
  }

  /** @description Remove the saved question asked again of `key`; the map goes once empty. */
  async clearReAskedQuestion(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (!this.state.reAskedQuestions?.[k]) return;
      delete this.state.reAskedQuestions[k];
      if (Object.keys(this.state.reAskedQuestions).length === 0) delete this.state.reAskedQuestions;
      this.scheduleSave();
    });
  }

  // ── open questions (restart survival) ──

  /**
   * @description Every conversation's open questions, oldest first, keyed by {@link SessionKey} string. Read at boot and
   * by the answer routes. Returns a copy of the map so callers can't mutate the live state object.
   */
  getOpenQuestions(): Record<string, OpenQuestionRecord[]> {
    return { ...(this.state.setAsideQuestions ?? {}) };
  }

  /**
   * @description Replace the open questions of `key` with `records` (oldest first); an empty list removes the entry, and
   * the map once empty, so an idle bot leaves a clean `state.json`.
   */
  async setOpenQuestions(key: SessionKey, records: readonly OpenQuestionRecord[]): Promise<void> {
    await this.updateQuestions(key, { open: records });
  }

  /** @description Every conversation's withdrawn questions, oldest first, keyed by {@link SessionKey} string (a copy of the map). */
  getWithdrawnQuestions(): Record<string, WithdrawnQuestionRecord[]> {
    return { ...(this.state.withdrawnQuestions ?? {}) };
  }

  /** @description Every conversation's {@link StateV1.untoldQuestions}, keyed by {@link SessionKey} string (a copy of the map). */
  getUntoldQuestions(): Record<string, UntoldQuestionRecord[]> {
    return { ...(this.state.untoldQuestions ?? {}) };
  }

  /** @description The messages of ended questions that may still look open, keyed by {@link SessionKey} string (a copy of the map). */
  getUnclosedQuestionMessages(): Record<string, UnclosedQuestionMessage[]> {
    return { ...(this.state.unclosedQuestionMessages ?? {}) };
  }

  /** @description A person wrote or tapped in `key`'s conversation at `wroteAtMs`: kept while it has questions ({@link StateV1.questionPersonWroteAt}). */
  notePersonWroteBesideQuestions(key: SessionKey, wroteAtMs: number): void {
    const k = keyToString(key);
    if (!this.checkHasQuestions(k) || wroteAtMs <= (this.state.questionPersonWroteAt?.[k] ?? 0)) return;
    (this.state.questionPersonWroteAt ??= {})[k] = wroteAtMs;
    this.scheduleSave();
  }

  /** @description When a person last wrote or tapped in `key`'s conversation beside its questions, `undefined`: nobody did since there are any. */
  getPersonWroteBesideQuestionsAt(key: SessionKey): number | undefined {
    return this.state.questionPersonWroteAt?.[keyToString(key)];
  }

  /** @description The bot drops something a person wrote or tapped in `key`'s conversation: kept while it has questions. */
  notePersonWordsMissed(key: SessionKey, atMs: number): void {
    const k = keyToString(key);
    if (!this.checkHasQuestions(k)) return;
    (this.state.questionPersonWordsMissedAt ??= {})[k] = atMs;
    this.scheduleSave();
  }

  /** @description {@link StateV1.questionPersonWordsMissedAt} of `key`'s conversation. */
  getPersonWordsMissedAt(key: SessionKey): number | undefined {
    return this.state.questionPersonWordsMissedAt?.[keyToString(key)];
  }

  /** @description What people wrote until `tillMs` may never have come in ({@link StateV1.questionWordsMissedTill}). */
  noteWordsMissedTill(tillMs: number): void {
    this.state.questionWordsMissedTill = tillMs;
    this.scheduleSave();
  }

  /** @description {@link StateV1.questionWordsMissedTill}. */
  getWordsMissedTill(): number | undefined {
    return this.state.questionWordsMissedTill;
  }

  private dropPersonBesideQuestions(k: string): void {
    this.dropOptionalMapEntry('questionPersonWroteAt', k);
    this.dropOptionalMapEntry('questionPersonWordsMissedAt', k);
  }

  /** Whether the conversation of a serialized key has an open or a withdrawn question. */
  private checkHasQuestions(k: string): boolean {
    return this.state.setAsideQuestions?.[k] !== undefined || this.state.withdrawnQuestions?.[k] !== undefined;
  }

  /**
   * @description The moment no question's time counts from before, written once: at the first start with the withdrawal it is `nowMs`. One
   * that lies ahead, written while the clock was wrong, is set right.
   */
  startQuestionWithdrawal(nowMs: number): number {
    const since = Math.min(this.state.questionWithdrawSince ?? nowMs, nowMs);
    if (since !== this.state.questionWithdrawSince) {
      this.state.questionWithdrawSince = since;
      this.scheduleSave();
    }
    return since;
  }

  /**
   * @description Change what is kept of `key`'s questions in ONE step: a question that is withdrawn leaves one list and enters the other in
   * the same save, so a stop in between neither loses nor doubles it. An empty list drops the entry.
   */
  async updateQuestions(key: SessionKey, changes: QuestionStoreChanges): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (changes.open !== undefined) {
        if (changes.open.length === 0) this.dropOptionalMapEntry('setAsideQuestions', k);
        else (this.state.setAsideQuestions ??= {})[k] = [...changes.open];
      }
      if (changes.withdrawn !== undefined) {
        if (changes.withdrawn.length === 0) this.dropOptionalMapEntry('withdrawnQuestions', k);
        else (this.state.withdrawnQuestions ??= {})[k] = [...changes.withdrawn];
      }
      if (changes.untold !== undefined) {
        if (changes.untold.length === 0) this.dropOptionalMapEntry('untoldQuestions', k);
        else (this.state.untoldQuestions ??= {})[k] = [...changes.untold];
      }
      if (changes.unclosed !== undefined) {
        if (changes.unclosed.length === 0) this.dropOptionalMapEntry('unclosedQuestionMessages', k);
        else (this.state.unclosedQuestionMessages ??= {})[k] = [...changes.unclosed];
      }
      if (!this.checkHasQuestions(k)) this.dropPersonBesideQuestions(k);
      this.scheduleSave();
    });
    if (changes.open !== undefined) this.statusSourceChangeListener?.(key);
  }

  /**
   * @description The next number of the conversation's open-question counter (1, 2, 3 …), saved at once in memory so two calls
   * never get the same one. See {@link StateV1.setAsideQuestionSequences}: never reset, so a record id made from it is never
   * reused.
   */
  async takeNextOpenQuestionSequence(key: SessionKey): Promise<number> {
    const k = keyToString(key);
    return this.withLock(key, async () => {
      const sequences = (this.state.setAsideQuestionSequences ??= {});
      const next = (sequences[k] ?? 0) + 1;
      sequences[k] = next;
      this.scheduleSave();
      return next;
    });
  }

  // ── requests of tool servers and the web search question (restart survival) ──

  /** @description Every conversation's open tool server requests, keyed by {@link SessionKey} string (a copy of the map). */
  getToolRequests(): Record<string, ToolRequestRecord[]> {
    return { ...(this.state.toolRequests ?? {}) };
  }

  /**
   * @description Replace the open tool server requests of `key`; an empty list removes the entry. At once, without the
   * conversation's lock: the caller reads what it wrote in its next line.
   */
  setToolRequests(key: SessionKey, records: readonly ToolRequestRecord[]): void {
    const k = keyToString(key);
    if (records.length === 0) {
      if (!this.state.toolRequests?.[k]) return;
      delete this.state.toolRequests[k];
      if (Object.keys(this.state.toolRequests).length === 0) delete this.state.toolRequests;
    } else {
      (this.state.toolRequests ??= {})[k] = [...records];
    }
    this.scheduleSave();
  }

  getWebSearchConsent(): WebSearchConsentRecord | undefined {
    return this.state.webSearchConsent;
  }

  setWebSearchConsent(record: WebSearchConsentRecord | undefined): void {
    if (record) this.state.webSearchConsent = record;
    else if (this.state.webSearchConsent) delete this.state.webSearchConsent;
    else return;
    this.scheduleSave();
  }

  /** @description The next number for the id of a tool request or a web search question. See {@link StateV1.requestSequence}. */
  takeNextRequestSequence(): number {
    const next = (this.state.requestSequence ?? 0) + 1;
    this.state.requestSequence = next;
    this.scheduleSave();
    return next;
  }

  // ── armed API-error auto-retries (restart survival) ──

  /**
   * @description Every persisted armed auto-retry across all threads, keyed by
   * {@link SessionKey} string. Read at boot to re-arm the in-memory map after
   * sessions reattach. Returns a shallow copy so callers can't mutate the live
   * state object.
   */
  getApiRetries(): Record<string, ApiRetryState> {
    return { ...(this.state.apiRetries ?? {}) };
  }

  /**
   * @description Persist (upsert) the armed retry for `key`, mirroring the
   * in-memory `apiRetries.set(...)` in `bot.ts` so memory and disk never drift.
   * Crash-window is acceptable on the debounced save: the worst case (process
   * dies in the <=500ms before the flush) just loses that one armed retry, which
   * falls back to the pre-fix behaviour for that thread. Each re-arm (next
   * attempt) goes through here too, so the persisted record always carries the
   * latest attempt and `fireAt`.
   */
  async setApiRetry(key: SessionKey, value: ApiRetryState): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      (this.state.apiRetries ??= {})[k] = value;
      this.scheduleSave();
    });
  }

  /**
   * @description Remove the armed retry for `key`. Mirrors every in-memory
   * `apiRetries.delete(...)` in `bot.ts`. No-op (no save) when absent. The whole
   * map is dropped once empty so an idle bot leaves a clean `state.json`.
   */
  async clearApiRetry(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      // The wait's notice goes with it: a later `/sleep` has no wait to say it cancelled.
      const isNoticeDropped = this.dropOptionalMapEntry('limitWaitNotices', k);
      if (!this.state.apiRetries?.[k]) {
        if (isNoticeDropped) this.scheduleSave();
        return;
      }
      delete this.state.apiRetries[k];
      if (Object.keys(this.state.apiRetries).length === 0) {
        delete this.state.apiRetries;
      }
      this.scheduleSave();
    });
  }

  /** @description What told of `key`'s armed usage-limit wait ({@link StateV1.limitWaitNotices}); a copy, `undefined` when nothing did. */
  getLimitWaitNotice(key: SessionKey): LimitWaitNoticeRecord | undefined {
    const record = this.state.limitWaitNotices?.[keyToString(key)];
    return record === undefined ? undefined : { messageIds: [...record.messageIds], cancelledText: record.cancelledText };
  }

  /**
   * @description Remember messages that told of `key`'s armed usage-limit wait, added to those already kept for it (the plain notice, then
   * a request opened during the wait), with the text `/sleep` rewrites them into (the newest stands). Debounced.
   */
  async addLimitWaitNotice(key: SessionKey, messageIds: readonly number[], cancelledText: string): Promise<void> {
    await this.withLock(key, async () => {
      const notices = (this.state.limitWaitNotices ??= {});
      const kept = notices[keyToString(key)]?.messageIds ?? [];
      notices[keyToString(key)] = { messageIds: [...new Set([...kept, ...messageIds])], cancelledText };
      this.scheduleSave();
    });
  }

  /** @description Every saved fire time of a limit probe ({@link StateV1.limitProbesFired}); a copy. */
  getLimitProbesFired(): Record<string, number> {
    return { ...(this.state.limitProbesFired ?? {}) };
  }

  /** @description Record that `key`'s limit probe fired at `firedAt`. Debounced, like the retry record it follows. */
  async setLimitProbeFired(key: SessionKey, firedAt: number): Promise<void> {
    await this.withLock(key, async () => {
      (this.state.limitProbesFired ??= {})[keyToString(key)] = firedAt;
      this.scheduleSave();
    });
  }

  /** @description Drop `key`'s fired limit probe (and the map once empty). No-op (no save) when absent. */
  async clearLimitProbeFired(key: SessionKey): Promise<void> {
    await this.withLock(key, async () => {
      if (this.dropOptionalMapEntry('limitProbesFired', keyToString(key))) this.scheduleSave();
    });
  }

  /** @description The loss the agent of `key` has not been told about yet ({@link StateV1.lostWork}). */
  getLostWork(key: SessionKey): LostWorkRecord | undefined {
    return this.state.lostWork?.[keyToString(key)];
  }

  /** @description Keep `key`'s untold loss (replacing an older one: the caller merges). Debounced. */
  async setLostWork(key: SessionKey, record: LostWorkRecord): Promise<void> {
    await this.withLock(key, async () => {
      (this.state.lostWork ??= {})[keyToString(key)] = record;
      this.scheduleSave();
    });
  }

  /** @description The conversations whose lost-work resume is in flight ({@link StateV1.lostWorkResumesInFlight}): what a boot redoes. */
  listLostWorkResumesInFlight(): SessionKey[] {
    return Object.keys(this.state.lostWorkResumesInFlight ?? {}).flatMap((keyStr) => {
      const key = tryKeyFromString(keyStr);
      return key === null ? [] : [key];
    });
  }

  /** @description Mark `key`'s lost-work resume in flight since `startedAt`, or drop the mark (`null`). Debounced. */
  async setLostWorkResumeInFlight(key: SessionKey, startedAt: number | null): Promise<void> {
    await this.withLock(key, async () => {
      const k = keyToString(key);
      if (startedAt === null) {
        if (this.dropOptionalMapEntry('lostWorkResumesInFlight', k)) this.scheduleSave();
        return;
      }
      (this.state.lostWorkResumesInFlight ??= {})[k] = startedAt;
      this.scheduleSave();
    });
  }

  /** @description When the bot last resumed `key`'s conversation with a lost-work note ({@link StateV1.lostWorkResumedAt}). */
  getLostWorkResumedAt(key: SessionKey): number | undefined {
    return this.state.lostWorkResumedAt?.[keyToString(key)];
  }

  /** @description The wake queue's waiting lines still in their topics ({@link StateV1.wakeWaitNotices}): what a boot may have to remove. */
  listWakeWaitNotices(): Array<{ key: SessionKey; messageId: number }> {
    return Object.entries(this.state.wakeWaitNotices ?? {}).flatMap(([keyStr, messageId]) => {
      const key = tryKeyFromString(keyStr);
      return key === null ? [] : [{ key, messageId }];
    });
  }

  /** @description The message id of `key`'s waiting line ({@link StateV1.wakeWaitNotices}), `undefined` when it shows none. */
  getWakeWaitNotice(key: SessionKey): number | undefined {
    return this.state.wakeWaitNotices?.[keyToString(key)];
  }

  /** @description Keep (`messageId`) or drop (`null`) the topic's waiting line ({@link StateV1.wakeWaitNotices}). Debounced. */
  setWakeWaitNotice(key: SessionKey, messageId: number | null): void {
    const k = keyToString(key);
    if (messageId === null) {
      if (this.dropOptionalMapEntry('wakeWaitNotices', k)) this.scheduleSave();
      return;
    }
    (this.state.wakeWaitNotices ??= {})[k] = messageId;
    this.scheduleSave();
  }

  /** @description Record that the bot resumed `key`'s conversation with a lost-work note at `resumedAt`. Debounced. */
  async setLostWorkResumedAt(key: SessionKey, resumedAt: number): Promise<void> {
    await this.withLock(key, async () => {
      (this.state.lostWorkResumedAt ??= {})[keyToString(key)] = resumedAt;
      this.scheduleSave();
    });
  }

  /** @description Drop `key`'s loss once the agent was told, or its conversation released. No-op (no save) when absent. */
  async clearLostWork(key: SessionKey): Promise<void> {
    await this.withLock(key, async () => {
      if (this.dropOptionalMapEntry('lostWork', keyToString(key))) this.scheduleSave();
    });
  }

  /** @description What `/sleep` did in `key`'s topic, until its agent is told ({@link StateV1.sleepNotes}). */
  getSleepNote(key: SessionKey): SleepNoteRecord | undefined {
    return this.state.sleepNotes?.[keyToString(key)];
  }

  /** @description Keep what `/sleep` did for the prompt that wakes `key`'s agent (replacing an older note: the caller merges). Flushed. */
  async setSleepNote(key: SessionKey, record: SleepNoteRecord): Promise<void> {
    await this.withLock(key, async () => {
      (this.state.sleepNotes ??= {})[keyToString(key)] = record;
      this.scheduleSave();
    });
    await this.flush();
  }

  /**
   * @description End `key`'s `/sleep` once its agent was told: the note goes, and the watches `/sleep` made quiet
   * (`ScheduleRecord.isWakeQuiet`) wake the agent again from here. One locked step; no-op (no save) when there is neither.
   */
  async endSleep(key: SessionKey): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const isNoteDropped = this.dropOptionalMapEntry('sleepNotes', k);
      const isQuietDropped = this.dropWakeQuietFlags(k);
      if (isNoteDropped || isQuietDropped) this.scheduleSave();
    });
  }

  // ── prompts held during a usage-limit wait (R23) ──

  /** @description The prompts held for `key`, oldest first; `[]` when none. A copy. */
  getLimitHeldPrompts(key: SessionKey): LimitHeldPrompt[] {
    return (this.state.limitHeldPrompts?.[keyToString(key)] ?? []).map((prompt) => ({ ...prompt }));
  }

  /** @description The conversations that hold prompts now (a limit wait's or a pause's). */
  listLimitHeldPromptKeys(): SessionKey[] {
    return Object.keys(this.state.limitHeldPrompts ?? {}).flatMap((k) => {
      const key = tryKeyFromString(k);
      return key === null ? [] : [key];
    });
  }

  /**
   * @description Replace the prompts held for `key`; `[]` drops the entry (and
   * the map once empty). Synchronous in memory — a take must be atomic against
   * a concurrent hold — and saved debounced like the retry record it outlives.
   */
  setLimitHeldPrompts(key: SessionKey, prompts: readonly LimitHeldPrompt[]): void {
    const k = keyToString(key);
    if (prompts.length > 0) {
      (this.state.limitHeldPrompts ??= {})[k] = prompts.map((prompt) => ({ ...prompt }));
    } else {
      if (!this.state.limitHeldPrompts?.[k]) return;
      delete this.state.limitHeldPrompts[k];
      if (Object.keys(this.state.limitHeldPrompts).length === 0) delete this.state.limitHeldPrompts;
    }
    this.scheduleSave();
  }

  // ── messages lost by a stop, their senders not told yet ──

  /** @description The messages whose senders are still to be told, oldest first. A copy. */
  getLostInputs(): LostInputRecord[] {
    return (this.state.lostInputs ?? []).map((record) => ({ ...record }));
  }

  /** @description Replace that list; synchronous in memory, saved debounced — a stop flushes it before it tells anybody. */
  setLostInputs(records: readonly LostInputRecord[]): void {
    if (records.length > 0) this.state.lostInputs = records.map((record) => ({ ...record }));
    else delete this.state.lostInputs;
    this.scheduleSave();
  }

  // ── open requests (request ledger) ──

  /**
   * @description Every open request across all conversations, keyed by the
   * serialized {@link RequestGroupKey}. Returns a shallow copy so callers can't
   * mutate the live state object.
   */
  getOpenRequests(): Record<string, OpenRequestState> {
    return { ...(this.state.openRequests ?? {}) };
  }

  /** @description The open request of `group`, or `undefined`. */
  getOpenRequest(group: RequestGroupKey): OpenRequestState | undefined {
    return this.state.openRequests?.[requestGroupKeyToString(group)];
  }

  /**
   * @description Replace the open request of `group` with what `mutate` returns
   * for the current one (`undefined` removes it), under the lock of the group's
   * CONVERSATION — so a read-decide-write (supersede, close, counter update) is
   * atomic against a concurrent one for the same conversation, whichever of its
   * groups it touches. `mutate` runs
   * synchronously inside the lock; a side effect it performs (the ledger's
   * history append) therefore happens before any other writer sees the result.
   * The whole map is dropped once empty so an idle bot leaves a clean
   * `state.json`.
   */
  async updateOpenRequest(
    group: RequestGroupKey,
    mutate: (current: OpenRequestState | undefined) => OpenRequestState | undefined,
  ): Promise<void> {
    const k = requestGroupKeyToString(group);
    await this.withLock(group.conversation, async () => {
      const current = this.state.openRequests?.[k];
      const next = mutate(current);
      if (next === current) return;
      if (next === undefined) {
        if (!this.dropOptionalMapEntry('openRequests', k)) return;
      } else {
        (this.state.openRequests ??= {})[k] = next;
      }
      this.scheduleSave();
    });
  }

  /**
   * @description Replace the open request of `group` in the same tick, with no lock: for a step that must change several requests and
   * other state with no await between (a task pause, `trackers/taskPause.ts`). Safe beside the locked writers, whose `mutate` reads the
   * current request when it runs and awaits nothing inside. Nothing is written when the group has no open request (it closed meanwhile).
   * Debounced: the caller flushes.
   */
  replaceOpenRequestSync(group: RequestGroupKey, request: OpenRequestState): boolean {
    const k = requestGroupKeyToString(group);
    if (this.state.openRequests?.[k] === undefined) return false;
    this.state.openRequests[k] = request;
    this.scheduleSave();
    return true;
  }

  /** @description The alerts of closed requests still to release (a copy). */
  getUnreleasedRequestAlerts(): Record<string, UnreleasedRequestAlert> {
    return { ...(this.state.unreleasedRequestAlerts ?? {}) };
  }

  /**
   * @description Record that a closed request's alert still needs releasing.
   * Synchronous on purpose: the ledger calls it inside the close's own locked
   * step, so it rides the same save as the close.
   */
  addUnreleasedRequestAlert(requestId: string, alert: UnreleasedRequestAlert): void {
    (this.state.unreleasedRequestAlerts ??= {})[requestId] = alert;
    this.scheduleSave();
  }

  /** @description The alert of `requestId` was released; forget it. */
  removeUnreleasedRequestAlert(requestId: string): void {
    if (!this.state.unreleasedRequestAlerts?.[requestId]) return;
    delete this.state.unreleasedRequestAlerts[requestId];
    if (Object.keys(this.state.unreleasedRequestAlerts).length === 0) delete this.state.unreleasedRequestAlerts;
    this.scheduleSave();
  }

  // ── pinned answers (S8) ──

  /** @description The message id of the latest pinned answer in `key`'s conversation, or `undefined`. */
  getAnswerPinMessageId(key: SessionKey): number | undefined {
    return this.state.answerPins?.[keyToString(key)];
  }

  /**
   * @description Remember the latest pinned answer of `key`'s conversation; the
   * record goes away with the thread's binding. Rides the debounced save: a lost
   * write leaves one extra pinned answer behind, never a wrong unpin.
   */
  async setAnswerPinMessageId(key: SessionKey, messageId: number): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      if (this.state.answerPins?.[k] === messageId) return;
      (this.state.answerPins ??= {})[k] = messageId;
      this.scheduleSave();
    });
  }

  // ── the agent's messages (`reply_to`) ──

  /** @description Whether the bot posted message `messageId` for the agent in `key`'s conversation and still has it on record. */
  checkIsAgentMessageId(key: SessionKey, messageId: number): boolean {
    return getValidAgentMessageIds(this.state.agentMessageIds?.[keyToString(key)]).includes(messageId);
  }

  /** @description Record messages the bot posted for the agent in `key`'s conversation. Rides the debounced save. */
  async recordAgentMessageIds(key: SessionKey, messageIds: readonly number[]): Promise<void> {
    if (messageIds.length === 0) return;
    const k = keyToString(key);
    await this.withLock(key, async () => {
      (this.state.agentMessageIds ??= {})[k] = addAgentMessageIds(getValidAgentMessageIds(this.state.agentMessageIds[k]), messageIds);
      this.scheduleSave();
    });
  }

  // ── album records (a reply to an album item) ──

  /** @description The bot's record of album `mediaGroupId` in `key`'s conversation, or `undefined` when it kept none. */
  findMediaGroup(key: SessionKey, mediaGroupId: string): MediaGroupRecord | undefined {
    return getValidMediaGroupRecords(this.state.mediaGroups?.[keyToString(key)]).find((record) => record.mediaGroupId === mediaGroupId);
  }

  /**
   * @description Record album items seen in `key`'s conversation — sent by the bot or to it (`addMediaGroupItems`: merged per album,
   * the oldest albums dropped past the cap). Rides the debounced save: a lost write only leaves a later reply without the item's place.
   */
  async recordMediaGroupItems(key: SessionKey, items: readonly MediaGroupItem[]): Promise<void> {
    if (items.length === 0) return;
    const k = keyToString(key);
    await this.withLock(key, async () => {
      (this.state.mediaGroups ??= {})[k] = addMediaGroupItems(getValidMediaGroupRecords(this.state.mediaGroups[k]), items);
      this.scheduleSave();
    });
  }

  /** @description Drop `/sleep`'s quiet from every watch of the conversation `k` (no save); whether any had it. */
  private dropWakeQuietFlags(k: string): boolean {
    const schedules = this.state.schedules;
    if (!schedules) return false;
    let isDropped = false;
    for (const [id, record] of Object.entries(schedules)) {
      if (record.threadKey !== k || record.isWakeQuiet !== true) continue;
      const { isWakeQuiet: _isWakeQuiet, ...rest } = record;
      schedules[id] = { ...rest, updatedAt: new Date().toISOString() };
      isDropped = true;
    }
    return isDropped;
  }

  /**
   * Drop `k` from one of the optional per-conversation maps, and the map itself
   * with its last entry (an idle bot leaves a clean `state.json`). `false` when
   * there was no entry. Caller must hold the key lock, or do its whole
   * read-modify-write synchronously in one tick (`setLimitNoteRecord`, like
   * `setLimitHeldPrompts`), so that no other write can interleave.
   */
  private dropOptionalMapEntry(field: OptionalConversationMapField, k: string): boolean {
    const map = this.state[field];
    if (map?.[k] === undefined) return false;
    delete map[k];
    if (Object.keys(map).length === 0) delete this.state[field];
    return true;
  }

  // ── handled limit episodes (boot-recovery marker) ──

  /**
   * @description The `stdout.jsonl` identity recorded when the boot recovery last
   * armed a limit wait for `key`, or `undefined` when it never did. Compared
   * against the live stat so an UNCHANGED log is not recovered twice — see
   * {@link LimitEpisodeMarker}.
   */
  getLimitEpisodeRecovered(key: SessionKey): LimitEpisodeMarker | undefined {
    return this.state.limitEpisodesRecovered?.[keyToString(key)];
  }

  /**
   * @description Record the log identity the boot recovery just armed from.
   * Debounced (a restart guard, not crash-critical: losing the last <=500ms costs
   * at worst one repeated recovery). NOT cleared by `cancelApiRetry` on purpose —
   * that fires on «⏭ Skip once» and on every inbound message, which is exactly the
   * settled-episode case the marker has to outlive.
   */
  async setLimitEpisodeRecovered(key: SessionKey, value: LimitEpisodeMarker): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      (this.state.limitEpisodesRecovered ??= {})[k] = value;
      this.scheduleSave();
    });
  }

  /**
   * Drop `keyStr`'s handled-episode marker (and the whole map once empty). Returns
   * whether anything changed. Caller must hold the key lock.
   */
  private dropLimitEpisodeRecovered(keyStr: string): boolean {
    return this.dropOptionalMapEntry('limitEpisodesRecovered', keyStr);
  }

  // ── transient status-frame ids (restart cleanup) ──

  /**
   * @description Every persisted transient status-frame id list across all
   * threads, keyed by {@link SessionKey} string. Read at boot (after reattach) to
   * delete any frame left on screen by an UNGRACEFUL exit. Returns a shallow copy
   * so callers can't mutate the live state object.
   */
  getTransientFrames(): Record<string, number[]> {
    return { ...(this.state.transientFrames ?? {}) };
  }

  /**
   * @description Replace the persisted transient status-frame ids for `key`
   * (the live "✽ working…" status frame, the thinking indicator, the sub-agent
   * status — whichever are currently on screen). Mirrors the in-memory
   * `ThreadMessageState` write in `bot.ts`'s frame-id setters so disk can clean
   * up what the graceful sweep would have. Debounced (NOT flushed): the frames
   * are cosmetic. An empty list drops the key (and the whole map once empty) so an
   * idle bot leaves a clean `state.json`. A no-op (no save) when the id list is
   * unchanged, so the per-turn create/delete churn doesn't reset the save timer
   * on every identical re-persist.
   */
  async setTransientFrames(key: SessionKey, ids: number[]): Promise<void> {
    const k = keyToString(key);
    await this.withLock(key, async () => {
      const existing = this.state.transientFrames?.[k];
      if (ids.length === 0) {
        if (!existing) return;
        delete this.state.transientFrames![k];
        if (Object.keys(this.state.transientFrames!).length === 0) {
          delete this.state.transientFrames;
        }
        this.scheduleSave();
        return;
      }
      if (existing && existing.length === ids.length && existing.every((v, i) => v === ids[i])) {
        return;
      }
      (this.state.transientFrames ??= {})[k] = ids.slice();
      this.scheduleSave();
    });
  }

  // ── persistence ──

  /** Schedule a save in `saveDebounceMs`. Repeated calls put it off, but never past {@link longestSaveDelayMs} after the first unsaved change. */
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    // `flush` clears both timers. Its errors must not crash the timer chain.
    const saveInBackground = (): void => {
      this.flush().catch(e => console.error('[state] background flush failed:', e));
    };
    this.saveTimer = setTimeout(saveInBackground, this.saveDebounceMs);
    this.saveLimitTimer ??= setTimeout(saveInBackground, Math.max(longestSaveDelayMs, this.saveDebounceMs));
  }

  /**
   * @description Force a save right now and await on-disk persistence.
   *
   * Used by:
   *   - shutdown handlers — to guarantee no in-memory state is lost,
   *   - critical paths (initial corruption-archived fresh-start),
   *   - tests.
   *
   * Internally serialises against any in-flight write — only one rename
   * happens at a time per store.
   */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.saveLimitTimer) {
      clearTimeout(this.saveLimitTimer);
      this.saveLimitTimer = null;
    }
    // A test or a script started from an agent's shell carries the bot's DATA_DIR: the state there is the running instance's.
    if (!checkMayWriteAt(this.statePath)) {
      if (!this.isHeldDataDirReported) {
        console.warn(`[state] ${this.dataDir} belongs to another running instance (its instance.lock): this process does not save its state there`);
        this.isHeldDataDirReported = true;
      }
      return;
    }
    const snapshot = JSON.stringify(this.state, null, 2);
    const writeNow = () => writeFileAtomic(this.statePath, snapshot);
    const next = this.writeChain.then(writeNow, writeNow);
    this.writeChain = next.catch(() => {});
    await next;
  }
}

// ─── singleton wiring ────────────────────────────────────────────────

let singleton: StateStore | null = null;
let singletonInFlight: Promise<StateStore> | null = null;

/**
 * @description Resolve the default `DATA_DIR` for the running bot.
 *
 * Priority:
 *   1. `process.env.DATA_DIR` (set by the operator — required for the
 *      two-instance setup, plan §10.7).
 *   2. `~/.charness` — single-instance default; an install made before the
 *      rename keeps its `~/.telegramCode` while `~/.charness` does not exist
 *      (`resolveDefaultDataDir`).
 *
 * Two bots on the same host MUST set distinct `DATA_DIR` values, otherwise
 * they'd silently share `state.json` and corrupt each other. Plan §16.2
 * adds a startup `.lock` check; that lives in `bot.ts` (Этап 3), not here.
 *
 * ABSOLUTE, whatever the operator wrote (`DATA_DIR=./data`): paths built from it are baked into commands and arguments
 * an agent runs from ITS project folder (the hook settings file and the flag and inbox folders its hooks read), where a
 * path relative to the bot's own working folder names nothing.
 */
export function resolveDataDir(): string {
  return path.resolve(process.env.DATA_DIR || resolveDefaultDataDir());
}

/**
 * @description Create-or-fetch the singleton store. The first call performs
 * `init()` and persists archival/migration side-effects; subsequent calls
 * just return the cached instance.
 *
 * The in-flight promise is cached to keep concurrent first-callers from
 * each constructing a separate `StateStore` (two stores → two competing
 * write chains → corrupted JSON). Production triggers only one call from
 * `startBot()`, but the cost of the guard is trivial.
 *
 * Tests should instantiate `new StateStore(...)` directly instead. `options` apply to the first call only (a test
 * instance's shorter save debounce, `CHARNESS_TEST_TIMINGS`).
 */
export async function getStateStore(options: StateStoreOptions = {}): Promise<StateStore> {
  if (singleton) return singleton;
  if (singletonInFlight) return singletonInFlight;
  singletonInFlight = (async () => {
    const store = new StateStore(resolveDataDir(), options);
    await store.init();
    singleton = store;
    return store;
  })();
  try {
    return await singletonInFlight;
  } finally {
    singletonInFlight = null;
  }
}

/**
 * @description Reset the singleton — only for tests. Production code should
 * never call this; doing so would leak in-flight write promises.
 */
export function _resetStateStoreSingletonForTests(): void {
  singleton = null;
  singletonInFlight = null;
}
