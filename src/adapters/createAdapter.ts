import type { AgentAdapter, AgentApiErrorClass, ClaudeAccountChange, CompactionResult, CompactSelfReviewReader, DisplayPrefsReader, JsonStreamTailWriter, SeenWatermarkWriter, SubagentStatusEvent, ThinkingEvent, ThreadLocaleReader, ToolResultEvent, ToolServerRequest, TopicFolderReader, TurnEndedEvent, WebSearchConsentRequest } from '../types';
import type { ShownAnswersOfTopic } from '../utils/shownAnswers';
import type { OutboundHints } from '../platform/outbound';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { ClaudeCliAdapter } from './claudeCliAdapter';
import { OpenCodeAdapter } from './openCodeAdapter';
import type { OpenCodePendingQuestion } from './openCodeAdapter';
import { TerminalAdapter } from './terminalAdapter';
import { ClaudeJsonStreamAdapter } from './claudeJsonStreamAdapter';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName, claudeTmuxAdapterName, openCodeAdapterName, checkIsClaudeBackend } from './adapterNames';
import type { ClaudeModelReader, SessionLaunchDefaultsReader } from './sessionLaunchDefaults';
import type { ClaudeConfigDirReader, ClaudeModelRejection, ClaudeModelsSink, ClaudeRateLimitSink, ClaudeTurnCostSink } from './claudeConfigDir';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { checkIsOnClaudeAccount, forgetClaudeAccount } from '../utils/claudeAgentAccounts';
import { getOpenCodeProfile, listOpenCodeProfiles, readOpenCodeProfiles, removeOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import type { SkillGivenTwice } from '../utils/skillsGivenTwice';
import { OpenCodeV2Conversations } from '../openCodeV2/moveConversation';
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
import type { OpenCodeV2Client } from '../openCodeV2/client';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { getOpenCodeV2Activation } from '../openCodeV2/selectOpenCodeVersion';
import { deleteOpenCodeV2StoreAside, moveOpenCodeV2StoreAside } from '../openCodeV2/removeStore';
import { createOpenCodeV2Server, readClaudeAccountOfOpenCodeV2Server } from '../openCodeV2/openCodeV2Server';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { mendOpenCodeBinary } from '../opencodeProvision/mendBinary';
import { resolveDataDir } from '../state';

// The predicate lives with the names (a reader of a name should not load a backend); callers keep importing it here.
export { checkIsClaudeBackend };

type AdapterFactory = () => AgentAdapter;

/** The OpenCode backend of this instance, of the store login or of a named one: which version, `openCodeV2/selectOpenCodeVersion.ts`. */
function createOpenCodeBackend(profile?: OpenCodeProfile): AgentAdapter {
  const activation = getOpenCodeV2Activation();
  if (!activation) return new OpenCodeAdapter(profile);
  // An operator's own server has one store: nothing can be anywhere else.
  const conversations = activation.externalUrl === undefined ? getOpenCodeV2Conversations() : undefined;
  return new OpenCodeV2Adapter({
    externalUrl: activation.externalUrl,
    signInFirst: activation.signInFirst,
    profile,
    conversations,
    createServer: (options) => createOpenCodeV2Server({ ...options, mendBinary: () => mendOpenCodeBinary(options.dataDirectory) }),
  });
}

let openCodeV2Conversations: OpenCodeV2Conversations | null = null;

/** The one place that knows the conversations of every OpenCode 2 account of this instance. */
function getOpenCodeV2Conversations(): OpenCodeV2Conversations {
  const dataDirectory = resolveDataDir();
  openCodeV2Conversations ??= new OpenCodeV2Conversations({
    dataDirectory,
    listStores: () => {
      const { profiles, unreadIds } = readOpenCodeProfiles(dataDirectory);
      return { storeNames: [defaultOpenCodeV2StoreName, ...profiles.map((profile) => profile.id)], unreadNames: unreadIds };
    },
    getHome: (storeName) => {
      const profile = storeName === defaultOpenCodeV2StoreName ? undefined : getOpenCodeProfile(dataDirectory, storeName);
      const adapter = profile || storeName === defaultOpenCodeV2StoreName ? getOpenCodeProfileAdapter(profile) : null;
      if (!(adapter instanceof OpenCodeV2Adapter)) throw new Error('the account of the conversation is gone');
      return adapter;
    },
    promptStore: new OpenCodeV2PromptStore(dataDirectory),
  });
  return openCodeV2Conversations;
}

const adapterFactories: Record<string, AdapterFactory> = {
  // Deprecated and frozen tmux-scrape backend: kept for topics already on it and for a `/claude_mode` pick.
  [claudeTmuxAdapterName]: () => new ClaudeCliAdapter(),
  opencode: () => createOpenCodeBackend(),
  terminal: () => new TerminalAdapter(),
  [claudeJsonStreamAdapterName]: () => new ClaudeJsonStreamAdapter({ lifecycle: 'idle', backgroundHoldMs: pendingWorkHoldMs ?? undefined }),
  [claudePerTurnAdapterName]: () => new ClaudeJsonStreamAdapter({ lifecycle: 'perTurn', backgroundHoldMs: pendingWorkHoldMs ?? undefined }),
};

/**
 * @description Adapters that consume the injected per-thread display-prefs
 * reader + seen-watermark writer (the two DI seams wired at boot). Structural
 * check via method presence rather than N `instanceof` branches, so a new
 * adapter that exposes the setters is picked up without editing every wiring
 * site.
 */
function checkAdapterTakesDisplayPrefs(adapter: AgentAdapter): adapter is AgentAdapter & { setDisplayPrefsReader(reader: DisplayPrefsReader): void } {
  return typeof (adapter as { setDisplayPrefsReader?: unknown }).setDisplayPrefsReader === 'function';
}

function checkAdapterTakesLocaleReader(adapter: AgentAdapter): adapter is AgentAdapter & { setThreadLocaleReader(reader: ThreadLocaleReader): void } {
  return typeof (adapter as { setThreadLocaleReader?: unknown }).setThreadLocaleReader === 'function';
}

function checkAdapterTakesTopicFolderReader(adapter: AgentAdapter): adapter is AgentAdapter & { setTopicFolderReader(reader: TopicFolderReader): void } {
  return typeof (adapter as { setTopicFolderReader?: unknown }).setTopicFolderReader === 'function';
}

function checkAdapterTakesCompactSelfReviewReader(adapter: AgentAdapter): adapter is AgentAdapter & { setCompactSelfReviewReader(reader: CompactSelfReviewReader): void } {
  return typeof (adapter as { setCompactSelfReviewReader?: unknown }).setCompactSelfReviewReader === 'function';
}

function checkAdapterTakesWatermarkWriter(adapter: AgentAdapter): adapter is AgentAdapter & { setSeenWatermarkWriter(writer: SeenWatermarkWriter): void } {
  return typeof (adapter as { setSeenWatermarkWriter?: unknown }).setSeenWatermarkWriter === 'function';
}

function checkAdapterTakesShownAnswers(adapter: AgentAdapter): adapter is AgentAdapter & { setShownAnswers(shownAnswers: ShownAnswersOfTopic<SessionKey>): void } {
  return typeof (adapter as { setShownAnswers?: unknown }).setShownAnswers === 'function';
}

function checkAdapterTakesLaunchDefaults(adapter: AgentAdapter): adapter is AgentAdapter & { setSessionLaunchDefaultsReader(reader: SessionLaunchDefaultsReader): void } {
  return 'setSessionLaunchDefaultsReader' in adapter && typeof adapter.setSessionLaunchDefaultsReader === 'function';
}

function checkAdapterTakesClaudeModelReader(adapter: AgentAdapter): adapter is AgentAdapter & { setClaudeModelReader(reader: ClaudeModelReader): void } {
  return 'setClaudeModelReader' in adapter && typeof adapter.setClaudeModelReader === 'function';
}

function checkAdapterTakesClaudeConfigDirReader(adapter: AgentAdapter): adapter is AgentAdapter & { setClaudeConfigDirReader(reader: ClaudeConfigDirReader): void } {
  return typeof (adapter as { setClaudeConfigDirReader?: unknown }).setClaudeConfigDirReader === 'function';
}

function checkAdapterTakesServerUpBudget(adapter: AgentAdapter): adapter is AgentAdapter & { setServerRestartRetryBudgetMs(budgetMs: number): void } {
  return typeof (adapter as { setServerRestartRetryBudgetMs?: unknown }).setServerRestartRetryBudgetMs === 'function';
}

function checkAdapterStopsProfileServer(adapter: AgentAdapter): adapter is AgentAdapter & { stopProfileServer(): Promise<void> } {
  return 'stopProfileServer' in adapter && typeof adapter.stopProfileServer === 'function';
}

function checkAdapterTakesJsonStreamTailWriter(adapter: AgentAdapter): adapter is AgentAdapter & { setJsonStreamTailWriter(writer: JsonStreamTailWriter): void } {
  return typeof (adapter as { setJsonStreamTailWriter?: unknown }).setJsonStreamTailWriter === 'function';
}

/** Singleton adapter instances — one per adapter name */
const adapterInstances = new Map<string, AgentAdapter>();

/**
 * Which adapter each thread is currently using. Keyed by serialised `SessionKey`
 * (`"<chatId>:<threadId>"`) so the choice is per-thread, not per-user
 * (plan §10.4). One physical Telegram user may drive multiple threads on
 * different agents simultaneously.
 */
const threadAdapterNames = new Map<string, string>();

/** Event listener forwarder — wired up per adapter instance. */
type OutputHandler = (key: SessionKey, output: string, meta?: OutboundHints) => void;
type StatusHandler = (key: SessionKey, status: string) => void;
type QuestionHandler = (key: SessionKey, question: OpenCodePendingQuestion) => void;
type ThinkingHandler = (key: SessionKey, payload: ThinkingEvent) => void;
type ToolResultHandler = (key: SessionKey, payload: ToolResultEvent) => void;
type SubagentStatusHandler = (key: SessionKey, payload: SubagentStatusEvent) => void;
type ApiErrorHandler = (key: SessionKey, error: AgentApiErrorClass) => void;
type SessionKeyHandler = (key: SessionKey) => void;
type ToolRequestHandler = (key: SessionKey, request: ToolServerRequest) => void;
type WebSearchConsentHandler = (key: SessionKey, request: WebSearchConsentRequest) => void;
type RequestClosedHandler = (key: SessionKey, formId: string) => void;
type ErrorHandler = (key: SessionKey, error: Error) => void;
/** `trigger` — the CLI's own word for what started the compaction (`manual`, `auto`), when it gave one. */
type ContextCompactedHandler = (key: SessionKey, trigger: string | null) => void;
type ClaudeModelRejectedHandler = (key: SessionKey, rejection: ClaudeModelRejection) => void;
type TurnEndedHandler = (key: SessionKey, event: TurnEndedEvent) => void;
type MessagesLostHandler = (key: SessionKey, texts: string[]) => void;
type ClaudeAccountChangedHandler = (key: SessionKey, change: ClaudeAccountChange) => void;
type SkillsGivenTwiceHandler = (key: SessionKey, skills: SkillGivenTwice[]) => void;
type CompactionRecoveredHandler = (key: SessionKey, outcome: Promise<CompactionResult>) => void;

let onOutput: OutputHandler | null = null;
let onStatus: StatusHandler | null = null;
let onStatusWithdrawn: SessionKeyHandler | null = null;
let onQuestion: QuestionHandler | null = null;
let onThinking: ThinkingHandler | null = null;
let onToolResult: ToolResultHandler | null = null;
let onSubagentStatus: SubagentStatusHandler | null = null;
let onApiError: ApiErrorHandler | null = null;
let onNoResponse: SessionKeyHandler | null = null;
let onQuestionGone: SessionKeyHandler | null = null;
let onToolRequest: ToolRequestHandler | null = null;
let onWebSearchConsent: WebSearchConsentHandler | null = null;
let onRequestClosed: RequestClosedHandler | null = null;
let onClosed: SessionKeyHandler | null = null;
let onStarted: SessionKeyHandler | null = null;
let onStopped: SessionKeyHandler | null = null;
let onSuspended: SessionKeyHandler | null = null;
let onTurnEnded: TurnEndedHandler | null = null;
let onClaudeModelRejected: ClaudeModelRejectedHandler | null = null;
let onMidTurnAnswerMissing: SessionKeyHandler | null = null;
let onContextCompacted: ContextCompactedHandler | null = null;
let onSkillsGivenTwice: SkillsGivenTwiceHandler | null = null;
let onCompactionRecovered: CompactionRecoveredHandler | null = null;
let onConversationLost: SessionKeyHandler | null = null;
let onMessagesLost: MessagesLostHandler | null = null;
let onClaudeAccountChanged: ClaudeAccountChangedHandler | null = null;
let onError: ErrorHandler | null = null;

/** Per-thread display-prefs reader for BOTH adapters — same late-wiring idiom
 * as the event handlers above: registered once at bot boot, applied to each
 * instance whether it exists already or is created later. */
let displayPrefsReader: DisplayPrefsReader | null = null;

/**
 * @description Register the per-thread display-prefs reader both adapters
 * consult while PRODUCING output (the prefs that cannot be resolved at the
 * bot's render time): OpenCode branches a child-session part on its SSE hot
 * path (compact = status, full = separate streamed accumulator) and Claude's
 * relay classifies each scraped chunk and routes tool / panel / sub-agent
 * segments per the `toolResults` and `subagent` prefs (S4). Until registered,
 * both adapters fall back to all-fields-`minimal`.
 */
export function registerDisplayPrefsReader(reader: DisplayPrefsReader): void {
  displayPrefsReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesDisplayPrefs(adapter)) adapter.setDisplayPrefsReader(reader);
  }
}

