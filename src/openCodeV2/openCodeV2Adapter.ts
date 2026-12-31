/**
 * @description The OpenCode 2 backend of a topic (chosen instead of `adapters/openCodeAdapter.ts` by `selectOpenCodeVersion.ts`):
 * the sessions of the topics, the ONE event stream they share, and the calls that change a session. The server, the client, the
 * stream and the rendering are modules beside it.
 *
 * Calls that change a session (a prompt, a note, an interrupt, a permission answer) go out one after another in the order the
 * bot asked for them.
 *
 * What was sent is saved for the topic before its POST (`promptStore.ts`) and dropped when its turn ends or when the server
 * refuses it, which the topic is told. Events can be missed (a dropped stream, a restarted server or bot) and a call can fail
 * with nothing known of its outcome, so then the history gives the topic the texts it missed, and each saved input is checked
 * against the server, before any new prompt goes out (`promptTracking.ts`). A check that fails is made again until it goes through.
 *
 * A compaction is the Charness plugin's call, followed to its end by `compaction.ts`. The plugin is also told each topic's
 * `/compact_self_review`, and asked at every turn's end for a skill a compaction gave twice; a call of these two that does not
 * get through is made again before the next prompt.
 *
 * A member that is not built yet is an optional one and absent, which the bot already handles.
 */