/** Per-thread locale reader for BOTH adapters — same late-wiring idiom as
 * {@link registerDisplayPrefsReader}: registered once at bot boot, applied to
 * each instance whether it exists already or is created later. */
let threadLocaleReader: ThreadLocaleReader | null = null;

/**
 * @description Register the per-thread locale reader both adapters consult when
 * formatting user-facing strings on their own hot paths (Claude's poll loop,
 * OpenCode's SSE handler). Without this, those `t(...)` calls fall back to
 * `en` regardless of the chat's resolved locale. Wired in `bot.ts` to
 * `getLocaleForKey`.
 */
export function registerThreadLocaleReader(reader: ThreadLocaleReader): void {
  threadLocaleReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesLocaleReader(adapter)) adapter.setThreadLocaleReader(reader);
  }
}

/** Late-wired like {@link registerThreadLocaleReader}. */
let topicFolderReader: TopicFolderReader | null = null;

/** @description Register the reader of a topic's folder, for a question about a topic with no live session (OpenCode 2). */
export function registerTopicFolderReader(reader: TopicFolderReader): void {
  topicFolderReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesTopicFolderReader(adapter)) adapter.setTopicFolderReader(reader);
  }
}

/** `/compact_self_review` per topic — same late-wiring idiom. */
let compactSelfReviewReader: CompactSelfReviewReader | null = null;

/** @description Register the reader of a topic's `/compact_self_review` (OpenCode 2 tells its server's plugin). */
export function registerCompactSelfReviewReader(reader: CompactSelfReviewReader): void {
  compactSelfReviewReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesCompactSelfReviewReader(adapter)) adapter.setCompactSelfReviewReader(reader);
  }
}

/** @description After `/compact_self_review` changed: every adapter in use tells its live sessions' backend. */
export function syncCompactSelfReviewOfLiveSessions(): void {
  for (const adapter of adapterInstances.values()) adapter.syncCompactSelfReview?.();
}

/** Per-thread seen-watermark writer for BOTH adapters — same late-wiring idiom
 * as {@link registerDisplayPrefsReader}: registered once at bot boot, applied to
 * each instance whether it exists already or is created later. */
let seenWatermarkWriter: SeenWatermarkWriter | null = null;

/**
 * @description Register the callback both adapters invoke at TURN END to advance
 * the per-thread {@link import('../types').SeenWatermark} in `state.json`. No
 * adapter writes state directly; `bot.ts` wires this to `state.setSeenWatermark`.
 * Until registered (or for an embedded/test caller that never wires it), the
 * adapters' advance call is a no-op and watermarking is simply skipped.
 */
export function registerSeenWatermarkWriter(writer: SeenWatermarkWriter): void {
  seenWatermarkWriter = writer;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesWatermarkWriter(adapter)) adapter.setSeenWatermarkWriter(writer);
  }
}

/** How far each topic has been shown its agent's answer — same late-wiring idiom. */
let shownAnswersOfTopic: ShownAnswersOfTopic<SessionKey> | null = null;

/** @description Register what tells an adapter where a topic's answer stood when the bot stopped (OpenCode). */
export function registerShownAnswers(shownAnswers: ShownAnswersOfTopic<SessionKey>): void {
  shownAnswersOfTopic = shownAnswers;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesShownAnswers(adapter)) adapter.setShownAnswers(shownAnswers);
  }
}

/** @description A graceful shutdown: every adapter in use hands over what its sessions wrote last (`AgentAdapter.flushAllPendingOutput`). */
export function flushPendingOutputOfAllSessions(): void {
  for (const adapter of adapterInstances.values()) adapter.flushAllPendingOutput?.();
}

/** A test instance's bound on the retries that bring the OpenCode server up — same late-wiring idiom; `null`: the adapter's own. */
let openCodeServerUpBudgetMs: number | null = null;

/**
 * @description Register a test instance's shorter bound on the retries that bring the OpenCode server up
 * (`CHARNESS_TEST_TIMINGS` `openCodeServerUpBudgetMs`), applied to the instance whether it exists already or is
 * created later. Never called in production: the adapter keeps its 60 s.
 */
export function registerOpenCodeServerUpBudgetMs(budgetMs: number): void {
  openCodeServerUpBudgetMs = budgetMs;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesServerUpBudget(adapter)) adapter.setServerRestartRetryBudgetMs(budgetMs);
  }
}

/** A test instance's pending-work hold for the json-stream adapters — same late-wiring idiom; `null`: the adapters' own 6 h. */
let pendingWorkHoldMs: number | null = null;

/**
 * @description Register a test instance's shorter pending-work hold (`CHARNESS_TEST_TIMINGS` `backgroundHoldMaxMs`,
 * `utils/jsonStreamPendingWork.ts`), applied to the json-stream adapters whether they exist already or are created later.
 * Never called in production: the adapters keep their 6 h.
 */
export function registerPendingWorkHoldMs(holdMs: number): void {
  pendingWorkHoldMs = holdMs;
  for (const adapter of adapterInstances.values()) {
    if (adapter instanceof ClaudeJsonStreamAdapter) adapter.setPendingWorkHoldMs(holdMs);
  }
}

/** Per-thread json-stream tail-offset writer — same late-wiring idiom. */
let jsonStreamTailWriter: JsonStreamTailWriter | null = null;

/**
 * @description Register the callback the json-stream adapter invokes as its
 * stdout tail consumes lines, persisting the line-boundary offset a restarted
 * bot resumes from (plan 2026-07-05-jsonstream-restart-isolation). Wired in
 * `bot.ts` to `state.setJsonStreamTail`; inert (no-op) until registered.
 */
export function registerJsonStreamTailWriter(writer: JsonStreamTailWriter): void {
  jsonStreamTailWriter = writer;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesJsonStreamTailWriter(adapter)) adapter.setJsonStreamTailWriter(writer);
  }
}