import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { AgentBackendNoticeError, AgentBackendUnavailableError, ConversationNotMovedError } from '../adapters/backendUnavailableError';
import { appendDiagLog } from '../diagLog';
import { clampEffortToAvailable, getInstanceDefaultEffort } from '../effortLevels';
import { defaultLocale, runWithLocale, t } from '../i18n';
import { getOpenCodeChildEnv } from '../installManager';
import { checkIsOpenCodeBinaryUnusable, OpenCodeBinaryDownloadingError } from '../opencodeProvision/mendBinary';
import type { OutboundHints } from '../platform/outbound';
import { keyToString, tryKeyFromString, type SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import { sleep } from '../utils';
import type { OpenCodeAuthMethod, ProviderSignInAttempt } from '../utils/openCodeAuthLogin';
import { readOpenCodeLogins } from '../utils/openCodeStoreCredentials';
import { parseOpenCodeModelLabel } from '../utils/fallbackChain';
import { getOpenCodeAccountLabel, getOpenCodeStoreAccountName, rereadOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import { checkIsValidProviderId, normalizeProviderId, openCodePeekLimitMs, type OpenCodeProviderCatalog } from '../utils/openCodeProviderCatalog';
import type { ProviderConnectResult } from '../utils/providerConnectPlan';
import type { ProviderDisconnectResult } from '../utils/providerDisconnectPlan';
import { checkIsShortStatedReset, classifyAgentApiError, getAuthErrorReason, usageLimitDefaultMs } from '../apiErrorRetry';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import type { SetSessionFlagsInput } from '../opencodePlugin/rpc';
import {
  forgetClaudeAccount, getLinkedClaudeAccountState, readLinkedClaudeAccount, readWaitingClaudeAccount, removeLinkedClaudeAccount, removeWaitingClaudeAccount, writeLinkedClaudeAccount,
  writeWaitingClaudeAccount, type WaitingClaudeAccount,
} from '../utils/claudeAgentAccounts';
import { getToolServerName } from '../utils/toolRequestScreen';
import { summarizeProviderRetryReason } from '../utils/openCodeRenderRules';
import { checkIsMeaningfulPrompt, buildSessionTitleSnippet, checkIsPlaceholderTitle } from '../openCodeSessionTitle';
import { formatResumeContext, resumeContextTurnLimit } from '../resumeContext';
import { getUserPromptWithoutGlue } from '../threadContextPreamble';
import type {
  ClaudeAccountChange, ClaudeAccountConnectResult,
  AgentAdapter, AgentApiErrorClass, AgentPluginState, AgentRuntimeInfo, AgentSession, AgentSessionList, CompactionRefusal, CompactionResult, CompactSelfReviewReader, DisplayPrefsReader, EffortSetOutcome, EffortState, ReattachRecap,
  RecentTurn, ResumeSessionOptions, SeenWatermark, SeenWatermarkWriter, SendInputOptions, SurfaceOpenQuestionOutcome, ThinkingEvent, ThreadLocaleReader, TopicFolderReader,
  FormRequestAnswerOutcome, ToolServerRequest, WebSearchConsentRequest, WebSearchFormField,
} from '../types';
import type { FormValue } from '../utils/openCodeFormFlow';
import { getDefaultDisplayPrefs } from '../utils/displayVerbosity';
import { KeyedTransitionQueue } from '../utils/keyedTransitionQueue';
import type { LostWork } from '../utils/lostWork';
import { getOpenCodeErrorLogText, getOpenCodeErrorMessage } from '../utils/openCodeErrorText';
import { createOpenCodeMessageId } from '../utils/openCodeMessageId';
import { checkIsFormerModelUnknown, clearEffortPref, loadFormerModel, loadSavedEffort, loadSavedModel, saveEffortPref, saveModelPref } from '../utils/openCodePrefs';
import { pickDefaultOpenCodeModel } from '../utils/pickDefaultOpenCodeModel';
import { getShownPositionAtRestart, missedTextsMax, noteConversationFollowed, type AgentTextPosition, type ShownAnswersOfTopic } from '../utils/shownAnswers';
import { getSubagentPartAction } from '../utils/subagentRender';
import { withDeadline } from '../utils/withDeadline';
import type { BackgroundWorkSignal } from '../utils/workingSignals';
import { defaultToolServerWaitMs, OpenCodeV2BotToolServer } from './botToolServer';
import { askClaudeAgentTarget, getClaudeAgentTarget, readClaudeAgentTarget } from './claudeAgentLaunch';
import { OpenCodeV2Compaction, openCodeV2CompactionDeadlineMs, type OpenCodeV2CompactionOutcome, type OpenCodeV2CompactionPorts, type OpenCodeV2CompactionSendAnswer, type OpenCodeV2CompactionView } from './compaction';
import { getOpenCodeV2FailureReason } from './failureReason';
import { checkIsOpenCodeV2Error, checkIsOpenCodeV2Refusal, checkIsSettledForm, OpenCodeV2HttpError, type OpenCodeV2Client, type OpenCodeV2Message, type OpenCodeV2ModelInfo, type OpenCodeV2ModelRef, type OpenCodeV2SessionInfo } from './client';
import { getFirstOpenCodeV2CallTokens, getOpenCodeV2ContextUsedTokens } from './contextTokens';
import { checkIsRefusedByClaudeCode, classifyOpenCodeV2Error, classifyOpenCodeV2Event, readOpenCodeV2Form, readStructuredError, type OpenCodeV2BotEvent, type OpenCodeV2Form, type OpenCodeV2StructuredError } from './events';
import { OpenCodeV2FormRequests } from './formRequests';
import {
  checkIsToolServerCall,
  globalFormSessionId,
  openCodeV2RefusedFormMessage,
  pickOpenCodeV2FormTopic,
  readOpenCodeV2Question,
  type OpenCodeV2Question,
} from './forms';
import { OpenCodeV2EventStream } from './eventStream';
import {
  buildOpenCodeV2Recap,
  getLatestOpenCodeV2Answer,
  getOpenCodeV2CompactionSummary,
  getOpenCodeV2MissedMessages,
  getOpenCodeV2SucceededTools,
  getOpenCodeV2Turns,
  getOpenCodeV2WholeTexts,
  type OpenCodeV2StoredText,
} from './history';
import { OpenCodeV2MidTurnWatch } from './midTurnWatch';
import { listOpenCodeV2ServerConversations, type OpenCodeV2ConversationHome, type OpenCodeV2ConversationPlace, type OpenCodeV2Conversations } from './moveConversation';
import { buildOpenCodeV2ModelRef, findOpenCodeV2Model, getOpenCodeV2EffortLevels, getOpenCodeV2ModelLabel, getOpenCodeV2ModelStamp } from './modelChoice';
import { createOpenCodeV2Server, OpenCodeV2ServerRefusedError, type OpenCodeV2Connection, type OpenCodeV2Server } from './openCodeV2Server';
import {
  defaultOpenCodeV2PluginRetry,
  pingOpenCodeV2Plugin,
  requestOpenCodeV2Compaction,
  checkIsOpenCodeV2PluginMissing,
  retryOpenCodeV2PluginCall,
  setOpenCodeV2WebSearchDefault,
  setOpenCodeV2SessionFlags,
  takeOpenCodeV2SkillsGivenTwiceNote,
  type OpenCodeV2PluginRetry,
} from './pluginRpc';
import { OpenCodeV2PromptDelays } from './promptDelays';
import { OpenCodeV2PromptStore } from './promptStore';
import { checkHasOpenCodeStepAfter, getOpenCodePromptAction, type OpenCodePromptAction, type OpenCodePromptRecord, type OpenCodePromptView } from './promptTracking';
import { getOpenCodeServerCheckLine } from './serverCheck';
import { findOpenCodeV2AgentModel, findOpenCodeV2ServerChoice } from './serverModelChoice';
import { OpenCodeV2SessionInputs, type OpenCodeV2SessionInput } from './sessionInputs';
import { stopOpenCodeV2Conversations } from './stopRunning';
import { checkIsOpenCodeV2Command, OpenCodeV2BackgroundJobs } from './backgroundJobs';
import { OpenCodeV2Subagents, stopOpenCodeV2Subagents } from './subagents';
import { OpenCodeV2TurnRenderer } from './turnRenderer';
import { connectOpenCodeV2ClaudeAgent, deleteOpenCodeV2Logins, listOpenCodeV2LoginIds, listOpenCodeV2SignInWays, readOpenCodeV2ProviderCatalog, saveOpenCodeV2ApiKey, startOpenCodeV2SignIn } from './signIn';
import type { OpenCodeV2ConversationEntry } from './storeDatabase';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store, getOpenCodeV2StoreDataHome } from './storePaths';
import { OpenCodeV2TurnClearance, type OpenCodeV2TurnVerdict } from './turnGuard';
import { listOpenCodeV2WithheldProviders } from './userConfig';

const openCodeV2Label = 'OpenCode';
/** A topic is not told again this long that a tool server's request could not be shown. */
const refusalNoticePauseMs = 10 * 60_000;
/** What a session's inbox holds under an id: a prompt or a compaction. */
type InboxItem = Pick<OpenCodePromptRecord, 'sessionId' | 'messageId'>;
/** Sub-agent links kept; the oldest goes first. */
const maxTrackedLineageEntries = 1000;
/** Closed forms remembered; the oldest goes first, and one the server still lists would then be shown or refused once more. */
const maxClosedForms = 1000;
/** How deep a sub-agent of a sub-agent is followed back to the topic's session. */
const maxLineageDepth = 10;
/** How much of a history is read to find the first call after a compaction, a page at a time. */
const historyPageSize = 200;
const maxHistoryMessages = 10_000;
/** The sessions of a folder `/sessions` reads. */
/** How long the server has to name a new conversation itself before the bot does, from its first real prompt. */
const defaultFallbackRenameGraceMs = 8_000;

/** A turn with no end in the history is read once more after this long, before its reply is called lost. */
const defaultLostConfirmDelayMs = 1_000;

/** The wait before a failed check of the saved inputs, or a failed cancel of a form, is made again: it doubles with every failure in a row, up to the limit. */
const defaultResyncRetryDelayMs = 1_000;
/** A folder is loaded anew in some 100 ms, 234 ms at most on two busy cores (measured). */
const defaultModelListRetryMs = 1_000;
/** Long enough that a usual move is over by then. */
const defaultSlowMoveMs = 5_000;
/** How long a disconnect waits for the server to drop the provider's models, and how often it looks. */
const signedOutListWaitMs = 2_000;
const signedOutListPollMs = 200;
/** How long a sign-out waits for the calls under way, while those of every topic of the account are held. */
const defaultSignOutWaitMs = 10_000;
/** How often a change of the Claude account that waits looks whether the work has ended, besides every end of a turn. */
const waitingAccountPollMs = 2_000;
const maxResyncRetryDelayMs = 60_000;
/** The topic is told that its prompt does not get through after this long. */
const defaultPromptDelayNoticeMs = 30_000;

const msPerMinute = 60_000;
/** The words of the prompt that only waits for a folder and is taken back ({@link OpenCodeV2Adapter.waitForLoadedFolder}). */
const folderCheckText = 'Nothing to do: the bot checks whether the folder is loaded.';

/** The provider's retries of the running turn's model call, as the server announces them. */
interface OpenCodeV2ProviderRetry {
  /** The next try is still ahead. */
  isWaiting: boolean;
  /** The turn was stopped for a limit or a sign-in that no retry fixes; it is reported once. */
  isEscalated: boolean;
  /** The reason of the last posted notice: a retry loop repeats it every attempt. */
  noticeMessage: string | null;
}

/** What only the person can take out of the way of a turn: a sign-in, or, where none would help, the model. */
type OpenCodeV2TurnObstacle = { kind: 'signedOut'; provider: string } | OpenCodeV2ModelNeeded;
/** `goneModel`: the one that does not work any more; `null`: nobody knows what the conversation ran. */
interface OpenCodeV2ModelNeeded {
  kind: 'modelNeeded';
  goneModel: string | null;
}
type OpenCodeV2ModelVerdict = OpenCodeV2TurnVerdict | OpenCodeV2ModelNeeded;

function createProviderRetry(): OpenCodeV2ProviderRetry {
  return { isWaiting: false, isEscalated: false, noticeMessage: null };
}

/** A password of an OpenCode server is the bot's business, never the shell's (the other bot secrets are dropped for every child). */
const serverPasswordVariable = 'OPENCODE_SERVER_PASSWORD';

export interface OpenCodeV2AdapterOptions {
  /** An operator's own server (the activation's `externalUrl`); absent: the bot runs its own. */
  externalUrl?: string;
  /** The bot's environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** A named account: the adapter runs its conversations on a server of its own store. Absent: the default store. */
  profile?: OpenCodeProfile;
  /** The conversations of all accounts of the instance. Absent (an operator's own server has one store): each stays where it is. */
  conversations?: OpenCodeV2Conversations;
  /** The providers the default store must sign in to itself (`ACTIVE.json`). */
  signInFirst?: readonly string[];
  /** How long a prompt waits for the bot's tool server; a test seam. */
  toolServerWaitMs?: number;
  /** How long the server has to name a new conversation before the bot does; a test seam. */
  fallbackRenameGraceMs?: number;
  /** The wait before a turn with no end is read again; a test seam. */
  lostConfirmDelayMs?: number;
  /** The first wait before a failed check of the saved inputs, or a failed cancel of a form, is made again; a test seam. */
  resyncRetryDelayMs?: number;
  /** The wait before a model list that lacks something is read once more; a test seam. */
  modelListRetryMs?: number;
  /** How long a conversation may take to come from another account before its topic is told that it is on its way; a test seam. */
  slowMoveMs?: number;
  /** How long a prompt may not get through before the topic is told; a test seam. */
  promptDelayNoticeMs?: number;
  /** How long a sign-out waits for the calls under way before it gives up; a test seam. */
  signOutWaitMs?: number;
  /** What runs the server; a test seam. */
  createServer?: typeof createOpenCodeV2Server;
  /** How long a call waits for the folder's Charness plugin; a test seam. */
  pluginRetry?: OpenCodeV2PluginRetry;
  /** How long a compaction may go without an end before it is «not finished»; a test seam. */
  compactionDeadlineMs?: number;
}

/** What the server showed of a session after a gap in the events. */
interface OpenCodeV2SessionView {
  inboxIds: ReadonlySet<string>;
  isRunning: boolean;
  /** The ends heard when the reading began: more of them by now make `isRunning` old. */
  turnEndCount: number;
}

/** A topic's live session. */
interface OpenCodeV2Session {
  key: SessionKey;
  sessionId: string;
  workDir: string;
  /** `false` once the bot stopped it: nothing more is posted into it or shown of it. */
  isActive: boolean;
  renderer: OpenCodeV2TurnRenderer;
  /** An execution of the session itself runs. */
  isExecutionRunning: boolean;
  inputs: OpenCodeV2SessionInputs;
  delays: OpenCodeV2PromptDelays;
  /** Events may have been missed, or a call failed, since the saved inputs were last checked against the server. */
  isResyncDue: boolean;
  /** The next try of a check that failed, and how many failed in a row. */
  resyncTimer: NodeJS.Timeout | null;
  resyncFailureCount: number;
  /** A turn was found cut with its server and the topic has not been told yet. */
  isReplyLost: boolean;
  /**
   * The message of the newest failure told as it was heard since the stream last dropped: until the saved inputs were checked,
   * the history still shows that failure as one the topic may have missed.
   */
  heardFailure: string | null;
  /** When the bot came back to the conversation, until its history was read: what is older is the recap's to tell. */
  cameBackAt: number | null;
  /** Where the topic's answer stood when the bot restarted, until the history was read; `null`: not known, the recap tells what was missed. */
  shownPosition: AgentTextPosition | null;
  /** What was written while the bot was away is told: no recap of it too. */
  isMissedTextTold: boolean;
  subagents: OpenCodeV2Subagents;
  jobs: OpenCodeV2BackgroundJobs;
  /** While the server is asked what runs: the sessions (its own, its sub-agents') whose execution started or ended meanwhile. */
  changedDuringResync: Set<string> | null;
  midTurnWatch: OpenCodeV2MidTurnWatch;
  compaction: OpenCodeV2Compaction;
  /** The server and the settings of the topic its plugin was last told; `null` before the first. */
  sentFlagsStamp: string | null;
  /** A turn's end asked for the skills note and got no answer. */
  isSkillsNoteDue: boolean;
  retry: OpenCodeV2ProviderRetry;
  /** The server (address and password) that holds the shell environment; `null` until one took it. */
  environmentServer: string | null;
  /** The newest interrupt whose turn has not ended yet: a prompt now joins no running turn. */
  interrupt: object | null;
  /** What the next prompt runs on; `null` leaves it to the server until its first step, whose model is then kept. */
  model: OpenCodeV2ModelRef | null;
  /** What the server holds for the session, and so runs its next turn on; `null`: not known, or it chooses. */
  serverModel: OpenCodeV2ModelRef | null;
  /** The model the topic picked, or the conversation ran, was not in the folder's list: the next prompt looks once more. */
  isModelOpen: boolean;
  /** The former logins to sign in to again before a model is chosen for it, as last looked at ({@link takeModelOfFormerLogin}). */
  awaitedFormerLogins: readonly string[] | null;
  /** How many `/model` and `/effort` picks have taken effect since it is awake: a prompt made ready before one is made ready again. */
  pickCount: number;
  /** What the topic takes for its model: named by a line, or by no line where nothing changed. A step on another one is told. */
  toldModel: string | null;
  /** The model of the newest step, and the context size after it. */
  observedModel: string | null;
  /** How many ends of its turns were heard. */
  turnEndCount: number;
  /** The model the running turn's latest call was made on; the topic may have changed its model since. */
  stepModel: string | null;
  /** The Claude account the server ran on when the turn started. `null`: none, or not heard. */
  turnClaudeAccount: string | null;
  contextUsedTokens: number | null;
  /** A new conversation no prompt has named yet. */
  isAutoNamePending: boolean;
  /** The built-in question the agent waits on, the newest one shown to the bot. */
  question: OpenCodeV2Question | null;
  /** Counts its changes: a reading of the server's forms that began before one leaves it alone. */
  questionRevision: number;
  /** When the topic was last told of a tool server whose request cannot be shown, by its name. */
  refusalNoticeTimes: Map<string, number>;
}

/** What a conversation runs, as far as the folder's list tells. */
interface OpenCodeV2ModelChoice {
  /** `null`: the server chooses. */
  model: OpenCodeV2ModelRef | null;
  isModelOpen: boolean;
  /** `provider/model` the topic takes to run, one the server would choose included; `null`: the next answer names what runs. */
  expectedModel: string | null;
  /** The picked or former model that is gone from the list. */
  unlistedModel: string | null;
}

/** The model a topic runs, else would run, and its entry in the folder's list; `null` where the server cannot tell. */
interface OpenCodeV2TopicModel {
  label: string | null;
  model: OpenCodeV2ModelInfo | null;
}

/** The line `/model` answers for a name the catalog lacks. */
function getModelNotFoundNotice(model: string): string {
  return `Model "${model}" not found. Use /model to see available models.`;
}

/** Whether an error of a usage limit says that it is over in a few minutes. */
function checkIsShortPause(error: OpenCodeV2StructuredError, resetAt: number | undefined, now: number): boolean {
  return error.retryAfterMs !== undefined && resetAt !== undefined && checkIsShortStatedReset(resetAt, now);
}

/** The reset an error of a usage limit states; a short `Retry-After` is a pause, not the window's end. */
function getStatedReset(error: OpenCodeV2StructuredError, resetAt: number | undefined, now: number): number | undefined {
  return checkIsShortPause(error, resetAt, now) ? undefined : resetAt;
}

/** Whether a failed call was, or may have been, one of a Claude Agent model; `null`: the model is not known. */
function checkIsOfClaudeAgent(failedModel: string | null): boolean {
  return failedModel === null || failedModel.startsWith(`${claudeAgentProviderId}/`);
}

/** What tells one failure from another; `''` for one of an unknown shape. */
function getFailureMessage(error: OpenCodeV2StructuredError | null): string {
  return error?.message ?? '';
}

/** The line of a failed turn in the topic. */
function getFailureNotice(error: OpenCodeV2StructuredError | null): string {
  return `OpenCode error: ${getOpenCodeErrorMessage(error?.message ?? null)}`;
}

/** A call of a conversation takes too long to wait for. */
class CallsNotHeldError extends Error {
  constructor() {
    super('a call to the server takes too long');
    this.name = 'CallsNotHeldError';
  }
}

export class OpenCodeV2Adapter extends EventEmitter implements AgentAdapter, OpenCodeV2ConversationHome {
  readonly name = openCodeAdapterName;
  readonly label = openCodeV2Label;
  readonly isStartTextTakenOnFreshStart = true;
  /** A compaction's summary reaches the topic as it is written. */
  readonly streamsCompactionSummary = true;
  readonly tellsStoppedCompaction = true;
  readonly storeName: string;
  private readonly conversations: OpenCodeV2Conversations | undefined;
  private readonly server: OpenCodeV2Server;
  private readonly profile: OpenCodeProfile | undefined;
  private readonly externalUrl: string | undefined;
  /** Whose login must come from the store (`userConfig.ts`): no key of theirs reaches the server from elsewhere. */
  private readonly withheldProviders: readonly string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly botToolServer: OpenCodeV2BotToolServer;
  /** By `keyToString`. */
  private readonly sessions = new Map<string, OpenCodeV2Session>();
  /** What each folder's list held when it was last read, as `provider/model`; the server's own folder under `''`. */
  private readonly listedModels = new Map<string, ReadonlySet<string>>();
  /** `provider/model` → the variants it offered when a catalog was last read, for the reads that cannot wait. */
  private readonly knownVariants = new Map<string, string[]>();
  /** Child session → the session that started it. */
  private readonly parentIds = new Map<string, string>();
  /** The forms the bot has answered or cancelled: a reading of the server's forms may still list one whose close is on its way. */
  private readonly closedFormIds = new Set<string>();
  /** The conversations a boot is still to take up. */
  private awaitedSessionIds: ReadonlySet<string> = new Set();
  /** Tool servers' forms that wait until it is known what runs in every topic of their folder, by id. */
  private readonly undecidedServerForms = new Map<string, { form: OpenCodeV2Form; directory: string }>();
  /** The open requests of tool servers and the web search consent, which the bot asks in the topic. */
  private readonly formRequests = new OpenCodeV2FormRequests({
    connect: () => this.connect(),
    noteFormClosed: (formId) => this.noteFormClosed(formId),
    cancelForm: (form, directory) => this.cancelFormUntilClosed(null, form, { locationDirectory: form.sessionID === globalFormSessionId ? directory : undefined }),
    showToolRequest: (key, request) => this.showRequest(key, 'toolRequest', request),
    showWebSearchConsent: (key, request) => this.showRequest(key, 'webSearchConsent', request),
    showRequestClosed: (key, formId) => this.emit('requestClosed', key, formId),
  });
  /** Starts and stops of a topic, one at a time. */
  private readonly lifecycle = new KeyedTransitionQueue();
  /** A topic's `/model` and `/effort` picks, one at a time: one that looks twice at the list never undoes a later one. */
  private readonly picks = new KeyedTransitionQueue();
  /**
   * A topic's starts and resumes until their session is there, within {@link lifecycle}. A pick looks its model up at any time and
   * takes effect in turn with them: the session being made has read the picks already, and would run without it. So a start waits for
   * no pick.
   */
  private readonly starts = new KeyedTransitionQueue();
  /** The calls that change a session, by session id. */
  private readonly sessionCalls = new KeyedTransitionQueue();
  /** The sign-outs and the changes of the Claude account, one at a time. */
  private readonly accountChanges = new KeyedTransitionQueue();
  private waitingAccountTimer: NodeJS.Timeout | null = null;
  /** While the calls of the conversations are held: holds those of one that comes up. */
  private holdNewConversation: ((sessionId: string) => void) | null = null;
  /** Open while any topic has a session or is starting one. */
  private eventStream: OpenCodeV2EventStream | null = null;
  private startingCount = 0;
  private isBeingRemoved = false;
  private displayPrefsReader: DisplayPrefsReader | null = null;
  private threadLocaleReader: ThreadLocaleReader | null = null;
  /** Since this start of the bot ({@link checkHasServerAnswered}). */
  private hasServerAnswered = false;
  private seenWatermarkWriter: SeenWatermarkWriter | null = null;
  private topicFolderReader: TopicFolderReader | null = null;
  /** How far each topic has been shown its agent's answer (`createAdapter.registerShownAnswers`). */
  private shownAnswers: ShownAnswersOfTopic<SessionKey> | null = null;
  private compactSelfReviewReader: CompactSelfReviewReader | null = null;
  private readonly fallbackRenameGraceMs: number;
  private readonly lostConfirmDelayMs: number;
  private readonly resyncRetryDelayMs: number;
  private readonly modelListRetryMs: number;
  private readonly slowMoveMs: number;
  private readonly promptDelayNoticeMs: number;
  private readonly signOutWaitMs: number;
  private readonly promptStore: OpenCodeV2PromptStore;
  private readonly pluginRetry: OpenCodeV2PluginRetry;
  private readonly compactionDeadlineMs: number | undefined;
  /** By `keyToString`: the compactions of the conversation the bot did not ask for. */
  private readonly ownCompactionCounts = new Map<string, number>();

  constructor(options: OpenCodeV2AdapterOptions = {}) {
    super();
    this.profile = options.profile;
    this.storeName = options.profile?.id ?? defaultOpenCodeV2StoreName;
    this.conversations = options.conversations;
    this.externalUrl = options.externalUrl;
    this.env = options.env ?? process.env;
    this.fallbackRenameGraceMs = options.fallbackRenameGraceMs ?? defaultFallbackRenameGraceMs;
    this.lostConfirmDelayMs = options.lostConfirmDelayMs ?? defaultLostConfirmDelayMs;
    this.resyncRetryDelayMs = options.resyncRetryDelayMs ?? defaultResyncRetryDelayMs;
    this.modelListRetryMs = options.modelListRetryMs ?? defaultModelListRetryMs;
    this.slowMoveMs = options.slowMoveMs ?? defaultSlowMoveMs;
    this.promptDelayNoticeMs = options.promptDelayNoticeMs ?? defaultPromptDelayNoticeMs;
    this.signOutWaitMs = options.signOutWaitMs ?? defaultSignOutWaitMs;
    this.promptStore = new OpenCodeV2PromptStore(resolveDataDir());
    this.pluginRetry = options.pluginRetry ?? defaultOpenCodeV2PluginRetry;
    this.compactionDeadlineMs = options.compactionDeadlineMs;
    this.botToolServer = new OpenCodeV2BotToolServer(options.toolServerWaitMs ?? defaultToolServerWaitMs);
    this.withheldProviders = listOpenCodeV2WithheldProviders(options.profile, options.signInFirst ?? []);
    const { profile } = options;
    this.server = (options.createServer ?? createOpenCodeV2Server)({
      dataDirectory: resolveDataDir(),
      storeName: profile?.id,
      withheldProviders: this.withheldProviders,
      ...(profile?.provider === claudeAgentProviderId ? { readClaudeAgentTarget: () => readClaudeAgentTarget(resolveDataDir(), profile.dataHome) } : {}),
      externalUrl: options.externalUrl,
      env: options.env,
      onCrash: () => this.handleServerCrash(),
    });
  }

  /**
   * @description The account is being removed (`openCodeAccountRemoval.ts`): from here on no topic starts or takes up a conversation on
   * it, so none is left behind. One that asked before is let through first: it stands ahead in its topic's queue.
   */
  setBeingRemoved(isBeingRemoved: boolean): void {
    this.isBeingRemoved = isBeingRemoved;
  }

  /** The topics with a conversation awake on this account. */
  listTopicsAwake(): SessionKey[] {
    return [...this.sessions.values()].map(({ key }) => key);
  }

  /** The conversation is not gone, and the topic is told so: a plain error would start a fresh one. */
  private assertIsNotBeingRemoved(key: SessionKey): void {
    if (!this.isBeingRemoved) return;
    const name = this.profile ? getOpenCodeAccountLabel(this.profile.id) : this.label;
    throw new AgentBackendNoticeError(this.label, this.translate(key, () => t('accounts.openCodeBeingRemoved', { name })), new Error(`${this.storeName} is being removed`));
  }

  /** @description Stop the server of a removed account's store; `close` also when none runs, so nothing watches for one. */
  async stopProfileServer(): Promise<void> {
    if (this.waitingAccountTimer !== null) clearTimeout(this.waitingAccountTimer);
    this.waitingAccountTimer = null;
    await this.server.stop();
    this.server.close();
  }

  setDisplayPrefsReader(reader: DisplayPrefsReader): void {
    this.displayPrefsReader = reader;
  }

  setThreadLocaleReader(reader: ThreadLocaleReader): void {
    this.threadLocaleReader = reader;
  }

  setShownAnswers(shownAnswers: ShownAnswersOfTopic<SessionKey>): void {
    this.shownAnswers = shownAnswers;
  }

  setTopicFolderReader(reader: TopicFolderReader): void {
    this.topicFolderReader = reader;
  }

  setCompactSelfReviewReader(reader: CompactSelfReviewReader): void {
    this.compactSelfReviewReader = reader;
  }

  setSeenWatermarkWriter(writer: SeenWatermarkWriter): void {
    this.seenWatermarkWriter = writer;
  }

  /** The server, up and checked. A wrong one is thrown with the line the topic is told. */
  private async connect(): Promise<OpenCodeV2Connection> {
    // An operator's own server has one store: an account there would run on whatever login that store holds.
    if (this.profile !== undefined && this.externalUrl !== undefined) {
      const reason = `the account «${this.profile.label || this.profile.id}» needs the bot's own OpenCode 2 server, and this instance uses an external one`;
      throw new AgentBackendNoticeError(this.label, `${this.label}: ${reason}`, new Error(reason));
    }
    try {
      const connection = await this.server.ensure();
      this.hasServerAnswered = true;
      return connection;
    } catch (error) {
      if (!(error instanceof OpenCodeV2ServerRefusedError)) throw error;
      throw new AgentBackendNoticeError(this.label, getOpenCodeServerCheckLine(error.check) ?? error.message, error);
    }
  }

  checkHasServerAnswered(): boolean {
    return this.hasServerAnswered;
  }

  async bringServerUp(): Promise<void> {
    try {
      await this.connect();
    } catch (error) {
      if (!(error instanceof OpenCodeBinaryDownloadingError)) throw error;
      await error.ended;
      await this.connect();
    }
  }

  checkIsProgramMissing(): boolean {
    return this.externalUrl === undefined && !this.server.checkIsRunning() && checkIsOpenCodeBinaryUnusable(resolveDataDir());
  }

  // — Accounts: signing in and out (`signIn.ts`) —

  /** The folder every sign-in call names: the store's own config. The folders of an external server are not the bot's. */
  private getSignInDirectory(): string | undefined {
    if (this.externalUrl !== undefined) return undefined;
    return path.join(getOpenCodeV2Store(resolveDataDir(), this.profile?.id).config, 'opencode');
  }

  async fetchProviderAuthMethods(providerId: string): Promise<OpenCodeAuthMethod[]> {
    const { client } = await this.connect();
    return listOpenCodeV2SignInWays(client, this.getSignInDirectory(), providerId);
  }

  async startProviderSignIn(providerId: string, methodId: string): Promise<ProviderSignInAttempt> {
    const { client } = await this.connect();
    return startOpenCodeV2SignIn(client, this.getSignInDirectory(), providerId, methodId);
  }

  async connectProvider(_key: SessionKey, providerId: string, apiKey: string): Promise<ProviderConnectResult> {
    const normalizedProviderId = normalizeProviderId(providerId);
    if (!checkIsValidProviderId(normalizedProviderId)) return { kind: 'invalidProvider' };
    const trimmedApiKey = apiKey.trim();
    if (!trimmedApiKey) return { kind: 'emptyKey' };
    try {
      const { client } = await this.connect();
      const isSaved = await saveOpenCodeV2ApiKey(client, this.getSignInDirectory(), normalizedProviderId, trimmedApiKey, this.profile?.label ?? normalizedProviderId);
      if (!isSaved) return { kind: 'unsupportedProvider' };
      console.log(`[OpenCode 2] an API key was stored for ${normalizedProviderId}`);
      return { kind: 'connected' };
    } catch (error) {
      // The server's words could quote what it was sent.
      const reason = (error instanceof Error ? error.message : String(error)).replaceAll(trimmedApiKey, '…');
      console.warn(`[OpenCode 2] the API key for ${normalizedProviderId} could not be stored:`, reason);
      return { kind: 'failed', reason };
    }
  }

  async connectClaudeAccount(key: SessionKey, claudeAccount: string): Promise<ClaudeAccountConnectResult> {
    const { profile } = this;
    if (profile === undefined) return { kind: 'failed', reason: null };
    return this.accountChanges.run(this.label, async () => {
      const result = await this.changeClaudeAccount(profile, claudeAccount);
      // The last choice counts; one that failed is none, and what waited before it still does.
      if (result.kind !== 'failed') removeWaitingClaudeAccount(profile.dataHome);
      if (result.kind === 'waiting') {
        if (!this.checkIsAccountKept(profile)) return { kind: 'failed', reason: null };
        writeWaitingClaudeAccount(profile.dataHome, { claudeAccount, topic: keyToString(key) });
        this.scheduleWaitingClaudeAccount();
      }
      return result;
    });
  }

  /**
   * Put the account on `claudeAccount`, or leave it as it was: the account's file and its server change together, with no call of any
   * conversation under way, and go back together. So the file always names who pays. Claude Code is asked on the new account first, with
   * nothing touched yet. Never rejects.
   */
  private async changeClaudeAccount(profile: OpenCodeProfile, claudeAccount: string): Promise<ClaudeAccountConnectResult> {
    try {
      const target = getClaudeAgentTarget(resolveDataDir(), claudeAccount);
      const isSignedIn = target === null ? false : await askClaudeAgentTarget(target, this.env);
      if (isSignedIn !== true) return { kind: 'failed', reason: null, isSignedOut: isSignedIn === false };
      if (this.server.checkIsRunning()) await this.connect();
      const former = readLinkedClaudeAccount(profile.dataHome);
      // Work may run: other settings of the server wait for its end, as at any other time.
      if (former === claudeAccount && this.server.getClaudeAccount() === claudeAccount) return await this.connectClaudeCode(() => this.connect());
      const isIdle = await this.server.checkIsIdle();
      if (!isIdle) return { kind: 'waiting' };
      return await this.withCallsHeld(async () => {
        const isStillIdle = await this.server.checkIsIdle();
        if (!isStillIdle) return { kind: 'waiting' };
        if (!this.checkIsAccountKept(profile)) return { kind: 'failed', reason: null };
        writeLinkedClaudeAccount(profile.dataHome, claudeAccount);
        const result = await this.connectClaudeCode(() => this.server.startOnCurrentSettings());
        if (result.kind !== 'connected') await this.putClaudeAccountBack(profile, former);
        return result;
      });
    } catch (error) {
      if (error instanceof CallsNotHeldError) return { kind: 'waiting' };
      return this.getClaudeConnectFailure(error);
    }
  }

  /** The account was not removed while its change was under way: nothing is written for one that was. */
  private checkIsAccountKept(profile: OpenCodeProfile): boolean {
    return !this.isBeingRemoved && rereadOpenCodeProfile(profile) !== undefined;
  }

  /** The server `connect` brings on the account's Claude account, and Claude Code's models listed by it. Never rejects. */
  private async connectClaudeCode(connect: () => Promise<OpenCodeV2Connection>): Promise<ClaudeAccountConnectResult> {
    try {
      const { client } = await connect();
      const problem = await connectOpenCodeV2ClaudeAgent(client, this.getSignInDirectory(), this.profile?.label ?? claudeAgentProviderId);
      if (problem === null) return { kind: 'connected' };
      console.warn('[OpenCode 2] Claude Code could not be connected:', problem || 'it listed no models');
      if (getAuthErrorReason(problem) === 'signedOut') return { kind: 'failed', reason: null, isSignedOut: true };
      return { kind: 'failed', reason: problem === '' ? null : getOpenCodeV2FailureReason(problem) };
    } catch (error) {
      return this.getClaudeConnectFailure(error);
    }
  }

  private getClaudeConnectFailure(error: unknown): ClaudeAccountConnectResult {
    console.warn('[OpenCode 2] Claude Code could not be connected:', error instanceof Error ? error.message : error);
    return { kind: 'failed', reason: getOpenCodeV2FailureReason(error) };
  }

  /** A server that does not come up now is started on `former` by the next call. */
  private async putClaudeAccountBack(profile: OpenCodeProfile, former: string | null): Promise<void> {
    if (former === null) removeLinkedClaudeAccount(profile.dataHome);
    else writeLinkedClaudeAccount(profile.dataHome, former);
    try {
      await this.server.startOnCurrentSettings();
    } catch (error) {
      console.warn('[OpenCode 2] the server is not back on the former Claude account yet:', error instanceof Error ? error.message : error);
    }
  }

  async leaveClaudeAccount(claudeAccount: string): Promise<void> {
    const { profile } = this;
    if (profile === undefined) return;
    this.forgetRemovedClaudeAccount(profile, claudeAccount);
    const stoppedIds = new Set<string>();
    try {
      await this.accountChanges.run(this.label, async () => {
        // A change that was under way may have named it again.
        this.forgetRemovedClaudeAccount(profile, claudeAccount);
        if (!this.server.checkIsRunning()) return;
        const { client } = await this.connect();
        const runningAccount = this.server.getClaudeAccount();
        if (runningAccount !== null && runningAccount !== claudeAccount) return;
        const stopWork = async () => {
          await this.stopWorkOf(client, claudeAgentProviderId, stoppedIds).catch((error: unknown) => {
            console.warn('[OpenCode 2] the work on a removed Claude account ends with its server:', error instanceof Error ? error.message : error);
          });
          // Claude Code's processes end with the server; a new account of the same id would get the very folder they are on.
          await this.server.startOnCurrentSettings();
        };
        await this.withCallsHeld(stopWork).catch(async (error: unknown) => {
          if (!(error instanceof CallsNotHeldError)) throw error;
          // The call that hangs ends with the server: nothing goes on at the expense of an account that was removed.
          await stopWork();
        });
      });
    } finally {
      // One picked while that work ran takes over at once.
      await this.applyWaitingClaudeAccount();
      for (const session of this.listSessionsOf(stoppedIds)) await this.tellWorkStopped(session, claudeAgentProviderId);
    }
  }

  private forgetRemovedClaudeAccount(profile: OpenCodeProfile, claudeAccount: string): void {
    const waiting = readWaitingClaudeAccount(profile.dataHome);
    forgetClaudeAccount(profile.dataHome, claudeAccount);
    if (waiting?.claudeAccount === claudeAccount) this.tellWaitingAccountEnded(profile, waiting, { kind: 'failed', reason: null, isRemoved: true });
  }

  /** Tell the topic a change that waited was picked in how it ended. */
  private tellWaitingAccountEnded(profile: OpenCodeProfile, { claudeAccount, topic }: WaitingClaudeAccount, result: ClaudeAccountConnectResult): void {
    const key = tryKeyFromString(topic);
    if (key === null) console.warn('[OpenCode 2] the topic a Claude account was picked in is not known any more');
    else this.emit('claudeAccountChanged', key, { openCodeAccount: profile.id, claudeAccount, result } satisfies ClaudeAccountChange);
  }

  private scheduleWaitingClaudeAccount(): void {
    if (this.waitingAccountTimer !== null) return;
    this.waitingAccountTimer = setTimeout(() => void this.applyWaitingClaudeAccount(), waitingAccountPollMs);
    this.waitingAccountTimer.unref();
  }

  /** Make the change that waits for the work to end, if it has, and tell the topic it was picked in. Never rejects. */
  private async applyWaitingClaudeAccount(): Promise<void> {
    if (this.waitingAccountTimer !== null) clearTimeout(this.waitingAccountTimer);
    this.waitingAccountTimer = null;
    const { profile } = this;
    if (profile === undefined || !this.checkIsAccountKept(profile) || readWaitingClaudeAccount(profile.dataHome) === null) return;
    try {
      await this.accountChanges.run(this.label, async () => {
        const waiting = readWaitingClaudeAccount(profile.dataHome);
        if (waiting === null) return;
        if (this.server.checkIsRunning()) await this.connect();
        const isIdle = await this.server.checkIsIdle();
        const result: ClaudeAccountConnectResult = isIdle ? await this.changeClaudeAccount(profile, waiting.claudeAccount) : { kind: 'waiting' };
        if (result.kind === 'waiting') {
          this.scheduleWaitingClaudeAccount();
          return;
        }
        removeWaitingClaudeAccount(profile.dataHome);
        this.tellWaitingAccountEnded(profile, waiting, result);
      });
    } catch (error) {
      console.warn('[OpenCode 2] the Claude account could not be changed, looking again:', error instanceof Error ? error.message : error);
      this.scheduleWaitingClaudeAccount();
    }
  }

  async disconnectProvider(_key: SessionKey, providerId: string): Promise<ProviderDisconnectResult> {
    const normalizedProviderId = normalizeProviderId(providerId);
    if (!checkIsValidProviderId(normalizedProviderId)) return { kind: 'invalidProvider' };
    try {
      const { client } = await this.connect();
      const directory = this.getSignInDirectory();
      const stopped = await this.signOut(client, normalizedProviderId);
      // A withheld provider is paid by the store's login alone, whatever the server lists from the person's config.
      const isStoreOnly = this.withheldProviders.includes(normalizedProviderId);
      // The server drops its models a moment after the login.
      const deadline = Date.now() + signedOutListWaitMs;
      let isListed = !isStoreOnly;
      while (isListed && Date.now() < deadline) {
        const models = await client.listModels(directory);
        isListed = models.some((model) => model.providerID === normalizedProviderId);
        if (isListed) await sleep(signedOutListPollMs);
      }
      const kind = isListed ? 'stillActiveViaEnv' : 'removed';
      console.log(`[OpenCode 2] disconnected ${normalizedProviderId} (${kind})`);
      for (const session of stopped) await this.tellWorkStopped(session, normalizedProviderId);
      return { kind };
    } catch (error) {
      console.warn(`[OpenCode 2] ${normalizedProviderId} could not be disconnected:`, error instanceof Error ? error.message : error);
      return { kind: 'failed', reason: getOpenCodeV2FailureReason(error) };
    }
  }

  /** @description Sign the provider out of the store, for an account that is removed. A store nothing was ever put in needs no server. */
  async deleteProviderLogins(providerId: string): Promise<void> {
    if (this.externalUrl === undefined && !existsSync(getOpenCodeV2Store(resolveDataDir(), this.profile?.id).databasePath)) return;
    const { client } = await this.connect();
    await this.signOut(client, providerId);
  }

  /**
   * {@link deleteLoginsAtRest}; returns the topics' sessions whose work was stopped for it. When it throws, these are told already:
   * nobody else at them would hear why their answer does not come.
   */
  private async signOut(client: OpenCodeV2Client, providerId: string): Promise<OpenCodeV2Session[]> {
    // Signed out by the person: no change that still waited may sign it in again.
    if (this.profile !== undefined && providerId === claudeAgentProviderId) removeWaitingClaudeAccount(this.profile.dataHome);
    const stoppedIds = new Set<string>();
    try {
      await this.accountChanges.run(this.label, () => this.deleteLoginsAtRest(client, providerId, stoppedIds));
    } catch (error) {
      const stopped = this.listSessionsOf(stoppedIds);
      const runningIds = stopped.length > 0 ? await this.readRunningIds(client) : new Set<string>();
      for (const session of stopped) if (!runningIds.has(session.sessionId)) await this.tellWorkStopped(session, providerId);
      throw error;
    }
    return this.listSessionsOf(stoppedIds);
  }

  private listSessionsOf(sessionIds: ReadonlySet<string>): OpenCodeV2Session[] {
    return [...this.sessions.values()].filter(({ sessionId }) => sessionIds.has(sessionId));
  }

  /** Stop what runs on the provider and add it to `stoppedIds`. One whose model is not known counts: it may run on this provider. */
  private async stopWorkOf(client: OpenCodeV2Client, providerId: string, stoppedIds: Set<string>): Promise<void> {
    await stopOpenCodeV2Conversations(client, ({ sessions }) => sessions.some(({ model }) => !model || model.providerID === providerId), { stoppedIds });
  }

  /** The sessions that run now; none when that cannot be read: a topic that hears of a stop once too often is told no harm. */
  private async readRunningIds(client: OpenCodeV2Client): Promise<ReadonlySet<string>> {
    try {
      return new Set(Object.keys(await client.getActiveSessions()));
    } catch (error) {
      console.warn('[OpenCode 2] what still runs could not be read:', error instanceof Error ? error.message : error);
      return new Set();
    }
  }

  /**
   * Delete the provider's logins with nothing left running on it: a turn makes its next calls by itself, asking the bot nothing, and
   * would take a key it finds in the project's own config. Throws, the logins kept, when something cannot be stopped. Meanwhile the
   * calls of every awake conversation wait, so a message sent now is checked once the login is gone. `stoppedIds` gets the
   * conversations it stops.
   */
  private async deleteLoginsAtRest(client: OpenCodeV2Client, providerId: string, stoppedIds: Set<string>): Promise<void> {
    const loginIds = await listOpenCodeV2LoginIds(client, providerId);
    // What runs without a login of the store may be paid from elsewhere, unless nothing else may pay: a sign-out broke off before.
    if (loginIds.length === 0 && !this.withheldProviders.includes(providerId)) return;
    await this.withCallsHeld(async () => {
      await this.stopWorkOf(client, providerId, stoppedIds);
      await deleteOpenCodeV2Logins(client, this.getSignInDirectory(), providerId);
      // A turn may have been started by what is no conversation of a topic's.
      await this.stopWorkOf(client, providerId, stoppedIds);
    });
  }

  /**
   * Run `work` with no call of any awake conversation under way: those asked from now on wait for its end, those of a conversation that
   * comes up meanwhile too. Throws {@link CallsNotHeldError}, `work` not begun, when a call takes too long: better to give up than to
   * hold up every topic for one whose folder is slow to load.
   */
  private async withCallsHeld<TResult>(work: () => Promise<TResult>): Promise<TResult> {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    /** Resolves once the calls under way have ended. */
    const holdCallsOf = (sessionId: string) => new Promise<void>((resolve) => {
      void this.sessionCalls.run(sessionId, () => {
        resolve();
        return released;
      });
    });
    this.holdNewConversation = (sessionId) => void holdCallsOf(sessionId);
    try {
      const isLate = new Promise<true>((resolve) => {
        setTimeout(() => resolve(true), this.signOutWaitMs).unref();
      });
      const isSlow = await Promise.race([Promise.all([...this.sessions.values()].map(({ sessionId }) => holdCallsOf(sessionId))).then(() => false), isLate]);
      if (isSlow) throw new CallsNotHeldError();
      return await work();
    } finally {
      this.holdNewConversation = null;
      release();
    }
  }

  /** A sign-out stopped the topic's work: it waits for the next sign-in, or is taken up again where something else still pays. */
  private async tellWorkStopped(session: OpenCodeV2Session, providerId: string): Promise<void> {
    // Its own provider may be another one, as when only a sub-agent ran on this one.
    const nextProvider = this.getNextProvider(session) ?? providerId;
    const isSignedOut = await this.checkIsSignedOut(nextProvider, session.workDir);
    if (!session.isActive) return;
    if (isSignedOut) this.emit('apiError', session.key, { kind: 'auth', signedOutProvider: nextProvider });
    else if (!session.inputs.checkIsPromptOnItsWay()) this.emit('apiError', session.key, { kind: 'transient' });
  }

  async getProviderCatalog(): Promise<OpenCodeProviderCatalog> {
    const { client } = await this.connect();
    return readOpenCodeV2ProviderCatalog(client, this.getSignInDirectory());
  }

  async peekProviderCatalog(): Promise<OpenCodeProviderCatalog | null> {
    return this.server.checkIsRunning() ? withDeadline(this.getProviderCatalog(), openCodePeekLimitMs) : null;
  }

  /** The provider a model still to be chosen is looked for at first: the topic's `/model` pick's, else a named account's own, else the conversation's. */
  private getWantedProvider(key: SessionKey, formerProviderId: string | null): string | null {
    return loadSavedModel(key)?.providerID ?? this.profile?.provider ?? formerProviderId;
  }

  /** The provider the conversation's next turn runs on, as far as known: a pick that is gone counts only until the model is chosen. */
  private getNextProvider({ key, model, isModelOpen }: OpenCodeV2Session): string | null {
    return model !== null && !isModelOpen ? model.providerID : this.getWantedProvider(key, model?.providerID ?? null);
  }

  /** The provider the topic's conversation wants and has no login for; `null`: it has one. */
  private async findSignedOutProvider(key: SessionKey, formerProviderId: string | null, directory: string): Promise<string | null> {
    const providerId = this.getWantedProvider(key, formerProviderId);
    if (!providerId) return null;
    const isSignedOut = await this.checkIsSignedOut(providerId, directory);
    return isSignedOut ? providerId : null;
  }

  checkIsProviderSignedOut(key: SessionKey, providerId: string): Promise<boolean> {
    return this.checkIsSignedOut(providerId, this.getTopicFolder(key));
  }

  /** The bot's Claude account this account runs on; `null`: it runs on none. */
  private getClaudeAccount(): string | null {
    return this.profile?.provider === claudeAgentProviderId ? readLinkedClaudeAccount(this.profile.dataHome) : null;
  }

  /**
   * A withheld provider's login comes from its store alone; any other may also come from the environment or the config, or need none,
   * and the server lists its models then — once the folder is loaded. Throws when it cannot be told.
   * A Claude Agent account needs its Claude account signed in as well: the store does not know when that login ends.
   */
  private async readIsSignedOut(providerId: string, directory: string | undefined): Promise<boolean> {
    const isOnClaudeAccount = this.profile?.provider === claudeAgentProviderId && providerId === claudeAgentProviderId;
    if (isOnClaudeAccount && getLinkedClaudeAccountState(this.profile.dataHome).isSignedIn === false) return true;
    const logins = readOpenCodeLogins(this.profile?.dataHome ?? getOpenCodeV2StoreDataHome(resolveDataDir()));
    if (this.externalUrl === undefined && logins.credentials?.[providerId] !== undefined) return false;
    if (this.externalUrl !== undefined || logins.isUnknown) {
      const { client } = await this.connect();
      const stored = await client.request<Array<{ integrationID: string }>>('GET', '/api/credential');
      if (stored.some((login) => login.integrationID === providerId)) return false;
    }
    if (this.withheldProviders.includes(providerId)) return true;
    const models = await this.listEnabledChatModels(directory);
    return !models.some((model) => model.providerID === providerId);
  }

  /** {@link readIsSignedOut}, where what cannot be read is never taken for a «no». */
  private async checkIsSignedOut(providerId: string, directory: string | undefined): Promise<boolean> {
    try {
      return await this.readIsSignedOut(providerId, directory);
    } catch (error) {
      console.warn(`[OpenCode 2] whether ${providerId} is signed in could not be told, the prompt goes on:`, error instanceof Error ? error.message : error);
      return false;
    }
  }

  // — Lifecycle —

  async startSession(key: SessionKey, workDir: string, args?: string, _sessionId?: string, claimArgs?: () => boolean): Promise<void> {
    const conversation = keyToString(key);
    await this.lifecycle.run(conversation, () => this.starts.run(conversation, async () => {
      this.assertIsNotBeingRemoved(key);
      await this.stopSessionInner(key);
      const { client } = await this.connect();
      this.startingCount += 1;
      try {
        await this.openEventStream();
        const { model, isModelOpen, expectedModel } = await this.chooseSignedInModel(key, workDir, this.getFormerModel(key));
        // No title: the server names the conversation after its first prompt.
        const { id } = await client.createSession({ directory: workDir, ...(model ? { model } : {}) });
        console.log(`[OpenCode 2] started session ${id} for ${conversation} in ${workDir}`);
        if (checkIsFormerModelUnknown(key)) await this.keepModelUnknown(client, id);
        await this.dropSavedInputs(key, null);
        this.ownCompactionCounts.delete(conversation);
        const session = this.createSession(key, id, workDir, model, { isModelOpen, toldModel: expectedModel, isAutoNamePending: true });
        this.sessions.set(conversation, session);
        void this.syncSessionFlags(session);
      } finally {
        this.startingCount -= 1;
        this.closeEventStreamWhenUnused();
      }
      this.emit('started', key);
      if (args && claimArgs?.() !== false) this.sendInput(key, args);
    }));
  }

  /** The bot forgets it with the first prompt, which may wait for a sign-in and over a restart: a conversation that would forget it too does not start. */
  private async keepModelUnknown(client: OpenCodeV2Client, sessionId: string): Promise<void> {
    try {
      this.promptStore.addUnknownModel(sessionId);
    } catch (error) {
      await client.deleteSession(sessionId).catch((failure: unknown) => {
        console.warn(`[OpenCode 2] the unused session ${sessionId} stays:`, failure instanceof Error ? failure.message : failure);
      });
      throw error;
    }
  }

  async resumeSession(key: SessionKey, workDir: string, sessionId: string, options?: ResumeSessionOptions): Promise<void> {
    await this.takeUpSession(key, workDir, sessionId, options);
  }

  /** `listCarried`: records the topic brings along into the session, asked once its former one is stopped. */
  private async takeUpSession(
    key: SessionKey,
    workDir: string,
    sessionId: string,
    options?: ResumeSessionOptions,
    listCarried: () => OpenCodePromptRecord[] = () => [],
  ): Promise<void> {
    const conversation = keyToString(key);
    await this.lifecycle.run(conversation, async () => {
      const { session, recovered } = await this.starts.run(conversation, () => this.registerSavedSession(key, workDir, sessionId, options, listCarried));
      console.log(`[OpenCode 2] resumed session ${sessionId} for ${conversation} in ${workDir}`);
      // What runs, what waits and what is asked, as after a dropped stream.
      await this.resyncAtTakeUp(session, options?.isAtBotStart === true);
      await this.readLatestAnswer(session);
      // «started» is where the bot reads what was lost.
      session.subagents.takeUnannouncedLoss();
      this.emit('started', key);
      // Nobody waits for the call that asked for it any more: the bot is told how it ends.
      if (recovered) this.emit('compactionRecovered', key, recovered.then((outcome) => this.takeCompactionOutcome(session, outcome)));
      if (!options?.isWithRecentContext) return;
      const turns = getOpenCodeV2Turns(await this.readNewestMessages(sessionId) ?? [], resumeContextTurnLimit);
      const rendered = this.translate(key, () => formatResumeContext(turns));
      if (rendered) this.emitNotice(key, rendered, { isComplete: true });
    });
  }

  /** The first part of {@link takeUpSession}: the conversation is the topic's live one after it. `recovered`: how a compaction that was under way ends. */
  private async registerSavedSession(
    key: SessionKey,
    workDir: string,
    sessionId: string,
    options: ResumeSessionOptions | undefined,
    listCarried: () => OpenCodePromptRecord[],
  ): Promise<{ session: OpenCodeV2Session; recovered: Promise<OpenCodeV2CompactionOutcome> | null }> {
    const conversation = keyToString(key);
    this.assertIsNotBeingRemoved(key);
    // Ahead of anything else: a bot start starts no server for a conversation it leaves where it is.
    if (options?.isAtBotStart) await this.locateHere(sessionId);
    await this.stopSessionInner(key);
    const { client } = await this.connect();
    this.startingCount += 1;
    let session: OpenCodeV2Session;
    let recovered: Promise<OpenCodeV2CompactionOutcome> | null = null;
    const register = async (): Promise<OpenCodeV2Session> => {
      if (options?.isAtBotStart) await this.openConversationHere(client, sessionId);
      else await this.bringConversation(key, sessionId, options?.isWithRecentContext === true);
      const info = await this.readSavedSession(client, sessionId);
      this.promptStore.handOverKeptReports(key, sessionId);
      const saved = this.promptStore.load(key);
      this.promptStore.save(key, { ...saved, records: [...saved.records, ...listCarried()] });
      // Only now is the topic's former conversation left: one that cannot be come back to costs it nothing.
      await this.dropSavedInputs(key, sessionId);
      const { model, isModelOpen, expectedModel } = await this.chooseSignedInModel(key, workDir, info.model ?? null);
      const created = this.createSession(key, sessionId, workDir, model, {
        isModelOpen,
        toldModel: expectedModel,
        serverModel: info.model ?? null,
        isResyncDue: true,
        // Its account was changed, or the bot restarted, ahead of the first message: that one still names it.
        isAutoNamePending: info.time.busy === undefined && info.time.idle === undefined && checkIsPlaceholderTitle(info.title ?? undefined),
        cameBackAt: Date.now(),
        shownPosition: getShownPositionAtRestart(this.shownAnswers, key, sessionId, options),
      });
      const { shownPosition } = created;
      if (shownPosition?.partId) created.renderer.noteShownBeginning(shownPosition.messageId, Number(shownPosition.partId), shownPosition.length);
      this.restoreSavedWork(created);
      this.detachOtherOwners(conversation, sessionId);
      // Only a person's pick: at a bot start two topics may still name one conversation, and which is come back to first says nothing.
      if (options?.isWithRecentContext) this.detachSleepingOwners(conversation, sessionId);
      this.sessions.set(conversation, created);
      return created;
    };
    try {
      await this.openEventStream();
      session = await (this.conversations ? this.conversations.hold(sessionId, register) : register());
      void this.syncSessionFlags(session);
      // Taken up after what waits is restored: whether a compaction still in the inbox may be started depends on it.
      const savedCompaction = this.promptStore.loadCompaction(key);
      if (savedCompaction?.sessionId === sessionId) recovered = session.compaction.resume(savedCompaction);
    } finally {
      this.startingCount -= 1;
      this.closeEventStreamWhenUnused();
    }
    return { session, recovered };
  }

  /**
   * The first look at a conversation taken up. `isPostingApart`: the messages it finds unstarted are posted with nobody waiting for
   * it, as each may wait for its folder to be loaded and a starting bot takes its topics up one by one. Their place in the queue is
   * taken at once: a message sent meanwhile goes out after them.
   */
  private async resyncAtTakeUp(session: OpenCodeV2Session, isPostingApart: boolean): Promise<void> {
    let postFound: (() => Promise<void>) | null = null;
    const looked = this.queueCall(session, (client) => this.resyncSession(client, session, isPostingApart ? (post) => {
      postFound = post;
    } : undefined));
    if (isPostingApart) this.queueCall(session, async () => postFound?.()).catch((error: unknown) => this.retryResync(session, error));
    await looked.catch((error: unknown) => this.retryResync(session, error));
  }

  /**
   * A bot start moves nothing: a turn may still run where the conversation is, and two topics may name it. The topic sleeps until its
   * next message, which brings the conversation. Nor does it start another account's server to look there.
   */
  private async locateHere(sessionId: string): Promise<OpenCodeV2ConversationPlace | null> {
    const place = await this.conversations?.locate(sessionId, { firstStoreName: this.storeName, isStartingOthers: false }).catch((error: unknown) => {
      throw new AgentBackendUnavailableError(this.label, error);
    });
    if (place && place.home.storeName !== this.storeName) {
      throw new AgentBackendUnavailableError(this.label, new Error(`${sessionId} is in another account's store, the next message brings it`));
    }
    return place ?? null;
  }

  /** At a bot start, within the hold: another topic may have taken the conversation to its account since it was looked for. */
  private async openConversationHere(client: OpenCodeV2Client, sessionId: string): Promise<void> {
    const place = await this.locateHere(sessionId);
    if (!place?.isArchived) return;
    await client.setSessionArchived(sessionId, false).catch((error: unknown) => {
      throw new AgentBackendUnavailableError(this.label, error);
    });
  }

  /** The conversation comes to this account's store. One that does not is not lost, which the topic is told: a plain error would start a fresh one. */
  private async bringConversation(key: SessionKey, sessionId: string, isPicked: boolean): Promise<void> {
    const getAccountName = () => (this.profile ? getOpenCodeAccountLabel(this.profile.id) : getOpenCodeStoreAccountName(loadSavedModel(key)?.providerID ?? this.label));
    let slowNotice: NodeJS.Timeout | undefined;
    try {
      await this.conversations?.bring(sessionId, this, key, () => {
        slowNotice = setTimeout(() => {
          this.emitNotice(key, this.translate(key, () => t('openCodeServer.conversationMovingNotice', { name: getAccountName() })), { isComplete: true });
        }, this.slowMoveMs);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[OpenCode 2] ${sessionId} of ${keyToString(key)} could not be brought to ${this.storeName}:`, message);
      const reason = this.translate(key, () => getOpenCodeV2FailureReason(error));
      const line = isPicked ? 'openCodeServer.pickNotMovedNotice' : 'openCodeServer.conversationNotMovedNotice';
      throw new ConversationNotMovedError(this.label, this.translate(key, () => t(line, { name: getAccountName(), reason })), reason, error);
    } finally {
      clearTimeout(slowNotice);
    }
  }

  // — What a move between accounts asks of the store's adapter (`moveConversation.ts`) —

  async connectClient(): Promise<OpenCodeV2Client> {
    const { client } = await this.connect();
    return client;
  }

  async findRunningClient(): Promise<OpenCodeV2Client | null> {
    return this.server.checkIsRunning() ? this.connectClient() : null;
  }

  /** Asked in a folder the bot works in, else in the store's own: every folder's plugins are loaded apart. */
  async getPluginState(): Promise<AgentPluginState> {
    let client: OpenCodeV2Client | null;
    try {
      client = await withDeadline(this.findRunningClient(), openCodePeekLimitMs);
    } catch (error) {
      console.warn('[OpenCode 2] the server cannot be asked for the Charness plugin:', error instanceof Error ? error.message : error);
      return 'serverSilent';
    }
    if (client === null) return 'serverDown';
    const answering = client;
    const [session] = this.sessions.values();
    const directory = session?.workDir ?? this.getSignInDirectory();
    if (directory === undefined) return 'unknown';
    try {
      await retryOpenCodeV2PluginCall(() => pingOpenCodeV2Plugin(answering, directory), this.pluginRetry);
      return 'loaded';
    } catch (error) {
      console.warn(`[OpenCode 2] the Charness plugin does not answer in ${directory}:`, error instanceof Error ? error.message : error);
      return 'notLoaded';
    }
  }

  runSessionCall<TResult>(sessionId: string, call: (client: OpenCodeV2Client) => Promise<TResult>): Promise<TResult> {
    return this.sessionCalls.run(sessionId, async () => {
      const client = await this.connectClient();
      return call(client);
    });
  }

  /**
   * The conversation goes to another account, for `topic` to take it up there. A topic that has it awake here lets go of it; `topic`
   * itself, when it still is one, keeps what waits. With no `topic` it stays with those that have it, and so does what waits.
   */
  letGoOfConversation(topic: SessionKey | null, sessionId: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.sessionId !== sessionId) continue;
      const conversation = keyToString(session.key);
      this.formRequests.cancelOfTopic(session.key);
      if (topic !== null && conversation !== keyToString(topic)) continue;
      session.inputs.takeDelivered();
      session.inputs.parkWaiting();
      session.compaction.release();
      session.isActive = false;
      session.renderer.dispose();
      this.sessions.delete(conversation);
      this.emit('stopped', session.key);
    }
    if (topic !== null) this.detachOtherOwners(keyToString(topic), sessionId);
    this.closeEventStreamWhenUnused();
  }

  listAwakeTopics(sessionId: string): SessionKey[] {
    return [...this.sessions.values()].filter((session) => session.sessionId === sessionId).map(({ key }) => key);
  }

  async resumeStoppedWork(sessionId: string, topics: SessionKey[]): Promise<void> {
    const client = await this.findRunningClient().catch(() => null);
    const runningIds = client === null ? new Set<string>() : await this.readRunningIds(client);
    if (runningIds.has(sessionId)) return;
    for (const key of topics) {
      const session = this.sessions.get(keyToString(key));
      // Meanwhile it went on to another conversation, or a message of it starts the work anyway.
      if (session && (session.sessionId !== sessionId || session.inputs.checkIsPromptOnItsWay())) continue;
      this.emit('apiError', key, { kind: 'transient' });
    }
  }

  /** The adapter of the account whose store has the conversation; this one for a conversation awake here, or one no store has. */
  private async findHome(sessionId: string): Promise<OpenCodeV2ConversationHome> {
    if (this.checkIsAwakeHere(sessionId)) return this;
    const place = await this.conversations?.locate(sessionId, { firstStoreName: this.storeName });
    return place?.home ?? this;
  }

  private checkIsAwakeHere(sessionId: string): boolean {
    return [...this.sessions.values()].some((session) => session.sessionId === sessionId);
  }

  /** Only «not found» refuses a saved id (the bot then starts afresh): a server that cannot answer leaves the conversation. */
  private async readSavedSession(client: OpenCodeV2Client, sessionId: string): Promise<OpenCodeV2SessionInfo> {
    try {
      return await client.getSession(sessionId);
    } catch (error) {
      if (checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) throw new Error(`the server has no session ${sessionId}`);
      throw new AgentBackendUnavailableError(this.label, error);
    }
  }

  /** What `/status` and the idle compaction read, until a step of this process says it. */
  private async readLatestAnswer(session: OpenCodeV2Session): Promise<void> {
    try {
      const { client } = await this.connect();
      const answer = getLatestOpenCodeV2Answer(await client.listMessages(session.sessionId, { limit: historyPageSize }, historyPageSize));
      if (!answer || !session.isActive || session.contextUsedTokens !== null) return;
      session.observedModel ??= answer.model;
      session.contextUsedTokens = answer.contextUsedTokens;
    } catch (error) {
      console.warn(`[OpenCode 2] the last answer of ${keyToString(session.key)} could not be read:`, error instanceof Error ? error.message : error);
    }
  }

  /**
   * A conversation is one topic's: another that holds it lets go without stopping its turn. What that turn has not read yet goes
   * nowhere: it would run in the topic that took the conversation.
   */
  private detachOtherOwners(conversation: string, sessionId: string): void {
    for (const [other, session] of this.sessions) {
      if (other === conversation || session.sessionId !== sessionId) continue;
      console.warn(`[OpenCode 2] ${conversation} takes session ${sessionId} over from ${other}`);
      appendDiagLog(`session dup-owner-detach session=${sessionId} from=${other} to=${conversation}`);
      session.compaction.stop();
      session.isActive = false;
      session.renderer.dispose();
      this.sessions.delete(other);
      // The conversation is no longer this topic's: nothing of it is posted again from here.
      this.promptStore.remove(session.key);
      const unread = session.inputs.listUndelivered();
      for (const record of unread) void this.deleteFromInbox(record);
      this.reportLostMessages(session.key, unread);
      this.emit('stopped', session.key);
    }
  }

  /** {@link detachOtherOwners} for the topics where the conversation is asleep: only what is saved of it is theirs. */
  private detachSleepingOwners(conversation: string, sessionId: string): void {
    for (const key of this.promptStore.listTopicsWith(sessionId)) {
      if (keyToString(key) === conversation) continue;
      const compaction = this.promptStore.loadCompaction(key);
      if (compaction?.sessionId === sessionId) {
        this.promptStore.saveCompaction(key, null);
        void this.deleteFromInbox({ sessionId, messageId: compaction.id });
      }
      const { records, runningChildren } = this.promptStore.load(key);
      const lost = records.filter((record) => record.sessionId === sessionId);
      this.promptStore.save(key, {
        records: records.filter((record) => record.sessionId !== sessionId),
        runningChildren: runningChildren.filter((child) => child.parentSessionId !== sessionId),
      });
      for (const record of lost) void this.deleteFromInbox(record);
      this.reportLostMessages(key, lost);
    }
  }

  /** The conversation left the topic, or is gone, with these in it: the bot tells the person whose they are. */
  private reportLostMessages(key: SessionKey, records: readonly OpenCodePromptRecord[]): void {
    const texts = records.filter((record) => record.isFromPerson).map((record) => record.text);
    if (texts.length > 0) this.emit('messagesLost', key, texts);
  }

  /** The copy holds what the model had read; what it had not goes along, to wait for the next prompt there. */
  async forkSession(key: SessionKey): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return null;
    try {
      const copiedIds = new Set<string>();
      const fork = await this.queueCall(session, (client) => {
        for (const input of session.inputs.list().filter((entry) => entry.isDelivered)) copiedIds.add(input.messageId);
        return client.forkSession(session.sessionId);
      });
      await this.takeUpSession(key, session.workDir, fork.id, undefined, () => session.inputs.getRecords()
        .filter((record) => !record.isNote && !copiedIds.has(record.messageId))
        .map((record) => ({ ...record, sessionId: fork.id, messageId: createOpenCodeMessageId(null), isParked: true })));
      console.log(`[OpenCode 2] forked ${session.sessionId} into ${fork.id} for ${keyToString(key)}`);
      return fork.id;
    } catch (error) {
      console.error('[OpenCode 2] the fork failed:', error instanceof Error ? error.message : error);
      return null;
    }
  }

  async renameSession(key: SessionKey, title: string): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return t('rename_session.start_agent_first');
    // The person's name is final.
    session.isAutoNamePending = false;
    try {
      await this.queueCall(session, (client) => client.renameSession(session.sessionId, title));
      return null;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      console.warn('[OpenCode 2] the rename failed:', reason);
      return t('rename_session.failed', { reason });
    }
  }

  /** Name a new conversation after its first real prompt, unless the server or the person named it meanwhile. */
  private scheduleFallbackRename(session: OpenCodeV2Session, input: string): void {
    if (!session.isAutoNamePending) return;
    const rawText = getUserPromptWithoutGlue(input);
    if (!checkIsMeaningfulPrompt(rawText)) return;
    session.isAutoNamePending = false;
    const title = buildSessionTitleSnippet(rawText);
    if (!title) return;
    setTimeout(() => {
      const giveName = async (): Promise<void> => {
        // It may have gone to another account meanwhile.
        const home = await this.findHome(session.sessionId);
        await home.runSessionCall(session.sessionId, async (client) => {
          const info = await client.getSession(session.sessionId);
          if (checkIsPlaceholderTitle(info.title ?? undefined)) await client.renameSession(session.sessionId, title);
        });
      };
      giveName().catch((error: unknown) => console.warn('[OpenCode 2] the conversation could not be named:', error instanceof Error ? error.message : error));
    }, this.fallbackRenameGraceMs).unref();
  }

  stopSession(key: SessionKey): void {
    void this.stopSessionAndWait(key);
  }

  async stopSessionAndWait(key: SessionKey): Promise<void> {
    await this.lifecycle.run(keyToString(key), async () => {
      // Given up before the server is asked for anything: it may take long to answer, and the bot may restart meanwhile.
      const dropped = this.giveUpSavedInputs(key, null);
      this.ownCompactionCounts.delete(keyToString(key));
      await this.stopSessionInner(key);
      await Promise.all(dropped.map((record) => this.deleteFromInbox(record)));
    });
  }

  async stopSessionForResume(key: SessionKey): Promise<void> {
    await this.lifecycle.run(keyToString(key), async () => {
      const session = this.sessions.get(keyToString(key));
      // What the stopped turn had read is done with; what waits starts nothing by itself after the resume either.
      session?.inputs.takeDelivered();
      session?.inputs.parkWaiting();
      await this.stopSessionInner(key);
    });
  }

  /** Stop what runs. What waits stays, saved and on the server: whether it goes too is the caller's to say ({@link dropSavedInputs}). */
  private async stopSessionInner(key: SessionKey): Promise<void> {
    const conversation = keyToString(key);
    const session = this.sessions.get(conversation);
    if (!session) return;
    console.log(`[OpenCode 2] stopping session ${session.sessionId} of ${conversation}`);
    this.formRequests.cancelOfTopic(key);
    session.compaction.stop();
    session.isActive = false;
    session.renderer.dispose();
    this.sessions.delete(conversation);
    const interrupted = this.queueCall(session, (client) => this.stopAllOf(client, session))
      .catch((error: unknown) => console.warn('[OpenCode 2] a stopped session could not be interrupted on the server:', error instanceof Error ? error.message : error));
    this.emit('stopped', key);
    // Nobody waits any more for what this topic runs.
    this.takeUndecidedServerForms();
    await interrupted;
    this.closeEventStreamWhenUnused();
  }

  /**
   * Nothing of a conversation no topic follows any more may run on: the report of a command that ended later would start a turn nobody
   * sees. (A stopped Claude process takes its commands along too.)
   */
  private async stopAllOf(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    await this.endCommandsOf(client, session);
    await this.interruptWithSubagents(client, session);
    // The turn may have started one until it was interrupted.
    await this.endCommandsOf(client, session);
  }

  /** The commands the conversation and its sub-agents left running, and the turns their reports start. Never rejects. */
  private async endCommandsOf(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    try {
      const jobs = await client.listJobs(session.sessionId);
      if (jobs.some(checkIsOpenCodeV2Command)) await stopOpenCodeV2Conversations(client, ({ rootId }) => rootId === session.sessionId);
    } catch (error) {
      console.warn('[OpenCode 2] the background commands of a stopped session could not be ended:', error instanceof Error ? error.message : error);
    }
  }

  /**
   * The topic leaves the conversations of its saved inputs, but for `keptSessionId`: nothing of them is taken up again. Left in a
   * session's inbox, one would run with the first prompt of a later resume.
   */
  private async dropSavedInputs(key: SessionKey, keptSessionId: string | null): Promise<void> {
    await Promise.all(this.giveUpSavedInputs(key, keptSessionId).map((record) => this.deleteFromInbox(record)));
  }

  /** The part of {@link dropSavedInputs} on the bot's side: what is returned is still to be taken off the server. */
  private giveUpSavedInputs(key: SessionKey, keptSessionId: string | null): InboxItem[] {
    const { records, runningChildren } = this.promptStore.load(key);
    const dropped: InboxItem[] = records.filter((record) => record.sessionId !== keptSessionId);
    const compaction = this.promptStore.loadCompaction(key);
    if (compaction && compaction.sessionId !== keptSessionId) {
      this.promptStore.saveCompaction(key, null);
      dropped.push({ sessionId: compaction.sessionId, messageId: compaction.id });
    }
    for (const { sessionId, messageId } of dropped) this.promptStore.addLeftBehind(sessionId, messageId);
    this.promptStore.save(key, {
      records: records.filter((record) => record.sessionId === keptSessionId),
      runningChildren: runningChildren.filter((child) => child.parentSessionId === keptSessionId),
    });
    return dropped;
  }

  /**
   * Never rejects: one that stays costs the others nothing, and goes ahead of the next prompt ({@link deleteLeftBehind}). Its id is
   * saved before the call: a silent server may take longer than the bot runs.
   */
  private async deleteFromInbox({ sessionId, messageId }: InboxItem): Promise<void> {
    this.promptStore.addLeftBehind(sessionId, messageId);
    try {
      let home: OpenCodeV2ConversationHome = this;
      // Asked of another store's server, «not found» would pass for done, and the message would run later. Where there is nothing to
      // look up the call goes out at once, ahead of whatever is asked of the conversation next.
      if (this.conversations && !this.checkIsAwakeHere(sessionId)) home = await this.findHome(sessionId);
      await home.runSessionCall(sessionId, async (client) => {
        await client.deleteInboxItem(sessionId, messageId).catch((error: unknown) => {
          if (!checkIsOpenCodeV2Refusal(error)) throw error;
          console.warn(`[OpenCode 2] the server refused to give ${messageId} back:`, error.message);
        });
        this.promptStore.deleteLeftBehind(sessionId, messageId);
      });
    } catch (error) {
      console.warn(`[OpenCode 2] ${messageId} could not be taken off the server:`, error instanceof Error ? error.message : error);
    }
  }

  /**
   * What was given up and the server has not taken back yet: a turn would read it. Thrown when the server does not answer: the prompt
   * waits with it. An answer that is an error holds no prompt up.
   */
  private async deleteLeftBehind(client: OpenCodeV2Client, sessionId: string): Promise<void> {
    for (const messageId of this.promptStore.loadLeftBehind(sessionId)) {
      try {
        await client.deleteInboxItem(sessionId, messageId);
      } catch (error) {
        if (!(error instanceof OpenCodeV2HttpError)) throw error;
        console.warn(`[OpenCode 2] ${messageId} is still on the server:`, error.message);
        if (!checkIsOpenCodeV2Refusal(error)) continue;
      }
      this.promptStore.deleteLeftBehind(sessionId, messageId);
    }
  }

  checkIsActive(key: SessionKey): boolean {
    return this.sessions.has(keyToString(key));
  }

  /** A compaction the bot asked for counts until its end, also while it only waits. */
  checkIsBusy(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session !== undefined && (this.checkIsOwnTurnUnderWay(session) || session.compaction.checkIsPending());
  }

  checkIsWorking(key: SessionKey): boolean {
    return this.checkIsBusy(key) || this.getBackgroundWorkSignals(key).length > 0;
  }

  getBackgroundWorkSignals(key: SessionKey): BackgroundWorkSignal[] {
    const session = this.sessions.get(keyToString(key));
    if (!session) return [];
    const signals: BackgroundWorkSignal[] = [];
    const taskCount = session.subagents.count + session.jobs.count;
    if (taskCount > 0) signals.push({ kind: 'backgroundTasks', count: taskCount });
    if (this.checkIsTurnOnItsWay(key)) signals.push({ kind: 'taskTurnOnItsWay' });
    const unreadCount = session.inputs.getUnreadCount();
    if (unreadCount > 0) signals.push({ kind: 'unconsumedInput', count: unreadCount });
    return signals;
  }

  checkIsTurnOnItsWay(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    return session !== undefined && !session.isExecutionRunning && (session.subagents.checkIsReportOnItsWay() || session.jobs.checkIsReportOnItsWay());
  }

  /** A turn the report of a sub-agent or a background command started: none of the bot's inputs is read in it or on its way to it. */
  checkIsCliOwnTurn(key: SessionKey): boolean {
    const session = this.sessions.get(keyToString(key));
    if (!session || !(session.isExecutionRunning || this.checkIsTurnOnItsWay(key))) return false;
    return !session.inputs.list().some((input) => input.isDelivered || !input.isParked);
  }

  takeLostWork(key: SessionKey): LostWork | null {
    return this.sessions.get(keyToString(key))?.subagents.takeLost() ?? null;
  }

  getPendingWork(key: SessionKey): LostWork | null {
    const session = this.sessions.get(keyToString(key));
    if (!session) return null;
    const jobs = session.jobs.list();
    const work = session.subagents.getPendingWork();
    if (jobs.length === 0) return work;
    return { scheduledJobCount: 0, hasUnreadTaskResult: false, wasTurnInFlight: false, ...work, backgroundTasks: [...(work?.backgroundTasks ?? []), ...jobs] };
  }

  /** The session's own turn runs, or a prompt is on its way to one. */
  private checkIsOwnTurnUnderWay(session: OpenCodeV2Session): boolean {
    return session.isExecutionRunning || session.inputs.checkIsPromptOnItsWay();
  }

  checkHasUnconsumedInput(key: SessionKey): boolean {
    return this.sessions.get(keyToString(key))?.inputs.checkHasUnread() ?? false;
  }

  /** What was sent and is not over yet; of a conversation that is asleep, what is saved of it. */
  private listKeptRecords(key: SessionKey): readonly OpenCodePromptRecord[] {
    return this.sessions.get(keyToString(key))?.inputs.list() ?? this.promptStore.load(key).records;
  }

  /** {@link listKeptRecords} without what a turn has read: a stop leaves none of that behind. */
  private listUnreadRecords(key: SessionKey): readonly OpenCodePromptRecord[] {
    return this.sessions.get(keyToString(key))?.inputs.listUndelivered() ?? this.promptStore.load(key).records;
  }

  checkIsInputKept(key: SessionKey, fragment: string): boolean {
    return this.listKeptRecords(key).some((record) => record.text.includes(fragment));
  }

  checkHasUnreadMessage(key: SessionKey): boolean {
    return this.listUnreadRecords(key).some((record) => record.isFromPerson);
  }

  checkHasHeldPrompt(key: SessionKey): boolean {
    return this.listUnreadRecords(key).some((record) => !record.isNote);
  }

  dropUnreadInputs(key: SessionKey, fragment = ''): boolean {
    return this.dropInputs(key, this.listUnreadRecords(key).filter((record) => record.text.includes(fragment)));
  }

  dropKeptInputs(key: SessionKey, fragment = ''): boolean {
    return this.dropInputs(key, this.listKeptRecords(key).filter((record) => record.text.includes(fragment)));
  }

  /** Whether a person's message is among them. */
  private dropInputs(key: SessionKey, dropped: readonly OpenCodePromptRecord[]): boolean {
    if (dropped.length === 0) return false;
    const session = this.sessions.get(keyToString(key));
    if (session) {
      for (const { messageId } of dropped) {
        session.midTurnWatch.disarm(messageId);
        session.inputs.delete(messageId);
      }
    } else {
      const { records, runningChildren } = this.promptStore.load(key);
      const droppedIds = new Set(dropped.map((record) => record.messageId));
      this.promptStore.save(key, { records: records.filter((record) => !droppedIds.has(record.messageId)), runningChildren });
    }
    for (const record of dropped) void this.deleteFromInbox(record);
    return dropped.some((record) => record.isFromPerson);
  }

  getOpenCodeSessionId(key: SessionKey): string | null {
    return this.sessions.get(keyToString(key))?.sessionId ?? null;
  }

  flushPendingOutput(key: SessionKey): void {
    this.sessions.get(keyToString(key))?.renderer.flushPendingOutput();
  }

  flushAllPendingOutput(): void {
    for (const session of this.sessions.values()) session.renderer.flushTails();
  }

  // — Input —

  sendInput(key: SessionKey, input: string, options?: SendInputOptions): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) {
      console.log(`[OpenCode 2] no session for ${keyToString(key)}, the prompt is dropped`);
      appendDiagLog(`prompt DROPPED no-active-session key=${keyToString(key)}`);
      return;
    }
    // What is still gathering goes out ahead of the prompt; a prompt that starts a turn starts its own message.
    session.renderer.flushTails();
    if (!session.isExecutionRunning) session.renderer.startResponse();
    // The server reads nothing before its next try: the turn that waits for it is stopped, then the prompt goes in.
    if (session.retry.isWaiting) this.stopTurn(session, 'a prompt during a provider retry');
    const messageId = createOpenCodeMessageId(null);
    const isIntoRunningTurn = this.checkIsOwnTurnUnderWay(session) && session.interrupt === null;
    if (options?.isMidTurnAnswerWatched && isIntoRunningTurn) session.midTurnWatch.arm(messageId);
    session.inputs.unparkPrompts();
    const sent = session.inputs.add({ sessionId: session.sessionId, messageId, text: input, isParked: false, isNote: false, isFromPerson: options?.isPersonInput === true });
    session.delays.watch(sent);
    noteConversationFollowed(this.shownAnswers, key, session.sessionId, messageId);
    this.scheduleFallbackRename(session, input);
    this.postKeptAndPrompt(session, sent);
  }

  sendHeldInputs(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    session.renderer.flushTails();
    if (!session.isExecutionRunning) session.renderer.startResponse();
    session.inputs.unparkPrompts();
    this.postKeptAndPrompt(session, null);
  }

  /**
   * Post what the bot kept back, then `prompt`. What goes in starts nothing but the last: `prompt`, with none the newest kept
   * message, whose turn reads all of it.
   */
  private postKeptAndPrompt(session: OpenCodeV2Session, prompt: OpenCodeV2SessionInput | null): void {
    this.queueCall(session, async (client) => {
      await this.resyncAheadOfPrompt(client, session);
      const heldBack = session.inputs.takeHeldBack();
      const starting = prompt ?? heldBack.filter((input) => !input.isNote).at(-1) ?? null;
      for (const earlier of heldBack.filter((input) => input !== starting)) await this.postSavedInput(client, session, earlier, false);
      if (starting !== null) await this.postSavedInput(client, session, starting);
      // Refused or given up meanwhile: what went in ahead of it is started without it. With nothing held back, what waits on the server.
      if (starting === null || (heldBack.length > 0 && session.inputs.get(starting.messageId) !== starting)) this.startWaitingPrompts(session);
    }).catch((error: unknown) => {
      // Whether the server has them is not known: from now on the check of the saved inputs decides about them.
      session.inputs.takeHeldBack();
      if (prompt !== null) prompt.isPosted = true;
      // A server that is not there has its own line, at once.
      const isServerAway = error instanceof AgentBackendUnavailableError;
      if (isServerAway && prompt !== null) session.delays.noteTold(prompt);
      this.retryResync(session, error);
      if (session.isActive && isServerAway) this.emit('error', session.key, error);
    });
  }

  /**
   * Post a saved input. One the server refuses is dropped, and the topic told; any other failure is thrown, the input kept.
   * `isStarting: false`: another post starts the turn that reads it.
   */
  private async postSavedInput(client: OpenCodeV2Client, session: OpenCodeV2Session, input: OpenCodeV2SessionInput, isStarting = true): Promise<void> {
    try {
      await this.postInput(client, session, input, isStarting);
    } catch (error) {
      if (!checkIsOpenCodeV2Refusal(error)) throw error;
      console.error(`[OpenCode 2] ${input.messageId} of ${keyToString(session.key)} was refused:`, error.message);
      session.midTurnWatch.disarm(input.messageId);
      session.inputs.delete(input.messageId);
      if (session.isActive && !input.isNote) this.emit('error', session.key, error);
    }
  }

  /**
   * The model a turn started by the next prompt runs on, with the settings the plugin keeps for the session, the effort among them.
   * `isFolderLoaded`: the server was done with the folder just now, so a model missing from its list is gone.
   */
  private async prepareModel(client: OpenCodeV2Client, session: OpenCodeV2Session, isFolderLoaded = false): Promise<void> {
    if (session.isModelOpen) await this.closeModelChoice(session, isFolderLoaded);
    const { model } = session;
    const isAtServer = model !== null && session.serverModel !== null && getOpenCodeV2ModelStamp(model) === getOpenCodeV2ModelStamp(session.serverModel);
    if (model && !isAtServer) {
      await client.setModel(session.sessionId, model);
      session.serverModel = model;
    }
    if (model && !session.isModelOpen) this.promptStore.deleteUnknownModel(session.sessionId);
    // A plugin that does not answer holds up no prompt: asked before each.
    await this.sendSessionFlags(client, session).catch((error: unknown) => this.warnPluginCall(session, 'the topic\'s settings', error));
  }

  /** What else that turn needs: its shell's environment and the bot's tools, which may take a while to connect. */
  private async prepareTurn(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    if (this.getServerStamp(client) !== session.environmentServer) await this.setShellEnvironment(client, session);
    await this.botToolServer.ensure(client, session.workDir);
    if (session.isSkillsNoteDue) await this.takeSkillsNote(client, session).catch((error: unknown) => this.warnPluginCall(session, 'the skills note', error));
  }

  private async postInput(client: OpenCodeV2Client, session: OpenCodeV2Session, input: OpenCodeV2SessionInput, isStarting: boolean): Promise<void> {
    let clearance: OpenCodeV2TurnClearance | null = null;
    const hold = async (obstacle: OpenCodeV2TurnObstacle) => {
      const isAtServer = input.isPosted;
      // Ahead of the deletion: one that fails leaves the message kept, not waiting to be started.
      this.holdForPerson(session, input, obstacle, isStarting);
      if (isAtServer) await this.takeHeldOffServer(client, session, input);
    };
    // A note joins the turn that runs, as it runs.
    if (session.isActive && !input.isNote) {
      const { pickCount } = session;
      const waitForFolder = async () => {
        const admission = await this.admitNewInput(client, session, input);
        if (admission === 'known') await this.waitForLoadedFolder(client, session);
        return admission !== 'givenUp';
      };
      // Ahead of any choice of a model: a signed-out provider lists none, and the choice would fall on another one's.
      const verdict = await this.clearTurn(client, session, () => this.getNextProvider(session), waitForFolder);
      if (verdict.kind === 'givenUp') return;
      if (verdict.kind !== 'cleared') return hold(verdict);
      let { isFolderLoaded } = verdict;
      if (isFolderLoaded) await this.prepareModel(client, session, true);
      else {
        if (!session.isModelOpen) await this.prepareModel(client, session);
        if (this.checkIsFolderAwaited(client, session)) {
          // Of all calls only a prompt waits until the server is done with the folder, and only one new to it: it goes in starting
          // nothing, then is started below. The answer to one it has already proves nothing, so the choice stays open for the next
          // new prompt: this one's turn waits for the folder by itself and runs on what the conversation has.
          const admission = await this.admitNewInput(client, session, input);
          if (admission === 'givenUp') return;
          isFolderLoaded = admission === 'new';
          await this.prepareModel(client, session, isFolderLoaded);
        }
      }
      const obstacle = await this.findModelObstacle(client, session, isFolderLoaded);
      if (obstacle !== null) return hold(obstacle);
      if (this.checkIsPickedEffortUntaken(client, session)) {
        // One that cannot be made out costs the effort, never the message.
        await this.takeServerChoice(client, session, isFolderLoaded).catch((error: unknown) => {
          console.warn(`[OpenCode 2] the effort of ${keyToString(session.key)} waits for the first answer's model:`, error instanceof Error ? error.message : error);
        });
      }
      const verdictOfModel = await this.clearModelOfTurn(client, session, verdict, waitForFolder);
      if (verdictOfModel.kind === 'givenUp') return;
      if (verdictOfModel.kind !== 'cleared') return hold(verdictOfModel);
      ({ clearance } = verdictOfModel);
      await this.prepareTurn(client, session);
      // The topic shows a pick made meanwhile, so this message runs on it. The bot's tools alone may have taken seconds.
      if (session.pickCount !== pickCount) return this.postInput(client, session, input, isStarting);
    }
    const isHandedOver = await this.handOverInput(client, session, input, isStarting ? clearance : null);
    if (isHandedOver) session.delays.settle(input);
  }

  /**
   * Would the server choose the model of the conversation's next turn while a provider is to be signed in first? On the default login
   * that provider's key in a project's config would then pay, so the bot has to know the model ahead of the turn.
   */
  private checkIsServerChoiceAsked(session: OpenCodeV2Session): boolean {
    return !this.profile && session.isActive && session.model === null && (this.withheldProviders.length > 0 || this.checkIsOfUnknownModel(session));
  }

  /** An effort a person picked that no plugin took, where the server chooses the model: only a model that is set carries it then. */
  private checkIsPickedEffortUntaken(client: OpenCodeV2Client, session: OpenCodeV2Session): boolean {
    return !this.profile && session.isActive && session.model === null && loadSavedEffort(session.key) !== null && !this.checkAreFlagsSent(client, session);
  }

  /** Give the conversation the model the server would choose for it, as its first step does anyway ({@link keepServerModel}). */
  private async takeServerChoice(client: OpenCodeV2Client, session: OpenCodeV2Session, isFolderLoaded: boolean): Promise<void> {
    if (!isFolderLoaded) await this.waitForLoadedFolder(client, session);
    const models = await this.listEnabledChatModels(session.workDir);
    const chosen = await findOpenCodeV2ServerChoice(client, session.sessionId, session.workDir, models);
    await this.takeChosenModel(client, session, chosen);
  }

  private async takeChosenModel(client: OpenCodeV2Client, session: OpenCodeV2Session, chosen: OpenCodeV2ModelInfo | null): Promise<void> {
    // Picked, or stopped, meanwhile.
    if (!chosen || !session.isActive || session.model !== null) return;
    session.model = buildOpenCodeV2ModelRef(chosen, loadSavedEffort(session.key));
    await this.prepareModel(client, session, true);
  }

  /** Did the conversation take the place of one on OpenCode 1 whose model nobody knows, and has the server none for it yet? */
  private checkIsOfUnknownModel({ sessionId }: OpenCodeV2Session): boolean {
    return this.promptStore.checkIsModelUnknown(sessionId);
  }

  /**
   * Give such a conversation a model, or say what is in the way. It may have run on any login the person had, so it waits until each is
   * there again that can be: with one missing the choice would fall on another. Then it runs on one of them, or on what the person's config
   * names, never on a key that only lies around: with neither, the person picks. Throws while it cannot be told.
   */
  private async takeModelOfFormerLogin(client: OpenCodeV2Client, session: OpenCodeV2Session, isFolderLoaded: boolean): Promise<OpenCodeV2TurnObstacle | null> {
    const missing: string[] = [];
    const signedIn: string[] = [];
    for (const providerId of this.withheldProviders) {
      const isSignedOut = await this.readIsSignedOut(providerId, session.workDir);
      const canSignIn = isSignedOut && await this.checkCanSignIn(client, providerId);
      if (canSignIn) missing.push(providerId);
      else if (!isSignedOut) signedIn.push(providerId);
    }
    session.awaitedFormerLogins = missing.length > 0 ? missing : null;
    if (missing.length > 0) return { kind: 'signedOut', provider: missing[0] };
    if (!isFolderLoaded) await this.waitForLoadedFolder(client, session);
    let chosen = await this.findModelOfFormerLogin(client, session, signedIn);
    if (chosen === null && signedIn.length > 0) {
      // Signed in just now: the server may list its models a moment later.
      await sleep(this.modelListRetryMs);
      chosen = await this.findModelOfFormerLogin(client, session, signedIn);
    }
    await this.takeChosenModel(client, session, chosen);
    return session.isActive && session.model === null ? { kind: 'modelNeeded', goneModel: null } : null;
  }

  /** What the server would choose if it is of a login in `signedIn` or the person's config names it, else the general model of one of them. */
  private async findModelOfFormerLogin(client: OpenCodeV2Client, session: OpenCodeV2Session, signedIn: readonly string[]): Promise<OpenCodeV2ModelInfo | null> {
    const { sessionId, workDir } = session;
    const models = await this.listEnabledChatModels(workDir);
    const serverChoice = await findOpenCodeV2ServerChoice(client, sessionId, workDir, models);
    if (serverChoice && signedIn.includes(serverChoice.providerID)) return serverChoice;
    // One of a former login that is not there has nothing to pay with, whoever names it.
    if (serverChoice && !this.withheldProviders.includes(serverChoice.providerID)) {
      const ofAgent = await findOpenCodeV2AgentModel(client, sessionId, workDir, models);
      const configIds = await client.listConfigModelIds(serverChoice.providerID, workDir);
      if (ofAgent !== null || configIds.includes(serverChoice.id)) return serverChoice;
    }
    for (const providerId of signedIn) {
      const { model } = await this.findAccountModel(providerId, workDir, models);
      if (model) return model;
    }
    return null;
  }

  /** Does OpenCode 2 offer a way to sign the provider in that the bot can carry through? Never rejects: what cannot be read is taken for a «yes». */
  private async checkCanSignIn(client: OpenCodeV2Client, providerId: string): Promise<boolean> {
    try {
      const ways = await listOpenCodeV2SignInWays(client, this.getSignInDirectory(), providerId);
      return ways.length > 0;
    } catch (error) {
      console.warn(`[OpenCode 2] the ways to sign in to ${providerId} could not be read:`, error instanceof Error ? error.message : error);
      return true;
    }
  }

  listAwaitedFormerLogins(key: SessionKey): readonly string[] | null {
    const session = this.sessions.get(keyToString(key));
    return session && session.model === null ? session.awaitedFormerLogins : null;
  }

  /**
   * The last look ahead of a turn that must not start on a model the server chooses. On a named account: `null` once the conversation
   * has a model of the account's; else, with the folder loaded, its provider offers none, and that is for a sign-in to mend. On the
   * default login `null` too, except for {@link takeModelOfFormerLogin}: the server's choice is made the conversation's here, for
   * {@link clearModelOfTurn} to ask about. Throws while it cannot be told.
   */
  private async findModelObstacle(client: OpenCodeV2Client, session: OpenCodeV2Session, isFolderLoaded: boolean): Promise<OpenCodeV2TurnObstacle | null> {
    if (this.checkIsServerChoiceAsked(session)) {
      if (this.checkIsOfUnknownModel(session)) return this.takeModelOfFormerLogin(client, session, isFolderLoaded);
      await this.takeServerChoice(client, session, isFolderLoaded);
    }
    const checkIsReady = () => !session.isActive || this.checkIsModelOfAccount(session.key, session.model);
    if (!this.profile || checkIsReady()) return null;
    if (!isFolderLoaded) {
      await this.waitForLoadedFolder(client, session);
      await this.prepareModel(client, session, true);
    }
    if (checkIsReady()) return null;
    if (session.isModelOpen) throw new Error(`the model of ${keyToString(session.key)} could not be chosen`);
    session.isModelOpen = true;
    return { kind: 'signedOut', provider: this.profile.provider };
  }

  /**
   * May a turn of the conversation run now? `waitForFolder` is asked only where the folder's list of models has to tell. A provider of the
   * default login that OpenCode 2 cannot sign in at all needs another model, not a sign-in; an account was made by signing in.
   */
  private async clearTurn(client: OpenCodeV2Client, session: OpenCodeV2Session, getProvider: () => string | null, waitForFolder: () => Promise<boolean>): Promise<OpenCodeV2ModelVerdict> {
    const verdict = await OpenCodeV2TurnClearance.ask({
      getProvider,
      checkIsSignedOut: (providerId) => this.checkIsSignedOut(providerId, session.workDir),
      checkIsWithheld: (providerId) => this.withheldProviders.includes(providerId),
      waitForFolder,
    });
    if (verdict.kind !== 'signedOut' || this.profile) return verdict;
    const canSignIn = await this.checkCanSignIn(client, verdict.provider);
    return canSignIn ? verdict : { kind: 'modelNeeded', goneModel: this.getModelOfProvider(session, verdict.provider) };
  }

  /** The model of `providerId` the conversation wants, a pick or what it ran; the provider alone when it is not known. */
  private getModelOfProvider({ key, model }: OpenCodeV2Session, providerId: string): string {
    const saved = loadSavedModel(key);
    if (saved?.providerID === providerId) return `${saved.providerID}/${saved.modelID}`;
    return model?.providerID === providerId ? getOpenCodeV2ModelLabel(model) : providerId;
  }

  /**
   * The last word ahead of the turn, with its model at the server: `cleared`, unless that model is of another provider than the one
   * asked about, as when the topic's pick is gone or another one was made meanwhile. Then that provider is asked about too; signed
   * out, it leaves the choice of the model to the next prompt.
   */
  private async clearModelOfTurn(client: OpenCodeV2Client, session: OpenCodeV2Session, cleared: Extract<OpenCodeV2TurnVerdict, { kind: 'cleared' }>, waitForFolder: () => Promise<boolean>): Promise<OpenCodeV2ModelVerdict> {
    const getProvider = () => session.serverModel?.providerID ?? null;
    if (cleared.clearance.checkIsFor(getProvider())) return cleared;
    const verdict = await this.clearTurn(client, session, getProvider, waitForFolder);
    if (verdict.kind === 'signedOut' || verdict.kind === 'modelNeeded') session.isModelOpen = true;
    return verdict;
  }

  /**
   * Resolves once the server is done with the conversation's folder. Only the answer to a prompt new to the server waits for that, so
   * one is posted that starts nothing, and taken back at once. Its id is saved first, as that of any message that must not run.
   */
  private async waitForLoadedFolder(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    const running = await client.getActiveSessions();
    // That turn would read it. What waits is looked at again when it ends.
    if (session.sessionId in running) throw new Error(`whether ${session.workDir} is loaded cannot be told while a turn runs`);
    const messageId = createOpenCodeMessageId(null);
    this.promptStore.addLeftBehind(session.sessionId, messageId);
    await client.prompt(session.sessionId, { id: messageId, text: folderCheckText, clearance: null });
    await client.deleteInboxItem(session.sessionId, messageId);
    this.promptStore.deleteLeftBehind(session.sessionId, messageId);
  }

  /** Never rejects: what stays there starts nothing, goes ahead of a compaction, and is read once with the next prompt. */
  private async takeHeldOffServer(client: OpenCodeV2Client, session: OpenCodeV2Session, input: OpenCodeV2SessionInput): Promise<void> {
    try {
      await client.deleteInboxItem(session.sessionId, input.messageId);
    } catch (error) {
      console.warn(`[OpenCode 2] ${input.messageId} is kept for the next prompt and still on the server:`, error instanceof Error ? error.message : error);
    }
  }

  /**
   * Keep the prompt for the next one and say what the person has to do, sign in or pick a model; it starts no turn. Told once per
   * prompt: what goes in ahead of it (`isStarting: false`) is part of it.
   */
  private holdForPerson(session: OpenCodeV2Session, input: OpenCodeV2SessionInput, obstacle: OpenCodeV2TurnObstacle, isStarting: boolean): void {
    session.midTurnWatch.disarm(input.messageId);
    session.delays.noteTold(input);
    session.inputs.keepForNextPrompt(input);
    if (!isStarting) return;
    const need = obstacle.kind === 'signedOut' ? { signedOutProvider: obstacle.provider } : { modelPickNeeded: { goneModel: obstacle.goneModel } };
    this.emit('apiError', session.key, { kind: 'auth', ...need, isNothingSent: true });
  }

  /** Whether what the turn needs of the folder is not there yet, as while the server loads it: the topic's model, or its effort. */
  private checkIsFolderAwaited(client: OpenCodeV2Client, session: OpenCodeV2Session): boolean {
    return session.isModelOpen || this.checkIsServerChoiceAsked(session) || (session.model === null && !this.checkAreFlagsSent(client, session));
  }

  /** Whether an earlier post of the input got through, so that the server answers another one at once. */
  private async checkIsKnownToServer(client: OpenCodeV2Client, session: OpenCodeV2Session, input: OpenCodeV2SessionInput): Promise<boolean> {
    if (!input.isPosted) return false;
    // The inbox first: what leaves it between the two reads is in the history by the second.
    const inbox = await client.listInbox(session.sessionId);
    if (inbox.some((item) => item.id === input.messageId)) return true;
    const message = await client.getMessage(session.sessionId, input.messageId);
    return message !== null;
  }

  /** Post the input, starting nothing, if the server does not have it yet: the answer comes once the folder is loaded. */
  private async admitNewInput(client: OpenCodeV2Client, session: OpenCodeV2Session, input: OpenCodeV2SessionInput): Promise<'new' | 'known' | 'givenUp'> {
    const isKnown = await this.checkIsKnownToServer(client, session, input);
    if (isKnown) return 'known';
    const isHandedOver = await this.handOverInput(client, session, input, null);
    return isHandedOver ? 'new' : 'givenUp';
  }

  /** With a `clearance` it starts a turn. `false`: it was not sent. */
  private async handOverInput(client: OpenCodeV2Client, session: OpenCodeV2Session, input: OpenCodeV2SessionInput, clearance: OpenCodeV2TurnClearance | null): Promise<boolean> {
    await this.deleteLeftBehind(client, session.sessionId);
    // Given up meanwhile, or its conversation is.
    if (!session.isActive || session.inputs.get(input.messageId) !== input) return false;
    // The compaction's turn would run it.
    if (input.isParked && session.compaction.checkIsPending()) {
      session.inputs.holdBack(input);
      return false;
    }
    input.isPosted = true;
    // One that waits for the next prompt starts no turn.
    const post = () => client.prompt(session.sessionId, { id: input.messageId, text: input.text, clearance: input.isParked ? null : clearance });
    try {
      await post();
    } catch (error) {
      if (!checkIsOpenCodeV2Error(error, 409, 'ConflictError')) throw error;
      const messageId = createOpenCodeMessageId(null);
      console.warn(`[OpenCode 2] the id ${input.messageId} belongs to something else, the prompt goes under ${messageId}`);
      session.midTurnWatch.rename(input.messageId, messageId);
      session.inputs.rename(input, messageId);
      await post();
    }
    return true;
  }

  /**
   * A note waits in the inbox for the running turn's next step; posted with no turn to read it, it starts none. `false`: refused, or
   * no turn reads it: a compaction would start one of its own on the note.
   */
  async queueNoteIntoRunningTurn(key: SessionKey, text: string): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    // A turn that waits out a retry reads no note before the retry.
    if (!session || !this.checkIsOwnTurnUnderWay(session) || session.retry.isWaiting || session.compaction.checkIsPending()) return false;
    const messageId = createOpenCodeMessageId(null);
    const note = session.inputs.add({ sessionId: session.sessionId, messageId, text, isParked: true, isNote: true, isFromPerson: false });
    try {
      await this.queueCall(session, (client) => this.postSavedInput(client, session, note));
    } catch (error) {
      note.isPosted = true;
      this.retryResync(session, error);
    }
    return session.inputs.get(note.messageId) === note;
  }

  sendSignal(key: SessionKey, signal: string): void {
    if (signal === 'SIGINT') this.interruptTurn(key, signal);
  }

  /** The person stops the whole conversation: its sub-agents too. */
  sendEscape(key: SessionKey): void {
    this.interruptTurn(key, 'Escape', true);
  }

  private interruptTurn(key: SessionKey, trigger: string, isWithSubagents = false): void {
    const session = this.sessions.get(keyToString(key));
    if (!session) return;
    session.inputs.parkWaiting();
    // A tool server waits on even after the turn that called it is stopped.
    this.formRequests.cancelOfTopic(key);
    this.stopTurn(session, trigger, isWithSubagents);
  }

  /** Stop the session's own turn; what waits in its inbox is left as it is. */
  private stopTurn(session: OpenCodeV2Session, trigger: string, isWithSubagents = false): void {
    console.log(`[OpenCode 2] interrupting ${session.sessionId} (${trigger})`);
    session.retry.isWaiting = false;
    const interrupt = {};
    if (this.checkIsOwnTurnUnderWay(session)) session.interrupt = interrupt;
    session.compaction.noteInterrupted();
    this.queueCall(session, (client) => (isWithSubagents ? this.interruptWithSubagents(client, session) : client.interrupt(session.sessionId)))
      .catch((error: unknown) => {
        console.error('[OpenCode 2] the interrupt failed:', error instanceof Error ? error.message : error);
        return { interrupted: false };
      })
      .then(({ interrupted }) => {
        // Nothing ran: no turn's end will say that it is over.
        if (!interrupted && session.interrupt === interrupt) this.endInterrupt(session);
      });
  }

  /**
   * The sub-agents first, deepest first: a report of one that ends later would start the conversation's turn again. Then the
   * conversation's own turn, once more if a report started it while this was asked.
   */
  private async interruptWithSubagents(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<{ interrupted: boolean }> {
    const childIds = session.subagents.getRunningIds().sort((first, second) => this.getDepth(second) - this.getDepth(first));
    if (childIds.length === 0) return client.interrupt(session.sessionId);
    const ownChildIds = new Set(childIds.filter((childId) => this.parentIds.get(childId) === session.sessionId));
    await stopOpenCodeV2Subagents(client, session.sessionId, childIds, ownChildIds);
    const result = await client.interrupt(session.sessionId);
    const running = await client.getActiveSessions();
    if (!(session.sessionId in running)) return result;
    return client.interrupt(session.sessionId);
  }

  /** How far down from a topic's session a sub-agent is. */
  private getDepth(sessionId: string): number {
    let depth = 0;
    let current = this.parentIds.get(sessionId);
    while (current !== undefined && depth < maxLineageDepth) {
      depth += 1;
      current = this.parentIds.get(current);
    }
    return depth;
  }

  /** The one line of the running sub-agents (under `/subagent full` their text is shown instead): gone when the last one ends. */
  private emitSubagentStatus(session: OpenCodeV2Session): void {
    if (!session.isActive) return;
    const isRunning = session.subagents.count > 0;
    if (isRunning && getSubagentPartAction((this.displayPrefsReader?.(session.key) ?? getDefaultDisplayPrefs()).subagent, 'text') !== 'status') return;
    this.emit('subagentStatus', session.key, { active: isRunning, title: session.subagents.getTitle() });
  }

  private endInterrupt(session: OpenCodeV2Session): void {
    session.interrupt = null;
  }

  /** `call` once every call asked before it for this session has ended. */
  private queueCall<TResult>(session: OpenCodeV2Session, call: (client: OpenCodeV2Client) => Promise<TResult>): Promise<TResult> {
    return this.sessionCalls.run(session.sessionId, async () => {
      const { client } = await this.connect();
      return call(client);
    });
  }

  // — Compaction —

  /**
   * With a login in the store the server is not asked, so the start of a compaction is not held up. Without one the answer may take a
   * folder that is being loaded; what cannot be told now (a turn runs, the server is gone) is left to the compaction itself.
   */
  async getCompactionRefusal(key: SessionKey): Promise<CompactionRefusal | null> {
    const session = this.getSessionToCompact(key);
    if ('error' in session) return session;
    const provider = this.getNextProvider(session);
    const isSignedOut = provider !== null && await this.checkIsSignedOut(provider, session.workDir);
    if (!isSignedOut) return null;
    // By the server's list the provider may be missing only because the folder is being loaded.
    try {
      const verdict = await this.queueCall(session, (client) => this.clearTurn(client, session, () => this.getNextProvider(session), async () => {
        await this.waitForLoadedFolder(client, session);
        return session.isActive;
      }));
      return verdict.kind === 'signedOut' ? this.getSignedOutRefusal(verdict.provider) : null;
    } catch (error) {
      console.warn(`[OpenCode 2] ${keyToString(key)}: whether a compaction can start could not be told:`, error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** The topic's session, or why it cannot be compacted, as far as the bot knows by itself. */
  private getSessionToCompact(key: SessionKey): OpenCodeV2Session | CompactionRefusal {
    const session = this.sessions.get(keyToString(key));
    if (!session) return { error: this.translate(key, () => t('compact.start_agent_first')) };
    return session.compaction.checkIsPending() ? { error: this.translate(key, () => t('compact.still_running')) } : session;
  }

  private getSignedOutRefusal(provider: string): CompactionRefusal {
    return { error: `${provider} is not signed in`, signedOutProvider: provider };
  }

  async compactContext(key: SessionKey, instruction?: string): Promise<CompactionResult> {
    const session = this.getSessionToCompact(key);
    if ('error' in session) return { ok: false, ...session };
    // The words said so far stay above the summary.
    session.renderer.flushTails();
    const outcome = await session.compaction.request(session.sessionId, instruction);
    return this.takeCompactionOutcome(session, outcome);
  }

  /** The end of a compaction of the bot's, as the bot's own reply says it; a summary the events did not bring is shown ahead of it. */
  private takeCompactionOutcome(session: OpenCodeV2Session, outcome: OpenCodeV2CompactionOutcome): CompactionResult {
    if (outcome.kind === 'done') {
      if (outcome.summary && session.isActive) session.renderer.showWholeSummary(outcome.summary, true);
      return { ok: true, preTokens: null, postTokens: null };
    }
    if (outcome.kind === 'signedOut') return { ok: false, ...this.getSignedOutRefusal(outcome.provider) };
    const error = this.translate(session.key, () => {
      switch (outcome.kind) {
        case 'failed':
          return t('compact.failed', { reason: getOpenCodeErrorMessage(outcome.reason) });
        case 'pluginMissing':
          return t('compact.failed', { reason: t('compact.pluginMissing') });
        case 'stopped':
          return t('compact.stopped');
        case 'postponed':
          return t('agent.serverUnavailableNotice', { label: this.label });
        case 'notFinished':
          return t('compact.notFinished', { minutes: openCodeV2CompactionDeadlineMs / msPerMinute });
      }
    });
    return { ok: false, error, ...(outcome.kind === 'postponed' ? { isPostponed: true } : {}) };
  }

  /** The plugin's ping: with it the server runs the compaction hook, which adds the standing guidance itself. */
  async checkHasCompactionResumeHook(key: SessionKey): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return false;
    try {
      await retryOpenCodeV2PluginCall(() => this.queueCall(session, (client) => pingOpenCodeV2Plugin(client, session.workDir)), this.pluginRetry);
      return true;
    } catch (error) {
      console.warn(`[OpenCode 2] the Charness plugin of ${session.workDir} does not answer:`, error instanceof Error ? error.message : error);
      return false;
    }
  }

  syncCompactSelfReview(): void {
    for (const session of this.sessions.values()) void this.syncSessionFlags(session);
  }

  /** Never rejects. */
  private async syncSessionFlags(session: OpenCodeV2Session): Promise<void> {
    try {
      await retryOpenCodeV2PluginCall(() => this.queueCall(session, (client) => this.sendSessionFlags(client, session)), this.pluginRetry);
    } catch (error) {
      this.warnPluginCall(session, 'the topic\'s settings', error);
    }
  }

  /** The topic's settings the plugin keeps for the session, and what tells them from those it has. */
  private getSessionFlags(client: OpenCodeV2Client, session: OpenCodeV2Session): { flags: Omit<SetSessionFlagsInput, 'sessionID'>; stamp: string } {
    const selfReviewOff = !(this.compactSelfReviewReader?.(session.key) ?? true);
    // A model that is set carries the effort itself.
    const flags = { selfReviewOff, ...(session.model === null ? { effortLevels: getOpenCodeV2EffortLevels(loadSavedEffort(session.key)) } : {}) };
    return { flags, stamp: `${this.getServerStamp(client)} ${JSON.stringify(flags)}` };
  }

  private checkAreFlagsSent(client: OpenCodeV2Client, session: OpenCodeV2Session): boolean {
    return this.getSessionFlags(client, session).stamp === session.sentFlagsStamp;
  }

  private async sendSessionFlags(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    const { flags, stamp } = this.getSessionFlags(client, session);
    if (!session.isActive || stamp === session.sentFlagsStamp) return;
    await setOpenCodeV2SessionFlags(client, session.workDir, { sessionID: session.sessionId, ...flags });
    session.sentFlagsStamp = stamp;
  }

  private async takeSkillsNote(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    if (!session.isActive) return;
    session.isSkillsNoteDue = true;
    const note = await takeOpenCodeV2SkillsGivenTwiceNote(client, session.workDir, session.sessionId);
    session.isSkillsNoteDue = false;
    if (note && session.isActive) this.emit('skillsGivenTwice', session.key, note.skills);
  }

  private warnPluginCall(session: OpenCodeV2Session, what: string, error: unknown): void {
    console.warn(`[OpenCode 2] ${keyToString(session.key)}: the Charness plugin did not take ${what}:`, error instanceof Error ? error.message : error);
  }

  getOwnCompactionCount(key: SessionKey): number {
    return this.ownCompactionCounts.get(keyToString(key)) ?? 0;
  }

  /**
   * Off the server with what waits for the next prompt: the turn of a compaction goes on to run whatever is in the inbox. The bot
   * has it saved, and posts it with that prompt. Done before every call for a compaction, whoever asked: an answer that was lost
   * costs nothing.
   */
  private async takeParkedOut(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    // One whose own post is still to come is held back there.
    const parked = session.inputs.list().filter((input) => input.isParked && !input.isDelivered && (input.isPosted || input.isHeldBack));
    if (parked.length === 0) return;
    const inboxIds = new Set((await client.listInbox(session.sessionId)).map((item) => item.id));
    // Newest first: an id posted again goes to the end of the inbox, so a cut must leave only older ones on the server.
    for (const input of parked.filter((entry) => inboxIds.has(entry.messageId)).reverse()) {
      // First: whether a call with no answer has taken it out is not known, and posting an id twice does no harm.
      session.inputs.holdBack(input);
      await client.deleteInboxItem(session.sessionId, input.messageId);
    }
  }

  /** What a compaction that is not asked for ends with. */
  private getCompactionAnswer(session: OpenCodeV2Session, obstacle: OpenCodeV2TurnObstacle): OpenCodeV2CompactionSendAnswer {
    return obstacle.kind === 'signedOut' ? obstacle : { kind: 'refused', reason: this.translate(session.key, () => t('compact.modelNeeded')) };
  }

  private createCompactionPorts(getSession: () => OpenCodeV2Session): OpenCodeV2CompactionPorts {
    return {
      send: (id, instruction) => {
        const session = getSession();
        return retryOpenCodeV2PluginCall(() => this.queueCall(session, async (client) => {
          // Given up meanwhile: nothing is asked for any more.
          const checkIsGivenUp = () => !session.isActive || !session.compaction.checkIsPending();
          if (checkIsGivenUp()) return { kind: 'admitted' as const };
          // The whole conversation goes to the model, and often with nobody at the topic.
          const waitForFolder = async () => {
            await this.waitForLoadedFolder(client, session);
            return !checkIsGivenUp();
          };
          const verdict = await this.clearTurn(client, session, () => this.getNextProvider(session), waitForFolder);
          if (verdict.kind === 'givenUp') return { kind: 'admitted' as const };
          if (verdict.kind !== 'cleared') return this.getCompactionAnswer(session, verdict);
          // The summary is made by the topic's model, and a restarted server has forgotten the rest.
          await this.prepareModel(client, session, verdict.isFolderLoaded);
          const obstacle = await this.findModelObstacle(client, session, verdict.isFolderLoaded);
          if (obstacle !== null) return this.getCompactionAnswer(session, obstacle);
          const verdictOfModel = await this.clearModelOfTurn(client, session, verdict, waitForFolder);
          if (verdictOfModel.kind === 'givenUp') return { kind: 'admitted' as const };
          if (verdictOfModel.kind !== 'cleared') return this.getCompactionAnswer(session, verdictOfModel);
          await this.prepareTurn(client, session);
          await this.deleteLeftBehind(client, session.sessionId);
          if (checkIsGivenUp()) return { kind: 'admitted' as const };
          await this.takeParkedOut(client, session);
          return requestOpenCodeV2Compaction(client, session.workDir, { sessionID: session.sessionId, id, ...(instruction === undefined ? {} : { instruction }) }, verdictOfModel.clearance);
        }), this.pluginRetry);
      },
      read: (id) => {
        const session = getSession();
        return this.queueCall(session, async (client): Promise<OpenCodeV2CompactionView> => {
          // The inbox first: what leaves it between the two reads is in the history by the second.
          const inbox = await client.listInbox(session.sessionId);
          const message = await client.getMessage(session.sessionId, id);
          const running = await client.getActiveSessions();
          return {
            message: message && {
              status: typeof message.status === 'string' ? message.status : '',
              error: readStructuredError(message.error),
              ...(typeof message.summary === 'string' ? { summary: message.summary } : {}),
            },
            isInInbox: inbox.some((item) => item.id === id),
            isSessionActive: session.sessionId in running,
          };
        });
      },
      save: (compaction) => {
        const session = getSession();
        if (session.isActive) this.promptStore.saveCompaction(session.key, compaction);
      },
      abandon: (id) => void this.deleteFromInbox({ sessionId: getSession().sessionId, messageId: id }),
      createId: () => createOpenCodeMessageId(null),
      getRetryDelayMs: (failureCount) => this.getRetryDelayMs(failureCount),
    };
  }

  // — Questions and other forms —

  private setQuestion(session: OpenCodeV2Session, question: OpenCodeV2Question | null): void {
    session.question = question;
    session.questionRevision += 1;
  }

  /** Hand a question to the bot, behind the words the agent said before it. */
  private showQuestion(session: OpenCodeV2Session, question: OpenCodeV2Question): void {
    if (session.question?.requestId === question.requestId) return;
    session.renderer.flushPendingOutput();
    this.setQuestion(session, question);
    console.log(`[OpenCode 2] ${keyToString(session.key)}: a question waits (${question.requestId})`);
    this.emitQuestion(session, question);
  }

  private emitQuestion(session: OpenCodeV2Session, question: OpenCodeV2Question): void {
    const isSubagent = question.formSessionId !== session.sessionId;
    this.emit('question', session.key, { requestId: question.requestId, questions: question.questions, ...(isSubagent ? { isSubagent } : {}) });
  }

  private noteFormClosed(formId: string): void {
    this.closedFormIds.add(formId);
    if (this.closedFormIds.size > maxClosedForms) this.closedFormIds.delete(this.closedFormIds.values().next().value!);
  }

  /** The bot lets go of the question it shows: what closes it goes to the server behind the calls asked before. */
  private closeQuestion(session: OpenCodeV2Session, question: OpenCodeV2Question, send: (client: OpenCodeV2Client) => Promise<void>): Promise<void> {
    this.setQuestion(session, null);
    this.noteFormClosed(question.requestId);
    return this.queueCall(session, send).catch((error: unknown) => {
      // One the server did not take is open still.
      if (!checkIsSettledForm(error)) this.closedFormIds.delete(question.requestId);
      throw error;
    });
  }

  /** The agent does not stand on the question any more: its turn ended, its server restarted, or another client closed it. */
  private loseQuestion(session: OpenCodeV2Session, requestId: string): void {
    this.setQuestion(session, null);
    console.warn(`[OpenCode 2] ${keyToString(session.key)}: the question ${requestId} is gone`);
  }

  /**
   * Cancel a form, again until the server has it closed, or no topic is left: its asker waits for that, and nothing else would end the
   * wait. `session`: the topic whose calls it goes out in order with. Never rejects.
   */
  private async cancelFormUntilClosed(
    session: OpenCodeV2Session | null,
    form: { id: string; sessionID: string },
    options: { message?: string; locationDirectory?: string },
    failureCount = 0,
  ): Promise<void> {
    this.noteFormClosed(form.id);
    const cancel = (client: OpenCodeV2Client) => client.cancelForm(form.sessionID, form.id, options);
    try {
      if (session) await this.queueCall(session, cancel);
      else await this.connect().then(({ client }) => cancel(client));
      return;
    } catch (error) {
      if (checkIsSettledForm(error)) return;
      console.warn(`[OpenCode 2] the form ${form.id} could not be cancelled:`, error instanceof Error ? error.message : error);
      if (checkIsOpenCodeV2Refusal(error)) return;
    }
    await wait(this.getRetryDelayMs(failureCount + 1), undefined, { ref: false });
    if (this.eventStream) await this.cancelFormUntilClosed(session, form, options, failureCount + 1);
    // With no topic left nothing tries again. One that comes back finds the form in its folder if the server holds it still, and asks it.
    else this.closedFormIds.delete(form.id);
  }

  /**
   * Two questions may wait at once, the agent's and a sub-agent's, and the topic shows the newest: once that one is closed, another
   * is shown. While the session's own turn is being stopped, only a sub-agent's: the server takes an interrupt first and closes what
   * the turn asked afterwards, so it may list those still.
   */
  private showOtherQuestion(session: OpenCodeV2Session): void {
    this.queueCall(session, async (client) => {
      if (!session.isActive || session.question) return;
      const revision = session.questionRevision;
      const forms = await client.listForms(session.workDir);
      const other = this.listOwnQuestions(session, forms).find((question) => session.interrupt === null || question.formSessionId !== session.sessionId);
      if (other && session.isActive && session.questionRevision === revision) this.showQuestion(session, other);
    }).catch((error: unknown) => this.retryResync(session, error));
  }

  private handleFormCreated(form: OpenCodeV2Form, directory: string | null): void {
    if (form.sessionID === globalFormSessionId) {
      if (directory !== null) this.takeServerForm(form, directory);
      return;
    }
    const owner = this.findOwner(form.sessionID);
    if (!owner) return;
    const question = readOpenCodeV2Question(form);
    if (question) this.showQuestion(owner.session, question);
    else this.takeOtherForm(owner.session, form);
  }

  /** Is the form answered, cancelled or asked in a topic already? */
  private checkIsFormTaken(formId: string): boolean {
    return this.closedFormIds.has(formId) || this.formRequests.checkIsOpen(formId);
  }

  /** A form of the session that is no question: the web search consent is asked, any other is refused. */
  private takeOtherForm(session: OpenCodeV2Session, form: OpenCodeV2Form): void {
    if (this.checkIsFormTaken(form.id)) return;
    if (!this.formRequests.takeWebSearchConsent(session.key, form, session.workDir)) this.refuseForm(session, form);
  }

  /** A request of the server's goes to the bot, behind the words the agent said before it. */
  private showRequest(key: SessionKey, event: 'toolRequest' | 'webSearchConsent', request: ToolServerRequest | WebSearchConsentRequest): void {
    this.sessions.get(keyToString(key))?.renderer.flushPendingOutput();
    console.log(`[OpenCode 2] ${keyToString(key)}: a ${event === 'toolRequest' ? 'tool server request' : 'web search consent'} waits (${request.formId})`);
    this.emit(event, key, request);
  }

  setAwaitedSessions(sessionIds: readonly string[]): void {
    this.awaitedSessionIds = new Set(sessionIds);
    this.takeUndecidedServerForms();
  }

  private takeUndecidedServerForms(): void {
    const undecided = [...this.undecidedServerForms.values()];
    this.undecidedServerForms.clear();
    for (const { form, directory } of undecided) this.takeServerForm(form, directory);
  }

  /** A tool server's request names no conversation: it is told apart by the folder and by what runs in it. */
  private takeServerForm(form: OpenCodeV2Form, directory: string): void {
    if (this.checkIsFormTaken(form.id)) return;
    const inFolder = [...this.sessions.values()].filter((session) => session.workDir === directory);
    // A topic that is not back, or whose turn is not read yet, may be the one that asks: any other would get what is not its own.
    if (this.awaitedSessionIds.size > 0 || inFolder.some((session) => session.isResyncDue || session.changedDuringResync !== null)) {
      this.undecidedServerForms.set(form.id, { form, directory });
      return;
    }
    // A folder no topic is in: the form belongs to another client of the server.
    if (inFolder.length === 0) return;
    const server = form.metadata?.server;
    const owner = pickOpenCodeV2FormTopic(inFolder.map((session) => {
      const { direct, nested } = session.renderer.listRunningToolNames();
      return {
        topic: session,
        isCallingServer: server !== undefined && checkIsToolServerCall(server, direct, nested),
        isWorking: session.isExecutionRunning || session.subagents.count > 0,
      };
    }));
    if (owner && this.formRequests.takeToolRequest(owner.key, form, directory)) return;
    this.refuseForm(owner, form, directory);
  }

  /** A form the bot cannot show: it is cancelled, the asker is told, and the topic gets one line. */
  private refuseForm(session: OpenCodeV2Session | null, form: OpenCodeV2Form, directory?: string): void {
    if (this.closedFormIds.has(form.id)) return;
    const server = form.metadata?.server;
    console.warn(`[OpenCode 2] the form ${form.id} of ${server ?? form.sessionID} cannot be shown and is cancelled (${session ? keyToString(session.key) : 'no topic is known to be its own'})`);
    void this.cancelFormUntilClosed(session, form, { message: openCodeV2RefusedFormMessage, locationDirectory: directory });
    if (!session || (server !== undefined && !this.checkMayTellRefusal(session, server))) return;
    session.renderer.flushPendingOutput();
    // The line is rendered as the agent's text: a tool server's name goes out as code, which holds no address or command.
    const name = server === undefined ? openCodeV2Label : `\`${getToolServerName(server).replaceAll('`', "'")}\``;
    this.emitNotice(session.key, this.translate(session.key, () => t('openCodeServer.formNotShownNotice', { server: name })), { isComplete: true });
  }

  /** A tool server may send one form after another that cannot be shown: the topic is told once in a while. */
  private checkMayTellRefusal(session: OpenCodeV2Session, server: string): boolean {
    const now = Date.now();
    if (now - (session.refusalNoticeTimes.get(server) ?? -Infinity) < refusalNoticePauseMs) return false;
    session.refusalNoticeTimes.set(server, now);
    return true;
  }

  /** The forms of a folder that belong to the session: its own and its sub-agents'. */
  private filterOwnForms(session: OpenCodeV2Session, forms: readonly unknown[]): OpenCodeV2Form[] {
    return forms.map(readOpenCodeV2Form).filter((form): form is OpenCodeV2Form => form !== null && this.findOwner(form.sessionID)?.session === session);
  }

  private listOwnQuestions(session: OpenCodeV2Session, forms: readonly unknown[]): OpenCodeV2Question[] {
    return this.filterOwnForms(session, forms)
      .filter((form) => !this.closedFormIds.has(form.id))
      .map(readOpenCodeV2Question)
      .filter((question): question is OpenCodeV2Question => question !== null);
  }

  /** What waits on the server, read after events may have been missed; `revision` is the question's at the start of the reading. */
  private takeForms(session: OpenCodeV2Session, forms: readonly unknown[], revision: number, requestSequence: number): void {
    for (const form of this.filterOwnForms(session, forms)) {
      if (!readOpenCodeV2Question(form)) this.takeOtherForm(session, form);
    }
    const listed = forms.map(readOpenCodeV2Form).filter((form): form is OpenCodeV2Form => form !== null);
    for (const form of listed) {
      if (form.sessionID === globalFormSessionId) this.takeServerForm(form, session.workDir);
    }
    this.formRequests.noteListed(session.workDir, new Set(listed.map((form) => form.id)), requestSequence);
    // An event that came meanwhile is newer than the reading.
    if (session.questionRevision !== revision) return;
    const questions = this.listOwnQuestions(session, forms);
    const held = session.question?.requestId;
    const isStillHeld = questions.some((question) => question.requestId === held);
    if (held !== undefined && !isStillHeld) this.loseQuestion(session, held);
    if (!isStillHeld && questions.length > 0) this.showQuestion(session, questions[0]);
  }

  /** The session's questions as the server holds them now. A read waits for no call under way: a person's message waits for it. */
  private async readOwnQuestions(session: OpenCodeV2Session): Promise<OpenCodeV2Question[]> {
    const { client } = await this.connect();
    const forms = await client.listForms(session.workDir);
    return this.listOwnQuestions(session, forms);
  }

  answerFormRequest(formId: string, answer: Record<string, FormValue>): Promise<FormRequestAnswerOutcome> {
    return this.formRequests.answer(formId, answer);
  }

  cancelFormRequest(formId: string): Promise<void> {
    return this.formRequests.cancel(formId);
  }

  holdToolRequest(key: SessionKey, request: { formId: string; directory: string }): void {
    this.formRequests.hold(key, request);
  }

  getWebSearchForms(): Array<{ formId: string; field: WebSearchFormField; key: SessionKey }> {
    return this.formRequests.getWebSearchForms();
  }

  async setWebSearchDefault(directory: string, selection: string | false): Promise<boolean> {
    const { client } = await this.connect();
    try {
      await retryOpenCodeV2PluginCall(() => setOpenCodeV2WebSearchDefault(client, directory, selection), this.pluginRetry);
    } catch (error) {
      if (!checkIsOpenCodeV2PluginMissing(error)) throw error;
      console.warn('[OpenCode 2] the Charness plugin does not answer: the web search choice is kept by the bot');
      return false;
    }
    return true;
  }

  async listWebSearchProviders(directory: string): Promise<Array<{ id: string; name: string }>> {
    const { client } = await this.connect();
    return client.listWebSearchProviders(directory);
  }

  /** The person left the question: cancelled with no message, so its turn ends and does not go on to what nobody asked. */
  rejectQuestion(key: SessionKey): void {
    const session = this.sessions.get(keyToString(key));
    const question = session?.question;
    if (!session || !question) return;
    this.setQuestion(session, null);
    void this.cancelFormUntilClosed(session, { id: question.requestId, sessionID: question.formSessionId }, {}).then(() => this.showOtherQuestion(session));
  }

  /** Cancelled with `text` as its message: the agent reads it and goes on. The text holds the answers already given. */
  setQuestionAside(key: SessionKey, requestId: string, text: string, _givenAnswers: (string[] | null)[], onSettled?: (isSent: boolean) => void): boolean {
    const session = this.sessions.get(keyToString(key));
    const question = session?.question;
    if (!session || !question || question.requestId !== requestId) return false;
    this.closeQuestion(session, question, (client) => client.cancelForm(question.formSessionId, requestId, { message: text })).then(
      () => onSettled?.(true),
      (error: unknown) => {
        console.error(`[OpenCode 2] the question ${requestId} could not be given the word to go on:`, error instanceof Error ? error.message : error);
        onSettled?.(false);
      },
    );
    return true;
  }

  async resyncOpenQuestion(key: SessionKey, requestId: string): Promise<'held' | 'none' | 'unknown'> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return 'unknown';
    try {
      const held = (await this.readOwnQuestions(session)).find((question) => question.requestId === requestId);
      if (!held) return 'none';
      if (!session.isActive) return 'unknown';
      this.setQuestion(session, held);
      return 'held';
    } catch (error) {
      console.warn('[OpenCode 2] re-reading the open question failed:', error instanceof Error ? error.message : error);
      return 'unknown';
    }
  }

  async surfaceOpenQuestion(key: SessionKey, exceptRequestId?: string): Promise<SurfaceOpenQuestionOutcome> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return 'none';
    try {
      const question = (await this.readOwnQuestions(session)).find((entry) => entry.requestId !== exceptRequestId);
      if (!question || !session.isActive) return 'none';
      this.setQuestion(session, question);
      this.emitQuestion(session, question);
      return 'emitted';
    } catch (error) {
      console.warn('[OpenCode 2] the open question could not be read:', error instanceof Error ? error.message : error);
      return 'readFailed';
    }
  }

  async checkIsWedgedOnQuestion(key: SessionKey): Promise<boolean> {
    const session = this.sessions.get(keyToString(key));
    // Only a turn under way waits on a question; after a gap in the stream the next reading of the forms shows it itself.
    if (!session || session.isResyncDue || !session.isExecutionRunning) return false;
    try {
      const questions = await this.readOwnQuestions(session);
      // A sub-agent's holds only the sub-agent: stopping this turn would not close it.
      return questions.some((question) => question.formSessionId === session.sessionId);
    } catch (error) {
      console.warn('[OpenCode 2] the check for a waiting question failed:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  // — The bot's tools and the shell's environment —

  private getServerStamp(client: OpenCodeV2Client): string {
    return `${client.baseUrl} ${client.authorization}`;
  }

  /**
   * The server's own environment is the bot's store; a session's shell gets the person's instead (their `XDG_*`, `TMPDIR`),
   * without the bot's secrets. The server keeps it in memory, so it is sent again to a restarted one. Never rejects.
   */
  private async setShellEnvironment(client: OpenCodeV2Client, session: OpenCodeV2Session, sessionId = session.sessionId): Promise<void> {
    const variables = Object.fromEntries(
      Object.entries(getOpenCodeChildEnv(this.env)).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== serverPasswordVariable),
    );
    try {
      await client.setSessionEnvironment(sessionId, variables);
      if (sessionId === session.sessionId) session.environmentServer = this.getServerStamp(client);
    } catch (error) {
      console.warn(`[OpenCode 2] the shell of ${sessionId} did not get its environment:`, error instanceof Error ? error.message : error);
    }
  }

  /** An operator's server may come back behind the same address and password without them: the next prompt brings its own. */
  private forgetShellEnvironments(): void {
    for (const session of this.sessions.values()) session.environmentServer = null;
  }

  private listSessionFolders(): string[] {
    return [...new Set([...this.sessions.values()].map((session) => session.workDir))];
  }

  registerSchedulerMcpForActiveSessions(): void {
    void this.reconcileSchedulerMcpForActiveSessions();
  }

  async reconcileSchedulerMcpForActiveSessions(): Promise<void> {
    const folders = this.listSessionFolders();
    if (folders.length === 0) return;
    try {
      const { client } = await this.connect();
      await Promise.all(folders.map((folder) => this.botToolServer.ensure(client, folder)));
    } catch (error) {
      console.warn(`[OpenCode 2] the bot's tool server could not be added:`, error instanceof Error ? error.message : error);
    }
  }

  // — Events —

  private createSession(
    key: SessionKey,
    sessionId: string,
    workDir: string,
    model: OpenCodeV2ModelRef | null,
    overrides: Partial<OpenCodeV2Session>,
  ): OpenCodeV2Session {
    const renderer = new OpenCodeV2TurnRenderer({
      sessionId,
      workDir,
      emitOutput: (text, meta) => this.emit('output', key, text, meta),
      emitStatus: (text) => this.emit('status', key, text),
      withdrawStatus: () => this.emit('statusWithdrawn', key),
      emitThinking: (event) => this.emit('thinking', key, event),
      emitToolResult: (event) => this.emit('toolResult', key, event),
      getSubagentMode: () => (this.displayPrefsReader?.(key) ?? getDefaultDisplayPrefs()).subagent,
      translate: (build) => this.translate(key, build),
    });
    const save = () => this.saveWork(session);
    const session: OpenCodeV2Session = {
      key,
      sessionId,
      workDir,
      isActive: true,
      renderer,
      isExecutionRunning: false,
      inputs: new OpenCodeV2SessionInputs(save),
      delays: new OpenCodeV2PromptDelays({
        noticeMs: this.promptDelayNoticeMs,
        checkIsWaiting: (input) => session.isActive && session.inputs.get(input.messageId) === input && !input.isDelivered && !input.isParked,
        tell: (error) => this.emit('error', key, error),
      }),
      question: null,
      questionRevision: 0,
      refusalNoticeTimes: new Map(),
      isResyncDue: false,
      resyncTimer: null,
      resyncFailureCount: 0,
      isReplyLost: false,
      heardFailure: null,
      cameBackAt: null,
      shownPosition: null,
      isMissedTextTold: false,
      subagents: new OpenCodeV2Subagents(save),
      jobs: new OpenCodeV2BackgroundJobs(),
      changedDuringResync: null,
      midTurnWatch: new OpenCodeV2MidTurnWatch(),
      compaction: new OpenCodeV2Compaction(this.createCompactionPorts(() => session), this.compactionDeadlineMs),
      sentFlagsStamp: null,
      isSkillsNoteDue: false,
      retry: createProviderRetry(),
      environmentServer: null,
      interrupt: null,
      model,
      serverModel: model,
      isModelOpen: false,
      awaitedFormerLogins: null,
      pickCount: 0,
      toldModel: null,
      observedModel: null,
      turnEndCount: 0,
      stepModel: null,
      turnClaudeAccount: null,
      contextUsedTokens: null,
      isAutoNamePending: false,
      ...overrides,
    };
    this.holdNewConversation?.(sessionId);
    return session;
  }

  private saveWork(session: OpenCodeV2Session): void {
    // A session the topic has let go of has no say in what is saved: the next one takes over what is there.
    if (!session.isActive) return;
    this.promptStore.save(session.key, {
      records: session.inputs.getRecords(),
      runningChildren: session.subagents.getRunningIds().map((sessionId) => ({ sessionId, parentSessionId: session.sessionId })),
    });
  }

  /** What an earlier run of the bot left under way in this conversation. */
  private restoreSavedWork(session: OpenCodeV2Session): void {
    const { records, runningChildren } = this.promptStore.load(session.key);
    session.inputs.restore(records.filter((record) => record.sessionId === session.sessionId));
    for (const child of runningChildren) {
      if (child.parentSessionId !== session.sessionId) continue;
      if (!this.parentIds.has(child.sessionId)) this.noteLineage(child.sessionId, session.sessionId);
      session.subagents.start(child.sessionId);
    }
  }

  /** Open the stream the topics share, if it is not, and wait until the server sends on it: nothing of a turn may be missed. */
  private async openEventStream(): Promise<void> {
    this.eventStream ??= new OpenCodeV2EventStream({
      connect: async () => {
        const { baseUrl, client } = await this.connect();
        return { baseUrl, authorization: client.authorization };
      },
      onEvent: (event) => this.handleEvent(event),
      onDropped: () => {
        this.forgetShellEnvironments();
        for (const session of this.sessions.values()) {
          session.isResyncDue = true;
          session.heardFailure = null;
        }
      },
      onReconnected: () => {
        // Also what was sent since the drop: the server may have been replaced once more before this connection.
        this.forgetShellEnvironments();
        this.resyncSessions();
      },
    });
    try {
      await this.eventStream.waitConnected();
    } catch (error) {
      throw new AgentBackendUnavailableError(this.label, error);
    }
  }

  private closeEventStreamWhenUnused(): void {
    if (this.sessions.size > 0 || this.startingCount > 0) return;
    this.eventStream?.close();
    this.eventStream = null;
    this.parentIds.clear();
  }

  private noteLineage(childId: string, parentId: string): void {
    this.parentIds.set(childId, parentId);
    if (this.parentIds.size <= maxTrackedLineageEntries) return;
    const [oldest] = this.parentIds.keys();
    this.parentIds.delete(oldest);
  }

  /** The topic's session an event's session belongs to: itself, or an ancestor of a sub-agent's. */
  private findOwner(sessionId: string): { session: OpenCodeV2Session; isChild: boolean } | null {
    const sessions = [...this.sessions.values()];
    let current: string | undefined = sessionId;
    for (let depth = 0; depth <= maxLineageDepth && current !== undefined; depth += 1) {
      const id: string = current;
      const session = sessions.find((entry) => entry.sessionId === id);
      if (session) return { session, isChild: depth > 0 };
      current = this.parentIds.get(id);
    }
    return null;
  }

  private handleEvent(raw: unknown): void {
    const event = classifyOpenCodeV2Event(raw);
    if (!event || event.kind === 'serverConnected') return;
    if (event.kind === 'sessionCreated') {
      if (event.parentId !== null) this.handleSubagentCreated(event.sessionId, event.parentId, event.title);
      return;
    }
    if (event.kind === 'formReplied' || event.kind === 'formCancelled') {
      this.undecidedServerForms.delete(event.formId);
      this.formRequests.noteClosed(event.formId);
    }
    // A tool server's form names no session.
    if (event.kind === 'formCreated') {
      this.handleFormCreated(event.form, event.directory);
      return;
    }
    const owner = this.findOwner(event.sessionId);
    if (!owner) return;
    const { session, isChild } = owner;
    switch (event.kind) {
      case 'executionStarted':
        session.changedDuringResync?.add(event.sessionId);
        if (isChild) {
          session.subagents.start(event.sessionId);
          this.emitSubagentStatus(session);
          return;
        }
        session.isExecutionRunning = true;
        session.compaction.noteTurnProgress();
        session.stepModel = null;
        session.turnClaudeAccount = this.server.getClaudeAccount();
        session.subagents.noteParentTurnStarted();
        session.jobs.noteTurnStarted();
        return;
      case 'jobUpdated':
        session.changedDuringResync?.add(event.job.id);
        session.jobs.note(event.job);
        return;
      case 'retryScheduled':
        if (!isChild) this.handleRetryScheduled(session, event);
        return;
      case 'executionSucceeded':
      case 'executionInterrupted':
      case 'executionFailed':
        session.changedDuringResync?.add(event.sessionId);
        if (!isChild) {
          this.handleTurnEnd(session, event);
          return;
        }
        // A sub-agent's failure reaches the parent as its result.
        session.subagents.end(event.sessionId);
        session.renderer.endChildTurn(event.sessionId);
        this.emitSubagentStatus(session);
        return;
      case 'inboxDelivered': {
        if (isChild) return;
        // The turn of a failed compaction goes on with it: what fails from here on is this message's.
        if (!session.compaction.checkIsOwn(event.inboxId)) session.compaction.noteTurnProgress();
        const delivered = session.inputs.get(event.inboxId);
        if (delivered) delivered.isDelivered = true;
        session.midTurnWatch.noteDelivered(event.inboxId);
        return;
      }
      case 'stepStarted':
        if (isChild) return;
        session.compaction.noteTurnProgress();
        session.retry.isWaiting = false;
        session.inputs.markStepStarted();
        session.renderer.noteMessage(event.assistantMessageId);
        session.midTurnWatch.noteStepStarted(event.assistantMessageId);
        session.stepModel = event.model ? getOpenCodeV2ModelLabel(event.model) : null;
        if (session.stepModel !== null) this.handleModelObserved(session, session.stepModel);
        return;
      case 'stepEnded':
        session.renderer.handle(event, isChild);
        if (isChild) return;
        session.retry.noticeMessage = null;
        session.contextUsedTokens = getOpenCodeV2ContextUsedTokens(event.tokens, event.finish) ?? session.contextUsedTokens;
        this.seenWatermarkWriter?.(session.key, { sessionId: session.sessionId, opencodeMessageId: event.assistantMessageId });
        return;
      case 'compactionStarted':
        if (isChild) return;
        session.compaction.noteStarted(event.inputId);
        session.renderer.startCompactionSummary(session.compaction.checkIsOwn(event.inputId));
        return;
      case 'compactionEnded':
        if (isChild) return;
        // The newest step's figure is the context the compaction replaced.
        session.contextUsedTokens = null;
        // Of one whose start was missed: the bot's when one is waited for.
        session.renderer.showWholeSummary(event.text, session.compaction.checkIsPending());
        if (!session.compaction.noteEnded()) this.ownCompactionCounts.set(keyToString(session.key), this.getOwnCompactionCount(session.key) + 1);
        return;
      case 'compactionFailed':
        if (!isChild) session.compaction.noteFailed(event.inputId, event.error);
        session.renderer.handle(event, isChild);
        return;
      case 'permissionAsked':
        this.allowPermission(session, event.sessionId, event.requestId);
        return;
      case 'formReplied':
      case 'formCancelled':
        // What the bot closed itself it no longer holds here.
        if (session.question?.requestId !== event.formId) return;
        this.loseQuestion(session, event.formId);
        this.showOtherQuestion(session);
        return;
      default:
        if (!isChild && event.kind === 'toolStarted') session.midTurnWatch.noteToolStarted(event.callId, event.name);
        if (!isChild && event.kind === 'toolSucceeded') session.midTurnWatch.noteToolSucceeded(event.callId, event.assistantMessageId);
        session.renderer.handle(event, isChild);
    }
  }

  private handleModelObserved(session: OpenCodeV2Session, label: string): void {
    session.observedModel = label;
    if (session.model === null) this.keepServerModel(session, label);
    // A step of the running turn may still be on the model before a `/model` pick: the line waits for the picked one.
    else if (getOpenCodeV2ModelLabel(session.model) !== label) return;
    if (session.toldModel === label) return;
    session.toldModel = label;
    this.emitNotice(session.key, `Model: ${label}`);
    if (this.promptStore.loadToldMissingModel(session.key) === label) this.promptStore.saveToldMissingModel(session.key, null);
  }

  /**
   * The model the server chose is the session's own from its first step on, with the topic's effort: the plugin has stored it, on a
   * server without the plugin the bot does. Until that is done the choice is open: where the list lacks the model now, or a call
   * fails, the next prompt looks once more, so an effort picked since goes out with it.
   */
  private keepServerModel(session: OpenCodeV2Session, label: string): void {
    const named = parseOpenCodeModelLabel(label);
    if (!named || session.isModelOpen) return;
    const ran: OpenCodeV2ModelRef = { providerID: named.providerId, id: named.modelId };
    session.model = ran;
    session.isModelOpen = true;
    const checkIsOpen = () => session.isActive && session.isModelOpen && session.model !== null && getOpenCodeV2ModelLabel(session.model) === label;
    this.queueCall(session, async (client) => {
      if (!checkIsOpen()) return;
      const { model: stored } = await client.getSession(session.sessionId);
      session.serverModel = stored ?? null;
      // With the effort it runs at: should the list stay out of reach, the next prompt changes nothing.
      if (stored && getOpenCodeV2ModelLabel(stored) === label && session.model === ran) session.model = stored;
      const models = await this.listEnabledChatModels(session.workDir);
      const listed = findOpenCodeV2Model(label, models);
      if (!listed || !checkIsOpen()) return;
      const buildModel = () => buildOpenCodeV2ModelRef(listed, loadSavedEffort(session.key));
      if (!stored) {
        const kept = buildModel();
        await client.setModel(session.sessionId, kept);
        session.serverModel = kept;
        if (!checkIsOpen()) return;
      }
      // Built anew: an effort picked or dropped while the server stored the model goes out with the next prompt.
      session.model = buildModel();
      session.isModelOpen = false;
    }).catch((error: unknown) => console.warn(`[OpenCode 2] the model of ${keyToString(session.key)} was not stored:`, error instanceof Error ? error.message : error));
  }

  /**
   * A sub-agent's session takes no environment at its creation and inherits none: it gets it some 65 ms later (measured), ahead of
   * the first command of any model that thinks longer than that.
   */
  private handleSubagentCreated(childId: string, parentId: string, title: string | null): void {
    this.noteLineage(childId, parentId);
    const owner = this.findOwner(childId);
    if (!owner) return;
    owner.session.subagents.noteTitle(childId, title);
    this.sessionCalls.run(childId, async () => {
      const { client } = await this.connect();
      await this.setShellEnvironment(client, owner.session, childId);
    }).catch((error: unknown) => console.warn(`[OpenCode 2] the sub-agent ${childId} did not get its environment:`, error instanceof Error ? error.message : error));
  }

  private handleTurnEnd(session: OpenCodeV2Session, event: Extract<OpenCodeV2BotEvent, { kind: 'executionSucceeded' | 'executionInterrupted' | 'executionFailed' }>): void {
    console.log(`[OpenCode 2] turn ended: ${session.sessionId} (${event.kind})`);
    session.isExecutionRunning = false;
    session.jobs.noteTurnEnded();
    session.turnEndCount += 1;
    const isLimitReported = session.retry.isEscalated;
    session.retry = createProviderRetry();
    this.endTurnOutput(session);
    const isAnswerMissing = session.midTurnWatch.endTurn(event.kind !== 'executionSucceeded');
    const delivered = session.inputs.takeDelivered();
    this.endInterrupt(session);
    if (isAnswerMissing) this.emit('midTurnAnswerMissing', session.key);
    // A compaction of the bot's that failed is told by its own reply.
    const isCompactionFailure = session.compaction.takeOwnTurnFailure();
    if (event.kind === 'executionFailed' && !isLimitReported && !isCompactionFailure) {
      session.heardFailure = getFailureMessage(event.error);
      this.reportTurnFailure(session, event.error, session.stepModel, event.errorFields);
    }
    if (event.kind === 'executionSucceeded' && delivered.some((input) => !input.isNote && !input.hasStep)) this.reportNoResponse(session);
    this.startWaitingPrompts(session);
    session.compaction.noteTurnEnded();
    if (this.waitingAccountTimer !== null) void this.applyWaitingClaudeAccount();
    // The note is written by a model request after the compaction: at the compaction's end there is none yet.
    retryOpenCodeV2PluginCall(() => this.queueCall(session, (client) => this.takeSkillsNote(client, session)), this.pluginRetry)
      .catch((error: unknown) => this.warnPluginCall(session, 'the skills note', error));
  }

  /**
   * A turn took a prompt in and ended with no step of the model: the session is wedged, and the bot recovers it, sending the newest
   * prompt again. One still on its way is that very prompt, and its turn reads both.
   */
  private reportNoResponse(session: OpenCodeV2Session): void {
    if (session.inputs.checkIsPromptOnItsWay()) return;
    console.warn(`[OpenCode 2] a prompt of ${keyToString(session.key)} produced no turn`);
    appendDiagLog(`prompt NO-RESPONSE key=${keyToString(session.key)} session=${session.sessionId}`);
    this.emit('noResponse', session.key);
  }

  /**
   * The server retries a provider hiccup by itself, and the topic is told. A used-up limit or a lost sign-in it would retry for
   * as long: the turn is stopped and the bot's own handling takes over (the limit wait, the next account or model).
   */
  private handleRetryScheduled(session: OpenCodeV2Session, event: Extract<OpenCodeV2BotEvent, { kind: 'retryScheduled' }>): void {
    const { retry } = session;
    if (retry.isEscalated) return;
    retry.isWaiting = true;
    const now = Date.now();
    const { error, at } = event;
    const errorClass = error ? this.classifyFailure(session, error, session.stepModel, now) : null;
    console.warn(`[OpenCode 2] ${keyToString(session.key)}: provider retry attempt=${event.attempt ?? '?'} (${error?.type ?? 'an error of an unknown shape'})`);
    if (error && errorClass && (errorClass.kind === 'usageLimit' || errorClass.kind === 'auth')) {
      retry.isEscalated = true;
      session.heardFailure = getFailureMessage(error);
      this.stopTurn(session, 'a limit no retry fixes');
      // A short backoff is not the window's reset.
      const retryAt = at !== null && at > now + usageLimitDefaultMs ? at : undefined;
      const reported = this.getReportedClass(session, { error, errorClass, failedModel: session.stepModel, now, retryAt });
      if (reported !== null) this.reportApiError(session, reported, session.stepModel);
      else this.emitNotice(session.key, getFailureNotice(error));
      return;
    }
    const message = error?.message ?? '';
    if (retry.noticeMessage === message) return;
    retry.noticeMessage = message;
    const reason = summarizeProviderRetryReason(getOpenCodeErrorMessage(message));
    this.emitNotice(session.key, this.translate(session.key, () => t('apiRetry.openCodeRetryNotice', {
      minutes: Math.max(1, Math.ceil(((at ?? now) - now) / msPerMinute)),
      // The server counts the failed call as the first attempt.
      attempt: Math.max(1, (event.attempt ?? 2) - 1),
      detail: reason ? `: ${reason}` : '',
    })));
  }

  /**
   * A failed turn: one error line, and its class for the bot's own handling (retry, limit wait, sign-in notice). `failedModel`:
   * see {@link reportApiError}.
   */
  private reportTurnFailure(session: OpenCodeV2Session, error: OpenCodeV2StructuredError | null, failedModel: string | null, errorFields: string[] = []): void {
    // Values of an error of an unknown shape are not logged: they may hold a credential.
    const logged = error ? getOpenCodeErrorLogText(error.message) : `an error of an unknown shape, its fields: ${errorFields.join(', ') || 'none'}`;
    console.error(`[OpenCode 2] ${keyToString(session.key)}: the turn failed:`, logged);
    const now = Date.now();
    const errorClass = error ? this.classifyFailure(session, error, failedModel, now) : null;
    const reported = error && errorClass ? this.getReportedClass(session, { error, errorClass, failedModel, now }) : null;
    // Of a refused Claude account the sign-in notice says it all: the error names a command for a terminal, and a folder.
    const isToldByBot = reported?.kind === 'conversationTail' || reported?.refusedClaudeAccount !== undefined;
    if (!isToldByBot) this.emitNotice(session.key, getFailureNotice(error));
    if (reported) this.reportApiError(session, reported, failedModel);
  }

  /** The Claude account the server ran on, when the failure is Claude Code's own: one with an HTTP status is of another package a project put in its place. */
  private getClaudeCodeAccount(session: OpenCodeV2Session, error: OpenCodeV2StructuredError, failedModel: string | null): string | null {
    return checkIsOfClaudeAgent(failedModel) && error.status === undefined ? session.turnClaudeAccount ?? this.server.getClaudeAccount() : null;
  }

  /**
   * {@link classifyOpenCodeV2Error}; but a pause of Claude's servers comes from Claude Code as a used-up quota too. So one that is over in a
   * few minutes is a short retry, and one that names no reset is judged by its words. A limit marks the Claude account for every topic; one
   * of words the bot does not know may be of anything, and stays with the OpenCode account.
   */
  private classifyFailure(session: OpenCodeV2Session, error: OpenCodeV2StructuredError, failedModel: string | null, now: number): AgentApiErrorClass | null {
    const errorClass = classifyOpenCodeV2Error(error, now);
    const limitedClaudeAccount = errorClass?.kind === 'usageLimit' ? this.getClaudeCodeAccount(session, error, failedModel) : null;
    if (errorClass === null || limitedClaudeAccount === null) return errorClass;
    if (checkIsShortPause(error, errorClass.resetAt, now)) return { kind: 'transient' };
    if (errorClass.resetAt !== undefined) return { ...errorClass, limitedClaudeAccount };
    const spoken = classifyAgentApiError(error.message, now);
    if (spoken?.kind === 'usageLimit') return { ...spoken, limitedClaudeAccount };
    return spoken?.kind === 'transient' ? spoken : errorClass;
  }

  /**
   * The class with what the bot needs to act on it: when a limit ends (`retryAt`: when the server would try again), and the
   * Claude account a Claude Agent turn was refused for: the one its process was started on, and nobody while that is not known or is not the
   * account's own any more: the work goes on, on the one chosen now. `null`: the refusal is not Claude Code's
   * ({@link checkIsRefusedByClaudeCode}), so no sign-in of the bot mends it: the turn simply failed.
   */
  private getReportedClass(
    session: OpenCodeV2Session,
    failure: { error: OpenCodeV2StructuredError; errorClass: AgentApiErrorClass; failedModel: string | null; now: number; retryAt?: number },
  ): AgentApiErrorClass | null {
    const { error, errorClass, failedModel, now, retryAt } = failure;
    if (errorClass.kind === 'usageLimit') return { ...errorClass, resetAt: getStatedReset(error, errorClass.resetAt, now) ?? retryAt };
    const account = this.getClaudeAccount();
    if (errorClass.kind !== 'auth' || account === null || !checkIsOfClaudeAgent(failedModel)) return errorClass;
    if (!checkIsRefusedByClaudeCode(error)) return null;
    if (this.getClaudeCodeAccount(session, error, failedModel) !== account) return { kind: 'transient' };
    return { kind: 'auth', signedOutProvider: claudeAgentProviderId, refusedClaudeAccount: account, authReason: getAuthErrorReason(error.message), authDetail: error.message };
  }

  /**
   * Hand a failed call to the bot. After a used-up limit or a lost sign-in it decides where the topic goes on: until its next
   * prompt nothing that waits is started, or it would run on the very model that has just refused. `failedModel` is the model of
   * the failed call, as the events or the history name it; `null`, not known, is taken for the topic's.
   */
  private reportApiError(session: OpenCodeV2Session, errorClass: AgentApiErrorClass, failedModel: string | null): void {
    if (errorClass.kind !== 'usageLimit' && errorClass.kind !== 'auth') {
      this.emit('apiError', session.key, errorClass);
      return;
    }
    const topicModel = session.model === null ? null : getOpenCodeV2ModelLabel(session.model);
    if (failedModel === null || topicModel === null || failedModel === topicModel) {
      session.inputs.parkWaiting();
      this.emit('apiError', session.key, errorClass);
      return;
    }
    // The bot would take it for a limit of the model the topic is on by now. The work goes on there: with what waits, or a retry.
    console.log(`[OpenCode 2] ${keyToString(session.key)}: ${failedModel} refused, the topic is on ${topicModel} already`);
    if (!session.inputs.checkIsPromptOnItsWay()) this.emit('apiError', session.key, { kind: 'transient' });
  }

  /** A prompt that reached the server while a turn was being stopped or failed stays in the inbox, started by nothing. */
  private startWaitingPrompts(session: OpenCodeV2Session): void {
    const checkIsWaiting = (input: OpenCodeV2SessionInput) => input.isPosted && !input.isDelivered && !input.isParked;
    if (!session.inputs.list().some(checkIsWaiting)) return;
    this.queueCall(session, async (client) => {
      const inboxIds = new Set((await client.listInbox(session.sessionId)).map((item) => item.id));
      const running = await client.getActiveSessions();
      if (session.sessionId in running) return;
      for (const input of session.inputs.list().filter(checkIsWaiting)) {
        if (inboxIds.has(input.messageId)) await this.postSavedInput(client, session, input);
      }
    }).catch((error: unknown) => this.retryResync(session, error));
  }

  /** Every permission is allowed, as the bot's agents run with none asked: the person at the topic is the one who decides. */
  private allowPermission(session: OpenCodeV2Session, askingSessionId: string, requestId: string): void {
    this.queueCall(session, (client) => client.allowPermission(askingSessionId, requestId))
      .catch((error: unknown) => console.error('[OpenCode 2] a permission could not be answered:', error instanceof Error ? error.message : error));
  }

  /** A line the adapter writes into the topic itself, marked so that it is never taken for the agent's words. */
  private emitNotice(key: SessionKey, text: string, hints: OutboundHints = {}): void {
    this.emit('output', key, text, { ...hints, isBackendNotice: true });
  }

  private translate<TResult>(key: SessionKey, build: () => TResult): TResult {
    return runWithLocale(this.threadLocaleReader?.(key) ?? defaultLocale, build);
  }

  /** The stream was down and has no replay: ask the server what runs, what still waits and what it asks. */
  private resyncSessions(): void {
    for (const session of this.sessions.values()) {
      session.renderer.noteStreamGap();
      session.compaction.noteStreamGap();
      this.queueResync(session);
    }
  }

  private queueResync(session: OpenCodeV2Session): void {
    this.queueCall(session, (client) => this.resyncWhenDue(client, session)).catch((error: unknown) => this.retryResync(session, error));
  }

  /** The wait after so many failures in a row. */
  private getRetryDelayMs(failureCount: number): number {
    return Math.min(this.resyncRetryDelayMs * 2 ** (failureCount - 1), maxResyncRetryDelayMs);
  }

  /** What could not be checked or posted is taken up again by itself, and before the next prompt. */
  private retryResync(session: OpenCodeV2Session, error: unknown): void {
    if (!session.isActive) return;
    console.warn(`[OpenCode 2] ${keyToString(session.key)}: a call failed, the saved prompts are checked again:`, error instanceof Error ? error.message : error);
    session.isResyncDue = true;
    // One the server has already is late too when no turn runs to take it in.
    if (!session.isExecutionRunning) {
      for (const input of session.inputs.listUndelivered().filter((entry) => !entry.isParked)) session.delays.watch(input);
    }
    session.delays.noteFailure(error instanceof Error ? error : new Error('the prompt does not get through'));
    if (session.resyncTimer) return;
    session.resyncFailureCount += 1;
    session.resyncTimer = setTimeout(() => {
      session.resyncTimer = null;
      if (session.isActive) this.queueResync(session);
    }, this.getRetryDelayMs(session.resyncFailureCount));
    session.resyncTimer.unref();
  }

  /**
   * A prompt goes out only once the saved inputs were checked: a later turn's end would pass for the end of a lost one. A check
   * that fails holds the prompt only when something posted still waits for it.
   */
  private async resyncAheadOfPrompt(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    try {
      await this.resyncWhenDue(client, session);
    } catch (error) {
      if (session.inputs.list().some((input) => input.isPosted)) throw error;
      this.retryResync(session, error);
    }
  }

  /** A conversation that goes on: what died with a restarted server is announced by «started», where the bot reads it. */
  private async resyncWhenDue(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<void> {
    if (!session.isResyncDue || !session.isActive) return;
    // Subscribed first, then read: nothing may fall between the two.
    await this.eventStream?.waitConnected();
    await this.resyncSession(client, session);
    if (session.isActive && session.subagents.takeUnannouncedLoss()) this.emit('started', session.key);
  }

  /**
   * Ask the server what runs, what waits and what it asks, and settle the saved inputs. Due again when any of it fails.
   * `putOff` takes the posting of those found unstarted, which is part of it otherwise.
   */
  private async resyncSession(client: OpenCodeV2Client, session: OpenCodeV2Session, putOff?: (post: () => Promise<void>) => void): Promise<void> {
    // A drop meanwhile makes it due again.
    session.isResyncDue = false;
    try {
      const view = await this.readSessionState(client, session);
      this.takeUndecidedServerForms();
      const post = view ? await this.settleSession(client, session, view) : null;
      if (post && putOff) putOff(post);
      else await post?.();
    } catch (error) {
      session.isResyncDue = true;
      throw error;
    }
    session.heardFailure = null;
    session.delays.noteRecovered();
    for (const input of session.inputs.list().filter((entry) => entry.isPosted)) session.delays.settle(input);
    session.resyncFailureCount = 0;
    if (session.resyncTimer) clearTimeout(session.resyncTimer);
    session.resyncTimer = null;
    session.compaction.check();
  }

  /** What the server shows of the session, the rest of its state taken over; `null` when the topic has let go of it. */
  private async readSessionState(client: OpenCodeV2Client, session: OpenCodeV2Session): Promise<OpenCodeV2SessionView | null> {
    const { turnEndCount, questionRevision } = session;
    const requestSequence = this.formRequests.getSequence();
    // The answers are older than the events that come while they are read: what those changed is left as it is.
    const changed = new Set<string>();
    session.changedDuringResync = changed;
    try {
      if (await this.checkIsSessionGone(client, session.sessionId)) {
        this.dropLostSession(session);
        return null;
      }
      const children = await client.listSessions({ parentID: session.sessionId });
      for (const child of children) {
        this.noteLineage(child.id, session.sessionId);
        session.subagents.noteTitle(child.id, child.title);
      }
      const inbox = await client.listInbox(session.sessionId);
      const running = await client.getActiveSessions();
      const messages = await client.listMessages(session.sessionId, { limit: historyPageSize }, historyPageSize);
      const forms = await client.listForms(session.workDir);
      const jobs = await client.listJobs(session.sessionId).catch((error: unknown) => {
        console.warn('[OpenCode 2] the background commands could not be read:', error instanceof Error ? error.message : error);
        return null;
      });
      if (!session.isActive) return null;
      if (jobs) session.subagents.addLost(session.jobs.resync(jobs, changed));
      this.showMissedMessages(session, messages);
      await this.resyncSubagents(client, session, children.map((child) => child.id), running, changed);
      const isRunning = session.sessionId in running;
      if (!changed.has(session.sessionId)) {
        // A turn that stopped with no end written is one the server died in; a sub-agent's report starts such a turn with no prompt of the bot's.
        if (session.isExecutionRunning && !isRunning && messages[0]?.type === 'assistant') session.isReplyLost = true;
        this.takeRunningState(session, isRunning);
      }
      // What came from the history for a turn that is over goes out as its last words.
      if (!session.isExecutionRunning) session.renderer.endTurn();
      // A question comes behind the words the history brought.
      this.takeForms(session, forms, questionRevision, requestSequence);
      return { inboxIds: new Set(inbox.map((item) => item.id)), isRunning, turnEndCount };
    } finally {
      session.changedDuringResync = null;
    }
  }

  /** Give a server that may be another one what it needs, answer what it asks, and settle the saved inputs: see {@link reconcileInputs}. */
  private async settleSession(client: OpenCodeV2Client, session: OpenCodeV2Session, view: OpenCodeV2SessionView): Promise<(() => Promise<void>) | null> {
    // A restarted server has forgotten the environments.
    const runningIds = [session.sessionId, ...session.subagents.getRunningIds()];
    for (const sessionId of runningIds) await this.setShellEnvironment(client, session, sessionId);
    for (const sessionId of runningIds) {
      const permissions = await client.listPermissions(sessionId);
      for (const permission of permissions) await client.allowPermission(sessionId, permission.id);
    }
    return this.reconcileInputs(client, session, view);
  }

  /** The one line for a turn the server died in, whether a prompt or a sub-agent's report had started it. */
  private tellLostReply(session: OpenCodeV2Session): void {
    if (!session.isReplyLost || !session.isActive) return;
    session.isReplyLost = false;
    console.warn(`[OpenCode 2] ${keyToString(session.key)}: the server died in a turn, its reply is lost`);
    this.emitNotice(session.key, this.translate(session.key, () => t('openCodeServer.restartedSessionRestoredNotice')), { isComplete: true });
  }

  /**
   * Which sub-agents run, after a gap in the events. One that stopped with its turn's end written has sent its report; one
   * with none died with its server. Those an event meanwhile spoke of (`changed`) are left as they are.
   */
  private async resyncSubagents(
    client: OpenCodeV2Client,
    session: OpenCodeV2Session,
    childIds: readonly string[],
    running: Record<string, unknown>,
    changed: ReadonlySet<string>,
  ): Promise<void> {
    const { subagents } = session;
    for (const childId of childIds) {
      if (!changed.has(childId) && childId in running) subagents.start(childId);
    }
    for (const childId of subagents.getRunningIds()) {
      if (changed.has(childId) || childId in running) continue;
      const newest = await client.listMessages(childId, { limit: 1 }, 1).catch((error: unknown) => {
        if (checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) return [];
        throw error;
      });
      if (changed.has(childId)) continue;
      if (newest[0]?.type === 'idle') {
        subagents.end(childId);
      } else {
        console.warn(`[OpenCode 2] ${keyToString(session.key)}: the sub-agent ${childId} died with its server`);
        subagents.lose(childId);
      }
      session.renderer.endChildTurn(childId);
    }
    this.emitSubagentStatus(session);
  }

  /**
   * What the topic missed of the history (newest first): the texts, and the sends the mid-turn watch counts. On coming back to
   * a conversation what is older is not posted, only noted as seen — but what a restarted bot knows the topic was not shown.
   */
  private showMissedMessages(session: OpenCodeV2Session, messages: readonly OpenCodeV2Message[]): void {
    const { renderer, midTurnWatch } = session;
    const { cameBackAt } = session;
    if (cameBackAt !== null && this.tellMissedTexts(session, messages)) {
      session.cameBackAt = null;
    } else if (cameBackAt !== null) {
      // Read at once, all of it is older; the clocks of the bot and the server are compared only when that read had failed.
      const isReadLate = session.resyncFailureCount > 0;
      for (const message of [...messages].reverse()) {
        if (!isReadLate || message.time.created < cameBackAt) renderer.noteStoredTexts(message.id, getOpenCodeV2WholeTexts(message));
      }
      session.cameBackAt = null;
    }
    for (const message of getOpenCodeV2MissedMessages(messages, (messageId) => renderer.checkIsSeen(messageId))) {
      if (message.type === 'user') midTurnWatch.noteDelivered(message.id);
      if (message.type !== 'assistant') continue;
      // A step seen by its events was counted then.
      if (!renderer.checkIsSeen(message.id)) midTurnWatch.noteStepStarted(message.id);
      for (const tool of getOpenCodeV2SucceededTools(message)) {
        midTurnWatch.noteToolStarted(tool.callId, tool.name);
        midTurnWatch.noteToolSucceeded(tool.callId, message.id);
      }
      renderer.showStoredTexts(message.id, getOpenCodeV2WholeTexts(message));
    }
  }

  /**
   * After a restart of the bot: every text behind the one the topic was shown last goes out, that one's rest first; the messages before it
   * are noted as seen. `false` when it is not known where the topic stood, or that is not in `messages` (newest first) any more.
   */
  private tellMissedTexts(session: OpenCodeV2Session, messages: readonly OpenCodeV2Message[]): boolean {
    const { renderer, shownPosition } = session;
    session.shownPosition = null;
    const shownIndex = messages.findIndex((message) => message.id === shownPosition?.messageId);
    if (!shownPosition || shownIndex < 0) return false;
    const shownOrdinal = Number(shownPosition.partId ?? 0);
    const missed: Array<{ messageId: string; stored: OpenCodeV2StoredText }> = [];
    for (const [index, message] of [...messages.entries()].reverse()) {
      renderer.noteMessage(message.id);
      const texts = getOpenCodeV2WholeTexts(message);
      const checkIsMissed = ({ ordinal }: OpenCodeV2StoredText) => index < shownIndex || (index === shownIndex && ordinal >= shownOrdinal);
      renderer.noteStoredTexts(message.id, texts.filter((stored) => !checkIsMissed(stored)));
      missed.push(...texts.filter(checkIsMissed).map((stored) => ({ messageId: message.id, stored })));
    }
    session.isMissedTextTold = missed.length <= missedTextsMax;
    for (const { messageId, stored } of missed) {
      // Of a long absence the recap tells; the text the topic has the beginning of is told to its end all the same.
      if (session.isMissedTextTold || (messageId === shownPosition.messageId && stored.ordinal === shownOrdinal)) {
        renderer.showStoredTexts(messageId, [stored]);
        continue;
      }
      renderer.noteStoredTexts(messageId, [stored]);
      this.shownAnswers?.passOver(session.key, { sessionId: session.sessionId, messageId, partId: stored.ordinal.toString(), length: stored.text.length });
    }
    return true;
  }

  /** The server's answers about the saved inputs, the inbox and whether the session runs read before. */
  private async readPromptView(
    client: OpenCodeV2Client,
    session: OpenCodeV2Session,
    inputs: readonly OpenCodeV2SessionInput[],
    inboxIds: ReadonlySet<string>,
    isSessionActive: boolean,
  ): Promise<OpenCodePromptView> {
    const historyIds = new Set<string>();
    for (const input of inputs) {
      if (inboxIds.has(input.messageId)) continue;
      if (await client.getMessage(session.sessionId, input.messageId)) historyIds.add(input.messageId);
    }
    const messages = await client.listMessages(session.sessionId, { limit: historyPageSize }, historyPageSize);
    return { inboxIds, isSessionActive, historyIds, messages };
  }

  /**
   * Each saved input, by what the server shows of it (`promptTracking.ts`): all decided from one read, then acted on, those to
   * post last: one that does not get through holds up no other decision. Posting those is the caller's: `null`, there are none.
   */
  private async reconcileInputs(client: OpenCodeV2Client, session: OpenCodeV2Session, sessionView: OpenCodeV2SessionView): Promise<(() => Promise<void>) | null> {
    const { inboxIds, isRunning, turnEndCount } = sessionView;
    // One still on its way is posted by the call that sent it.
    const inputs = session.inputs.list().filter((input) => input.isPosted || (input.isHeldBack && input.isParked));
    if (inputs.length === 0) {
      this.tellLostReply(session);
      return null;
    }
    const view = await this.readPromptView(client, session, inputs, inboxIds, isRunning);
    let decided = inputs.map((input) => ({ input, action: getOpenCodePromptAction(input, view) }));
    if (decided.some(({ action }) => action.kind === 'lost')) {
      // The turn may have started between two reads of the first look.
      await sleep(this.lostConfirmDelayMs);
      const inboxNow = new Set((await client.listInbox(session.sessionId)).map((item) => item.id));
      const runningNow = await client.getActiveSessions();
      const second = await this.readPromptView(client, session, inputs, inboxNow, session.sessionId in runningNow);
      decided = decided.map((entry) => (entry.action.kind === 'lost' ? { input: entry.input, action: getOpenCodePromptAction(entry.input, second) } : entry));
    }
    // An event that came meanwhile may have ended it.
    const checkIsStillSaved = (input: OpenCodeV2SessionInput) => session.isActive && session.inputs.get(input.messageId) === input;
    // What an older turn left without an answer, the next one had before it: only the newest prompt read can still miss its own.
    const newestRead = decided.filter(({ input, action }) => !input.isNote && (action.kind === 'over' || action.kind === 'lost' || view.historyIds.has(input.messageId))).at(-1);
    const newestEndId = newestRead?.action.kind === 'over' ? newestRead.action.endId : null;
    const endedTurns = new Map<string, { action: Extract<OpenCodePromptAction, { kind: 'over' }>; isUnanswered: boolean }>();
    const toPost: OpenCodeV2SessionInput[] = [];
    for (const { input, action } of decided) {
      if (!checkIsStillSaved(input)) continue;
      switch (action.kind) {
        case 'keep':
          if (!view.historyIds.has(input.messageId)) break;
          // The turn seen running has ended since, heard and handled, without a word that this one was in it.
          if (!input.isDelivered && session.turnEndCount !== turnEndCount) {
            session.inputs.delete(input.messageId);
            break;
          }
          input.isDelivered = true;
          // Its step may have begun in the gap.
          input.hasStep ||= checkHasOpenCodeStepAfter(view.messages, input.messageId);
          break;
        case 'post':
          toPost.push(input);
          break;
        case 'hold':
          session.inputs.holdBack(input);
          break;
        case 'over': {
          session.inputs.delete(input.messageId);
          const known = endedTurns.get(action.endId);
          endedTurns.set(action.endId, {
            // The first prompt's reading covers every step of the turn.
            action: known?.action ?? action,
            isUnanswered: known?.isUnanswered === true || (!action.hasStep && !input.isNote),
          });
          break;
        }
        case 'lost':
          session.inputs.delete(input.messageId);
          if (!input.isNote) session.isReplyLost = true;
          break;
      }
    }
    // One report per turn, whatever it read, and once none of that is left here to pass for a prompt on its way.
    for (const { action, isUnanswered } of endedTurns.values()) {
      if (!session.isActive) break;
      if (action.outcome === 'failed' && getFailureMessage(action.error) !== session.heardFailure) this.reportTurnFailure(session, action.error, action.model);
      if (action.outcome === 'succeeded' && isUnanswered && action.endId === newestEndId) this.reportNoResponse(session);
    }
    this.tellLostReply(session);
    if (toPost.length === 0) return null;
    return async () => {
      for (const input of toPost.filter(checkIsStillSaved)) {
        // A limit found above has parked it: it stays where it is.
        if (input.isParked && !input.isNote) {
          if (!inboxIds.has(input.messageId)) session.inputs.holdBack(input);
          continue;
        }
        console.log(`[OpenCode 2] posting ${input.messageId} of ${keyToString(session.key)} again`);
        await this.postSavedInput(client, session, input);
      }
    };
  }

  /** Whether the session's own turn runs, as the server says after a gap in the events. */
  private takeRunningState(session: OpenCodeV2Session, isRunning: boolean): void {
    const wasRunning = session.isExecutionRunning;
    session.isExecutionRunning = isRunning;
    if (!wasRunning || isRunning) return;
    this.endInterrupt(session);
    session.retry = createProviderRetry();
    // How the missed turn ended is not known here, so it owes no reminder.
    session.midTurnWatch.endTurn(true);
    this.endTurnOutput(session);
  }

  /**
   * The conversation's own turn is over: its last words go out, and the bot takes down what still looks like work, for a turn may close
   * with a text the bot hides, or with none.
   */
  private endTurnOutput(session: OpenCodeV2Session): void {
    session.renderer.endTurn();
    this.emit('thinking', session.key, { phase: 'turnEnd', text: '' } satisfies ThinkingEvent);
  }

  private async checkIsSessionGone(client: OpenCodeV2Client, sessionId: string): Promise<boolean> {
    try {
      await client.getSession(sessionId);
      return false;
    } catch (error) {
      if (checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError')) return true;
      throw error;
    }
  }

  /** The server the bot started died and is being started again, also behind a download of its binary; one that stays down ends every conversation. */
  private handleServerCrash(): void {
    this.bringServerUp().catch(() => {
      this.formRequests.closeAll();
      for (const [conversation, session] of this.sessions) {
        this.emitNotice(session.key, this.translate(session.key, () => t('agent.serverUnavailableNotice', { label: this.label })));
        session.compaction.release();
        session.isActive = false;
        session.renderer.dispose();
        this.sessions.delete(conversation);
        // What was saved stays: the conversation is resumed with it once a server is up.
        this.emit('stopped', session.key);
      }
      this.closeEventStreamWhenUnused();
    });
  }

  /**
   * The server no longer has the session: say so and drop it. The bot keeps the saved id (`closed` clears nothing), so the next
   * prompt tries it once more, says that it could not be resumed and starts a new conversation.
   */
  private dropLostSession(session: OpenCodeV2Session): void {
    if (!session.isActive) return;
    const conversation = keyToString(session.key);
    console.error(`[OpenCode 2] the server no longer has session ${session.sessionId} of ${conversation}`);
    this.emitNotice(session.key, this.translate(session.key, () => t('openCodeServer.restartedSessionLostNotice')));
    session.compaction.stop();
    this.ownCompactionCounts.delete(conversation);
    this.formRequests.cancelOfTopic(session.key);
    session.isActive = false;
    session.renderer.dispose();
    this.sessions.delete(conversation);
    this.promptStore.remove(session.key);
    this.reportLostMessages(session.key, session.inputs.listUndelivered());
    this.emit('closed', session.key);
    this.closeEventStreamWhenUnused();
  }

  // — History and models —

  async getSessions(key: SessionKey, workDir: string): Promise<AgentSession[]> {
    const { sessions } = await this.getSessionsOfAccounts(key, workDir);
    return sessions;
  }

  /** The folder's conversations in every account, the one used last first; a sub-agent's is part of its parent's. */
  async getSessionsOfAccounts(_key: SessionKey, workDir: string): Promise<AgentSessionList> {
    const { conversations, unreadStoreNames } = this.conversations ? await this.conversations.list(workDir) : { conversations: await this.listServerConversations(workDir), unreadStoreNames: [] };
    return {
      sessions: conversations.map(({ id, title, createdAt, usedAt }) => ({ id, title: title || id, createdAt: new Date(createdAt), updatedAt: new Date(usedAt) })),
      unreadAccounts: unreadStoreNames.map((name) => (name === defaultOpenCodeV2StoreName ? this.label : getOpenCodeAccountLabel(name))),
    };
  }

  /** An operator's own server is the only place there is. */
  private async listServerConversations(workDir: string): Promise<OpenCodeV2ConversationEntry[]> {
    const { client } = await this.connect();
    try {
      return await listOpenCodeV2ServerConversations(client, workDir);
    } catch (error) {
      console.error('[OpenCode 2] the sessions could not be listed:', error instanceof Error ? error.message : error);
      return [];
    }
  }

  /** The newest messages of a session, asleep on whichever account, newest first; `null` when they cannot be read. */
  private async readNewestMessages(sessionId: string, type?: string): Promise<OpenCodeV2Message[] | null> {
    try {
      return await this.fetchNewestMessages(sessionId, type);
    } catch (error) {
      console.warn(`[OpenCode 2] the messages of ${sessionId} could not be read:`, error instanceof Error ? error.message : error);
      return null;
    }
  }

  private async fetchNewestMessages(sessionId: string, type?: string): Promise<OpenCodeV2Message[]> {
    const home = await this.findHome(sessionId);
    const client = await home.connectClient();
    return client.listMessages(sessionId, { limit: historyPageSize, type }, historyPageSize);
  }

  /** Read for a hand-over to another agent: what the person sent and the model has not read yet belongs to it, as the last thing said. */
  async getRecentTurns(key: SessionKey, _workDir: string, sessionId: string, limit: number): Promise<RecentTurn[]> {
    const waiting = this.listUnreadRecords(key).filter((record) => record.sessionId === sessionId && !record.isNote);
    const messages = await this.readNewestMessages(sessionId) ?? [];
    // One taken in while the history was read is in it already.
    const unread = waiting.filter((record) => !messages.some((message) => message.id === record.messageId));
    const turns = getOpenCodeV2Turns(messages, limit);
    // The limit is for what was said: every message still to be read goes along.
    return [...turns, ...unread.map((record): RecentTurn => ({ role: 'user', text: record.text }))].slice(-Math.max(limit, unread.length));
  }

  async getSessionCompactionSummary(_key: SessionKey, _workDir: string, sessionId: string): Promise<string | null> {
    return getOpenCodeV2CompactionSummary(await this.fetchNewestMessages(sessionId, 'compaction'));
  }

  async getReattachRecap(key: SessionKey, _workDir: string, sessionId: string, watermark: SeenWatermark | null): Promise<ReattachRecap> {
    const recap = buildOpenCodeV2Recap(await this.readNewestMessages(sessionId) ?? [], sessionId, watermark, resumeContextTurnLimit);
    const session = this.sessions.get(keyToString(key));
    const isTold = session?.sessionId === sessionId && session.isMissedTextTold;
    return isTold ? { ...recap, missedCount: 0, turns: [], isWatermarkKnown: true } : recap;
  }

  async getLatestCompactionSummary(key: SessionKey): Promise<string | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return null;
    return getOpenCodeV2CompactionSummary(await this.readNewestMessages(session.sessionId, 'compaction') ?? []);
  }

  // — Models —

  private async readChatModels(client: OpenCodeV2Client, directory: string | undefined): Promise<OpenCodeV2ModelInfo[]> {
    const models = await client.listModels(directory);
    // A model from a config file has no type.
    return models.filter((model) => model.enabled && (model.type ?? 'chat') === 'chat');
  }

  /**
   * The models a folder offers. While the server loads it anew the list lacks those of the config, and nothing the server answers says
   * so: a list without `wanted` (as `/model` takes it), or without a model it should hold, is read once more a moment later.
   */
  private async listEnabledChatModels(directory?: string, wanted?: string): Promise<OpenCodeV2ModelInfo[]> {
    const { client } = await this.connect();
    const folder = directory ?? '';
    let models = await this.readChatModels(client, directory);
    const labels = new Set(models.map(getOpenCodeV2ModelLabel));
    const isWantedMissing = wanted !== undefined && findOpenCodeV2Model(wanted, models) === null;
    if (isWantedMissing || this.listExpectedModels(folder).some((label) => !labels.has(label))) {
      await sleep(this.modelListRetryMs);
      models = await this.readChatModels(client, directory);
    }
    this.listedModels.set(folder, new Set(models.map(getOpenCodeV2ModelLabel)));
    for (const model of models) this.knownVariants.set(getOpenCodeV2ModelLabel(model), model.variants.map((variant) => variant.id));
    return models;
  }

  /** What the folder listed last; of one not read yet, what all the others have in common: the models of the person's own config. */
  private listExpectedModels(folder: string): string[] {
    const own = this.listedModels.get(folder);
    if (own) return [...own];
    const [first, ...others] = this.listedModels.values();
    return first ? [...first].filter((label) => others.every((labels) => labels.has(label))) : [];
  }

  async getAvailableModels(workDir?: string): Promise<string[]> {
    const models = await this.listEnabledChatModels(workDir);
    return models.map(getOpenCodeV2ModelLabel);
  }

  async getCatalogModelVariants(model: string): Promise<string[]> {
    const models = await this.listEnabledChatModels(undefined, model);
    const found = models.find((entry) => getOpenCodeV2ModelLabel(entry) === model);
    return found?.variants.map((variant) => variant.id) ?? [];
  }

  // — The topic's model and effort —

  /** The folder of the live session, else the one the topic's next session starts in. */
  private getTopicFolder(key: SessionKey): string | undefined {
    return this.sessions.get(keyToString(key))?.workDir ?? this.topicFolderReader?.(key);
  }

  /**
   * The model a named account runs where nobody picked one, by the bot's choice alone: the server's own default is the one the store's
   * last conversation ran, of whichever topic and provider. The one of `provider` that the person's config names, else the general one
   * (`pickDefaultOpenCodeModel`). `isSettled: false`: the config names one that is not listed, as while the folder is being loaded.
   */
  private async findAccountModel(provider: string, directory: string | undefined, models: readonly OpenCodeV2ModelInfo[]): Promise<{ model: OpenCodeV2ModelInfo | null; isSettled: boolean }> {
    const own = models.filter((model) => model.providerID === provider);
    const { client } = await this.connect();
    const configIds = await client.listConfigModelIds(provider, directory);
    if (configIds.length > 0) {
      // Of several documents the server knows which one counts; one that names another provider's model leaves the choice to the bot.
      const serverDefault = await client.getDefaultModel(directory);
      const named = own.find((model) => model.id === serverDefault?.id && serverDefault.providerID === provider && configIds.includes(model.id));
      if (named) return { model: named, isSettled: true };
    }
    const chosen = pickDefaultOpenCodeModel(provider, own.map((model) => model.id));
    return { model: own.find((model) => model.id === chosen) ?? null, isSettled: configIds.length === 0 && chosen !== null };
  }

  /** May a turn of the topic run on the model? A named account's runs on one of its own provider, or of the one the person picked. */
  private checkIsModelOfAccount(key: SessionKey, model: OpenCodeV2ModelRef | null): boolean {
    const provider = this.profile?.provider;
    if (provider === undefined) return true;
    return model !== null && (model.providerID === provider || model.providerID === loadSavedModel(key)?.providerID);
  }

  /** What a new conversation goes on with in place of the one the topic had on OpenCode 1 ({@link loadFormerModel}). */
  private getFormerModel(key: SessionKey): OpenCodeV2ModelRef | null {
    const former = loadFormerModel(key);
    return former && { providerID: former.providerID, id: former.modelID };
  }

  /** What a new session of the folder would run for the topic, for the screens: its `/model` pick, else what its former conversation ran, else the account's or the server's default. */
  private async findNextModel(key: SessionKey, directory: string | undefined): Promise<OpenCodeV2ModelInfo | null> {
    const models = await this.listEnabledChatModels(directory);
    const saved = loadSavedModel(key);
    const picked = saved ? findOpenCodeV2Model(`${saved.providerID}/${saved.modelID}`, models) : null;
    if (picked) return picked;
    const former = this.getFormerModel(key);
    const kept = former && this.checkIsModelOfAccount(key, former) ? findOpenCodeV2Model(getOpenCodeV2ModelLabel(former), models) : null;
    if (kept) return kept;
    if (this.profile) {
      const { model } = await this.findAccountModel(this.profile.provider, directory, models);
      return model;
    }
    const { client } = await this.connect();
    return client.getDefaultModel(directory);
  }

  /**
   * What a conversation runs: the topic's `/model` pick if the folder has it, else the model it ran (`stored`), else what the server
   * chooses for the turn; on a named account the bot chooses instead ({@link findAccountModel}). While the server loads a folder anew it lists its built-in models alone and names one of them as the
   * default, and nothing in its answers says so: so a default the bot reads is not set, and a model missing from the list is given
   * up only with `isFolderLoaded`. A list that cannot be read leaves all of it open.
   */
  private async chooseModel(key: SessionKey, directory: string, stored: OpenCodeV2ModelRef | null, isFolderLoaded = false): Promise<OpenCodeV2ModelChoice> {
    const { open, wanted } = this.getOpenModelChoice(key, stored);
    try {
      const models = await this.listEnabledChatModels(directory);
      const listed = wanted.map((label) => findOpenCodeV2Model(label, models));
      const chosen = listed.find((model) => model !== null);
      const isFirstWanted = chosen === listed[0];
      if (chosen && (isFolderLoaded || isFirstWanted)) {
        const label = getOpenCodeV2ModelLabel(chosen);
        return {
          model: buildOpenCodeV2ModelRef(chosen, loadSavedEffort(key)),
          isModelOpen: false,
          // One that is back: the topic was told last that it is gone, so the answer names it.
          expectedModel: this.promptStore.loadToldMissingModel(key) === label ? null : label,
          unlistedModel: isFirstWanted ? null : wanted[0],
        };
      }
      if (wanted.length > 0 && !isFolderLoaded) return open;
      let next: OpenCodeV2ModelInfo | null;
      if (this.profile) {
        const own = await this.findAccountModel(this.profile.provider, directory, models);
        if (!own.isSettled && !isFolderLoaded) return open;
        next = own.model;
      } else {
        const { client } = await this.connect();
        next = await client.getDefaultModel(directory);
      }
      return {
        // The server has no way to unset a session's model: one that is gone can only be replaced.
        model: next && (stored || this.profile) ? buildOpenCodeV2ModelRef(next, loadSavedEffort(key)) : open.model,
        isModelOpen: false,
        expectedModel: next ? getOpenCodeV2ModelLabel(next) : null,
        unlistedModel: wanted[0] ?? null,
      };
    } catch (error) {
      console.warn(`[OpenCode 2] the model of ${keyToString(key)} could not be chosen:`, error instanceof Error ? error.message : error);
      return open;
    }
  }

  /** A choice not made yet, and the models the topic wants: the `/model` pick, then what the conversation ran. */
  private getOpenModelChoice(key: SessionKey, stored: OpenCodeV2ModelRef | null): { open: OpenCodeV2ModelChoice; wanted: string[] } {
    const saved = loadSavedModel(key);
    const kept = this.checkIsModelOfAccount(key, stored) ? stored : null;
    const former = kept ? getOpenCodeV2ModelLabel(kept) : null;
    const wanted = [saved ? `${saved.providerID}/${saved.modelID}` : null, former].filter((label) => label !== null);
    // Until the choice is made the conversation runs what it ran: no news where the topic wants just that.
    return { open: { model: kept, isModelOpen: wanted.length > 0 || this.profile !== undefined, expectedModel: wanted[0] === former ? former : null, unlistedModel: null }, wanted };
  }

  /** {@link chooseModel}, unless the provider is signed out: it lists no model then, so the choice waits for the next prompt. */
  private async chooseSignedInModel(key: SessionKey, directory: string, stored: OpenCodeV2ModelRef | null): Promise<OpenCodeV2ModelChoice> {
    const signedOut = await this.findSignedOutProvider(key, stored?.providerID ?? null, directory);
    if (signedOut !== null) return { ...this.getOpenModelChoice(key, stored).open, isModelOpen: true };
    return this.chooseModel(key, directory, stored);
  }

  /**
   * The second look at a model that was missing. The topic is told of one that is gone, and by the line of the next answer
   * (`handleModelObserved`) what runs instead. A pick stays saved, so where the conversation keeps its own model that is said once.
   */
  private async closeModelChoice(session: OpenCodeV2Session, isFolderLoaded: boolean): Promise<void> {
    const { key, model: former } = session;
    const { model, isModelOpen, expectedModel, unlistedModel } = await this.chooseModel(key, session.workDir, former, isFolderLoaded);
    // Picked anew, also one of a provider nobody is signed in to, which leaves the choice open; or stopped meanwhile.
    if (isModelOpen || !session.isModelOpen || session.model !== former || !session.isActive) return;
    session.model = model;
    session.isModelOpen = false;
    const isModelKept = former !== null && model !== null && getOpenCodeV2ModelLabel(former) === getOpenCodeV2ModelLabel(model);
    if (unlistedModel === null || (isModelKept && this.promptStore.loadToldMissingModel(key) === unlistedModel)) {
      session.toldModel ??= expectedModel;
      return;
    }
    this.promptStore.saveToldMissingModel(key, unlistedModel);
    session.toldModel = null;
    this.emitNotice(key, getModelNotFoundNotice(unlistedModel));
  }

  /** The model the live session runs, as far as the bot was told; `null`: none is known. */
  private getRunningModelLabel(key: SessionKey): string | null {
    const session = this.sessions.get(keyToString(key));
    return session?.model ? getOpenCodeV2ModelLabel(session.model) : session?.observedModel ?? null;
  }

  /** `provider/model` of the live session, else of the next one; `null` when the server cannot tell. */
  async getProspectiveModelLabel(key: SessionKey): Promise<string | null> {
    const known = this.getRunningModelLabel(key);
    if (known) return known;
    try {
      const model = await this.findNextModel(key, this.getTopicFolder(key));
      return model ? getOpenCodeV2ModelLabel(model) : null;
    } catch (error) {
      console.warn(`[OpenCode 2] the next model of ${keyToString(key)} could not be read:`, error instanceof Error ? error.message : error);
      return null;
    }
  }

  getCurrentModel(key: SessionKey): string | null {
    const session = this.sessions.get(keyToString(key));
    if (session?.model) return getOpenCodeV2ModelLabel(session.model);
    const known = session?.observedModel ?? session?.toldModel;
    if (known) return known;
    const saved = loadSavedModel(key);
    return saved ? `${saved.providerID}/${saved.modelID}` : null;
  }

  /**
   * A model of a provider nobody is signed in to is not listed, so it is taken as named: the topic's next message asks for the
   * sign-in, and the choice is looked at again after it. `null`: the name is no such model's.
   */
  private async findModelBehindSignIn(key: SessionKey, label: string): Promise<{ providerId: string; modelId: string } | null> {
    const named = parseOpenCodeModelLabel(label.trim());
    if (!named) return null;
    const isSignedOut = await this.checkIsSignedOut(named.providerId, this.getTopicFolder(key));
    if (!isSignedOut || named.providerId === this.profile?.provider) return isSignedOut ? named : null;
    const { providers } = await this.getProviderCatalog();
    return providers.some((provider) => provider.id === named.providerId) ? named : null;
  }

  /** A pick takes effect, in the turn of {@link starts}; a prompt still being made ready knows of it from then on. */
  private applyPick<TResult>(key: SessionKey, apply: (session: OpenCodeV2Session | undefined) => TResult): Promise<TResult> {
    return this.starts.run(keyToString(key), async () => {
      const session = this.sessions.get(keyToString(key));
      if (session) session.pickCount += 1;
      return apply(session);
    });
  }

  /**
   * {@link applyPick} of an effort, with the model it is for. That one is looked up again where the topic runs another one by then: a
   * resume has brought the conversation's own, its first answer began on another one than the default, or a new conversation, whose
   * model is not known yet, took the place of the one it was looked up for.
   */
  private async applyEffortPick<TResult>(key: SessionKey, apply: (found: OpenCodeV2TopicModel, session: OpenCodeV2Session | undefined) => TResult): Promise<TResult> {
    const runningBefore = this.getRunningModelLabel(key);
    const found = await this.findTopicModel(key);
    const applied = await this.applyPick(key, (session) => {
      const running = this.getRunningModelLabel(key);
      const isSameModel = running === null ? runningBefore === null : running === found.label;
      return isSameModel ? { result: apply(found, session) } : null;
    });
    return applied ? applied.result : this.applyEffortPick(key, apply);
  }

  setModel(key: SessionKey, modelId: string): Promise<string | null> {
    return this.picks.run(keyToString(key), async () => {
      const models = await this.listEnabledChatModels(this.getTopicFolder(key), modelId);
      const found = findOpenCodeV2Model(modelId, models);
      if (found) {
        await this.applyPick(key, (session) => this.applyModel(key, session, found));
        return null;
      }
      const unlisted = await this.findModelBehindSignIn(key, modelId);
      if (!unlisted) return getModelNotFoundNotice(modelId);
      const { providerId, modelId: id } = unlisted;
      await this.applyPick(key, (session) => {
        saveModelPref(key, `${providerId}/${id}`);
        this.promptStore.saveToldMissingModel(key, null);
        if (!session) return;
        session.model = { providerID: providerId, id };
        session.isModelOpen = true;
        session.toldModel = null;
      });
      console.log(`[OpenCode 2] the model of ${keyToString(key)} is ${providerId}/${id}, unchecked: ${providerId} is not signed in`);
      return null;
    });
  }

  private applyModel(key: SessionKey, session: OpenCodeV2Session | undefined, model: OpenCodeV2ModelInfo): void {
    const label = getOpenCodeV2ModelLabel(model);
    saveModelPref(key, label);
    this.promptStore.saveToldMissingModel(key, null);
    const pick = loadSavedEffort(key);
    const isPickLost = pick !== null && !model.variants.some((variant) => variant.id === pick);
    if (isPickLost) {
      clearEffortPref(key);
      this.emitNotice(key, t('effort.cleared_on_model_switch', { level: pick, model: label }));
    }
    if (session) {
      session.model = buildOpenCodeV2ModelRef(model, isPickLost ? null : pick);
      session.isModelOpen = false;
      session.toldModel = null;
    }
    console.log(`[OpenCode 2] the model of ${keyToString(key)} is ${label}`);
  }

  getEffort(key: SessionKey): string | null {
    const model = this.sessions.get(keyToString(key))?.model;
    return model ? model.variant ?? null : loadSavedEffort(key);
  }

  getOwnEffort(key: SessionKey): string | null {
    return loadSavedEffort(key);
  }

  getEffortState(key: SessionKey): EffortState | null {
    const session = this.sessions.get(keyToString(key));
    const label = this.getCurrentModel(key);
    const variants = label === null ? null : this.knownVariants.get(label) ?? null;
    if (variants !== null && variants.length === 0) return null;
    const defaultLevel = getInstanceDefaultEffort();
    return {
      running: session?.model?.variant ?? null,
      nextStart: loadSavedEffort(key) ?? clampEffortToAvailable(defaultLevel, variants ?? []) ?? defaultLevel,
    };
  }

  private async findTopicModel(key: SessionKey): Promise<OpenCodeV2TopicModel> {
    const label = await this.getProspectiveModelLabel(key);
    if (label === null) return { label, model: null };
    const models = await this.listEnabledChatModels(this.getTopicFolder(key), label);
    return { label, model: models.find((model) => getOpenCodeV2ModelLabel(model) === label) ?? null };
  }

  async getAvailableEffortLevels(key: SessionKey): Promise<string[]> {
    const { model } = await this.findTopicModel(key);
    return model?.variants.map((variant) => variant.id) ?? [];
  }

  setEffort(key: SessionKey, level: string): Promise<EffortSetOutcome> {
    return this.picks.run(keyToString(key), () => this.applyEffortPick(key, ({ label, model }, session): EffortSetOutcome => {
      if (model === null || model.variants.length === 0) return { status: 'refused', reason: t('effort.not_supported', { model: label ?? '?' }) };
      const available = model.variants.map((variant) => variant.id);
      if (!available.includes(level)) return { status: 'refused', reason: t('effort.invalid_level', { level, valid: available.join(', ') }) };
      saveEffortPref(key, level);
      // With no model set, the plugin is told the effort.
      if (session?.model) session.model = buildOpenCodeV2ModelRef(model, level);
      return { status: 'applied' };
    }));
  }

  clearEffort(key: SessionKey): Promise<void> {
    return this.picks.run(keyToString(key), async () => {
      const isModelSet = await this.applyPick(key, (session) => {
        clearEffortPref(key);
        return session !== undefined && session.model !== null;
      });
      if (!isModelSet) return;
      const apply = (model: OpenCodeV2ModelInfo | null, session: OpenCodeV2Session | undefined): void => {
        if (!session?.model) return;
        if (model) {
          session.model = buildOpenCodeV2ModelRef(model, null);
          return;
        }
        // Missing from the list is no proof that the model is gone: the next prompt looks once more, and sets the default effort.
        const { providerID, id } = session.model;
        session.model = { providerID, id };
        session.isModelOpen = true;
      };
      try {
        await this.applyEffortPick(key, ({ model }, session) => apply(model, session));
      } catch (error) {
        console.warn(`[OpenCode 2] the default effort of ${keyToString(key)} could not be looked up:`, error instanceof Error ? error.message : error);
        await this.applyPick(key, (session) => apply(null, session));
      }
    });
  }

  // — The context's size —

  async getRuntimeInfo(key: SessionKey): Promise<AgentRuntimeInfo> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return { version: null, model: null, contextWindowTokens: null, contextUsedTokens: null };
    const { sessionId, observedModel, contextUsedTokens } = session;
    // `/status` never throws: what cannot be read is unknown.
    const read = async <TResult>(call: (client: OpenCodeV2Client) => Promise<TResult>): Promise<TResult | null> => {
      try {
        const { client } = await this.connect();
        return await call(client);
      } catch (error) {
        console.warn(`[OpenCode 2] the figures of ${keyToString(key)} could not be read:`, error instanceof Error ? error.message : error);
        return null;
      }
    };
    const [info, usage] = await Promise.all([
      read((client) => client.getInfo()),
      observedModel === null ? null : read((client) => client.getContextUsage(sessionId)),
    ]);
    return { version: info?.version ?? null, model: observedModel, contextWindowTokens: usage?.window.limit || null, contextUsedTokens };
  }

  async getContextUsedTokens(key: SessionKey): Promise<number | null> {
    return this.sessions.get(keyToString(key))?.contextUsedTokens ?? null;
  }

  async getFirstCallContextTokens(key: SessionKey): Promise<number | null> {
    const session = this.sessions.get(keyToString(key));
    if (!session) return null;
    try {
      const { client } = await this.connect();
      return getFirstOpenCodeV2CallTokens(await client.listMessages(session.sessionId, { limit: historyPageSize }, maxHistoryMessages));
    } catch (error) {
      console.warn(`[OpenCode 2] reading the first call's context of ${keyToString(key)} failed:`, error instanceof Error ? error.message : error);
      return null;
    }
  }

  async replaceMislaunchedServer(): Promise<void> {
    await this.applyWaitingClaudeAccount();
    await this.server.replaceMislaunched();
  }

  setServerRestartRetryBudgetMs(budgetMs: number): void {
    this.server.setRestartRetryBudgetMs(budgetMs);
  }
}