/** Per-conversation launch defaults (model / effort) — same late-wiring idiom. */
let sessionLaunchDefaultsReader: SessionLaunchDefaultsReader | null = null;

/**
 * @description Register what a platform wants a new session launched with (Jira
 * plan J5, R15: `jira.json`'s model and effort). Wired by the Jira connector when
 * it starts; until then (and for Telegram) sessions launch as before.
 */
export function registerSessionLaunchDefaultsReader(reader: SessionLaunchDefaultsReader): void {
  sessionLaunchDefaultsReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesLaunchDefaults(adapter)) adapter.setSessionLaunchDefaultsReader(reader);
  }
}

/** The Claude config directory per conversation (the account profile) — same late-wiring idiom. */
let claudeConfigDirReader: ClaudeConfigDirReader | null = null;

/**
 * @description Register the reader of a conversation's Claude config directory (its account profile,
 * `utils/claudeProfiles.ts`). Wired by the bot once its state is loaded; both Claude adapters read it at every
 * spawn. Until then every process runs on the default profile.
 */
export function registerClaudeConfigDirReader(reader: ClaudeConfigDirReader): void {
  claudeConfigDirReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesClaudeConfigDirReader(adapter)) adapter.setClaudeConfigDirReader(reader);
  }
}

/** The Claude model kept per conversation — same late-wiring idiom. */
let claudeModelReader: ClaudeModelReader | null = null;

/** Register the reader of a conversation's kept Claude model. Wired by the bot once its state is loaded; both Claude adapters read it at every start and resume. */
export function registerClaudeModelReader(reader: ClaudeModelReader): void {
  claudeModelReader = reader;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesClaudeModelReader(adapter)) adapter.setClaudeModelReader(reader);
  }
}

/** Where the json-stream adapter reports `rate_limit_event` frames (the per-profile usage cache) — same idiom. */
let claudeRateLimitSink: ClaudeRateLimitSink | null = null;

function checkAdapterTakesClaudeRateLimitSink(adapter: AgentAdapter): adapter is AgentAdapter & { setClaudeRateLimitSink(sink: ClaudeRateLimitSink): void } {
  return typeof (adapter as { setClaudeRateLimitSink?: unknown }).setClaudeRateLimitSink === 'function';
}

export function registerClaudeRateLimitSink(sink: ClaudeRateLimitSink): void {
  claudeRateLimitSink = sink;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesClaudeRateLimitSink(adapter)) adapter.setClaudeRateLimitSink(sink);
  }
}

/** Where the json-stream adapter reports every turn's cost (an API account's spend) — same idiom. */
let claudeTurnCostSink: ClaudeTurnCostSink | null = null;

function checkAdapterTakesClaudeTurnCostSink(adapter: AgentAdapter): adapter is AgentAdapter & { setClaudeTurnCostSink(sink: ClaudeTurnCostSink): void } {
  return typeof (adapter as { setClaudeTurnCostSink?: unknown }).setClaudeTurnCostSink === 'function';
}

export function registerClaudeTurnCostSink(sink: ClaudeTurnCostSink): void {
  claudeTurnCostSink = sink;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesClaudeTurnCostSink(adapter)) adapter.setClaudeTurnCostSink(sink);
  }
}

/** Where the json-stream adapter reports what a start said of the models (the model screens) — same idiom. */
let claudeModelsSink: ClaudeModelsSink | null = null;

function checkAdapterTakesClaudeModelsSink(adapter: AgentAdapter): adapter is AgentAdapter & { setClaudeModelsSink(sink: ClaudeModelsSink): void } {
  return typeof (adapter as { setClaudeModelsSink?: unknown }).setClaudeModelsSink === 'function';
}

export function registerClaudeModelsSink(sink: ClaudeModelsSink): void {
  claudeModelsSink = sink;
  for (const adapter of adapterInstances.values()) {
    if (checkAdapterTakesClaudeModelsSink(adapter)) adapter.setClaudeModelsSink(sink);
  }
}

function wireAdapterEvents(adapter: AgentAdapter): void {
  if (onOutput) adapter.on('output', onOutput);
  if (onStatus) adapter.on('status', onStatus);
  if (onStatusWithdrawn) adapter.on('statusWithdrawn', onStatusWithdrawn);
  if (onQuestion) adapter.on('question', onQuestion);
  if (onThinking) adapter.on('thinking', onThinking);
  if (onToolResult) adapter.on('toolResult', onToolResult);
  if (onSubagentStatus) adapter.on('subagentStatus', onSubagentStatus);
  if (onApiError) adapter.on('apiError', onApiError);
  if (onNoResponse) adapter.on('noResponse', onNoResponse);
  if (onQuestionGone) adapter.on('questionGone', onQuestionGone);
  if (onToolRequest) adapter.on('toolRequest', onToolRequest);
  if (onWebSearchConsent) adapter.on('webSearchConsent', onWebSearchConsent);
  if (onRequestClosed) adapter.on('requestClosed', onRequestClosed);
  if (onClosed) adapter.on('closed', onClosed);
  if (onStarted) adapter.on('started', onStarted);
  if (onStopped) adapter.on('stopped', onStopped);
  if (onSuspended) adapter.on('suspended', onSuspended);
  if (onTurnEnded) adapter.on('turnEnded', onTurnEnded);
  if (onClaudeModelRejected) adapter.on('claudeModelRejected', onClaudeModelRejected);
  if (onMidTurnAnswerMissing) adapter.on('midTurnAnswerMissing', onMidTurnAnswerMissing);
  if (onContextCompacted) adapter.on('contextCompacted', onContextCompacted);
  if (onCompactionRecovered) adapter.on('compactionRecovered', onCompactionRecovered);
  if (onSkillsGivenTwice) adapter.on('skillsGivenTwice', onSkillsGivenTwice);
  if (onConversationLost) adapter.on('conversationLost', onConversationLost);
  if (onMessagesLost) adapter.on('messagesLost', onMessagesLost);
  if (onClaudeAccountChanged) adapter.on('claudeAccountChanged', onClaudeAccountChanged);
  // Always register error handler to prevent ERR_UNHANDLED_ERROR crash.
  adapter.on('error', (key: SessionKey, error: Error) => {
    if (onError) {
      onError(key, error);
    } else {
      console.error(`[${adapter.name}] Unhandled adapter error for ${keyToString(key)}:`, error.message);
    }
  });
}

/**
 * @description Register global event handlers that will be wired to all adapter instances.
 * Call this once at bot startup before any adapters are created.
 */
export function registerAdapterEventHandlers(handlers: {
  onOutput: OutputHandler;
  onStatus?: StatusHandler;
  onStatusWithdrawn?: SessionKeyHandler;
  onQuestion?: QuestionHandler;
  onThinking?: ThinkingHandler;
  onToolResult?: ToolResultHandler;
  onSubagentStatus?: SubagentStatusHandler;
  onApiError?: ApiErrorHandler;
  onNoResponse?: SessionKeyHandler;
  onQuestionGone?: SessionKeyHandler;
  onToolRequest?: ToolRequestHandler;
  onWebSearchConsent?: WebSearchConsentHandler;
  onRequestClosed?: RequestClosedHandler;
  onClosed: SessionKeyHandler;
  onStarted?: SessionKeyHandler;
  onStopped?: SessionKeyHandler;
  onSuspended?: SessionKeyHandler;
  onTurnEnded?: TurnEndedHandler;
  onClaudeModelRejected?: ClaudeModelRejectedHandler;
  onMidTurnAnswerMissing?: SessionKeyHandler;
  onContextCompacted?: ContextCompactedHandler;
  onSkillsGivenTwice?: SkillsGivenTwiceHandler;
  onCompactionRecovered?: CompactionRecoveredHandler;
  onConversationLost?: SessionKeyHandler;
  onMessagesLost?: MessagesLostHandler;
  onClaudeAccountChanged?: ClaudeAccountChangedHandler;
  onError?: ErrorHandler;
}): void {
  onOutput = handlers.onOutput;
  onStatus = handlers.onStatus ?? null;
  onStatusWithdrawn = handlers.onStatusWithdrawn ?? null;
  onQuestion = handlers.onQuestion ?? null;
  onThinking = handlers.onThinking ?? null;
  onToolResult = handlers.onToolResult ?? null;
  onSubagentStatus = handlers.onSubagentStatus ?? null;
  onApiError = handlers.onApiError ?? null;
  onNoResponse = handlers.onNoResponse ?? null;
  onQuestionGone = handlers.onQuestionGone ?? null;
  onToolRequest = handlers.onToolRequest ?? null;
  onWebSearchConsent = handlers.onWebSearchConsent ?? null;
  onRequestClosed = handlers.onRequestClosed ?? null;
  onClosed = handlers.onClosed;
  onStarted = handlers.onStarted ?? null;
  onStopped = handlers.onStopped ?? null;
  onSuspended = handlers.onSuspended ?? null;
  onTurnEnded = handlers.onTurnEnded ?? null;
  onClaudeModelRejected = handlers.onClaudeModelRejected ?? null;
  onMidTurnAnswerMissing = handlers.onMidTurnAnswerMissing ?? null;
  onContextCompacted = handlers.onContextCompacted ?? null;
  onSkillsGivenTwice = handlers.onSkillsGivenTwice ?? null;
  onCompactionRecovered = handlers.onCompactionRecovered ?? null;
  onConversationLost = handlers.onConversationLost ?? null;
  onMessagesLost = handlers.onMessagesLost ?? null;
  onClaudeAccountChanged = handlers.onClaudeAccountChanged ?? null;
  onError = handlers.onError ?? null;

  // Wire to already-created instances
  for (const adapter of adapterInstances.values()) {
    wireAdapterEvents(adapter);
  }
}

let readThreadOpenCodeProfile: ((key: SessionKey) => OpenCodeProfile | undefined) | undefined;

export function registerOpenCodeProfileReader(reader: typeof readThreadOpenCodeProfile): void {
  readThreadOpenCodeProfile = reader;
}

export function getAdapter(name: string, key?: SessionKey): AgentAdapter {
  return getAdapterInstance(name, name === openCodeAdapterName && key ? readThreadOpenCodeProfile?.(key) : undefined);
}

export function getOpenCodeProfileAdapter(profile?: OpenCodeProfile): AgentAdapter {
  return getAdapterInstance(openCodeAdapterName, profile);
}

/** @description The API of the OpenCode 2 server that has the store of `profile` (the default login's: none), brought up when it is down. */
export function connectOpenCodeV2Client(profile?: OpenCodeProfile): Promise<OpenCodeV2Client> {
  const adapter = getOpenCodeProfileAdapter(profile);
  if (!(adapter instanceof OpenCodeV2Adapter)) return Promise.reject(new Error('this instance runs OpenCode 1'));
  return adapter.connectClient();
}

/** The side of an OpenCode 2 account's removal that its store and server are on (`openCodeAccountRemoval.ts`). */
export interface OpenCodeV2AccountStore {
  /** From here on no topic starts or takes up a conversation on the account, until it is called with `false`. */
  setBeingRemoved(isBeingRemoved: boolean): void;
  listTopicsAwake(): SessionKey[];
  /** Bring every conversation that lives on the account to the default login's store. */
  bringAllToDefault(): Promise<void>;
}

/** @description The store of an account of the bot's own OpenCode 2 servers; `null` on OpenCode 1 and with an operator's own server. */
export function getOpenCodeV2AccountStore(profile: OpenCodeProfile): OpenCodeV2AccountStore | null {
  const adapter = getOpenCodeProfileAdapter(profile);
  const defaultAdapter = getOpenCodeProfileAdapter();
  if (!(adapter instanceof OpenCodeV2Adapter) || !(defaultAdapter instanceof OpenCodeV2Adapter) || getOpenCodeV2Activation()?.externalUrl !== undefined) return null;
  return {
    setBeingRemoved: (isBeingRemoved) => adapter.setBeingRemoved(isBeingRemoved),
    listTopicsAwake: () => adapter.listTopicsAwake(),
    bringAllToDefault: () => getOpenCodeV2Conversations().bringAll(adapter, defaultAdapter),
  };
}

/**
 * The files and the server of an OpenCode 2 account. Its topics have left it, so whatever fails here only stays for the next start of
 * the bot, which deletes what is aside; a store that cannot even be moved aside loses its logins and its name.
 */
async function removeOpenCodeV2Account(profile: OpenCodeProfile, adapter: OpenCodeV2Adapter): Promise<void> {
  const logFailure = (what: string) => (error: unknown) => {
    console.warn(`[accounts] ${what} of the removed OpenCode account ${profile.id}:`, error instanceof Error ? error.message : error);
  };
  const dataDirectory = resolveDataDir();
  await adapter.stopProfileServer().catch(logFailure('the server could not be stopped'));
  try {
    const aside = moveOpenCodeV2StoreAside(dataDirectory, profile.id);
    if (aside !== null) await deleteOpenCodeV2StoreAside(dataDirectory, aside).catch(logFailure('the store could not be deleted'));
  } catch (error) {
    logFailure('the store could not be moved aside')(error);
    removeOpenCodeProfile(profile);
  }
}

/**
 * @description Removes a named OpenCode login (its topics have moved off it). Where its server keeps the logins (OpenCode 2),
 * every one of its provider is signed out first, and its whole store goes with the server ({@link removeOpenCodeV2Account}). On
 * OpenCode 1 its files go — from then on `getOpenCodeProfile` knows no such login, so nothing can start a server for it — then its
 * server is stopped through its record, a process an earlier bot run left too (through a throw-away adapter when this run never made
 * one), and its adapter is forgotten.
 */
export async function removeOpenCodeAccount(profile: OpenCodeProfile): Promise<void> {
  const instanceKey = getAdapterInstanceKey(openCodeAdapterName, profile);
  // Without an adapter in memory a throw-away one finds the server through its record.
  const adapter = adapterInstances.get(instanceKey) ?? createOpenCodeBackend(profile);
  await adapter.deleteProviderLogins?.(profile.provider).catch((error: unknown) => {
    console.warn(`[accounts] the logins of the OpenCode account ${profile.id} could not be deleted:`, error instanceof Error ? error.message : error);
  });
  if (adapter instanceof OpenCodeV2Adapter) {
    await removeOpenCodeV2Account(profile, adapter);
    adapterInstances.delete(instanceKey);
    return;
  }
  removeOpenCodeProfile(profile);
  adapterInstances.delete(instanceKey);
  if (checkAdapterStopsProfileServer(adapter)) await adapter.stopProfileServer();
}

/**
 * @description The Claude account `claudeAccount` is removed, or a new one is about to get its id: no OpenCode account runs on it from now
 * on, or it would be put on somebody else's subscription that nobody chose. The server is asked too, not the account's file alone: a
 * removal that did not come to its end has cleared the file and may have left the server running. Never rejects.
 */
export async function takeOpenCodeAccountsOffClaudeAccount(dataDir: string, claudeAccount: string): Promise<void> {
  const profiles = listOpenCodeProfiles(dataDir).filter(({ id, provider, dataHome }) => provider === claudeAgentProviderId &&
    (checkIsOnClaudeAccount(dataHome, claudeAccount) || readClaudeAccountOfOpenCodeV2Server(getOpenCodeV2Store(dataDir, id).recordFile) === claudeAccount));
  await Promise.all(profiles.map(async (profile) => {
    try {
      const adapter = getOpenCodeProfileAdapter(profile);
      // The accounts of OpenCode 2 stay on the disk while the bot runs OpenCode 1.
      if (adapter.leaveClaudeAccount === undefined) forgetClaudeAccount(profile.dataHome, claudeAccount);
      else await adapter.leaveClaudeAccount(claudeAccount);
    } catch (error) {
      console.warn(`[accounts] the server of the OpenCode account ${profile.id} is still on the removed Claude account ${claudeAccount}:`, error instanceof Error ? error.message : error);
    }
  }));
}

function getAdapterInstanceKey(name: string, profile?: OpenCodeProfile): string {
  return profile ? `${name}:${profile.id}` : name;
}

function getAdapterInstance(name: string, profile?: OpenCodeProfile): AgentAdapter {
  const instanceKey = getAdapterInstanceKey(name, profile);
  let adapter = adapterInstances.get(instanceKey);
  if (!adapter) {
    const factory = adapterFactories[name];
    if (!factory) {
      throw new Error(`Unknown adapter: ${name}. Available: ${Object.keys(adapterFactories).join(', ')}`);
    }
    adapter = profile ? createOpenCodeBackend(profile) : factory();
    adapterInstances.set(instanceKey, adapter);
    wireAdapterEvents(adapter);
    if (displayPrefsReader && checkAdapterTakesDisplayPrefs(adapter)) {
      adapter.setDisplayPrefsReader(displayPrefsReader);
    }
    if (threadLocaleReader && checkAdapterTakesLocaleReader(adapter)) {
      adapter.setThreadLocaleReader(threadLocaleReader);
    }
    if (topicFolderReader && checkAdapterTakesTopicFolderReader(adapter)) {
      adapter.setTopicFolderReader(topicFolderReader);
    }
    if (compactSelfReviewReader && checkAdapterTakesCompactSelfReviewReader(adapter)) {
      adapter.setCompactSelfReviewReader(compactSelfReviewReader);
    }
    if (seenWatermarkWriter && checkAdapterTakesWatermarkWriter(adapter)) {
      adapter.setSeenWatermarkWriter(seenWatermarkWriter);
    }
    if (shownAnswersOfTopic && checkAdapterTakesShownAnswers(adapter)) {
      adapter.setShownAnswers(shownAnswersOfTopic);
    }
    if (jsonStreamTailWriter && checkAdapterTakesJsonStreamTailWriter(adapter)) {
      adapter.setJsonStreamTailWriter(jsonStreamTailWriter);
    }
    if (sessionLaunchDefaultsReader && checkAdapterTakesLaunchDefaults(adapter)) {
      adapter.setSessionLaunchDefaultsReader(sessionLaunchDefaultsReader);
    }
    if (claudeConfigDirReader && checkAdapterTakesClaudeConfigDirReader(adapter)) {
      adapter.setClaudeConfigDirReader(claudeConfigDirReader);
    }
    if (claudeModelReader && checkAdapterTakesClaudeModelReader(adapter)) {
      adapter.setClaudeModelReader(claudeModelReader);
    }
    if (claudeRateLimitSink && checkAdapterTakesClaudeRateLimitSink(adapter)) {
      adapter.setClaudeRateLimitSink(claudeRateLimitSink);
    }
    if (claudeTurnCostSink && checkAdapterTakesClaudeTurnCostSink(adapter)) {
      adapter.setClaudeTurnCostSink(claudeTurnCostSink);
    }
    if (claudeModelsSink && checkAdapterTakesClaudeModelsSink(adapter)) {
      adapter.setClaudeModelsSink(claudeModelsSink);
    }
    if (openCodeServerUpBudgetMs !== null && checkAdapterTakesServerUpBudget(adapter)) {
      adapter.setServerRestartRetryBudgetMs(openCodeServerUpBudgetMs);
    }
  }
  return adapter;
}

/**
 * @description Adapters registered in the factory (so `getAdapter`, sweeps, and
 * reattach see them) but HIDDEN from every user-facing surface — the `/start`
 * agent list and the agent-selection keyboard. `claude-json-stream` is reached
 * through the `/claude_mode` backend switch, never a start-list entry of its
 * own — listing it next to "Claude Code" would read as two different agents.
 */
const hiddenAdapterNames = new Set<string>([claudeJsonStreamAdapterName, claudePerTurnAdapterName]);

export function getAvailableAdapters(): Array<{ name: string; label: string }> {
  return Object.keys(adapterFactories)
    .filter(name => !hiddenAdapterNames.has(name))
    .map(name => {
      // Get label from factory by creating a temp instance only if not already created
      const adapter = adapterInstances.get(name);
      if (adapter) {
        return { name, label: adapter.label };
      }
      // Use known labels to avoid creating unnecessary instances
      const labels: Record<string, string> = {
        claude: 'Claude Code',
        opencode: 'OpenCode',
        terminal: 'Terminal',
      };
      return { name, label: labels[name] || name };
    });
}

/**
 * @description The default Claude Code BACKEND — the one a `/claude` start opens
 * when the thread has made no explicit `/claude_mode` pick. Used ONLY by
 * {@link resolveClaudeBackendName}; it is NOT a general "default agent" fallback.
 * A thread with no adapter pick at all has NO agent — the bot refuses to start
 * one until the user picks Claude/OpenCode (welcome buttons / commands), rather
 * than silently launching a default.
 *
 * The json-stream backend (structured stream-json over an external tmux-hosted
 * process — survives bot restarts). Its `/login` is handled out-of-band by the
 * bot (`claude auth login` in a pty; see `getLoginCommandRoute` +
 * `startClaudeAuthLogin` in `agentLogin/agentLogin.ts`), so it no longer needs the tmux TUI to sign
 * in. The tmux-scrape backend stays reachable per-thread via `/claude_mode`.
 */
export function getDefaultClaudeBackendName(): string {
  return claudeJsonStreamAdapterName;
}

/**
 * @description Whether switching a thread from adapter `previousName` to
 * `nextName` keeps its conversation: the same adapter, or a flip between the two
 * Claude backends (shared transcript). Any other switch hands the topic to a
 * different agent or a shell, which knows nothing of the old conversation.
 */
export function checkIsSameConversationSwitch(previousName: string, nextName: string): boolean {
  return previousName === nextName || (checkIsClaudeBackend(previousName) && checkIsClaudeBackend(nextName));
}

/**
 * @description Which Claude backend a fresh "start Claude Code" should open for
 * `key`: the thread's explicit backend pick if it has one, else the default
 * (json-stream, {@link getDefaultClaudeBackendName}). Lets the ▶️ Claude button /
 * `/claude` open the default while honouring an explicit `/claude_mode`
 * tmux-scrape pick. This is the SOLE sanctioned consumer of
 * {@link getDefaultClaudeBackendName} — every other "no pick" site must treat an
 * absent pick as "no agent", not silently default.
 */
export function resolveClaudeBackendName(key: SessionKey): string {
  const raw = getThreadAdapterNameRaw(key);
  return raw && checkIsClaudeBackend(raw) ? raw : getDefaultClaudeBackendName();
}

/**
 * @description The adapter a user-facing start choice opens. «Claude Code» is ONE choice with several backends, and the
 * bare name `claude` is the adapter name of the deprecated tmux backend, so every way of choosing it — `/claude`, the ▶️
 * Claude button — opens the topic's backend instead
 * ({@link resolveClaudeBackendName}: its pick, else json-stream). Any other name is opened as named. The one place this
 * mapping lives: a start path that hands the bare name on starts the frozen backend by accident.
 */
export function resolveStartAdapterName(key: SessionKey, requestedName: string): string {
  return requestedName === claudeTmuxAdapterName ? resolveClaudeBackendName(key) : requestedName;
}

/**
 * @description Parse a `/claude_mode <arg>` backend argument into an adapter
 * name: the json-stream aliases (`json`, `jsonstream`, `json-stream`, `stream`),
 * the per-turn aliases (`perturn`, `per-turn`, `oneshot`), the tmux-scrape
 * aliases (`tmux`, `scrape`, `terminal`, `classic`), or `null` for anything else
 * (incl. the bare command → picker). One place for the alias vocabulary so the
 * command handler stays declarative.
 */
export function parseClaudeBackendArg(arg: string): string | null {
  if (['json', 'jsonstream', 'json-stream', 'stream'].includes(arg)) return claudeJsonStreamAdapterName;
  if (['perturn', 'per-turn', 'oneshot'].includes(arg)) return claudePerTurnAdapterName;
  if (['tmux', 'scrape', 'terminal', 'classic'].includes(arg)) return claudeTmuxAdapterName;
  return null;
}

/** What the `/claude_mode` command (or a `ccmode_` button) should do. */
export type ClaudeModeAction =
  | { kind: 'notClaude' }
  | { kind: 'already'; backendName: string }
  | { kind: 'switch'; backendName: string }
  | { kind: 'picker'; currentBackendName: string };

/**
 * @description Pure decision for `/claude_mode`: gate, compare, or open the
 * picker. The load-bearing subtlety is that the GATE and the COMPARE use two
 * DIFFERENT resolutions:
 *
 *  - `threadAdapterName` (raw pick ?? the Claude default via
 *    {@link resolveClaudeBackendName}) answers "is this a Claude topic at all?"
 *    — an opencode/terminal topic gets the not-Claude hint.
 *  - `effectiveBackendName` ({@link resolveClaudeBackendName}: raw pick if a
 *    Claude backend, else the default — json-stream) answers "which backend
 *    would a Claude start actually open?" — the same resolution the start
 *    path uses, so the "already" answer and the picker's ✓ can never disagree
 *    with what `/claude` would really do.
 *
 * The live bug this fixes (2026-07-06): a legacy env override
 * forced the thread default to `'claude'`, so a NO-pick thread had
 * `threadAdapterName === 'claude'` and `/claude_mode tmux` compared against
 * that fallback and replied "already tmux-scrape" WITHOUT persisting — while
 * `/claude` then resolved the effective default and started json-stream.
 * Comparing against the EFFECTIVE backend makes the first `tmux` switch on a
 * fresh thread persist + switch. (That env override is retired; the split
 * resolution stays as the general guarantee.)
 */
export function getClaudeModeAction(input: {
  threadAdapterName: string;
  effectiveBackendName: string;
  requestedBackendName: string | null;
}): ClaudeModeAction {
  if (!checkIsClaudeBackend(input.threadAdapterName)) return { kind: 'notClaude' };
  if (input.requestedBackendName === null) {
    return { kind: 'picker', currentBackendName: input.effectiveBackendName };
  }
  if (input.requestedBackendName === input.effectiveBackendName) {
    return { kind: 'already', backendName: input.requestedBackendName };
  }
  return { kind: 'switch', backendName: input.requestedBackendName };
}

/**
 * @description Resolve the adapter instance currently bound to `key`.
 *
 * Replaces the old `getUserAdapter(userId)` — see plan §10.4. The bot picks
 * an adapter per-thread (e.g. one thread runs Claude, the next OpenCode in
 * the same folder). If no choice has been made for this thread, returns the
 * Claude default via {@link resolveClaudeBackendName} — a PROBE-only fallback
 * (a no-pick thread has no live session, so `checkIsActive`/`checkIsBusy`
 * report false regardless of which adapter this hands back). It never STARTS
 * an agent, so it is not a silent "default agent": launching goes through
 * `ensureAgentSession`, which refuses when no adapter is picked.
 */
export function getThreadAdapter(key: SessionKey): AgentAdapter {
  return getAdapter(getThreadAdapterNameRaw(key) ?? resolveClaudeBackendName(key), key);
}

/**
 * @description The thread's EXPLICIT in-memory adapter pick, or `undefined`
 * when none was made this run. It does NOT fold in any default fallback, so a
 * caller building a longer resolution chain (e.g. in-memory → persisted →
 * snapshot) can tell "no pick yet" apart from "picked a concrete adapter", and
 * a no-agent thread stays distinguishable rather than masquerading as Claude.
 */
export function getThreadAdapterNameRaw(key: SessionKey): string | undefined {
  return threadAdapterNames.get(keyToString(key));
}

/** Record that a given thread is now using a specific adapter. */
export function setThreadAdapter(key: SessionKey, adapterName: string): void {
  if (!adapterFactories[adapterName]) {
    throw new Error(`Unknown adapter: ${adapterName}`);
  }
  threadAdapterNames.set(keyToString(key), adapterName);
}

/**
 * @description Names of every adapter the bot knows how to drive. Single
 * source of truth used by sweep helpers below — these need to enumerate
 * adapters without instantiating them just to read a label, so the list
 * is derived directly from `adapterFactories`.
 */
export function getKnownAdapterNames(): string[] {
  return Object.keys(adapterFactories);
}

/**
 * @description Minimal interface a sweep helper needs from an adapter.
 * Extracted so unit tests can pass fakes without instantiating real
 * Claude/OpenCode adapters (those hit `which claude`, spawn opencode
 * servers, etc.).
 */
export interface AdapterSweepTarget {
  readonly name: string;
  readonly label: string;
  checkIsActive(key: SessionKey): boolean;
  stopSession(key: SessionKey): void;
  /** `AgentAdapter.stopSessionAndWait`: the stop that resolves once the process is gone (the waiting sweep uses it where present). */
  stopSessionAndWait?(key: SessionKey): Promise<void>;
}

/**
 * @description Result of {@link stopAllAdaptersFor}. `stopped` are the
 * labels whose `stopSession` returned without throwing; `attempted` is
 * the count of adapters that were `checkIsActive === true` before the
 * sweep. `attempted > stopped.length` means at least one stop call
 * threw, which the bot uses to distinguish "fully stopped" from
 * "stopped some, others failed" in the user-facing reply.
 */
export interface StopAllAdaptersResult {
  stopped: string[];
  attempted: number;
}

/**
 * @description Stop **every** adapter that has a live session for `key`,
 * regardless of which adapter the in-memory thread map currently points at.
 *
 * Why this is its own helper: adapter switching used to leak the previous
 * adapter's session — e.g. `/claude` then `/opencode` left the claude
 * tmux session alive while the thread map said opencode. `/quit` would
 * then silently no-op the surviving session because it only stopped the
 * adapter the map pointed at. Routing every stop call through this sweep
 * makes the user's intent ("stop the thing in this topic") immune to that
 * drift.
 *
 * `resolveAdapter` is taken as a parameter so tests can pass fakes; the
 * production caller passes `getAdapter` from this module. Adapter names
 * that fail to resolve (renamed/removed) are skipped silently — they
 * can't have an active session if they don't exist.
 */
export function stopAllAdaptersFor(
  key: SessionKey,
  resolveAdapter: (name: string) => AdapterSweepTarget,
  adapterNames: string[] = getKnownAdapterNames(),
): StopAllAdaptersResult {
  const stopped: string[] = [];
  const active = listActiveSweepTargets(key, resolveAdapter, adapterNames);
  for (const { name, adapter } of active) {
    try {
      adapter.stopSession(key);
      stopped.push(adapter.label);
    } catch (e) {
      console.error(`[stopAllAdaptersFor] ${name} stopSession failed for ${keyToString(key)}:`, e);
    }
  }
  return { stopped, attempted: active.length };
}

/**
 * @description {@link stopAllAdaptersFor} that resolves once every process it stopped is gone: an adapter with `stopSessionAndWait` is
 * waited for, one without it is stopped as the plain sweep does. A release that runs as the conversation's transition (`/quitall`) uses
 * it, so nothing queued behind it reads a process still exiting as live and writes into it (review 23 nit 4).
 */
export async function stopAndWaitAllAdaptersFor(
  key: SessionKey,
  resolveAdapter: (name: string) => AdapterSweepTarget,
  adapterNames: string[] = getKnownAdapterNames(),
): Promise<StopAllAdaptersResult> {
  const stopped: string[] = [];
  const active = listActiveSweepTargets(key, resolveAdapter, adapterNames);
  for (const { name, adapter } of active) {
    try {
      if (adapter.stopSessionAndWait) await adapter.stopSessionAndWait(key);
      else adapter.stopSession(key);
      stopped.push(adapter.label);
    } catch (e) {
      console.error(`[stopAndWaitAllAdaptersFor] ${name} stop failed for ${keyToString(key)}:`, e);
    }
  }
  return { stopped, attempted: active.length };
}

/** The adapters of `adapterNames` that resolve and have a live session for `key` (a name that no longer resolves has none). */
function listActiveSweepTargets(
  key: SessionKey,
  resolveAdapter: (name: string) => AdapterSweepTarget,
  adapterNames: readonly string[],
): Array<{ name: string; adapter: AdapterSweepTarget }> {
  return adapterNames.flatMap((name) => {
    let adapter: AdapterSweepTarget;
    try { adapter = resolveAdapter(name); } catch { return []; }
    return adapter.checkIsActive(key) ? [{ name, adapter }] : [];
  });
}
