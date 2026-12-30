import { Markup, type Context } from 'telegraf';
// Decides whether the D3 summary guidance rides the compaction instruction: OpenCode bakes it into its fork
// compaction prompt (covering auto/overflow compaction too), the Claude backends need it every time.
import { checkIsJsonStreamBackend, claudeJsonStreamAdapterName, claudePerTurnAdapterName, openCodeAdapterName } from '../../../adapters/adapterNames';
import { syncCompactSelfReviewOfLiveSessions } from '../../../adapters/createAdapter';
import type { AgentAdapter, CompactionResult, PendingQuestionState, OpenCodeQuestion, ReAskedQuestionRecord, TurnEndedEvent } from '../../../types';
import type { SessionKey } from '../../../sessionKey';
import { keyToString } from '../../../sessionKey';
import { checkIsTelegramKey } from '../sessionKeyCodec';
import { t } from '../../../i18n';
import { sleep } from '../../../utils';
import { type CompactCommandRoute, getCompactCommandRoute } from '../../../utils/compactCommandRoute';
import {
  buildCompactionInstruction,
  compactionClosingStartMarker,
  compactionClosingEndMarker,
  formatCompactionSummaryForTopic,
  extractCompactionInstructionGaps,
  checkShouldPostCompactionSummary,
  checkShouldPostInstructionGaps,
  buildIdleCompactionNoticeParts,
  formatTokenCount,
  type IdleCompactionArmKind,
  getIdleCompactionArmDecision,
  getWorkingSignalsAtIdle,
  checkIsIdleMarkSpent,
  getIdleFireDecision,
  getUncompactedSleepReason,
  getPendingWorkRecheckDelayMs,
  checkIsContextGrownEnough,
  compactGrowthPresetTokens,
  contextSampleDebounceMs,
  getContextGrowthTokens,
  maxCompactGrowthTokens,
  parseCompactGrowthTokens,
  checkIsBusyForRealTurn,
  contextCapPresetTokens,
  maxContextCapTokens,
  getLastModelCallAt,
  getStaggeredOverdueDelayMs,
  getUserIdleCompactionDecision,
  userIdleCompactionMinutePresets,
  defaultUserIdleCompactionMinutes,
  type UserIdleCompactionDecision,
  openCodeCompactHoldMs as defaultOpenCodeCompactHoldMs,
} from '../../../utils/compactOnIdle';
import { compactionSummaryGuidance, getCompactionResumeGuidance } from '../../../opencodePlugin/compactionGuidance';
import { loadInstanceSettingsForUpdate, saveInstanceSettingsChange, type CompactionSettings, type CompactionSettingsFile } from '../../../instanceSettings';
import { describeWorkingSignals, type IdleHeldNoticeReason, type WorkingSignal } from '../../../utils/workingSignals';
import { createStreamedSummaryTracker } from '../../../utils/streamedCompactionSummary';
import { getSelfReviewPostPlan } from '../../../utils/selfReviewPost';
import { pruneStaleClaudeCompactSelfReviewFlags, syncCompactSelfReviewFlags, type CompactSelfReviewFlagDirs } from '../../../utils/compactSelfReviewFlags';
import type { OutboundHints } from '../../../platform/outbound';
import { buildQuestionOptionsKeyboard, buildKeyboardExtra } from '../questionKeyboards';
import { splitMessage, MAX_MESSAGE_LEN } from '../messageSplit';
import type { BotCore } from './botCore';
import { getTelegramTalkerContext } from '../inbound';
import type { MessageContext } from '../../../utils/messageContext';
import { getQuestionReplyRoute, type QuestionEnd } from '../../../openCodeQuestionFlow';
import type { LatePromptOutcome } from '../../../utils/promptDelivery';
import type { ArrivingInputTicket } from '../../../utils/arrivingInputs';
import { waitForAdoptedReplay } from '../../../utils/adoptReplayGate';
import { getCallbackMessageId, getCallbackMessageText } from './callbackMessage';
import { getSkillsGivenTwiceTokens, type SkillGivenTwice } from '../../../utils/skillsGivenTwice';
import { answerCallbackWithFittedText } from './callbackToast';
import type { SignInNoticeOutcome } from '../pinnedNoticeSlot';

/** The literal slash command forwarded to backends whose own CLI parses it. */
const compactCommandText = '/compact';

/** `adapter.name` of the raw-shell backend (see the `terminal` adapter). */
const terminalAdapterName = 'terminal';


/**
 * @description Compose the per-invocation compaction instruction for a thread's
 * backend (D3 summary guidance + the resume guidance — the self-review section while `/compact_self_review` is on, the loaded
 * skills and the next-steps checklist — + the optional F2 closing section). The general guidance
 * is skipped for OpenCode (baked in its fork prompt) and appended for the Claude
 * backends; the resume guidance is skipped when the backend's own compaction
 * prompt already gets it (an OpenCode server running the bot's compaction
 * plugin); the closing-section directive rides only when requested.
 */
async function getCompactionInstruction(
  adapter: AgentAdapter,
  key: SessionKey,
  opts: { withClosingSection: boolean; isWithInstructionGaps: boolean },
): Promise<string | undefined> {
  return buildCompactionInstruction({
    bakesSummaryGuidance: adapter.name === openCodeAdapterName,
    summaryGuidance: compactionSummaryGuidance,
    bakesResumeGuidance: (await adapter.checkHasCompactionResumeHook?.(key)) ?? false,
    resumeGuidance: getCompactionResumeGuidance(opts.isWithInstructionGaps),
    closingSectionInstruction: opts.withClosingSection
      ? t('compact.closingSectionInstruction', {
          startMarker: compactionClosingStartMarker,
          endMarker: compactionClosingEndMarker,
        })
      : undefined,
  });
}

// ─── compaction orchestration (F1 tool + F2 idle) ───────────────────────────
//
// The manual `/compact` command reaches a real backend compaction directly (the
// handler below). The agent-triggered tool (F1) and the idle watchdog (F2) both
// funnel through the shared `runThreadCompaction` seam so the three triggers use
// ONE compaction path (plan 2026-09-14-self-compact-and-compact-on-idle).

/** F1 poll cadence while waiting for the current turn to finish before draining. */
const deferredCompactionPollMs = 3_000;

interface ThreadCompactionResult {
  ok: boolean;
  error?: string;
  /** The backend put the compaction off and told the topic why: its one reply comes when it is taken up ({@link CompactionResult}). */
  isPostponed?: boolean;
  /** Nothing was compacted, for this provider has no login ({@link CompactionResult}): who waits gets the sign-in notice. */
  signedOutProvider?: string;
  /** The conversation ended before the compaction did: there is nothing to report, the topic may hold another conversation by now. */
  isConversationOver?: boolean;
  /**
   * The full compaction summary to post into the topic, marker-stripped and ready
   * to send, or `null` when it must not be posted (the setting is off, the backend
   * streams its own, the route never produced one, or it could not be read).
   */
  summary?: string | null;
  /**
   * The self-review section of the summary, to post ALONE (the full summary is not posted, so it would otherwise stay
   * hidden), or `null` when there is none to post (nothing to report, or the full summary carries it).
   */
  instructionGaps?: string | null;
  /**
   * Context token counts the backend reported for the compaction, `null` when it
   * reports none (see {@link CompactionResult}). Both present ⇒ the completion
   * message names the numbers; otherwise it is the same sentence without them.
   */
  preTokens?: number | null;
  postTokens?: number | null;
}

const conversationOverResult: ThreadCompactionResult = { ok: false, error: 'the conversation ended meanwhile', isConversationOver: true };

/**
 * Per-thread bookkeeping for the idle watchdog (F2) — the live TIMER only. The
 * three instants the watchdog reasons about (last activity / last turn end / last
 * compaction) live in the state store, which is their single source of truth: they
 * must survive a restart (the bot hot-reloads on every code change), and keeping
 * an in-memory duplicate would only let the two copies drift.
 */
interface ThreadCompactionState {
  idleTimer: NodeJS.Timeout | null;
  /** The pending read of the context size, for a backend that signals no turn end (see {@link contextSampleDebounceMs}). */
  contextSampleTimer: NodeJS.Timeout | null;
  /**
   * `AgentAdapter.getOwnCompactionCount` at the last context reading recorded of a live session; `null` before the first since the bot
   * started (and for a sleeping conversation, which has no count): a difference since means the epoch was replaced, and the first
   * reading is compared with 0. A compaction around a restart is not necessarily in that count — which is why `null` also makes the
   * first reading read the epoch's first call again (`isBaselineRecheck`).
   */
  ownCompactionsSeen: number | null;
  /**
   * The armed countdown is the OVERDUE arm's: the idle mark it fires for had already passed when it was armed (the bot came back
   * from downtime past the idle window, a re-spawn or a per-turn wake found the topic idle for longer than that), so the fire
   * only decides the stop (`getIdleFireDecision`'s `isIdleMarkMissed`). Set by every arm of the countdown, so activity (which
   * re-arms it) clears it.
   */
  isIdleMarkMissed: boolean;
}

/**
 * @description The question the idle compaction asks again (D1), from the moment the compaction starts to the moment the
 * re-ask is used or closed. It goes through three phases, and the one record serves them all:
 *  - COMPACTING — the question was cleared and its old message lost its buttons; nothing is posted yet (`messageId: null`);
 *  - SENDING — the re-ask is being sent: its message exists, the bot has no id for it yet (`messageId: null`);
 *  - POSTED — the re-ask's message is known (`messageId`), its `reask_<i>` buttons live.
 * `predecessorMessageId` is the message the question waited in before: the re-ask is always newer than it, and until the
 * re-ask is posted the predecessor is where the question's result is written. `ending` is set when the record leaves the map
 * as closed or answered — a re-ask that lands later ends the same way.
 */
export interface ReAskedQuestion {
  question: OpenCodeQuestion;
  messageId: number | null;
  predecessorMessageId: number | null;
  /** Whether the predecessor's result («asked again below», or the ending) is written or on its way — nothing else writes it. */
  isPredecessorClosed: boolean;
  /** Whether the edit that gave the predecessor its result has LANDED: what the saved state says, so a restart finishes a lost edit. */
  isPredecessorEditLanded: boolean;
  ending: QuestionEnd | null;
  /** Where the re-ask's own send is: not begun, in flight (the message exists, its id is not known), or over (landed, or failed). */
  sendPhase: 'notStarted' | 'inFlight' | 'finished';
  /** Whether the idle fire has decided about the re-ask (posted it, or found the record taken and left it): its result has run. */
  hasIdleResultRun: boolean;
  /**
   * A typed number answered the question and its label is still on its way to the agent. The record is out of the map, but no
   * result is written on its messages until the delivery is known (it may reach no session, and then the question is open
   * again): a re-ask that lands meanwhile is left as it is, and the idle compaction leaves the predecessor alone.
   */
  isAnswerPending: boolean;
}

/** What a conversation weighs: the context after its newest model call and the one its epoch's first call saw, each `null` when it cannot be told. */
export interface ThreadContextReading {
  lastContextTokens: number | null;
  firstCallContextTokens: number | null;
}

interface CompactOnIdlePickerState {
  isIdleEnabled: boolean;
  showsTimer: boolean;
  showsCap: boolean;
  isOpenCode: boolean;
  own: { enabled: boolean; timer: boolean; growth: boolean; cap: boolean; summary: boolean; selfReview: boolean };
  compactionSettings: CompactionSettings;
  /** The context growth, in tokens, an idle compaction waits for (`getCompactGrowthTokens`): the preset in force gets the ✓. */
  growthTokens: number;
  /** The `/compact_summary` setting — the same one, so the two pickers can never disagree. */
  isSummaryEnabled: boolean;
  /** The `/compact_self_review` setting — the same one, so the two pickers can never disagree. */
  isSelfReviewEnabled: boolean;
}

/** The callback data of a growth-threshold button: `coi_gr_<tokens>` — a preset of {@link compactGrowthPresetTokens}, so the data is short and never a free value. */
const growthButtonPrefix = 'coi_gr_';
/** A user-idle wait button: `coi_min_<minutes>`, a preset of {@link userIdleCompactionMinutePresets} or `0` for Off. */
const idleMinutesButtonPrefix = 'coi_min_';
/** A context cap button: `coi_cap_<tokens>`, a preset of {@link contextCapPresetTokens} or the scope-specific last choice. */
const contextCapButtonPrefix = 'coi_cap_';
/** The skills-given-twice line's switch (General only): on / off. */
const skillsTwiceOnButtonData = 'coi_st_on';
const skillsTwiceOffButtonData = 'coi_st_off';
/** The `0` of a `coi_min_` / `coi_cap_` button: Off / the full window. */
const noValueButtonNumber = 0;
const tokensPerThousand = 1000;
const msPerMinute = 60_000;

/** The marked label of a picker button: ` ✓` on the value in force. */
function getCheckedLabel(label: string, isChecked: boolean): string {
  return isChecked ? `${label} ✓` : label;
}

/** Use k only for exact thousands: a custom threshold must never look like a different preset. */
function formatCompactionTokens(tokens: number): string {
  return tokens > 0 && tokens % tokensPerThousand === 0 ? `${tokens / tokensPerThousand}k` : formatTokenCount(tokens);
}

function getDisplayedCap(picker: CompactOnIdlePickerState): number | null {
  return picker.compactionSettings.contextCapTokens ?? (picker.isIdleEnabled ? maxContextCapTokens : null);
}

/** General sets defaults. A topic shows only applicable controls, but reset includes hidden choices too. */
function buildCompactOnIdleKeyboard(picker: CompactOnIdlePickerState, isGeneral: boolean) {
  const { idleMinutes, contextCapTokens } = picker.compactionSettings;
  const minutesPerRow = 3;
  const waits = [...userIdleCompactionMinutePresets, noValueButtonNumber].map((minutes) => {
    const label = minutes ? t('compactOnIdle.idleMinutesButton', { minutes }) : t('compactOnIdle.idleOffButton');
    return Markup.button.callback(getCheckedLabel(label, minutes === idleMinutes), `${idleMinutesButtonPrefix}${minutes}`);
  });
  const idleMinutesRows = picker.showsTimer ? [waits.slice(0, minutesPerRow), waits.slice(minutesPerRow)] : [];
  // Keep the longest preset on its own row so its check mark fits on a phone.
  const growthButtons = compactGrowthPresetTokens.map((tokens) =>
    Markup.button.callback(getCheckedLabel(`+${formatCompactionTokens(tokens)}`, tokens === picker.growthTokens), `${growthButtonPrefix}${tokens}`));
  const cap = getDisplayedCap(picker);
  const lastLabel = isGeneral && !picker.isIdleEnabled ? t('compactOnIdle.contextCapAutoButton') : formatCompactionTokens(maxContextCapTokens);
  const isLastChecked = isGeneral ? contextCapTokens === null || (picker.isIdleEnabled && cap === maxContextCapTokens) : cap === maxContextCapTokens;
  const contextCapRows = picker.showsCap ? [[
    ...contextCapPresetTokens.map((tokens) => Markup.button.callback(getCheckedLabel(formatCompactionTokens(tokens), tokens === cap), `${contextCapButtonPrefix}${tokens}`)),
    Markup.button.callback(getCheckedLabel(lastLabel, isLastChecked), `${contextCapButtonPrefix}${isGeneral ? noValueButtonNumber : maxContextCapTokens}`),
  ]] : [];
  const { isSkillsGivenTwiceAlertEnabled } = picker.compactionSettings;
  const skillsTwiceRows = isGeneral
    ? [[
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.skillsTwiceOnButton'), isSkillsGivenTwiceAlertEnabled), skillsTwiceOnButtonData),
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.skillsTwiceOffButton'), !isSkillsGivenTwiceAlertEnabled), skillsTwiceOffButtonData),
    ]]
    : [];
  return Markup.inlineKeyboard([
    [
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.enableButton'), picker.isIdleEnabled), 'coi_on'),
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.disableButton'), !picker.isIdleEnabled), 'coi_off'),
    ],
    ...idleMinutesRows,
    growthButtons.slice(0, -1),
    growthButtons.slice(-1),
    ...contextCapRows,
    [
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.summaryShowButton'), picker.isSummaryEnabled), 'coi_sum_on'),
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.summaryHideButton'), !picker.isSummaryEnabled), 'coi_sum_off'),
    ],
    [
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.selfReviewShowButton'), picker.isSelfReviewEnabled), 'coi_sr_on'),
      Markup.button.callback(getCheckedLabel(t('compactOnIdle.selfReviewHideButton'), !picker.isSelfReviewEnabled), 'coi_sr_off'),
    ],
    ...skillsTwiceRows,
    ...(isGeneral ? [] : [[Markup.button.callback(getCheckedLabel(t('compactOnIdle.sameAsGeneralButton'), !Object.values(picker.own).some(Boolean)), 'coi_same')]]),
  ]);
}

/**
 * What the compaction flow needs from the bot: the shared core, the typing indicator, the prompt path the
 * compaction instruction goes through, and the pending-question state the idle re-ask reads and clears.
 */
export interface CompactionPorts
  extends Pick<
    BotCore,
    'bot' | 'command' | 'getState' | 'replyToThread' | 'replyToThreadDetailed' | 'deleteThreadMessage' | 'editThreadMessage' | 'editThreadMessageDetailed' | 'editThreadKeyboard' | 'authoriseContext' | 'authoriseSpeaker' | 'withThreadLocale' | 'checkIsGeneral' | 'wakeSleepingSession'
  > {
  startTypingLoader: (key: SessionKey) => void;
  /** Bring what the agent wrote so far into the topic, so that what is posted next stands below it. Never rejects, and gives up after a while. */
  landStreamedOutput: (key: SessionKey) => Promise<void>;
  /**
   * What a conversation whose process is STOPPED (a sleeping per-turn session) weighs, read from its transcript by the session id and
   * work folder the bot persisted — a stopped session has no live adapter state to ask. `isBaselineNeeded` asks for the first call of
   * the epoch as well. `null` when it cannot be told (no session id or folder, no transcript).
   */
  readSleepingContext: (key: SessionKey, isBaselineNeeded: boolean) => Promise<ThreadContextReading | null>;
  forwardPromptToAgent: (key: SessionKey, adapter: AgentAdapter, text: string) => Promise<void>;
  pendingQuestions: Map<string, PendingQuestionState>;
  /** Clear the topic's pending question and unpin it; its message is left as it is (the idle re-ask closes it once the re-ask is posted). */
  clearPendingQuestion: (key: SessionKey) => void;
  /**
   * Edit a question's message to the question as asked plus a note in place of its buttons (the text stays, the message
   * is never deleted); resolves whether it was edited. The re-asked copy uses it with `unanswered` when its conversation ends.
   */
  closeQuestionMessage: (key: SessionKey, messageId: number, question: OpenCodeQuestion, ending: QuestionEnd) => Promise<boolean>;
  /**
   * Set the topic's WAITING question aside now, because the idle mark came (`questionSetAside.ts`): the agent is told to go on without
   * it and the question stays open in the topic. Resolves whether it was — `false` for a wait of «Wait for my answer», for no waiting
   * question, or when nothing could be set aside; the idle fire then keeps its own flow (reject, compact, stop, ask again).
   */
  setQuestionAsideAtIdle: (key: SessionKey) => Promise<boolean>;
  /** The idle window in force (`AGENT_IDLE_MINUTES` or the 55-minute default; L-D9). */
  idleWindowMs: number;
  /** Whether a usage-limit wait is armed for the topic — no compaction turn then (L-D6). */
  checkIsLimitWaitArmed: (key: SessionKey) => boolean;
  /**
   * Whether this instance serves the topic now (`utils/topicIsolation.ts`): in one it does not, neither idle mark compacts, wakes the
   * agent or sets its question aside — an idle process only stops. Absent: every topic is served.
   */
  checkIsTopicServed?: (key: SessionKey) => boolean;
  /**
   * Stop the topic's process, the session kept resumable (the idle stop, L3) — the bot's own orchestration:
   * one transition per key, a prompt arriving meanwhile buffered and the session resumed for it.
   */
  suspendThreadSession: (key: SessionKey, options?: { isForced?: boolean }) => Promise<void>;
  /** Post the pinned notice that an OpenCode account needs a sign-in, once per outage: whether this call did, and its sentence. */
  surfaceOpenCodeSignInNeeded: (key: SessionKey, provider: string) => Promise<SignInNoticeOutcome>;
  /** Wake a SLEEPING per-turn session for its idle compaction (L-D7): a resume only; `true` when it is live. */
  resumeSleepingSessionForCompaction: (key: SessionKey) => Promise<boolean>;
  /**
   * Whether the operator put the topic to sleep (`/sleep`) and no prompt has woken it since: its stopped session is never woken for
   * an idle compaction (L-D7) — `/sleep` removes everything that would wake the agent.
   */
  checkIsPutToSleep: (key: SessionKey) => boolean;
  /** The adapter that runs the topic's conversation (the one a topic with no pick of its own answers to). */
  getThreadAdapter: (key: SessionKey) => AgentAdapter;
  /**
   * Hand the label of an option a person chose on a re-asked question to the conversation as a fresh prompt, routed the way
   * a typed message is (a live session gets it, a stopping one buffers it, a sleeping one is woken). Resolves where it went:
   * `noSession` — nowhere, and the topic was told why.
   */
  /**
   * Deliver the chosen label of a re-asked question as a prompt; `isTapped`: a button gave it (it comes back when no session takes the
   * label, so nothing is lost), not a typed number; `messageContext` carries who chose it when that is not the operator; `arrival` is the
   * ticket of the voice note a number was spoken in (`utils/arrivingInputs.ts`).
   */
  deliverLabel: (key: SessionKey, label: string, isTapped: boolean, messageContext?: MessageContext, arrival?: ArrivingInputTicket) => Promise<LatePromptOutcome | null>;
  /** Wake the topic's SLEEPING conversation for a prompt of its own; `true` when it is live (a start that failed has told the topic why). */
  resumeSleepingSessionForPrompt: (key: SessionKey) => Promise<boolean>;
  /** Whether a session of the topic is starting (or stopping), so a prompt is buffered for the one to come. */
  checkIsStarting: (key: SessionKey) => boolean;
  /**
   * End a question message the bot holds no record of, when its buttons are tapped: its own text (`messageText`) stays and
   * «not answered» takes the place of the buttons. Resolves whether the message was changed at all (the text edit or the
   * removal of the buttons landed); when not, its buttons are still there and the next tap tries again.
   */
  closeOrphanQuestionMessage: (key: SessionKey, messageId: number, messageText: string | null) => Promise<boolean>;
  /** A person wrote in the topic: the bot-wide effects of that (the idle countdown, the todo registry) — and the re-asked question's own end. */
  notePersonActivity: (key: SessionKey) => void;
  /** Where the flags of `/compact_self_review` live, for the compactions the agent's own process runs (`utils/compactSelfReviewFlags.ts`). */
  compactSelfReviewFlagDirs: CompactSelfReviewFlagDirs;
  /** `settings.json` `compaction` in force (the user-idle wait, the context cap), re-read when the file changes. */
  readCompactionSettings: () => CompactionSettings;
  /** Where `settings.json` is: General's taps write `compaction` there. */
  getSettingsPath: () => string;
  /** A test's user-idle window in place of the setting's minutes (`CHARNESS_TEST_TIMINGS`; Off stays off); `null` in production. */
  userIdleWindowOverrideMs: number | null;
  /** How long after a turn's end the user-idle mark waits (`userIdleSettleMs`, or a test's shorter one). */
  userIdleSettleMs: number;
  /** A test's shorter {@link defaultOpenCodeCompactHoldMs}. */
  openCodeCompactHoldMs?: number;
}

/**
 * @description Build the compaction flow — `/compact`, the compact-on-idle watchdog and its deferred variant —
 * over its ports. It returns the activity hooks the bot's prompt, output and session-lifecycle paths call, the
 * state the typing loop and the request probe read, and the `register…()` calls.
 */
export function createCompaction(ports: CompactionPorts) {
  const { startTypingLoader, landStreamedOutput, readSleepingContext, forwardPromptToAgent, pendingQuestions, clearPendingQuestion, closeQuestionMessage, setQuestionAsideAtIdle, idleWindowMs, checkIsLimitWaitArmed, checkIsTopicServed = () => true, suspendThreadSession, surfaceOpenCodeSignInNeeded, resumeSleepingSessionForCompaction, checkIsPutToSleep, getThreadAdapter, deliverLabel, resumeSleepingSessionForPrompt, checkIsStarting, closeOrphanQuestionMessage, notePersonActivity, compactSelfReviewFlagDirs, readCompactionSettings, getSettingsPath, userIdleWindowOverrideMs, userIdleSettleMs, openCodeCompactHoldMs = defaultOpenCodeCompactHoldMs, bot, command, getState, replyToThread, editThreadMessage, editThreadMessageDetailed, editThreadKeyboard, authoriseContext, authoriseSpeaker, withThreadLocale, checkIsGeneral, wakeSleepingSession } = ports;

  /**
   * @description Resolve the `/compact` route for a thread's current backend — the
   * pure {@link getCompactCommandRoute} wrapped with the live adapter reading.
   * Every compaction entry point (the command, the seam, the F1 arm + drain, the
   * `/compact_on_idle` gate) asks the same question, so the three-line lookup lives
   * in ONE place rather than being spelled out at each of them.
   */
  function getThreadCompactRoute(key: SessionKey): CompactCommandRoute {
    const adapter = getThreadAdapter(key);
    return getCompactCommandRoute({
      hasCompactContext: Boolean(adapter.compactContext),
      adapterName: adapter.name,
      terminalAdapterName,
    });
  }

  /**
   * Threads with a compaction IN FLIGHT (via {@link runThreadCompaction}). While a
   * key is here, the compaction's OWN output (some backends stream the summary
   * turn) must NOT count as thread activity — otherwise it would re-arm the idle
   * watchdog and mark a "completed turn", re-firing compaction on the next idle
   * with no real user activity (a loop). See {@link handleAgentOutput}.
   */
  const threadsCompacting = new Set<string>();

  /**
   * @description Is a bot-issued compaction in flight for `key`? The live reading
   * behind the typing indicator's `isCompacting` input (S3) — both the keep-alive
   * rule and the leak backstop's veto read it, so a compaction shows the native
   * "working" state for its whole duration instead of leaving the topic blank for
   * minutes. Reuses the EXISTING {@link threadsCompacting} set (already maintained
   * as the idle-watchdog loop guard) — no second piece of state to keep in step.
   */
  function checkIsThreadCompacting(key: SessionKey): boolean {
    return threadsCompacting.has(keyToString(key));
  }

  /** Topics whose running compaction a person has interrupted: when it then fails, that is their stop and no fault. */
  const threadsWithStoppedCompaction = new Set<string>();

  /**
   * @description A person interrupted the topic's agent (`/esc`, `/c`): a compaction that runs now and fails after it is reported as
   * stopped. The bot's own interrupts (a prompt that walks away from a question, `/sleep`) are not noted. Nothing runs → nothing to note.
   * Nor is there with a backend that tells a stopped compaction from a failed one itself ({@link AgentAdapter.tellsStoppedCompaction}).
   */
  function noteCompactionStoppedByPerson(key: SessionKey): void {
    if (checkIsThreadCompacting(key) && !getThreadAdapter(key).tellsStoppedCompaction) threadsWithStoppedCompaction.add(keyToString(key));
  }

  /**
   * How many of a topic's conversations have ended ({@link clearThreadCompaction}, every backend's and every way's one place). A
   * compaction lasts minutes, and `/new`, `/quit`, a switch of the backend or a process that died can end its conversation meanwhile;
   * what the backend then says of it, done or failed, is about a conversation that is gone.
   */
  const endedConversationCounts = new Map<string, number>();

  /** A check of whether the conversation the topic holds NOW has ended since. */
  function createConversationOverCheck(key: SessionKey): () => boolean {
    const kStr = keyToString(key);
    const endedCount = endedConversationCounts.get(kStr);
    return () => endedConversationCounts.get(kStr) !== endedCount;
  }

  /**
   * @description Shared execution seam for the compaction triggers. Resolves the
   * `/compact` route (same pure decision as the manual command), optionally
   * appends the F2 closing-section instruction, runs the REAL compaction, and reads
   * the generated summary when `/compact_summary` has it posted. Returns the
   * outcome; the CALLER owns any topic message so each trigger words it its own way
   * (the operator-present narration vs the idle notice).
   *
   * Also the ONE place the typing indicator is started for a compaction (S3), so all
   * three triggers get it without each remembering to. It is deliberately NOT stopped
   * in the `finally`: dropping the key from {@link threadsCompacting} makes the
   * existing keep-alive rule self-stop on the loader's next tick, whereas an explicit
   * stop here could kill a loader a CONCURRENT prompt had armed.
   *
   * One compaction per topic: a second one is refused before it announces or marks anything, for only the one that took the mark
   * ({@link threadsCompacting}) may drop it, or the rest of the running one would count as the agent's turn.
   *
   * `announceStart` tells the topic that the compaction starts, so it runs only when it does: what the agent wrote is in the topic by then
   * — a conversation that ended meanwhile is not compacted, nor is the one that took its place —, the backend was asked whether it can
   * compact now, and nothing is waited for between the two and the compaction. The line's own send takes seconds in the queue: waited
   * for, a turn could begin in them, and the compaction announced would be refused (TGC-164).
   */
  async function runThreadCompaction(
    key: SessionKey,
    opts: { withClosingSection: boolean; announceStart?: () => Promise<void> },
  ): Promise<ThreadCompactionResult> {
    const kStr = keyToString(key);
    if (threadsCompacting.has(kStr)) return { ok: false, error: t('compact.still_running') };
    threadsCompacting.add(kStr);
    const checkIsConversationOver = createConversationOverCheck(key);
    try {
      if (opts.announceStart) await landStreamedOutput(key);
      if (checkIsConversationOver()) return conversationOverResult;
      const adapter = getThreadAdapter(key);
      if (!adapter.checkIsActive(key)) return { ok: false, error: t('compact.start_agent_first') };
      const route = getThreadCompactRoute(key);
      if (route === 'notSupported') {
        return { ok: false, error: t('compact.unsupported_backend', { label: adapter.label }) };
      }

      // D3: every bot-issued compaction carries the maximally-complete-summary
      // guidance (baked in the OpenCode fork, appended for the Claude backends), plus
      // the F2 closing-section directive when requested.
      const isSelfReviewEnabled = getState().checkIsCompactSelfReviewEnabled(key);
      const instruction = await getCompactionInstruction(adapter, key, { withClosingSection: opts.withClosingSection, isWithInstructionGaps: isSelfReviewEnabled });
      if (checkIsConversationOver()) return conversationOverResult;

      // S3: `threadsCompacting` was set FIRST, so the loader's very first keep-alive
      // check already sees the compaction and cannot self-stop on a topic that is
      // otherwise idle (which is exactly what a compacting OpenCode session looks like).
      if (checkIsTelegramKey(key)) startTypingLoader(key); // a tracker issue has no topic to show typing in (R6)
      if (route === 'forwardToAgent') {
        // tmux Claude: its TUI parses `/compact [instruction]` natively. Best-effort —
        // there is no completion signal to await, so no closing-section read here.
        const text = instruction ? `${compactCommandText} ${instruction}` : compactCommandText;
        await forwardPromptToAgent(key, adapter, text);
        return { ok: true };
      }

      // adapterCompact: OpenCode / json-stream — a real, awaited compaction.
      // `compactContext` is present on this route by construction (it IS what
      // `getCompactCommandRoute` tested for), but the method is optional on the
      // interface, so the absence is answered rather than non-null-asserted.
      if (!adapter.compactContext) return { ok: false, error: t('compact.unsupported_backend', { label: adapter.label }) };
      const refusal = await adapter.getCompactionRefusal?.(key);
      if (checkIsConversationOver()) return conversationOverResult;
      if (refusal) return { ok: false, error: refusal };
      const startAnnounced = opts.announceStart?.();
      const [compaction] = await Promise.all([adapter.compactContext(key, instruction), startAnnounced]);
      return await readCompactionReport(key, compaction, { isSelfReviewEnabled, checkIsConversationOver });
    } finally {
      threadsCompacting.delete(kStr);
      threadsWithStoppedCompaction.delete(kStr);
    }
  }

  /**
   * @description What the topic is told about a finished compaction: its outcome, and what of its summary is posted. One put off is not
   * over with its session: the conversation is taken up again, and the compaction with it.
   */
  async function readCompactionReport(
    key: SessionKey,
    compaction: CompactionResult,
    { isSelfReviewEnabled, checkIsConversationOver }: { isSelfReviewEnabled: boolean; checkIsConversationOver: () => boolean },
  ): Promise<ThreadCompactionResult> {
    if (!compaction.ok && compaction.isPostponed) return { ok: false, error: compaction.error, isPostponed: true };
    if (checkIsConversationOver()) return conversationOverResult;
    if (!compaction.ok && compaction.signedOutProvider !== undefined) return { ok: false, error: compaction.error, signedOutProvider: compaction.signedOutProvider };
    if (!compaction.ok) return { ok: false, error: threadsWithStoppedCompaction.has(keyToString(key)) ? t('compact.stopped') : compaction.error };
    const adapter = getThreadAdapter(key);
    const route = getThreadCompactRoute(key);
    const isSummaryEnabled = getState().checkIsCompactSummaryEnabled(key);
    const streamsOwnSummary = Boolean(adapter.streamsCompactionSummary);
    const isWithSummary = checkShouldPostCompactionSummary({ isEnabled: isSummaryEnabled, streamsOwnSummary, route });
    const isWithInstructionGaps = checkShouldPostInstructionGaps({ isEnabled: isSelfReviewEnabled, isSummaryEnabled, streamsOwnSummary, isBotIssued: true, route });
    // A transcript / HTTP read, made only when something of the summary will be posted.
    const summary = (isWithSummary || isWithInstructionGaps) && adapter.getLatestCompactionSummary
      ? await adapter.getLatestCompactionSummary(key).catch(() => null)
      : null;
    if (checkIsConversationOver()) return conversationOverResult;
    return {
      ok: true,
      summary: isWithSummary && summary ? formatCompactionSummaryForTopic(summary, t('compact.selfReviewHeader')) : null,
      instructionGaps: isWithInstructionGaps && summary ? extractCompactionInstructionGaps(summary) : null,
      preTokens: compaction.preTokens,
      postTokens: compaction.postTokens,
    };
  }

  /**
   * @description Run a bot-issued compaction the operator is PRESENT for — the
   * manual `/compact` command and the agent's `compact_conversation` drain — and
   * narrate it in the topic: the start notice as it starts, then the completion
   * report (with token counts when the backend gave any).
   *
   * The start notice used to be posted AFTER the wait returned, which read as "it is
   * starting now" when it was already over — and for the 1–3+ minutes in between the
   * topic showed nothing at all. Both triggers share this one body so the two can
   * never narrate a compaction differently.
   *
   * Narration is `adapterCompact`-ONLY. On the `forwardToAgent` route (the tmux
   * Claude backend) the TUI parses `/compact` and renders its own progress, and the
   * bot has no completion signal to await there — announcing "compacted" the instant
   * the text was typed in would be a claim the bot cannot back.
   *
   * A conversation that ended meanwhile gets no end line and no stamp: the topic said how it ended, and what is there now is another one.
   */
  async function runNarratedCompaction(key: SessionKey, route: CompactCommandRoute, logTag: string): Promise<void> {
    // A tracker issue has no topic to narrate into (R6): its agent asked for the compaction through the bot MCP, and
    // the compaction runs, and fails, silently there — the failure is in the log.
    const isInTopic = checkIsTelegramKey(key);
    const isNarrated = route === 'adapterCompact' && isInTopic;
    const announceStart = async (): Promise<void> => { await replyToThread(key, t('compact.started')); };

    // No closing section: the operator is right here, so there is nothing to recap
    // to a future reader of the topic.
    const result = await runThreadCompaction(key, { withClosingSection: false, ...(isNarrated ? { announceStart } : {}) });
    await tellNarratedCompactionResult(key, result, { isNarrated, logTag });
  }

  /**
   * @description A compaction asked for before the bot restarted, or put off, and ending now (the adapters'
   * `compactionRecovered`): the topic was told it started, so it is told how it ends, unless its conversation ended first.
   *
   * It holds the topic's compaction mark like one asked for now, but leaves a mark it found there to the one that set it.
   */
  async function narrateRecoveredCompaction(key: SessionKey, outcome: Promise<CompactionResult>): Promise<void> {
    const kStr = keyToString(key);
    const checkIsConversationOver = createConversationOverCheck(key);
    const isMarkOwn = !threadsCompacting.has(kStr);
    threadsCompacting.add(kStr);
    if (checkIsTelegramKey(key)) startTypingLoader(key);
    let result: ThreadCompactionResult;
    try {
      const compaction = await outcome;
      result = await readCompactionReport(key, compaction, { isSelfReviewEnabled: getState().checkIsCompactSelfReviewEnabled(key), checkIsConversationOver });
    } finally {
      if (isMarkOwn) {
        threadsCompacting.delete(kStr);
        threadsWithStoppedCompaction.delete(kStr);
      }
    }
    await tellNarratedCompactionResult(key, result, { isNarrated: checkIsTelegramKey(key), logTag: 'compact-recovered' });
  }

  async function tellNarratedCompactionResult(key: SessionKey, result: ThreadCompactionResult, { isNarrated, logTag }: { isNarrated: boolean; logTag: string }): Promise<void> {
    if (result.isConversationOver) {
      console.log(`[${logTag}] ${keyToString(key)} the conversation ended before its compaction did`);
      return;
    }
    if (result.isPostponed) {
      console.log(`[${logTag}] ${keyToString(key)} compaction put off: ${result.error}`);
      return;
    }
    if (result.signedOutProvider !== undefined) {
      console.log(`[${logTag}] ${keyToString(key)} not compacted: ${result.error}`);
      if (!checkIsTelegramKey(key)) return;
      const notice = await surfaceOpenCodeSignInNeeded(key, result.signedOutProvider);
      // Pinned already, as by a message sent before: the topic was told that a compaction started, so it hears how it ended.
      if (!notice.isPosted) await replyToThread(key, notice.text);
      return;
    }
    if (!result.ok) {
      console.warn(`[${logTag}] ${keyToString(key)} compaction failed: ${result.error ?? 'unknown'}`);
      // Always surfaced, even on the drain, which used to only log: having just
      // announced a start, going silent would leave the operator waiting on a
      // compaction that already gave up.
      if (checkIsTelegramKey(key)) await replyToThread(key, result.error ?? t('compact.failed', { reason: 'unknown' }));
      return;
    }

    // Close the F2 fire guard. Not against an IMMEDIATE re-fire — the `command()`
    // wrapper already re-armed a fresh idle window for this thread — but against the
    // END of that window: without the stamp `lastTurnEndAt` would still be ahead of
    // `lastCompactionAt` there, so the watchdog would compact again with nothing new
    // to compress. Only on SUCCESS: stamping a compaction that never ran would
    // durably close the guard over a still-huge context.
    await getState().setCompactIdleCompactedAt(key);

    if (!isNarrated) return;
    const { preTokens, postTokens } = result;
    await replyToThread(
      key,
      // Both counts or neither: one number alone says nothing about what was saved.
      typeof preTokens === 'number' && typeof postTokens === 'number'
        ? t('compact.done_tokens', { pre: formatTokenCount(preTokens), post: formatTokenCount(postTokens) })
        : t('compact.done'),
    );
    if (result.summary) await postCompactionSummary(key, result.summary);
    if (result.instructionGaps) await postCompactionInstructionGaps(key, result.instructionGaps);
  }

  /**
   * @description Post a compaction's FULL summary into the topic — the single poster
   * shared by all three triggers, each calling it after its own notice.
   *
   * Sent as PLAIN text with no `parse_mode`: this is freeform model prose, and one
   * stray backtick or asterisk in a Markdown/HTML send makes Telegram reject the
   * whole message, which would lose the summary entirely (§1.5). Long summaries are
   * SPLIT by the existing splitter, never truncated.
   *
   * Deliberately NOT routed through the agent-output path: that path stamps thread
   * activity and would re-arm the idle watchdog off the bot's own message — the loop
   * the `threadsCompacting` guard exists to prevent.
   */
  async function postCompactionSummary(key: SessionKey, summary: string): Promise<void> {
    await postHeadedPlainText(key, t('compact.summaryHeader'), summary);
  }

  /**
   * @description Post the SELF-REVIEW section of a compaction summary as a message of its own — the part of the
   * summary the person sees even in `/compact_summary` hide mode ({@link checkShouldPostInstructionGaps}). The agent only
   * proposes these instruction changes; the header says so, so the message reads as a proposal and never as something
   * already changed. Same plain-text, split-never-truncated send as {@link postCompactionSummary}.
   *
   * The one poster of every trigger and backend, so the one place that keeps the topic from getting the same proposals at
   * every compaction: only the items it was not shown yet are posted, and nothing at all when there are none
   * ({@link getSelfReviewPostPlan}). They are remembered once the message is out: a send that failed is tried again by the
   * next compaction.
   */
  async function postCompactionInstructionGaps(key: SessionKey, instructionGaps: string): Promise<void> {
    const plan = getSelfReviewPostPlan(instructionGaps, getState().getPostedSelfReviewItems(key));
    if (plan.text === null) return;
    const isPosted = await postHeadedPlainText(key, t('compact.selfReviewHeader'), plan.text);
    if (isPosted) await getState().setPostedSelfReviewItems(key, plan.postedItems);
  }

  /** Whether every part of the message reached the topic. */
  async function postHeadedPlainText(key: SessionKey, header: string, body: string): Promise<boolean> {
    let isPosted = true;
    for (const chunk of splitMessage(`${header}\n\n${body}`, MAX_MESSAGE_LEN)) {
      const messageId = await replyToThread(key, chunk);
      if (messageId === null) isPosted = false;
    }
    return isPosted;
  }

  /**
   * @description A compaction the bot did NOT issue finished — the CLI's own, at a context overflow (json-stream's
   * `contextCompacted` event): post its self-review section. Nobody posts such a compaction's summary, in show mode
   * no more than in hide mode, so the section is read out of the transcript and posted whatever `/compact_summary` says.
   * A compaction the bot issued is left to its caller (it is in {@link threadsCompacting} when its completion is
   * announced), which posts what the setting asks for.
   */
  async function postOwnCompactionInstructionGaps(key: SessionKey): Promise<void> {
    if (!checkIsTelegramKey(key) || threadsCompacting.has(keyToString(key))) return;
    const adapter = getThreadAdapter(key);
    if (!checkShouldPostInstructionGaps({
      isEnabled: getState().checkIsCompactSelfReviewEnabled(key),
      isSummaryEnabled: getState().checkIsCompactSummaryEnabled(key),
      streamsOwnSummary: Boolean(adapter.streamsCompactionSummary),
      isBotIssued: false,
      route: getThreadCompactRoute(key),
    })) return;
    const summary = adapter.getLatestCompactionSummary ? await adapter.getLatestCompactionSummary(key).catch(() => null) : null;
    const instructionGaps = summary ? extractCompactionInstructionGaps(summary) : null;
    if (instructionGaps) await withThreadLocale(key, () => postCompactionInstructionGaps(key, instructionGaps));
  }

  /**
   * @description A compaction gave the agent the full text of `skills` twice (the adapters' `skillsGivenTwice`, `utils/skillsGivenTwice.ts`):
   * always logged; in a topic, while the operator has the line on (`settings.json` `compaction.skillsGivenTwiceAlert`, OFF by default),
   * also one silent line there — the skills and the extra tokens, roughly. Never pinned: there is nothing for the operator to do. A
   * conversation of another platform (a tracker issue) only logs it.
   */
  async function noteSkillsGivenTwice(key: SessionKey, skills: readonly SkillGivenTwice[]): Promise<void> {
    if (skills.length === 0) return;
    const tokens = getSkillsGivenTwiceTokens(skills);
    console.warn(`[compact] ${keyToString(key)} a compaction gave the agent skills twice (~${tokens} tokens): ${skills.map((skill) => `${skill.name} (${skill.chars} chars)`).join(', ')}`);
    if (!checkIsTelegramKey(key) || !readCompactionSettings().isSkillsGivenTwiceAlertEnabled) return;
    await withThreadLocale(key, () => replyToThread(
      key,
      // One skill reads in the singular: `t` has no plural forms, so the notice is a pair of keys.
      t(skills.length === 1 ? 'compact.skillsGivenTwiceNoticeOne' : 'compact.skillsGivenTwiceNotice', { skills: skills.map((skill) => skill.name).join(', '), tokens: formatTokenCount(tokens) }),
      { disable_notification: true },
    ));
  }

  /** The summary each thread's backend is streaming (OpenCode): what `streamedCompactionSummary.ts` follows tail by tail. */
  const streamedSummaryTracker = createStreamedSummaryTracker();

  /**
   * @description One tail of a compaction summary that a backend STREAMS (OpenCode), on its way to the topic: the one place
   * that decides what of it the topic sees. Called by `handleAgentOutput` for every tail marked `isCompactionSummary`; the
   * tail goes on to the topic as the returned text (`null`: nothing of it does).
   *
   *  - `/compact_summary` ON: the summary is shown, minus the scaffolding the agent was asked to write (the marker lines,
   *    the «none» line), with the self-review section under its header;
   *  - OFF: nothing is shown, and the section is posted on its own — here, once complete, only for a compaction the BACKEND
   *    ran (an overflow). One the bot issued has its section read after the compaction, in order ({@link runThreadCompaction}).
   *
   * A non-Telegram conversation has no topic to post into: its tails go on as they are.
   */
  function routeStreamedCompactionSummaryTail(key: SessionKey, tail: string, hints: OutboundHints): { text: string; isContinuation: boolean } | null {
    const isContinuation = hints.isContinuation === true;
    if (!checkIsTelegramKey(key)) return { text: tail, isContinuation };
    const kStr = keyToString(key);
    const outcome = streamedSummaryTracker.push(
      kStr,
      { text: tail, isContinuation, summaryId: hints.compactionSummaryMessageId ?? null, isBotIssued: hints.isBotIssuedCompaction === true },
      { isSummaryShown: getState().checkIsCompactSummaryEnabled(key), isInstructionGapsEnabled: getState().checkIsCompactSelfReviewEnabled(key), gapsHeader: t('compact.selfReviewHeader') },
    );
    if (outcome.instructionGaps !== null) {
      const instructionGaps = outcome.instructionGaps;
      void withThreadLocale(key, () => postCompactionInstructionGaps(key, instructionGaps))
        .catch((error) => console.warn(`[compact] ${kStr} the self-review section was not posted:`, error instanceof Error ? error.message : error));
    }
    return outcome.shown;
  }

  const threadCompactionStates = new Map<string, ThreadCompactionState>();

  function getThreadCompactionState(kStr: string): ThreadCompactionState {
    let existing = threadCompactionStates.get(kStr);
    if (!existing) {
      existing = { idleTimer: null, contextSampleTimer: null, ownCompactionsSeen: null, isIdleMarkMissed: false };
      threadCompactionStates.set(kStr, existing);
    }
    return existing;
  }

  /** F1: threads whose agent asked (via the MCP tool) to compact when the turn ends. */
  const deferredCompactionArmed = new Set<string>();
  const deferredCompactionPollTimers = new Map<string, NodeJS.Timeout>();

  /**
   * Human wording for the arm-kind the idle decision reports, for the diagnostic log
   * only (log text, so it stays out of `i18n.ts` — never user-facing).
   */
  const idleArmKindLabels: Record<IdleCompactionArmKind, string> = {
    fullWindow: 'full window',
    remainder: 'remainder',
    overdue: 'overdue (staggered)',
  };

  /** The line a held idle mark posts into the topic (once), by why the process is held. */
  const idleHeldNoticeKeys: Record<IdleHeldNoticeReason, string> = {
    backgroundWork: 'compactOnIdle.skipped.backgroundWorkNotice',
    unconsumedInput: 'compactOnIdle.skipped.unconsumedInputNotice',
  };

  /**
   * @description Re-arm the F2 idle timer for a thread on REAL activity (a user
   * message / command, a forwarded prompt, or agent output). Stamps the persisted
   * activity instant, so the countdown restarts from NOW — that is what makes this
   * different from {@link rearmThreadIdleTimer}, which must not move the stamp. The
   * feature's OWN notice is sent via `replyToThread`, which does NOT call this, so
   * the notice cannot re-arm the watchdog into a loop.
   */
  function noteThreadActivity(key: SessionKey): void {
    armThreadIdleTimer(key, { isRealActivity: true });
  }

  /**
   * @description Re-arm the F2 idle timer for a session the bot just RE-ADOPTED
   * after a restart. A restart is not activity in the topic, so this deliberately
   * does NOT stamp the activity instant: the timer is armed from the PERSISTED one,
   * i.e. on the REMAINDER of the 55-minute window (or a staggered short delay when
   * the thread is already overdue). Arming the full window here — what the reattach
   * used to do by calling {@link noteThreadActivity} — meant that a bot restarting
   * more often than every 55 minutes (normal in hot-reload development) never let
   * any topic reach the threshold.
   */
  function rearmThreadIdleTimer(key: SessionKey): void {
    armThreadIdleTimer(key, { isRealActivity: false });
    // A start or a re-adopt is no person's message: the user-idle mark goes on from the saved clock, staggered when it is due already.
    armUserIdleTimer(key, { isStaggered: true });
  }

  /**
   * Shared arming core behind {@link noteThreadActivity} and
   * {@link rearmThreadIdleTimer} — one body so the two entry points can only differ
   * in whether they count as activity. Arms when an agent session is active and no
   * compaction is in flight. On a backend that is STOPPED at the idle mark
   * (`suspendSession`, L3) the timer is armed regardless of the compaction toggle:
   * the stop happens either way (L-D1), and the fire decides the compaction. On any other
   * backend the timer exists for the compaction alone, so it is armed only when the
   * feature is enabled for the thread. Nothing else holds the arming back: how often a
   * conversation is compacted is the fire's decision (`getIdleFireDecision`: a turn since
   * the last compaction, and the context grown enough), so a restart cannot re-fire either —
   * the compaction's own stamp and the saved baseline are persisted.
   */
  function armThreadIdleTimer(key: SessionKey, opts: { isRealActivity: boolean }): void {
    const kStr = keyToString(key);
    // A compaction in flight is NOT user/turn activity — skip so the compaction's
    // own streamed summary (some backends) can't re-arm the watchdog into a loop.
    if (threadsCompacting.has(kStr)) return;
    clearIdleFireTimer(kStr);
    const adapter = getThreadAdapter(key);
    const isSuspendable = typeof adapter.suspendSession === 'function';
    if (!isSuspendable && !getState().checkIsCompactOnIdleEnabled(key)) return;
    // L-D7: a SLEEPING per-turn session keeps its countdown while a compaction is due — the fire wakes it,
    // compacts it, and stops it again; every other sleeping or idle-less session has no timer, nor one the operator put to sleep.
    if (!adapter.checkIsActive(key) && !(adapter.name === claudePerTurnAdapterName && checkIsCompactionPending(key) && !checkIsPutToSleep(key))) return;
    const now = Date.now();
    // Stamp AFTER the enabled/active guards: a disabled or session-less topic has no countdown to measure.
    if (opts.isRealActivity) getState().noteCompactIdleActivity(key, now);
    const { lastActivityAt } = getState().getCompactIdleTracking(key);
    const { delayMs, kind } = getIdleCompactionArmDecision({ threadKeyString: kStr, lastActivityAt, now, idleWindowMs });
    getThreadCompactionState(kStr).isIdleMarkMissed = kind === 'overdue';
    if (!opts.isRealActivity) {
      // Session-start / re-adopt only (once per thread per boot, or per manual start) —
      // was the other blind spot: nothing showed whether an adopted thread got re-armed
      // and for how long. Deliberately NOT logged for real activity, which runs on
      // every output chunk and would flood. The kind is the one the decision REPORTED —
      // re-deriving it here would let the log name a case the timer is not in.
      console.log(`[compact-on-idle] ${kStr} armed on session start: ${idleArmKindLabels[kind]}, ${(delayMs / 60_000).toFixed(1)} min`);
    }
    setIdleFireTimer(key, delayMs);
  }

  function clearIdleFireTimer(kStr: string): void {
    const compactionState = getThreadCompactionState(kStr);
    if (!compactionState.idleTimer) return;
    clearTimeout(compactionState.idleTimer);
    compactionState.idleTimer = null;
  }

  /** The thread's ONE idle-fire timer: whoever arms it replaces the one armed before. */
  function setIdleFireTimer(key: SessionKey, delayMs: number): void {
    const compactionState = getThreadCompactionState(keyToString(key));
    if (compactionState.idleTimer) clearTimeout(compactionState.idleTimer);
    const timer = setTimeout(() => {
      compactionState.idleTimer = null;
      void withThreadLocale(key, () => onIdleCompactionTimerFired(key));
    }, delayMs);
    timer.unref?.();
    compactionState.idleTimer = timer;
  }

  /**
   * Mark that an agent turn produced output — there is now something to compress.
   * PERSISTED: the fire guard compares this against the last compaction, and after a
   * restart an in-memory-only stamp read back as 0, which read as "nothing to
   * compress" and silently disabled the feature in every quiet topic.
   */
  function markThreadTurnProducedOutput(key: SessionKey): void {
    const kStr = keyToString(key);
    if (threadsCompacting.has(kStr)) return; // the compaction's own output isn't a turn
    const adapter = getThreadAdapter(key);
    // Downtime prose is delivered now but belongs to the replayed result's clock, not the boot's.
    if (adapter.checkIsAdoptReplayPending?.(key)) return;
    getState().noteCompactIdleTurnEnd(key);
    // The json-stream backends say when a turn ends (`noteThreadTurnContext`); the others only stream output, so the context size
    // is read once that output has settled.
    if (!checkIsJsonStreamBackend(adapter.name)) scheduleThreadContextSample(key);
  }

  /**
   * @description Read what the conversation weighs now and record it (`noteCompactIdleContext`): the context after its newest model call
   * (`getContextUsedTokens`, the figure the idle compaction's growth is measured up to) and, while it has no baseline or a compaction
   * the bot did not issue replaced its epoch (`getOwnCompactionCount` moved) or may have (the first reading of a bot lifetime, every
   * read of a sleeping conversation: the baseline is a RECHECK, replaced by what is read and kept when nothing is), the context its
   * epoch's FIRST model call saw (`getFirstCallContextTokens`, read from the conversation's history — the baseline). Both reads start in the same tick, before a
   * per-turn process is stopped; a conversation whose process IS stopped is read from its transcript by its persisted session
   * (`readSleepingContext`). Not for the compaction's own turn, and a reading that a compaction overtook while the backend answered is
   * dropped — it describes the context of before. A backend that cannot say leaves the figures as they were: a conversation never
   * compacted is not held back by the gate then, one that was compacted is ({@link checkIsContextGrownEnough}).
   */
  async function sampleThreadContext(key: SessionKey): Promise<void> {
    const kStr = keyToString(key);
    if (threadsCompacting.has(kStr)) return;
    const adapter = getThreadAdapter(key);
    const isAsleep = !adapter.checkIsActive(key);
    if (isAsleep ? !checkIsJsonStreamBackend(adapter.name) : !adapter.getContextUsedTokens) return;
    const { lastCompactionAt: compactedAtBefore, baselineContextTokens } = getState().getCompactIdleTracking(key);
    const compactionState = getThreadCompactionState(kStr);
    // A live session's count of the compactions it did not issue: a change since the last reading is a replaced epoch.
    const ownCompactions = isAsleep ? null : adapter.getOwnCompactionCount?.(key) ?? 0;
    const isNewEpoch = ownCompactions !== null && ownCompactions !== (compactionState.ownCompactionsSeen ?? 0);
    // A compaction the count cannot show — one the CLI made before a restart whose boundary the replay no longer reaches, one the
    // server made while the bot was down, one of a sleeping conversation — is caught by reading the epoch's first call again: once per
    // bot lifetime (nothing seen yet) and at every read of a sleeping conversation. It costs a history read and changes nothing when
    // the epoch is the same.
    const isBaselineRecheck = baselineContextTokens !== null && !isNewEpoch && (isAsleep || compactionState.ownCompactionsSeen === null);
    const isBaselineNeeded = isNewEpoch || isBaselineRecheck || baselineContextTokens === null;
    let reading: ThreadContextReading | null;
    try {
      reading = isAsleep
        ? await readSleepingContext(key, isBaselineNeeded)
        : await readLiveContext(key, adapter, isBaselineNeeded);
    } catch (error) {
      console.warn(`[compact-on-idle] ${kStr} reading the context size failed: ${error instanceof Error ? error.message : error}`);
      return;
    }
    if (reading === null || reading.lastContextTokens === null || reading.lastContextTokens <= 0) return;
    if (threadsCompacting.has(kStr) || getState().getCompactIdleTracking(key).lastCompactionAt !== compactedAtBefore) return;
    getState().noteCompactIdleContext(key, { lastContextTokens: reading.lastContextTokens, firstCallContextTokens: reading.firstCallContextTokens, isNewEpoch, isBaselineRecheck });
    if (ownCompactions !== null) compactionState.ownCompactionsSeen = ownCompactions;
  }

  /** What a live session weighs, from its adapter: both reads started in the caller's tick. */
  function readLiveContext(key: SessionKey, adapter: AgentAdapter, isBaselineNeeded: boolean): Promise<ThreadContextReading> {
    return Promise.all([
      adapter.getContextUsedTokens?.(key) ?? null,
      isBaselineNeeded ? adapter.getFirstCallContextTokens?.(key) ?? null : null,
    ]).then(([lastContextTokens, firstCallContextTokens]) => ({ lastContextTokens, firstCallContextTokens }));
  }

  /**
   * Stamp completed json-stream turns even when the answer went entirely through a tool. Read the context
   * right away — a per-turn process is stopped within moments —
   * and let the user-idle mark look again (the turn's end is its next idle moment).
   */
  function noteThreadTurnContext(key: SessionKey, turnEnd: TurnEndedEvent): void {
    if (turnEnd.isCompletedAgentTurn && turnEnd.replayedTurnEndAtMs !== null && !threadsCompacting.has(keyToString(key))) {
      getState().noteCompactIdleTurnEnd(key, turnEnd.replayedTurnEndAtMs);
    }
    void sampleThreadContext(key).finally(() => armUserIdleTimer(key, { isStaggered: false }));
  }

  /** The debounced read of {@link sampleThreadContext}: every output of the thread moves it back. Its turn has settled: the user-idle mark looks again. */
  function scheduleThreadContextSample(key: SessionKey): void {
    const compactionState = getThreadCompactionState(keyToString(key));
    if (compactionState.contextSampleTimer) clearTimeout(compactionState.contextSampleTimer);
    const timer = setTimeout(() => {
      compactionState.contextSampleTimer = null;
      void sampleThreadContext(key).finally(() => armUserIdleTimer(key, { isStaggered: false }));
    }, contextSampleDebounceMs);
    timer.unref?.();
    compactionState.contextSampleTimer = timer;
  }

  /** Whether the agent's `compact_conversation` armed a compaction for when the turn ends (F1). */
  function checkIsDeferredCompactionArmed(key: SessionKey): boolean {
    return deferredCompactionArmed.has(keyToString(key));
  }

  /** Clear all compaction timers/arms for a thread (session teardown / unbind). */
  function clearThreadCompaction(key: SessionKey): void {
    const kStr = keyToString(key);
    endedConversationCounts.set(kStr, (endedConversationCounts.get(kStr) ?? 0) + 1);
    const compactionState = threadCompactionStates.get(kStr);
    if (compactionState?.idleTimer) clearTimeout(compactionState.idleTimer);
    if (compactionState?.contextSampleTimer) clearTimeout(compactionState.contextSampleTimer);
    threadCompactionStates.delete(kStr);
    clearUserIdleTimer(kStr);
    userIdleKeys.delete(kStr);
    streamedSummaryTracker.clear(kStr);
    // Drop the persisted instants too, so the NEXT session in this topic starts with
    // no history and therefore gets the FULL idle window — which is why the fresh-start
    // path needs no special case (do not "fix" it by adding one).
    void getState().clearCompactIdleTracking(key);
    deferredCompactionArmed.delete(kStr);
    const pollTimer = deferredCompactionPollTimers.get(kStr);
    if (pollTimer) clearTimeout(pollTimer);
    deferredCompactionPollTimers.delete(kStr);
    closeReAskedQuestion(key);
  }

  /**
   * @description `/sleep` stops the process: the idle countdown and an agent-armed compaction go with it, the conversation's compaction
   * record stays (unlike {@link clearThreadCompaction}: the conversation lives on, and its next process counts on from it).
   */
  function clearThreadIdleWork(key: SessionKey): void {
    const kStr = keyToString(key);
    clearIdleFireTimer(kStr);
    clearUserIdleTimer(kStr);
    deferredCompactionArmed.delete(kStr);
    const pollTimer = deferredCompactionPollTimers.get(kStr);
    if (pollTimer) clearTimeout(pollTimer);
    deferredCompactionPollTimers.delete(kStr);
  }

  /**
   * @description Whether the topic's idle countdown or an agent-armed compaction is armed: what {@link clearThreadIdleWork} removes. On a
   * STOPPED per-turn conversation it is a wake-up of its own (L-D7: the fire resumes it to compact), so `/sleep` has work there.
   */
  function checkIsIdleWorkArmed(key: SessionKey): boolean {
    const kStr = keyToString(key);
    return (threadCompactionStates.get(kStr)?.idleTimer ?? null) !== null || deferredCompactionArmed.has(kStr);
  }

  /**
   * @description `/sleep` on a json-stream conversation: the compaction its idle mark would run, run NOW, while the prompt cache is
   * warmest — only when the mark would (enabled, a turn since the last compaction, the context grown by the threshold:
   * {@link checkIsCompactionDue}) and the process is idle: a turn, a waiting question or the agent's own background work keeps it
   * out (the stop that follows ends that work, and a compaction beside it could interleave a task's turn). Never the per-turn
   * backend (its process is down between turns) nor OpenCode (no idle stop). Resolves whether it compacted.
   */
  async function compactBeforeSleep(key: SessionKey): Promise<boolean> {
    const kStr = keyToString(key);
    const adapter = getThreadAdapter(key);
    if (adapter.name !== claudeJsonStreamAdapterName || !adapter.checkIsActive(key) || threadsCompacting.has(kStr) || pendingQuestions.has(kStr)) return false;
    if (getThreadWorkingSignals(key, adapter).length > 0 || !checkIsCompactionPending(key)) return false;
    await sampleThreadContext(key);
    if (!checkIsCompactionDue(key)) {
      console.log(`[sleep] ${kStr} no compaction before the stop: the context has not grown enough since the last one`);
      return false;
    }
    clearIdleFireTimer(kStr);
    console.log(`[sleep] ${kStr} compacting before the stop`);
    await runIdleCompaction(key, adapter, { isForSleep: true });
    return true;
  }

  /**
   * @description The stop of a PAUSED tracker conversation (`trackers/taskPause.ts`), once no turn runs: a context above
   * `contextThresholdTokens` is compacted once (silent in a tracker, below the growth threshold too; never while a limit wait is armed —
   * no model call on a limited account), then the process is STOPPED as `/sleep` stops it: forced, so its own background tasks and jobs
   * end too. With such work left the stop comes FIRST (a compaction beside it could interleave a task's turn, and a finished task would
   * start a turn in a paused issue) and the compaction runs on the stopped conversation through a resume for compaction, followed by
   * the stop again. A backend that cannot be stopped (OpenCode) is compacted and stays idle. A failed compaction still stops; both
   * logged. `onStopped` runs after EACH stop (the caller takes what the stopped process held: its lost work). Resolves whether a
   * stop ran.
   */
  async function compactAndStopForPause(key: SessionKey, options: { contextThresholdTokens: number; onStopped?: () => Promise<void> }): Promise<boolean> {
    const kStr = keyToString(key);
    const adapter = getThreadAdapter(key);
    const canStop = typeof adapter.suspendSession === 'function';
    // Read first: the CLI reports a background task the ended turn left running AFTER the turn's result. The caller comes here only a
    // recheck after the turn's end (`taskPause.ts`: the turn's own end and the wind-down's interrupt alike), or when no turn ran, and the
    // context read before the work read takes in every frame written up to now.
    await sampleThreadContext(key);
    const hasOwnWork = adapter.checkIsActive(key) && (adapter.getBackgroundWorkSignals?.(key) ?? []).length > 0;
    const stop = async (): Promise<void> => {
      await suspendThreadSession(key, { isForced: true });
      await options.onStopped?.();
    };
    const readContextTokens = (): number => getState().getCompactIdleTracking(key).lastContextTokens ?? 0;
    const checkIsCompactionDue = (): boolean => !checkIsLimitWaitArmed(key) && readContextTokens() > options.contextThresholdTokens;
    const compactLive = async (): Promise<void> => {
      if (threadsCompacting.has(kStr)) return;
      clearIdleFireTimer(kStr);
      console.log(`[tasks] ${kStr} paused: compacting its ${readContextTokens()}-token context before the stop`);
      const isCompacted = await runIdleCompaction(key, getThreadAdapter(key), { isForSleep: true }).catch((error: unknown) => {
        console.warn(`[tasks] ${kStr} paused: the compaction failed (${error instanceof Error ? error.message : String(error)}); stopping all the same`);
        return false;
      });
      if (!isCompacted) console.warn(`[tasks] ${kStr} paused: the compaction did not complete; stopping all the same`);
    };
    if (!canStop) {
      if (adapter.checkIsActive(key) && checkIsCompactionDue()) await compactLive();
      return false;
    }
    if (hasOwnWork) {
      console.log(`[tasks] ${kStr} paused: its own background work is stopped first`);
      await stop();
      if (!checkIsCompactionDue()) return true;
      if (!(await resumeSleepingSessionForCompaction(key))) {
        console.warn(`[tasks] ${kStr} paused: the stopped conversation could not be resumed for its compaction`);
        return true;
      }
      await compactLive();
      await stop();
      return true;
    }
    if (checkIsCompactionDue()) {
      const isLive = getThreadAdapter(key).checkIsActive(key) || await resumeSleepingSessionForCompaction(key);
      if (isLive) await compactLive();
      else console.warn(`[tasks] ${kStr} paused: the conversation could not be resumed for its compaction`);
    }
    await stop();
    return true;
  }

  /**
   * @description What keeps the topic's process WORKING right now (L-D2), by name; empty when it is idle. The
   * turn and the background work are read APART: a pending interactive question
   * makes the session report busy, but it is idle-WAITING, not running a turn —
   * D1 treats that as a FIRE condition (reject + compact + re-ask), so the
   * question excuses the turn alone. It never excuses a background task, input
   * not yet taken in or a compaction in flight: with those the process is working
   * whatever the question says, and is neither compacted nor stopped.
   */
  function getThreadWorkingSignals(key: SessionKey, adapter: AgentAdapter): WorkingSignal[] {
    return getWorkingSignalsAtIdle({
      isBusy: adapter.checkIsBusy?.(key) ?? false,
      hasPendingQuestion: pendingQuestions.has(keyToString(key)),
      backgroundSignals: adapter.getBackgroundWorkSignals?.(key) ?? [],
    });
  }

  /**
   * Whether a SLEEPING per-turn session could have something to compress (L-D7): enabled and a turn since the last compaction. What it
   * weighs is not asked here — a stopped session is read when the countdown fires ({@link sampleThreadContext}), and the figures
   * saved may be missing (a state kept before they were) or a turn's reading lost — so the countdown is armed whenever there is a turn
   * to compress, and the fire decides ({@link checkIsCompactionDue}).
   */
  function checkIsCompactionPending(key: SessionKey): boolean {
    if (!getState().checkIsCompactOnIdleEnabled(key)) return false;
    const { lastTurnEndAt, lastCompactionAt } = getState().getCompactIdleTracking(key);
    return lastTurnEndAt > lastCompactionAt;
  }

  /**
   * Whether the idle compaction has something to do for a SLEEPING per-turn session (L-D7), once it has been measured at the fire:
   * pending, and the context grown enough since the last compaction ({@link getIdleFireDecision} decides the same way, so a session
   * is never resumed for a compaction the fire would then refuse). A session woken only by the bot's own checks is resumed for its
   * compaction too: nothing depends on who woke it.
   */
  function checkIsCompactionDue(key: SessionKey): boolean {
    if (!checkIsCompactionPending(key)) return false;
    const { lastCompactionAt, baselineContextTokens, lastContextTokens } = getState().getCompactIdleTracking(key);
    return checkIsContextGrownEnough({
      contextGrowthTokens: getContextGrowthTokens({ baselineContextTokens, lastContextTokens }),
      growthThresholdTokens: getState().getCompactGrowthTokens(key),
      hasEarlierCompaction: lastCompactionAt > 0,
    });
  }

  /**
   * @description The idle timer fired (F2 + lifecycle plan L3): nothing while the
   * process works; else compact once when the guard allows (D1, L-D6: a turn since the last
   * compaction, the context grown enough), then — on a backend that can be suspended — stop the
   * process, the session kept resumable. The compaction comes first and the stop follows it
   * whether or not it ran (L-D1). The stop re-checks "working" after the compaction: a prompt taken in meanwhile
   * keeps the process.
   */
  async function onIdleCompactionTimerFired(key: SessionKey): Promise<void> {
    const kStr = keyToString(key);
    const adapter = getThreadAdapter(key);
    // A session adopted at this boot is read only once the boot has restored its state, and its live state is rebuilt only
    // by the replay of what it wrote while the bot was down: decide on that — whether it works, a compaction written to
    // it, its stop — never on the state the restart left. Output the replay brings arms the countdown again, and then this
    // fire is no longer the topic's.
    if (adapter.checkIsAdoptReplayPending?.(key)) {
      await waitForAdoptedReplay(adapter, key);
      if (getThreadCompactionState(kStr).idleTimer !== null) {
        console.log(`[compact-on-idle] ${kStr} the fire gave way: the replay of the downtime armed the countdown again`);
        return;
      }
    }
    const isIdleMarkMissed = getThreadCompactionState(kStr).isIdleMarkMissed;
    const isServed = checkIsTopicServed(key);
    // What the conversation weighs is read NOW, at the mark that decides on it — from its live adapter, or from its transcript when it
    // sleeps — never taken on trust from the last turn's reading alone: a state kept before the figures existed has none (every topic
    // idle when this was deployed), a restart can fall between a turn's end and its reading, and a reading can miss (a transcript
    // not written yet). A turn that ended on an API error is no such case: the reader skips the error record and reads the last real
    // call. Without it a conversation compacted before and not yet measured would sleep uncompacted at its mark.
    if (!isIdleMarkMissed && checkIsCompactionPending(key)) await sampleThreadContext(key);
    // L-D7: a sleeping per-turn session is resumed for its compaction; the stop below puts it back to sleep. Not for a fire that
    // missed the idle mark: it compacts nothing, so waking the session only to stop it again would be for nothing.
    if (isServed && !adapter.checkIsActive(key) && adapter.name === claudePerTurnAdapterName && checkIsCompactionDue(key) && !isIdleMarkMissed) {
      if (!(await resumeSleepingSessionForCompaction(key))) {
        console.log(`[compact-on-idle] ${kStr} sleeping per-turn session could not be resumed for its compaction`);
        return;
      }
      console.log(`[compact-on-idle] ${kStr} sleeping per-turn session resumed for its compaction`);
    }
    // A question that still waits at the idle mark is SET ASIDE, not rejected: the agent goes on (its turn ends the way any turn does,
    // and that end re-arms the countdown), the question stays open in the topic, and there is no compaction, no stop and no asking
    // again — those stay only for the «Wait for my answer» choice, or when nothing could be set aside.
    if (isServed && pendingQuestions.has(kStr) && adapter.checkIsActive(key) && await setQuestionAsideAtIdle(key)) {
      console.log(`[compact-on-idle] ${kStr} set the waiting question aside instead of compacting: the agent goes on`);
      return;
    }
    // Both instants come from the store, so a restart no longer erases the evidence
    // that this session has an un-compacted turn (the bug: two in-memory zeros made
    // `0 > 0` false, and D2's no-reschedule rule then left the feature dead).
    const { lastTurnEndAt, lastCompactionAt, lastActivityAt, lastHeldMarkAt, baselineContextTokens, lastContextTokens } = getState().getCompactIdleTracking(key);
    const workingSignals = getThreadWorkingSignals(key, adapter);
    const decision = getIdleFireDecision({
      isSessionActive: adapter.checkIsActive(key),
      workingSignals,
      isIdleMarkSpent: checkIsIdleMarkSpent({ lastActivityAt, lastHeldMarkAt }),
      isIdleMarkMissed,
      isEnabled: isServed && getState().checkIsCompactOnIdleEnabled(key),
      hasCompletedTurnSinceCompaction: lastTurnEndAt > lastCompactionAt,
      isLimitWaitArmed: checkIsLimitWaitArmed(key),
      contextGrowthTokens: getContextGrowthTokens({ baselineContextTokens, lastContextTokens }),
      growthThresholdTokens: getState().getCompactGrowthTokens(key),
      hasEarlierCompaction: lastCompactionAt > 0,
      canSuspend: typeof adapter.suspendSession === 'function',
    });
    if (decision.isIdleMarkHeld) await noteIdleMarkHeld(key, decision.heldNoticeReason);
    let isCompacted = false;
    if (decision.shouldCompact) {
      isCompacted = await runIdleCompaction(key, adapter);
    } else {
      // Log WHICH condition blocked it: this branch was the feature's blind spot —
      // it returned silently, which is why nothing in any log showed the watchdog
      // was even trying. At most once per armed timer, so it cannot flood.
      console.log(`[compact-on-idle] ${kStr} timer fired but the compaction is skipped: ${decision.compactionSkipReasons.join(', ')}`);
    }
    if (!decision.shouldSuspend) {
      // No reschedule. A real running turn resets the timer via `noteThreadActivity` with its output and its
      // end, and any later activity re-arms it — except a process kept only by the agent's own pending work,
      // which is looked at again (bounded hold).
      console.log(`[compact-on-idle] ${kStr} process kept: ${decision.suspendSkipReasons.join(', ')}`);
      armPendingWorkRecheck(key, adapter);
      return;
    }
    // A per-turn session is stopped by its own `turnEnded` as the compaction turn ends (L5): nothing left to stop.
    if (!adapter.checkIsActive(key)) {
      console.log(`[compact-on-idle] ${kStr} process already stopped during the idle fire`);
      return;
    }
    const signalsAfterFire = getThreadWorkingSignals(key, adapter);
    if (signalsAfterFire.length > 0) {
      console.log(`[compact-on-idle] ${kStr} process kept: it started working during the idle fire (${describeWorkingSignals(signalsAfterFire)})`);
      armPendingWorkRecheck(key, adapter);
      return;
    }
    // A turn that only a pending question holds (D1) is blocked on it. Nothing was compacted here (compaction would have cleared the
    // question), so the stop would find the process busy and do nothing, and its re-arm would fire this again every few minutes for
    // as long as the question waits. Keep the process and do not re-arm: the answer is activity, and re-arms the countdown (D2).
    if (pendingQuestions.has(kStr) && (adapter.checkIsBusy?.(key) ?? false)) {
      console.log(`[compact-on-idle] ${kStr} process kept: its turn waits on a pending question; the answer re-arms the countdown`);
      return;
    }
    await suspendAtIdle(key, adapter, { isCompacted, isIdleMarkMissed });
  }

  /** The stop may keep a busy process or immediately resume it for buffered input. Only explain an actual sleep. */
  async function suspendAtIdle(key: SessionKey, adapter: AgentAdapter, fire: { isCompacted: boolean; isIdleMarkMissed: boolean }): Promise<void> {
    const sessionId = getState().getAgent(key)?.claudeSessionId;
    await suspendThreadSession(key);
    if (fire.isCompacted || !checkIsTelegramKey(key) || adapter.name !== claudeJsonStreamAdapterName) return;
    if (!sessionId || getState().getAgent(key)?.claudeSessionId !== sessionId || adapter.checkIsActive(key) || checkIsStarting(key)) return;
    const tracking = getState().getCompactIdleTracking(key);
    const contextGrowthTokens = getContextGrowthTokens(tracking);
    const growthThresholdTokens = getState().getCompactGrowthTokens(key);
    const reason = getUncompactedSleepReason({
      ...tracking, contextGrowthTokens, growthThresholdTokens,
      isIdleMarkMissed: fire.isIdleMarkMissed,
      isEnabled: getState().checkIsCompactOnIdleEnabled(key),
      isLimitWaitArmed: checkIsLimitWaitArmed(key),
    });
    if (!reason) return;
    const text = t(`compactOnIdle.uncompactedSleep.${reason}`, {
      growth: contextGrowthTokens === null ? '' : formatCompactionTokens(contextGrowthTokens),
      threshold: formatCompactionTokens(growthThresholdTokens),
    });
    const messageId = await replyToThread(key, text, { disable_notification: true });
    if (messageId === null || getState().getAgent(key)?.claudeSessionId !== sessionId) return;
    getState().noteUncompactedSleepMessage(key, sessionId, messageId);
    if (tracking.uncompactedSleepMessageId) await ports.deleteThreadMessage(key, tracking.uncompactedSleepMessageId);
  }

  /**
   * @description The idle mark found the process working and forwent a compaction that was due: remember it (persisted — a
   * restart must neither repeat the line nor compact late) and, when there is something to say, tell the topic ONCE, silently,
   * that the compaction was skipped and why. A re-check of this mark never gets here: it only decides the stop.
   */
  async function noteIdleMarkHeld(key: SessionKey, noticeReason: IdleHeldNoticeReason | null): Promise<void> {
    // Remembered — and flushed to disk, the save is debounced — BEFORE the post: a restart or a crash between the two must not post it twice.
    const isAnnounced = noticeReason !== null && checkIsTelegramKey(key);
    const heldAt = Date.now();
    const sessionId = await getState().setCompactIdleMarkHeldAt(key, heldAt, isAnnounced);
    await getState().flush();
    // A tracker issue has no topic to narrate into (R6): the mark is held there all the same, silently.
    if (!isAnnounced) {
      console.log(`[compact-on-idle] ${keyToString(key)} the idle mark is held: its compaction is forgone, nothing to tell the topic`);
      return;
    }
    const outcome = await ports.replyToThreadDetailed(key, t(idleHeldNoticeKeys[noticeReason]), { disable_notification: true });
    // Unknown delivery may already have reached the topic. Do not follow it with a second explanation.
    if (outcome.kind === 'failed' && sessionId) await getState().noteHeldNoticeFailure(key, sessionId, heldAt);
    console.log(`[compact-on-idle] ${keyToString(key)} the idle mark is held (${noticeReason}): its compaction is forgone, notice ${outcome.kind}`);
  }

  /**
   * @description The idle fire found the process kept ONLY by signals that are not a running turn (the agent's own background
   * tasks, scheduled jobs, a finished task's turn on its way, input not yet taken in, a compaction in flight). Look again at the
   * next idle window or when the pending-work hold runs out, whichever is first: a task that never reports produces no output
   * to re-arm the timer, and the hold must still end. A real turn keeps D2's rule — its output re-arms the timer. The look
   * again decides only the STOP: a held mark never compacts late (`getIdleFireDecision`).
   */
  function armPendingWorkRecheck(key: SessionKey, adapter: AgentAdapter): void {
    const kStr = keyToString(key);
    if (!adapter.checkIsActive(key)) return;
    const workingSignals = getThreadWorkingSignals(key, adapter);
    if (workingSignals.length === 0 || workingSignals.some((signal) => signal.kind === 'turn')) return;
    const delayMs = getPendingWorkRecheckDelayMs({ idleWindowMs, holdRemainingMs: adapter.getPendingWorkHoldRemainingMs?.(key) ?? null });
    console.log(`[compact-on-idle] ${kStr} looks again in ${(delayMs / 60_000).toFixed(1)} min: kept only by ${describeWorkingSignals(workingSignals)}, no turn runs`);
    setIdleFireTimer(key, delayMs);
  }

  // ── the user-idle mark: compaction N minutes after a PERSON's last message (`compaction.idleMinutes`) ──

  /** The armed user-idle timer of each conversation that has one. */
  const userIdleTimers = new Map<string, NodeJS.Timeout>();
  /** Every conversation the user-idle mark has looked at, so a change of the setting can look at each again. */
  const userIdleKeys = new Map<string, SessionKey>();

  /** The user-idle window in force, in ms: the setting's minutes (or a test's window); `0` = off. */
  function getUserIdleWindowMs(key: SessionKey): number {
    const { idleMinutes } = getCompactionSettings(key);
    if (idleMinutes <= 0) return 0;
    return userIdleWindowOverrideMs ?? idleMinutes * msPerMinute;
  }

  function clearUserIdleTimer(kStr: string): void {
    const timer = userIdleTimers.get(kStr);
    if (timer === undefined) return;
    clearTimeout(timer);
    userIdleTimers.delete(kStr);
  }

  /** The user-idle mark's decision for `key` now ({@link getUserIdleCompactionDecision}), from the saved clock and the live process. */
  function decideUserIdleCompaction(key: SessionKey, adapter: AgentAdapter): UserIdleCompactionDecision {
    const now = Date.now();
    const { lastPersonActivityAt, lastTurnEndAt, lastCompactionAt, baselineContextTokens, lastContextTokens } = getState().getCompactIdleTracking(key);
    const hasPendingQuestion = pendingQuestions.has(keyToString(key));
    return getUserIdleCompactionDecision({
      idleWindowMs: getUserIdleWindowMs(key),
      isEnabled: getState().checkIsCompactOnIdleEnabled(key),
      personClockAt: lastPersonActivityAt,
      isLive: adapter.checkIsActive(key),
      // A live process: its last model call is now while a turn runs, else the later of its turn's end and its compaction.
      lastModelCallAt: getLastModelCallAt({
        isTurnRunning: checkIsBusyForRealTurn({ isBusy: adapter.checkIsBusy?.(key) ?? false, hasPendingQuestion }),
        lastTurnEndAt,
        lastCompactionAt,
        transcriptLastAssistantAt: null,
        now,
      }),
      lastTurnEndAt,
      lastCompactionAt,
      now,
      settleMs: userIdleSettleMs,
      workingSignals: getThreadWorkingSignals(key, adapter),
      hasPendingQuestion,
      isLimitWaitArmed: checkIsLimitWaitArmed(key),
      checkIsLaunchWindowStale: () => adapter.checkIsLaunchWindowStale?.(key) ?? false,
      contextGrowthTokens: getContextGrowthTokens({ baselineContextTokens, lastContextTokens }),
      growthThresholdTokens: getState().getCompactGrowthTokens(key),
    });
  }

  /**
   * @description Arm (or re-arm) the conversation's user-idle timer from its decision now: at the moment it names, at once when it is
   * due (`isStaggered`: an arm at a session start or a boot's re-adopt waits a per-conversation stagger first, so a boot does not compact
   * every due conversation in the same instant), none when the decision is none — the next person message, session start or turn end
   * looks again. Only a backend whose compaction the bot awaits (json-stream, OpenCode); a compaction in flight is no moment to look.
   */
  function armUserIdleTimer(key: SessionKey, opts: { isStaggered: boolean }): void {
    const kStr = keyToString(key);
    clearUserIdleTimer(kStr);
    if (threadsCompacting.has(kStr) || getThreadCompactRoute(key) !== 'adapterCompact') return;
    userIdleKeys.set(kStr, key);
    const decision = decideUserIdleCompaction(key, getThreadAdapter(key));
    if (decision.kind === 'none') return;
    const windowMs = getUserIdleWindowMs(key);
    const delayMs = decision.kind === 'waitUntil'
      // Never longer than one window: a clock stepped back puts the moment past it.
      ? Math.min(Math.max(0, decision.atMs - Date.now()), windowMs)
      : opts.isStaggered
        ? getStaggeredOverdueDelayMs({ threadKeyString: kStr, windowMs, referenceWindowMs: defaultUserIdleCompactionMinutes * msPerMinute })
        : 0;
    const timer = setTimeout(() => {
      userIdleTimers.delete(kStr);
      void withThreadLocale(key, () => onUserIdleTimerFired(key));
    }, delayMs);
    timer.unref?.();
    userIdleTimers.set(kStr, timer);
  }

  /** Recheck only topics inheriting the changed setting: an unrelated edit must not cancel a staggered cap change. */
  function rearmAllUserIdleTimers(isCapChange: boolean): void {
    for (const key of userIdleKeys.values()) {
      if (isCapChange && getState().getCompactContextCapOverride(key) !== undefined) continue;
      if (!isCapChange && getState().getCompactIdleMinutesOverride(key) !== undefined) continue;
      armUserIdleTimer(key, { isStaggered: isCapChange });
    }
  }

  /**
   * @description A person wrote to `key`'s conversation (a message, a command, a voice, a file, an answer; a tracker requester's
   * comment): the user-idle mark's clock is stamped — saved, it outlives a restart — and the mark armed from it.
   */
  function notePersonClock(key: SessionKey): void {
    getState().noteCompactIdlePersonActivity(key);
    armUserIdleTimer(key, { isStaggered: false });
  }

  /**
   * @description The user-idle timer fired: decide again on the live state — the context read NOW when the mark may compact — and act:
   * compact (the idle compaction's own path: its notice, silence in a tracker issue); compact and then stop a process launched under
   * another window than the one in force; only stop it; look again later; or nothing.
   */
  async function onUserIdleTimerFired(key: SessionKey): Promise<void> {
    const kStr = keyToString(key);
    const adapter = getThreadAdapter(key);
    if (adapter.checkIsAdoptReplayPending?.(key)) await waitForAdoptedReplay(adapter, key);
    if (threadsCompacting.has(kStr) || !checkIsTopicServed(key)) return;
    let decision = decideUserIdleCompaction(key, adapter);
    if (decision.kind !== 'waitUntil' && adapter.checkIsActive(key) && getThreadWorkingSignals(key, adapter).length === 0) {
      await sampleThreadContext(key);
      decision = decideUserIdleCompaction(key, adapter);
    }
    if (decision.kind === 'waitUntil') {
      armUserIdleTimer(key, { isStaggered: false });
      return;
    }
    console.log(`[compact-on-idle] ${kStr} user-idle mark (${getUserIdleWindowMs(key) / msPerMinute} min after a person's last message): ${decision.kind}${decision.reasons.length > 0 ? ` — ${decision.reasons.join(', ')}` : ''}`);
    if (decision.kind === 'none') return;
    const isCompacted = decision.kind !== 'stop' && await runIdleCompaction(key, adapter);
    if (decision.kind === 'compact') {
      armUserIdleTimer(key, { isStaggered: false });
      return;
    }
    await stopAfterUserIdleMark(key, adapter, isCompacted);
  }

  /** Stop a process the user-idle mark found under an old launch window, as the idle stop does — never while it works. */
  async function stopAfterUserIdleMark(key: SessionKey, adapter: AgentAdapter, isCompacted: boolean): Promise<void> {
    const kStr = keyToString(key);
    if (!adapter.checkIsActive(key) || typeof adapter.suspendSession !== 'function') return;
    const workingSignals = getThreadWorkingSignals(key, adapter);
    if (workingSignals.length > 0 || pendingQuestions.has(kStr)) {
      console.log(`[compact-on-idle] ${kStr} process kept after the user-idle mark: ${workingSignals.length > 0 ? `working (${describeWorkingSignals(workingSignals)})` : 'a question waits'}; its turn end looks again`);
      return;
    }
    console.log(`[compact-on-idle] ${kStr} stopping the process: its next start takes the launch window in force`);
    await suspendAtIdle(key, adapter, { isCompacted, isIdleMarkMissed: false });
  }

  /**
   * The idle compaction itself (D1): stamp, re-ask a pending question after it, post the outcome. `isForSleep`: the compaction `/sleep` runs
   * before its stop ({@link compactBeforeSleep}) — the same compaction, its notice told as `/sleep`'s, not as the idle mark's.
   */
  async function runIdleCompaction(key: SessionKey, adapter: AgentAdapter, options: { isForSleep?: boolean } = {}): Promise<boolean> {
    const kStr = keyToString(key);
    const hasPendingQuestion = pendingQuestions.has(kStr);

    // Stamp `lastCompactionAt` the instant the fire is decided (BEFORE any output), persisted, so a bot restart or a compaction
    // that runs long can't fire a second one: the stamp closes the «has an un-compacted turn» guard, and clears the growth
    // baseline — the next turn that ends starts it over. Awaited: it must be in place BEFORE the compaction starts.
    const attemptedAt = Date.now();
    await getState().setCompactIdleCompactedAt(key, attemptedAt);

    // D1: a pending question at idle → reject it server-side to UNBLOCK the turn
    // (reusing each backend's abort-error swallow via rejectQuestion + SIGINT),
    // remember it, drop the bot-side pending state (and its pin), then RE-ASK it after the compaction with real buttons
    // that feed a fresh prompt. The old message stays as the record, but is edited only once the re-ask is there
    // ({@link postIdleCompactionResult}): the compaction can take minutes, and «asked again below» would be untrue.
    let reAsked: ReAskedQuestion | null = null;
    if (hasPendingQuestion) {
      const savedQuestion = pendingQuestions.get(kStr) ?? null;
      adapter.rejectQuestion?.(key);
      adapter.sendSignal(key, 'SIGINT');
      clearPendingQuestion(key);
      const question = savedQuestion?.data.questions[savedQuestion.currentIndex];
      if (savedQuestion && question) {
        // From here the question lives in a record of its own, SAVED (a restart during the compaction asks it again at boot,
        // or ends the old message as unanswered when the conversation is gone, instead of forgetting it), and a person who
        // writes, a conversation that ends or a number typed
        // reach it like they reach any re-asked question — so someone who writes meanwhile also stops the re-ask.
        reAsked = startReAskedQuestion(key, question, savedQuestion.messageId);
        // Its buttons are dead from here (the question is no longer pending) and the compaction can take minutes: they come
        // off at once. The text waits for the re-ask's outcome.
        if (savedQuestion.messageId !== null) void editThreadKeyboard(key, savedQuestion.messageId, null, 'idleReask');
      }
    }

    const result = await runThreadCompaction(key, { withClosingSection: true });
    if (!result.ok) {
      getState().noteCompactIdleFailure(key, attemptedAt);
      console.warn(`[compact-on-idle] ${kStr} compaction failed: ${result.error ?? 'unknown'}`);
      // The compaction failed but the question is already rejected — re-ask it so
      // the user isn't left without the pending decision (no notice: nothing was
      // compacted).
      await postIdleCompactionResult(key, { noticeText: null, summary: null, instructionGaps: null }, reAsked);
      return false;
    }
    await postIdleCompactionResult(
      key,
      {
        noticeText: options.isForSleep === true ? t('compactOnIdle.sleepNotice') : t('compactOnIdle.notice'),
        summary: result.summary ?? null,
        instructionGaps: result.instructionGaps ?? null,
      },
      reAsked,
    );
    return true;
  }

  /**
   * @description Per-thread idle-compaction RE-ASKED question (D1), keyed by {@link SessionKey} string — the record of
   * {@link ReAskedQuestion}, from the start of the compaction on. A `reask_<idx>` tap, or an option NUMBER typed, forwards the
   * label of its option to the (now compacted) session as a FRESH prompt — the original question request was rejected
   * server-side, so it cannot be answered any more — and writes the answer under the question. When the conversation ends
   * instead ({@link closeReAskedQuestion}), or a person writes something else, the message is closed as unanswered, so its
   * buttons never sit there dead nor get tapped later onto whatever the agent asks next. The record is also kept in the saved
   * state, so a restart finds it: its buttons keep working while the conversation sleeps ({@link restoreReAskedQuestion}),
   * and a restart during the compaction asks the question again ({@link reAskInterruptedQuestion}) while the conversation can
   * still be resumed, or closes the old message as unanswered when it is gone.
   */
  const reAskedQuestions = new Map<string, ReAskedQuestion>();

  /**
   * The record as the saved state keeps it: the posted re-ask's message, or — before it is posted — the message the question
   * waited in, flagged as such. `null` when there is no message to remember.
   */
  function buildSavedReAskedQuestion(reAsked: ReAskedQuestion): ReAskedQuestionRecord | null {
    if (reAsked.messageId !== null) {
      // The old message goes with it, and whether its result has landed: a restart between the post and that edit finishes it.
      return reAsked.predecessorMessageId === null
        ? { messageId: reAsked.messageId, question: reAsked.question }
        : { messageId: reAsked.messageId, question: reAsked.question, predecessorMessageId: reAsked.predecessorMessageId, isPredecessorClosed: reAsked.isPredecessorEditLanded };
    }
    if (reAsked.predecessorMessageId !== null) return { messageId: reAsked.predecessorMessageId, question: reAsked.question, isPosted: false };
    return null;
  }

  /**
   * The messages of a topic that already carry a result of a re-asked question — an answer a tap or a number took, or a close that
   * landed — most recent last. A button can still be tapped on such a message from a stale view (a second tap on the spinner the first
   * one left): it must not be taken for a message the bot knows nothing about, whose own text would be rewritten over the result.
   */
  const endedMessageIds = new Map<string, Set<number>>();
  const endedMessageLimit = 100;

  function rememberEndedMessage(key: SessionKey, messageId: number | null): void {
    if (messageId === null) return;
    const kStr = keyToString(key);
    const messageIds = endedMessageIds.get(kStr) ?? new Set<number>();
    messageIds.delete(messageId);
    messageIds.add(messageId);
    if (messageIds.size > endedMessageLimit) {
      const oldest = messageIds.values().next().value;
      if (oldest !== undefined) messageIds.delete(oldest);
    }
    endedMessageIds.set(kStr, messageIds);
  }

  function forgetEndedMessage(key: SessionKey, messageId: number | null): void {
    if (messageId !== null) endedMessageIds.get(keyToString(key))?.delete(messageId);
  }

  function checkIsEndedMessage(key: SessionKey, messageId: number): boolean {
    return endedMessageIds.get(keyToString(key))?.has(messageId) ?? false;
  }

  /** Give a message of the re-asked question its result through the bot's close; one that landed is remembered as ended. */
  async function closeReAskedMessage(key: SessionKey, messageId: number, question: OpenCodeQuestion, ending: QuestionEnd): Promise<boolean> {
    const isEdited = await closeQuestionMessage(key, messageId, question, ending);
    if (isEdited) rememberEndedMessage(key, messageId);
    return isEdited;
  }

  /** Keep the record in the saved state; a failed write is logged, the in-memory record is what a tap reads. */
  function saveReAskedQuestion(key: SessionKey, reAsked: ReAskedQuestion): void {
    const record = buildSavedReAskedQuestion(reAsked);
    if (record === null) return;
    getState().setReAskedQuestion(key, record).catch((e) => console.error('[reAskedQuestion] persist failed:', e));
  }

  /** Drop the re-asked question from the saved state; a failed write is logged. */
  function forgetSavedReAskedQuestion(key: SessionKey): void {
    getState().clearReAskedQuestion(key).catch((e) => console.error('[reAskedQuestion] clear failed:', e));
  }

  /**
   * The idle compaction takes a pending question over: the record starts in its COMPACTING phase, saved at once. The old
   * message is the predecessor (`null` when it never got an id).
   */
  function startReAskedQuestion(key: SessionKey, question: OpenCodeQuestion, predecessorMessageId: number | null): ReAskedQuestion {
    const reAsked: ReAskedQuestion = {
      question,
      messageId: null,
      predecessorMessageId,
      isPredecessorClosed: false,
      isPredecessorEditLanded: false,
      ending: null,
      isAnswerPending: false,
      sendPhase: 'notStarted',
      hasIdleResultRun: false,
    };
    reAskedQuestions.set(keyToString(key), reAsked);
    saveReAskedQuestion(key, reAsked);
    return reAsked;
  }

  /** The record is over without a result to write (its send failed): out of memory and of the saved state. */
  function dropReAskedQuestion(key: SessionKey): void {
    reAskedQuestions.delete(keyToString(key));
    forgetSavedReAskedQuestion(key);
  }

  /** The re-asked question a `reask_<idx>` tap or a typed number works on, still kept. */
  function peekReAskedQuestion(key: SessionKey): ReAskedQuestion | undefined {
    return reAskedQuestions.get(keyToString(key));
  }

  /**
   * @description A tap takes the re-asked question out of memory and of the saved state: it is used now, so nothing closes
   * its message as unanswered any more (the tap writes the answer there), and a restart does not bring it back. An `ending`
   * is what a re-ask still being sent writes on its message when it lands (the end of the conversation).
   */
  function takeReAskedQuestion(key: SessionKey, ending: QuestionEnd | null = null): ReAskedQuestion | undefined {
    const kStr = keyToString(key);
    const reAsked = reAskedQuestions.get(kStr);
    if (!reAsked) return undefined;
    reAskedQuestions.delete(kStr);
    reAsked.ending = ending;
    forgetSavedReAskedQuestion(key);
    return reAsked;
  }

  /**
   * @description A number typed answers the question: the record is taken like a tap's, with no ending yet and
   * {@link ReAskedQuestion.isAnswerPending} set. The label may still reach no session, and then the question is open again, so
   * the answer is written by {@link answerReAskedQuestion} once the delivery is known.
   */
  function takeReAskedQuestionForAnswer(key: SessionKey): ReAskedQuestion | undefined {
    const reAsked = takeReAskedQuestion(key);
    if (!reAsked) return undefined;
    reAsked.isAnswerPending = true;
    rememberAnsweredMessages(key, reAsked, reAsked.messageId);
    return reAsked;
  }

  /**
   * A tap or a number took the question to answer it: the copy (`copyMessageId`, which a tap may know before the record does) and
   * the old message are going to carry that answer, so a second tap on either — from a stale view, while the first is still being
   * delivered — answers nothing and rewrites nothing.
   */
  function rememberAnsweredMessages(key: SessionKey, reAsked: ReAskedQuestion, copyMessageId: number | null): void {
    rememberEndedMessage(key, copyMessageId);
    rememberEndedMessage(key, reAsked.predecessorMessageId);
  }

  /**
   * @description The label of a taken question reached the agent: write `answer` as its result on its messages — the re-ask's
   * own if it is known (one that lands later ends the same way), and the predecessor if it has no result yet.
   */
  async function answerReAskedQuestion(key: SessionKey, reAsked: ReAskedQuestion, answer: string): Promise<void> {
    reAsked.isAnswerPending = false;
    reAsked.ending = { answer };
    await endReAskedQuestion(key, reAsked);
  }

  /**
   * A tap whose label reached no session leaves the question open: the record goes back, unless a newer one took its place.
   * Resolves whether it went back — when not, the tapped message is no longer the question that waits.
   */
  function putBackReAskedQuestion(key: SessionKey, reAsked: ReAskedQuestion): boolean {
    if (reAskedQuestions.has(keyToString(key))) return false;
    reAsked.ending = null;
    reAsked.isAnswerPending = false;
    reAskedQuestions.set(keyToString(key), reAsked);
    saveReAskedQuestion(key, reAsked);
    return true;
  }

  /**
   * Boot: a saved re-asked question whose conversation can still be resumed gets its buttons back (memory only, it is saved already).
   * A restart between the post of the copy and the edit of the old message leaves the old message without a note: it gets it now.
   */
  function restoreReAskedQuestion(key: SessionKey, saved: ReAskedQuestionRecord): void {
    const isPredecessorSettled = saved.predecessorMessageId === undefined || saved.predecessorMessageId === null || saved.isPredecessorClosed !== false;
    const reAsked: ReAskedQuestion = {
      question: saved.question,
      messageId: saved.messageId,
      predecessorMessageId: saved.predecessorMessageId ?? null,
      isPredecessorClosed: isPredecessorSettled,
      isPredecessorEditLanded: isPredecessorSettled,
      ending: null,
      isAnswerPending: false,
      sendPhase: 'finished',
      hasIdleResultRun: true,
    };
    reAskedQuestions.set(keyToString(key), reAsked);
    settleReAskedPredecessor(key, reAsked).catch((e) => console.error('[reAskedQuestion] settling the old message at boot failed:', e));
  }

  /**
   * Boot: a saved re-asked question that cannot be brought back (its conversation is gone, or a question waits beside it) ends:
   * its message — and the old message, if the restart left that without a note — is closed as unanswered, never left with buttons that
   * do nothing or would answer the wrong question, and the saved record is dropped. An unposted record names the old message itself.
   */
  function closeSavedReAskedQuestion(key: SessionKey, saved: ReAskedQuestionRecord): void {
    forgetSavedReAskedQuestion(key);
    const messageIds = [saved.messageId];
    if (saved.isPosted !== false && saved.predecessorMessageId != null && saved.isPredecessorClosed === false) messageIds.push(saved.predecessorMessageId);
    for (const messageId of messageIds) {
      closeReAskedMessage(key, messageId, saved.question, 'unanswered')
        .catch((e) => console.error('[reAskedQuestion] closing the saved question failed:', e));
    }
  }

  /**
   * @description Write the record's `ending` on its messages: the re-ask's own, if it is known, and the predecessor, if it has
   * no result yet (a re-ask that ends before it is posted ends the question where it waited). A copy that lands later is closed
   * by {@link postReAskedQuestion} with the same ending.
   */
  async function endReAskedQuestion(key: SessionKey, reAsked: ReAskedQuestion): Promise<void> {
    const ending = reAsked.ending;
    if (ending === null) return;
    if (reAsked.messageId !== null) await closeReAskedMessage(key, reAsked.messageId, reAsked.question, ending);
    if (reAsked.predecessorMessageId !== null && !reAsked.isPredecessorClosed) {
      reAsked.isPredecessorClosed = true;
      await closeReAskedMessage(key, reAsked.predecessorMessageId, reAsked.question, ending);
    }
  }

  /**
   * @description The re-asked question will not be tapped any more — its conversation ended (session closed or stopped,
   * `/quit`, `/quitall`, `/new`, leaving the folder, another conversation picked), a person wrote something else, or the
   * agent asked a newer question: forget it and close its message as unanswered — the question stays, the buttons go. In
   * the compaction's own phase the message that closes is the one the question waited in. A re-ask whose send is still in
   * flight has no message id yet: its ending is set, and the send closes the message when it lands. A question used by a
   * tap is no longer here, so its answer is never overwritten.
   */
  function closeReAskedQuestion(key: SessionKey): void {
    const reAsked = takeReAskedQuestion(key, 'unanswered');
    if (!reAsked) return;
    endReAskedQuestion(key, reAsked).catch((e) => console.error('[reAskedQuestion] close failed:', e));
  }

  /**
   * @description Post the RE-ASKED question (D1) with its option buttons — the record is in the map already, in its COMPACTING
   * phase, so a `reask_<idx>` tap that lands right after the send finds it and can forward the chosen label as a fresh
   * prompt. Its message id is recorded once the send resolves (and the record saved, unless a tap or an ending took it
   * meanwhile). Resolves that id — `null` when the send failed, and then there is no record either: nothing was posted that
   * a tap could be on.
   */
  async function postReAskedQuestion(key: SessionKey, text: string, reAsked: ReAskedQuestion): Promise<number | null> {
    reAsked.sendPhase = 'inFlight';
    const sentMessageId = await replyToThread(key, text, buildKeyboardExtra(buildReAskedQuestionKeyboard(reAsked.question)));
    reAsked.sendPhase = 'finished';
    const isStillKept = reAskedQuestions.get(keyToString(key)) === reAsked;
    if (sentMessageId === null) {
      if (isStillKept) dropReAskedQuestion(key);
      return null;
    }
    reAsked.messageId = sentMessageId;
    // The conversation ended (or a number answered) while the send was in flight: the message that landed ends the same way.
    if (reAsked.ending !== null) await endReAskedQuestion(key, reAsked);
    else if (isStillKept) saveReAskedQuestion(key, reAsked);
    // Taken to be answered (a tap or a number): the copy that landed is going to carry the answer.
    else rememberEndedMessage(key, sentMessageId);
    return sentMessageId;
  }

  /**
   * @description The topic's messages were deleted: the re-asked copy that went with them is posted again, or the next number typed would
   * answer a question nobody sees (TGC-108). A copy not posted yet needs nothing: the idle fire posts it.
   */
  async function showReAskedQuestionAgainWhenGone(key: SessionKey): Promise<void> {
    const reAsked = peekReAskedQuestion(key);
    if (!reAsked || reAsked.messageId === null) return;
    const text = buildReAskedQuestionText(reAsked.question);
    // Telegram has no call that asks for a message: an edit that changes nothing tells whether it is there.
    const probe = await editThreadMessageDetailed(key, reAsked.messageId, text, buildKeyboardExtra(buildReAskedQuestionKeyboard(reAsked.question)));
    // Answered or closed during the check (a voice note is worked on beside the topic's queue): nothing is left to ask.
    if (probe !== 'gone' || peekReAskedQuestion(key) !== reAsked) return;
    reAsked.messageId = null;
    await postReAskedQuestion(key, text, reAsked);
  }

  function buildReAskedQuestionKeyboard(question: OpenCodeQuestion): ReturnType<typeof buildQuestionOptionsKeyboard> {
    return buildQuestionOptionsKeyboard(question, (optionIndex) => `reask_${optionIndex}`);
  }

  /** The text of the re-asked question's message: the sentence that says it is asked again, then the question (its options are the buttons). */
  function buildReAskedQuestionText(question: OpenCodeQuestion): string {
    return [
      t('compactOnIdle.pendingQuestionReask'),
      question.header ? `${question.header}\n${question.question}` : question.question,
    ].join('\n\n');
  }

  /**
   * @description Boot: the bot stopped between the start of an idle compaction and the re-ask of its question, so `saved` names
   * the message the question waited in (its buttons off, no result yet). The question was rejected on the agent's side, and
   * nobody has had the chance to answer it — so, when the conversation can still be resumed, it is asked again NOW, by the very
   * post the idle fire makes, and the old message says so. A re-ask that cannot be sent ends the old message as unanswered, as
   * in the idle fire.
   */
  async function reAskInterruptedQuestion(key: SessionKey, saved: ReAskedQuestionRecord): Promise<void> {
    await withThreadLocale(key, async () => {
      const reAsked = startReAskedQuestion(key, saved.question, saved.messageId);
      reAsked.hasIdleResultRun = true;
      await postReAskedQuestion(key, buildReAskedQuestionText(saved.question), reAsked);
      await settleReAskedPredecessor(key, reAsked);
    });
  }

  /**
   * @description Post the idle-compaction outcome (D1/D2) as SEPARATE messages in
   * the §1.4 order: the short notice → the full summary (when `/compact_summary` is
   * on) or else the self-review section alone → the RE-ASKED question with its option buttons, LAST.
   *
   * The three used to be one joined message. They are split because the re-asked
   * question carries inline buttons the operator must be able to reach: glued behind
   * a full summary they end up buried under a wall of text, and a long summary does
   * not fit one Telegram message at all. The ORDER is what keeps the buttons the last
   * thing in the topic.
   *
   * `parts.noticeText` is `null` on a compaction failure (re-ask only, no notice).
   * No-op when there is nothing at all to say.
   *
   * The re-ask is posted only if its record is still kept: someone who wrote while the compaction ran, a conversation that
   * ended, or a number typed has ended it already, and then the old message has its result.
   */
  async function postIdleCompactionResult(
    key: SessionKey,
    parts: { noticeText: string | null; summary: string | null; instructionGaps: string | null },
    reAsked: ReAskedQuestion | null,
  ): Promise<void> {
    const questionText = reAsked ? buildReAskedQuestionText(reAsked.question) : null;

    // A tracker issue has no topic to narrate into (R6): the compaction and the stop stay silent there.
    if (!checkIsTelegramKey(key)) return;
    const plan = buildIdleCompactionNoticeParts({ ...parts, questionText });
    if (plan.notice) await replyToThread(key, plan.notice);
    if (plan.summary) await postCompactionSummary(key, plan.summary);
    if (plan.instructionGaps) await postCompactionInstructionGaps(key, plan.instructionGaps);
    if (!reAsked) return;
    // From here the re-ask is decided: a record taken meanwhile (a number typed) is not posted, and whoever puts it back finishes it.
    reAsked.hasIdleResultRun = true;
    if (plan.question && peekReAskedQuestion(key) === reAsked) await postReAskedQuestion(key, plan.question, reAsked);
    await settleReAskedPredecessor(key, reAsked);
  }

  /**
   * @description The old question message stays as the record. It says "asked again below" only once there IS a copy below — if
   * the re-ask could not be sent, nobody answered it and nobody will be asked again. An ending written on it already (a person
   * wrote, the conversation ended) stands, and so does the result of a number whose delivery is under way: that answer
   * writes it, or puts the question back and settles the predecessor again.
   */
  async function settleReAskedPredecessor(key: SessionKey, reAsked: ReAskedQuestion): Promise<void> {
    if (reAsked.ending !== null || reAsked.isAnswerPending || reAsked.predecessorMessageId === null || reAsked.isPredecessorClosed) return;
    reAsked.isPredecessorClosed = true;
    const isEdited = await closeReAskedMessage(key, reAsked.predecessorMessageId, reAsked.question, reAsked.messageId !== null ? 'askedAgain' : 'unanswered');
    if (!isEdited) return;
    // Saved only now, so a restart before the edit landed finds the old message unsettled and finishes it.
    reAsked.isPredecessorEditLanded = true;
    if (reAskedQuestions.get(keyToString(key)) === reAsked) saveReAskedQuestion(key, reAsked);
  }

  /**
   * @description A tap on a button of the question the idle compaction asked again (D1). The original request was rejected
   * on the agent's side during the compaction, so the chosen option's label is delivered to the (now compacted) conversation
   * as a FRESH prompt, not answered. Once it is delivered the re-asked message stays as the record: the question as asked,
   * the chosen answer in place of the buttons.
   */
  async function handleReAskedQuestionTap(ctx: Context, optionIndex: number): Promise<void> {
    // A topic member may answer the agent's question: this tap is one of the few they may make (the speaker gate, not the admin one).
    const speaker = await authoriseSpeaker(ctx);
    if (!speaker) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    const { key } = speaker;
    const tappedMessageId = getCallbackMessageId(ctx);
    const reAsked = peekReAskedQuestion(key);
    // A re-ask whose send has not returned has no message id, and when the old message has none either there is nothing to tell
    // the tapped message from an older copy by: no tap is taken until the id is known, and none is rewritten.
    if (reAsked !== undefined && reAsked.messageId === null && reAsked.predecessorMessageId === null) {
      await ctx.answerCbQuery(t('cb.no_pending_question'));
      return;
    }
    // The tap must be on the message of the question that waits now. A button left on an OLDER re-asked message (its close
    // failed, or it predates a restart) would answer the newer question with that question's own label: it answers nothing,
    // and its buttons come off. A re-ask whose send has not returned has no message id yet — the tap is on that message if
    // it is NEWER than the one the question waited in before (the re-ask is always posted after it); older ones are the stale ones.
    const isTappedMessageCurrent = reAsked !== undefined && (reAsked.messageId !== null
      ? reAsked.messageId === tappedMessageId
      : tappedMessageId !== null && reAsked.predecessorMessageId !== null && tappedMessageId > reAsked.predecessorMessageId);
    if (!isTappedMessageCurrent) {
      await ctx.answerCbQuery(t('cb.no_pending_question'));
      // A message that already carries a result (an answer a first tap is still delivering, a close that landed) is left as it is:
      // a second tap from a stale view must not rewrite it. Only a message the bot knows nothing about is closed here.
      if (tappedMessageId === null || checkIsEndedMessage(key, tappedMessageId)) return;
      rememberEndedMessage(key, tappedMessageId);
      // Not awaited: the edit waits its turn in the send pacer, and the next update of the topic waits for this handler. Marked
      // first, so two quick taps do not both close it; a close that did not land leaves live buttons that do nothing, so the
      // mark is taken back and the next tap tries again.
      closeOrphanQuestionMessage(key, tappedMessageId, getCallbackMessageText(ctx))
        .then((isClosed) => { if (!isClosed) forgetEndedMessage(key, tappedMessageId); })
        .catch((e) => {
          forgetEndedMessage(key, tappedMessageId);
          console.error('[reask] closing the tapped orphan failed:', e);
        });
      return;
    }
    const label = reAsked.question.options[optionIndex]?.label;
    if (!label) { await ctx.answerCbQuery(t('cb.invalid_option')); return; }
    // The question is taken before anything is awaited and put back if the label reaches no one: from here on it is this
    // tap's, so no other path can use it or close it under the answer.
    takeReAskedQuestion(key);
    const reAskedMessageId = reAsked.messageId ?? tappedMessageId;
    rememberAnsweredMessages(key, reAsked, reAskedMessageId);
    // The idle fire posts the re-asked question just BEFORE it stops the process, and a stopping process still reads as
    // active: a tap inside that window (or inside a start) is buffered like a typed prompt and replayed once a session is up.
    // The answer to a re-asked question wakes a sleeping conversation (L-D4) — the question is its own.
    if (!checkIsStarting(key) && !getThreadAdapter(key).checkIsActive(key) && !(await resumeSleepingSessionForPrompt(key))) {
      await returnReAskedQuestionAfterTap(key, reAsked, reAskedMessageId);
      await ctx.answerCbQuery(t('agent.no_session'));
      return;
    }
    // The closed question carries the whole label, so the toast may cut it; it is posted whole only if that close fails.
    const isLabelCut = await answerCallbackWithFittedText(ctx, label);
    // An answer to the agent's own question is never a request (S7), even delivered as a prompt. Routed at delivery,
    // not on the `checkIsStarting` read above: the stop may have ended during the toast, and a label buffered into its closed
    // window was never replayed.
    const outcome = await deliverLabel(key, label, true, speaker.role === 'talker' && ctx.from ? getTelegramTalkerContext(ctx.from) : undefined);
    // The label reached no session (the topic was told why): the question is still open, so are its buttons.
    if (outcome === 'noSession') {
      await returnReAskedQuestionAfterTap(key, reAsked, reAskedMessageId);
      return;
    }
    const isAnswerShown = reAskedMessageId !== null && await closeReAskedMessage(key, reAskedMessageId, reAsked.question, { answer: label });
    if (!isAnswerShown && isLabelCut) await replyToThread(key, label);
  }

  /**
   * @description A bare option NUMBER typed while the question the idle compaction asks again waits — for its re-ask (the
   * compaction runs: the buttons are off, the numbered options are still on screen) or for a tap — answers it, like a tap on
   * that option: the label goes to the agent as a fresh prompt and the answer is written under the question. Without this the
   * number would count as the person writing something else: the question would end «not answered» and the agent would get a
   * bare «2». Resolves whether the text was such a number (and was handled).
   */
  async function answerReAskedQuestionByNumber(key: SessionKey, text: string, messageContext?: MessageContext, arrival?: ArrivingInputTicket): Promise<boolean> {
    const reAsked = peekReAskedQuestion(key);
    if (!reAsked) return false;
    const route = getQuestionReplyRoute(text, reAsked.question);
    if (route.kind !== 'answer') return false;
    const label = route.labels[0];
    // Taken before anything is awaited, so no other path uses or closes it, but with no result written yet: the label may reach no
    // session, and a re-ask that lands meanwhile is left as it is until that is known.
    takeReAskedQuestionForAnswer(key);
    // A person wrote — the record is gone, so nothing is closed as «not answered».
    notePersonActivity(key);
    const outcome = await deliverLabel(key, label, false, messageContext, arrival);
    if (outcome === 'noSession') {
      const isPutBack = await returnReAskedQuestionAfterTap(key, reAsked, reAsked.messageId ?? reAsked.predecessorMessageId);
      if (isPutBack) await finishReAskAfterNumberFoundNoSession(key, reAsked);
      return true;
    }
    await answerReAskedQuestion(key, reAsked, label);
    return true;
  }

  /**
   * @description A typed number found no session and the question is open again. The idle fire decides about the re-ask once, and
   * it skips a record a number has taken (an answer was on its way): so what the fire left undone is done here, once it has run.
   *  - the fire has not run yet — it will post the re-ask itself, now that the record is back;
   *  - its send is in flight — the fire settles the old message when the copy lands;
   *  - the fire ran and sent nothing — the re-ask is posted now, and the old message points at it (or ends «not answered» if the
   *    send fails);
   *  - the copy is there already, the old message waiting for the answer's outcome — it says where the question went.
   */
  async function finishReAskAfterNumberFoundNoSession(key: SessionKey, reAsked: ReAskedQuestion): Promise<void> {
    if (!reAsked.hasIdleResultRun || reAsked.sendPhase === 'inFlight') return;
    if (reAsked.sendPhase === 'notStarted') {
      await withThreadLocale(key, () => postReAskedQuestion(key, buildReAskedQuestionText(reAsked.question), reAsked));
    }
    await settleReAskedPredecessor(key, reAsked);
    // A send that failed leaves nothing to answer: the question ended on the old message.
    if (reAsked.messageId === null && peekReAskedQuestion(key) === reAsked) dropReAskedQuestion(key);
  }

  /**
   * @description A tap on a re-asked question whose label reached no session leaves the question open: its record goes back.
   * Not when a newer re-ask has taken its place meanwhile — the tapped message is not the question that waits any more,
   * so it is closed as unanswered instead of keeping buttons that would answer the wrong question. Resolves whether it went back.
   */
  async function returnReAskedQuestionAfterTap(key: SessionKey, reAsked: ReAskedQuestion, messageId: number | null): Promise<boolean> {
    if (putBackReAskedQuestion(key, reAsked)) {
      // The answer did not happen: the message is an open question again, not one that carries a result.
      forgetEndedMessage(key, messageId);
      return true;
    }
    if (messageId !== null) await closeReAskedMessage(key, messageId, reAsked.question, 'unanswered');
    return false;
  }

  /**
   * @description F1: arm a "compact when the current turn finishes" request from
   * the agent's `compact_conversation` MCP tool. Returns a short status the tool
   * relays to the agent. Refuses when there is no active agent session (nothing to
   * compact). The drain (below) runs the plain compaction once the session idles.
   */
  function armDeferredCompaction(key: SessionKey): { ok: boolean; message: string } {
    const adapter = getThreadAdapter(key);
    if (!adapter.checkIsActive(key)) {
      return { ok: false, message: 'No active agent session in this topic — nothing to compact.' };
    }
    if (getThreadCompactRoute(key) === 'notSupported') {
      return { ok: false, message: 'This session type cannot be compacted.' };
    }
    deferredCompactionArmed.add(keyToString(key));
    scheduleDeferredCompactionPoll(key);
    return { ok: true, message: 'Compaction is armed — it will run automatically when this turn finishes.' };
  }

  function scheduleDeferredCompactionPoll(key: SessionKey): void {
    const kStr = keyToString(key);
    if (!deferredCompactionArmed.has(kStr)) return;
    if (deferredCompactionPollTimers.has(kStr)) return; // already polling
    const timer = setTimeout(() => {
      deferredCompactionPollTimers.delete(kStr);
      void withThreadLocale(key, () => tickDeferredCompaction(key));
    }, deferredCompactionPollMs);
    timer.unref?.();
    deferredCompactionPollTimers.set(kStr, timer);
  }

  async function tickDeferredCompaction(key: SessionKey): Promise<void> {
    const kStr = keyToString(key);
    if (!deferredCompactionArmed.has(kStr)) return;
    const adapter = getThreadAdapter(key);
    if (!adapter.checkIsActive(key)) {
      deferredCompactionArmed.delete(kStr);
      return;
    }
    // A background task that has just ended gets its own turn first, and the adapter refuses a compaction ahead of it.
    adapter.refreshWorkingState?.(key);
    if (adapter.checkIsBusy?.(key) || adapter.checkIsTurnOnItsWay?.(key)) {
      scheduleDeferredCompactionPoll(key); // still mid-turn — keep waiting
      return;
    }
    deferredCompactionArmed.delete(kStr);
    if (threadsCompacting.has(kStr)) return; // it is being compacted right now, which is what the agent asked for
    // §1.3: the agent only calls `compact_conversation` because the operator asked
    // it to, so the operator IS present and waiting — this compaction is narrated
    // exactly like the manual one (it used to post nothing at all). The shared body
    // also owns the `lastCompactionAt` stamp that keeps F2 from re-firing on top of
    // it, in this process or after a restart.
    await runNarratedCompaction(key, getThreadCompactRoute(key), 'compact-tool');
  }

  /**
   * @description The growth threshold of the `/compact_on_idle` command (typed value or preset button): regular topic → the
   * per-thread value; General topic → the instance-wide default. Read when the idle mark fires, so nothing is re-armed.
   */
  async function applyCompactGrowth(key: SessionKey, isGeneral: boolean, tokens: number): Promise<void> {
    const vars = { tokens: formatTokenCount(tokens) };
    if (isGeneral) {
      await getState().setCompactGrowthGlobalDefault(tokens);
      await replyToThread(key, t('compactOnIdle.setGrowthGlobal', vars));
      return;
    }
    await getState().setCompactGrowthOverride(key, tokens);
    await replyToThread(key, t('compactOnIdle.setGrowthThisTopic', vars));
  }

  /**
   * @description Shared core of the `/compact_on_idle` command + its inline
   * callback. Regular topic → the per-thread override; General topic → the
   * instance-wide default. Applies the toggle, confirms, and rechecks the
   * idle watchdog for a regular topic.
   */
  async function applyCompactOnIdle(key: SessionKey, isGeneral: boolean, enabled: boolean): Promise<void> {
    const stateWord = enabled ? t('compactOnIdle.on') : t('compactOnIdle.off');
    if (isGeneral) {
      await getState().setCompactOnIdleGlobalDefault(enabled);
      await replyToThread(key, t('compactOnIdle.setGlobal', { state: stateWord }));
      return;
    }
    await getState().setCompactOnIdleOverride(key, enabled);
    await replyToThread(key, t('compactOnIdle.setThisTopic', { state: stateWord }));
    armThreadIdleTimer(key, { isRealActivity: false });
    armUserIdleTimer(key, { isStaggered: false });
  }

  function getCompactionSettings(key: SessionKey): CompactionSettings {
    const defaults = readCompactionSettings();
    if (!checkIsTelegramKey(key) || checkIsGeneral(key)) return defaults;
    return {
      ...defaults,
      idleMinutes: getState().getCompactIdleMinutesOverride(key) ?? defaults.idleMinutes,
      contextCapTokens: getState().getCompactContextCapOverride(key) ?? defaults.contextCapTokens,
    };
  }

  /** Only General writes settings.json. A topic's full window is an explicit cap, not a reset. */
  async function applyCompactionSetting(key: SessionKey, change: Partial<CompactionSettingsFile>): Promise<void> {
    const isGeneral = checkIsGeneral(key);
    const isCapChange = change.contextCapTokens !== undefined;
    if (isGeneral) {
      const current = loadInstanceSettingsForUpdate(getSettingsPath()).compaction;
      const code = saveInstanceSettingsChange(getSettingsPath(), { compaction: { ...current, ...change } });
      if (code !== null) {
        await replyToThread(key, t('update.cmd.writeFailed', { path: getSettingsPath(), code }));
        return;
      }
      if (change.skillsGivenTwiceAlert !== undefined) {
        await replyToThread(key, t('compactOnIdle.setSkillsTwice', { state: change.skillsGivenTwiceAlert ? t('compactOnIdle.on') : t('compactOnIdle.off') }));
        return;
      }
      rearmAllUserIdleTimers(isCapChange);
    } else {
      if (change.idleMinutes !== undefined) await getState().setCompactIdleMinutesOverride(key, change.idleMinutes);
      if (change.contextCapTokens !== undefined) await getState().setCompactContextCapOverride(key, change.contextCapTokens);
      armUserIdleTimer(key, { isStaggered: false });
    }
    const picker = getCompactOnIdlePickerState(key, isGeneral);
    const line = isCapChange ? getCapLine(picker) : getTimerLine(picker);
    await replyToThread(key, isGeneral ? t('compactOnIdle.appliedForAll', { line }) : `✅ ${line}`);
  }

  function getCompactOnIdlePickerState(key: SessionKey, isGeneral: boolean): CompactOnIdlePickerState {
    const state = getState();
    const name = isGeneral ? claudeJsonStreamAdapterName : getThreadAdapter(key).name;
    return {
      showsTimer: name === claudeJsonStreamAdapterName || name === openCodeAdapterName,
      showsCap: checkIsJsonStreamBackend(name),
      isOpenCode: name === openCodeAdapterName,
      compactionSettings: getCompactionSettings(key),
      isIdleEnabled: isGeneral ? state.getCompactOnIdleGlobalDefault() : state.checkIsCompactOnIdleEnabled(key),
      growthTokens: isGeneral ? state.getCompactGrowthGlobalDefault() : state.getCompactGrowthTokens(key),
      isSummaryEnabled: isGeneral ? state.getCompactSummaryGlobalDefault() : state.checkIsCompactSummaryEnabled(key),
      isSelfReviewEnabled: isGeneral ? state.getCompactSelfReviewGlobalDefault() : state.checkIsCompactSelfReviewEnabled(key),
      own: {
        enabled: !isGeneral && state.getCompactOnIdleOverride(key) !== undefined,
        timer: !isGeneral && state.getCompactIdleMinutesOverride(key) !== undefined,
        growth: !isGeneral && state.getCompactGrowthOverride(key) !== undefined,
        cap: !isGeneral && state.getCompactContextCapOverride(key) !== undefined,
        summary: !isGeneral && state.getCompactSummaryOverride(key) !== undefined,
        selfReview: !isGeneral && state.getCompactSelfReviewOverride(key) !== undefined,
      },
    };
  }

  function getSettingLine(line: string, isOwn: boolean): string {
    return isOwn ? t('compactOnIdle.ownLine', { line }) : line;
  }

  function getTimerLine(picker: CompactOnIdlePickerState): string {
    const minutes = picker.compactionSettings.idleMinutes;
    return getSettingLine(minutes ? t('compactOnIdle.idleMinutesLine', { minutes }) : t('compactOnIdle.idleMinutesOffLine'), picker.own.timer);
  }

  function getCapLine(picker: CompactOnIdlePickerState): string {
    const cap = getDisplayedCap(picker);
    return getSettingLine(cap === null ? t('compactOnIdle.contextCapAutoLine') : t('compactOnIdle.contextCapLine', { tokens: formatCompactionTokens(cap) }), picker.own.cap);
  }

  /** Lines follow the keyboard. The explanation distinguishes sleeping Claude from backends with no idle stop. */
  function buildCompactOnIdleTitle(isGeneral: boolean, picker: CompactOnIdlePickerState): string {
    const { own, isIdleEnabled, showsTimer, showsCap, compactionSettings } = picker;
    const tokens = formatCompactionTokens(picker.growthTokens);
    const isTimed = showsTimer && compactionSettings.idleMinutes > 0;
    const isSleepingClaude = showsTimer && showsCap;
    const note = isSleepingClaude
      ? !isIdleEnabled ? 'compactOnIdle.noteClaudeOff' : isTimed ? 'compactOnIdle.noteClaudeTimer' : 'compactOnIdle.noteClaudeNoTimer'
      : !isIdleEnabled ? 'compactOnIdle.noteOtherOff' : isTimed ? 'compactOnIdle.noteOtherTimer' : 'compactOnIdle.noteOtherNoTimer';
    const heading = t(isGeneral ? 'compactOnIdle.titleGeneral' : 'compactOnIdle.title', { state: t(isIdleEnabled ? 'compactOnIdle.on' : 'compactOnIdle.off') });
    const lines = [
      showsTimer && getTimerLine(picker),
      getSettingLine(t('compactOnIdle.growthLine', { tokens }), own.growth),
      showsCap ? getCapLine(picker) : picker.isOpenCode && t('compactOnIdle.contextCapClaudeOnlyLine'),
      getSettingLine(t('compactOnIdle.summaryLine', { state: t(picker.isSummaryEnabled ? 'compactOnIdle.yes' : 'compactOnIdle.no') }), own.summary),
      getSettingLine(t('compactOnIdle.selfReviewLine', { state: t(picker.isSelfReviewEnabled ? 'compactOnIdle.yes' : 'compactOnIdle.no') }), own.selfReview),
      isGeneral && t('compactOnIdle.skillsTwiceLine', { state: t(compactionSettings.isSkillsGivenTwiceAlertEnabled ? 'compactOnIdle.on' : 'compactOnIdle.off') }),
    ];
    const notes = [
      isIdleEnabled && isTimed && t('compactOnIdle.noteTimerStart'),
      t(note, { tokens }),
      showsCap && t(getDisplayedCap(picker) === null ? 'compactOnIdle.noteCapAuto' : 'compactOnIdle.noteCap'),
      t('compactOnIdle.noteGrowth'),
      isGeneral && t('compactOnIdle.noteGeneral'),
    ];
    return [getSettingLine(heading, own.enabled), lines.filter(Boolean).join('\n'), notes.filter(Boolean).join('\n')].join('\n\n');
  }

  /**
   * @description A tap on the `/compact_on_idle` picker — either row. `apply` writes
   * the setting and posts its confirmation; the picker — its text, whose lines name the settings, and its keyboard — is then re-rendered
   * from the stored state, so the ✓ and every figure shown are right.
   */
  async function handleCompactOnIdleCallback(
    ctx: Context,
    apply: (key: SessionKey, isGeneral: boolean) => Promise<void>,
  ): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    const isGeneral = checkIsGeneral(key);
    if (!isGeneral && getThreadCompactRoute(key) === 'notSupported') {
      await ctx.answerCbQuery(t('compactOnIdle.unsupported'));
      return;
    }
    // Answer the tap BEFORE the confirmation: it waits in the paced send queue, which under a 429 can
    // outlive the callback, and a late answer throws — skipping the keyboard re-render below.
    await ctx.answerCbQuery();
    await withThreadLocale(key, () => apply(key, isGeneral));
    // Re-render the picker, its text with it: the lines say the threshold and the switches, and must not keep the old ones under a ✓ that moved.
    const pickerMessageId = getCallbackMessageId(ctx);
    if (pickerMessageId !== null) {
      await withThreadLocale(key, async () => {
        const picker = getCompactOnIdlePickerState(key, isGeneral);
        await editThreadMessage(key, pickerMessageId, buildCompactOnIdleTitle(isGeneral, picker), buildCompactOnIdleKeyboard(picker, isGeneral));
      });
    }
  }

  /**
   * @description Apply the `/compact_summary` setting and RETURN the confirmation
   * text — the single write path behind the command, its picker buttons and the
   * summary row of the `/compact_on_idle` picker, so they can never drift. Regular topic → the per-thread override; General topic →
   * the instance-wide default.
   *
   * Nothing to arm or cancel afterwards (unlike `/compact_on_idle`, which owns a
   * timer): the toggle is read at the moment a compaction finishes.
   */
  async function applyCompactSummary(key: SessionKey, isGeneral: boolean, enabled: boolean): Promise<string> {
    const stateWord = enabled ? t('compactSummary.on') : t('compactSummary.off');
    if (isGeneral) {
      await getState().setCompactSummaryGlobalDefault(enabled);
      return t('compactSummary.setGlobal', { state: stateWord });
    }
    await getState().setCompactSummaryOverride(key, enabled);
    return t('compactSummary.setThisTopic', { state: stateWord });
  }

  /** Build the `/compact_summary` picker keyboard (Enable / Disable, ✓ on current). */
  function buildCompactSummaryKeyboard(isEnabled: boolean) {
    return Markup.inlineKeyboard([
      Markup.button.callback(getCheckedLabel(t('compactSummary.enableButton'), isEnabled), 'csum_on'),
      Markup.button.callback(getCheckedLabel(t('compactSummary.disableButton'), !isEnabled), 'csum_off'),
    ]);
  }

  /**
   * @description `/compact_summary` picker button. A REPEATED-USE picker, so it
   * re-renders its keyboard in place (the ✓ follows the new state) rather than being
   * consumed into a keyboard-less confirmation — mirrors `coi_on`/`coi_off`.
   */
  async function handleCompactSummaryCallback(ctx: Context, enabled: boolean): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    const isGeneral = checkIsGeneral(key);
    // Answered first for the reason given in `handleCompactOnIdleCallback`.
    await ctx.answerCbQuery();
    await withThreadLocale(key, async () => {
      await replyToThread(key, await applyCompactSummary(key, isGeneral, enabled));
    });
    const pickerMessageId = getCallbackMessageId(ctx);
    if (pickerMessageId !== null) await editThreadKeyboard(key, pickerMessageId, buildCompactSummaryKeyboard(enabled).reply_markup, 'csum_cb');
  }

  /**
   * @description Make the hook and plugin flags of `key`'s agent sessions — the current ones and the parked ones — say what
   * `/compact_self_review` resolves to for its topic. Called when the setting changes for the topic and when a session starts, so
   * the CLI's and OpenCode's own compactions — which read the flag inside the agent's process — follow the setting of the
   * session they run in.
   */
  function syncThreadCompactSelfReviewFlags(key: SessionKey): void {
    syncCompactSelfReviewFlags([{ ...getState().getAgentSessionIds(key), isEnabled: getState().checkIsCompactSelfReviewEnabled(key) }], compactSelfReviewFlagDirs);
    syncCompactSelfReviewOfLiveSessions();
  }

  /**
   * @description {@link syncThreadCompactSelfReviewFlags} for every thread, and the Claude flags no OFF topic owns any more are
   * removed (a session a topic left, a topic that is gone): at boot, and when the General default changes.
   */
  function syncAllCompactSelfReviewFlags(): void {
    const sessions = getState().listAgentSessionIds().map(({ key, claudeSessionIds, opencodeSessionIds }) => ({
      claudeSessionIds,
      opencodeSessionIds,
      isEnabled: getState().checkIsCompactSelfReviewEnabled(key),
    }));
    syncCompactSelfReviewFlags(sessions, compactSelfReviewFlagDirs);
    pruneStaleClaudeCompactSelfReviewFlags(sessions, compactSelfReviewFlagDirs.claudeOffDir);
    syncCompactSelfReviewOfLiveSessions();
  }

  /**
   * @description Apply the `/compact_self_review` setting and RETURN the confirmation text — the single write path behind the
   * command, its picker buttons and the self-review row of the `/compact_on_idle` picker. Regular topic → the per-thread
   * override; General → the instance-wide default. The flags the compactions of the agent's own process read are brought in
   * step with it before the confirmation goes out.
   */
  async function applyCompactSelfReview(key: SessionKey, isGeneral: boolean, enabled: boolean): Promise<string> {
    const stateWord = enabled ? t('compactSelfReview.on') : t('compactSelfReview.off');
    if (isGeneral) {
      await getState().setCompactSelfReviewGlobalDefault(enabled);
      syncAllCompactSelfReviewFlags();
      return t('compactSelfReview.setGlobal', { state: stateWord });
    }
    await getState().setCompactSelfReviewOverride(key, enabled);
    syncThreadCompactSelfReviewFlags(key);
    return t('compactSelfReview.setThisTopic', { state: stateWord });
  }

  /** Build the `/compact_self_review` picker keyboard (Enable / Disable, ✓ on current). */
  function buildCompactSelfReviewKeyboard(isEnabled: boolean) {
    return Markup.inlineKeyboard([
      Markup.button.callback(getCheckedLabel(t('compactSelfReview.enableButton'), isEnabled), 'csr_on'),
      Markup.button.callback(getCheckedLabel(t('compactSelfReview.disableButton'), !isEnabled), 'csr_off'),
    ]);
  }

  /** `/compact_self_review` picker button. A REPEATED-USE picker, so it re-renders its keyboard in place, like `csum_on` / `csum_off`. */
  async function handleCompactSelfReviewCallback(ctx: Context, enabled: boolean): Promise<void> {
    const key = await authoriseContext(ctx);
    if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
    const isGeneral = checkIsGeneral(key);
    // Answered first for the reason given in `handleCompactOnIdleCallback`.
    await ctx.answerCbQuery();
    await withThreadLocale(key, async () => {
      await replyToThread(key, await applyCompactSelfReview(key, isGeneral, enabled));
    });
    const pickerMessageId = getCallbackMessageId(ctx);
    if (pickerMessageId !== null) await editThreadKeyboard(key, pickerMessageId, buildCompactSelfReviewKeyboard(enabled).reply_markup, 'csr_cb');
  }

  /** Wait for `work`, but no longer than `maxMs`: past that it goes on by itself, and its failure is logged. */
  async function waitAtMost(work: Promise<void>, maxMs: number): Promise<void> {
    const waitEnd = new AbortController();
    const limit = sleep(maxMs, waitEnd.signal).then(() => {
      work.catch((error: unknown) => console.error('[compact] a compaction that went on by itself failed:', error));
    });
    try {
      await Promise.race([work, limit]);
    } finally {
      waitEnd.abort();
    }
  }

  function registerCompactionCommands(): void {
    // `/compact` — shrink the agent's context. BOT-OWNED, because "forward the text
    // and hope" only works for a backend that parses slash commands itself: OpenCode's
    // prompt transport does not, so the literal `/compact` used to reach the model as
    // an ordinary prompt and burn a whole turn without compacting anything. The
    // three-way decision is the pure `getCompactCommandRoute`.
    command('compact', async (_ctx, key) => {
      const route = getThreadCompactRoute(key);

      // A raw shell has no context to compact — and typing `/compact` into it would
      // just run a meaningless command. Answered from the route HERE rather than from
      // the seam's own `notSupported` result, because the seam checks session liveness
      // first: a terminal topic with no live shell would otherwise be told to start an
      // agent instead of that the backend cannot be compacted.
      if (route === 'notSupported') {
        await replyToThread(key, t('compact.unsupported_backend', { label: getThreadAdapter(key).label }));
        return;
      }

      // A sleeping conversation is woken first (L-D4): the compaction runs on its own context.
      const wakeNotice = await wakeSleepingSession(key);
      if (wakeNotice) await replyToThread(key, wakeNotice);

      // EXECUTION goes through the shared seam (which also carries the D3 summary
      // guidance). Dispatching inline here instead was a real defect: only
      // `runThreadCompaction` adds the thread to `threadsCompacting`, so the summary the
      // manual compaction produced counted as a TURN, pushing `lastTurnEndAt` back ahead
      // of the compaction stamp — and one idle window later the watchdog compacted an
      // already-compacted context.
      const compaction = runNarratedCompaction(key, route, 'compact');
      if (getThreadAdapter(key).name === openCodeAdapterName) await waitAtMost(compaction, openCodeCompactHoldMs);
      else await compaction;
    });

    // `/compact_on_idle` — toggle auto-compaction after ~55 min idle. Regular topic
    // → per-thread override; General → the instance-wide default. Bare → a picker:
    // Timer, cap, growth, Enable/Disable, plus a row for the `/compact_summary` setting, which
    // is what decides whether an idle compaction ends in one line or with the whole
    // summary, and one for `/compact_self_review` (the self-review section; ✓ on current). Available in sleeping topics too.
    command('compact_on_idle', async (_ctx, key, parsed) => {
      const arg = parsed.args.join(' ').toLowerCase();
      const isGeneral = checkIsGeneral(key);

      // Only a raw shell, with no context to compact, is refused — like `/compact_summary`: the threshold and the toggles are read when
      // the idle mark fires, so they are as meaningful in a sleeping topic (a json-stream one is asleep most of the time) as in a live one.
      if (!isGeneral && getThreadCompactRoute(key) === 'notSupported') {
        await replyToThread(key, t('compactOnIdle.unsupported'));
        return;
      }

      if (arg === 'on' || arg === 'off') {
        await applyCompactOnIdle(key, isGeneral, arg === 'on');
        return;
      }

      // Anything else typed is the growth threshold (`50000`, `50k`); a word that is no number is refused, never shown as a picker.
      if (arg !== '') {
        const tokens = parseCompactGrowthTokens(arg);
        if (tokens === null) {
          await replyToThread(key, t('compactOnIdle.growthInvalid', { max: formatTokenCount(maxCompactGrowthTokens) }));
          return;
        }
        await applyCompactGrowth(key, isGeneral, tokens);
        return;
      }

      const picker = getCompactOnIdlePickerState(key, isGeneral);
      await replyToThread(key, buildCompactOnIdleTitle(isGeneral, picker), buildCompactOnIdleKeyboard(picker, isGeneral));
    });

    // `/compact_summary` — toggle writing the agent's FULL compaction summary into the
    // topic. Regular topic → per-thread override; General → the instance-wide default.
    // Bare → an Enable/Disable picker (✓ on current). Deliberately NOT gated on an
    // active session (unlike `/compact_on_idle`, which arms a timer): this one is read
    // when a compaction finishes, so setting it in a quiet or not-yet-started topic is
    // meaningful. Only a raw shell is refused — it has no context to compact.
    command('compact_summary', async (_ctx, key, parsed) => {
      const arg = parsed.args.join(' ').toLowerCase();
      const isGeneral = checkIsGeneral(key);

      if (!isGeneral && getThreadCompactRoute(key) === 'notSupported') {
        await replyToThread(key, t('compactSummary.unsupported'));
        return;
      }

      if (arg === 'on' || arg === 'off') {
        await replyToThread(key, await applyCompactSummary(key, isGeneral, arg === 'on'));
        return;
      }

      const isEnabled = isGeneral
        ? getState().getCompactSummaryGlobalDefault()
        : getState().checkIsCompactSummaryEnabled(key);
      const stateWord = isEnabled ? t('compactSummary.on') : t('compactSummary.off');
      const title = isGeneral
        ? t('compactSummary.titleGeneral', { state: stateWord })
        : t('compactSummary.title', { state: stateWord });
      await replyToThread(key, title, buildCompactSummaryKeyboard(isEnabled));
    });

    // `/compact_self_review` — toggle the self-review section of a compaction summary: whether the agent is asked for it
    // (every kind of compaction, the CLI's and OpenCode's own included) and whether the bot posts it. Regular topic →
    // per-thread override; General → the instance-wide default. ON by default. Bare → an Enable/Disable picker (✓ on
    // current). Like `/compact_summary` it is read when a compaction runs, so it is not gated on an active session; only a
    // raw shell, with no context to compact, is refused.
    command('compact_self_review', async (_ctx, key, parsed) => {
      const arg = parsed.args.join(' ').toLowerCase();
      const isGeneral = checkIsGeneral(key);

      if (!isGeneral && getThreadCompactRoute(key) === 'notSupported') {
        await replyToThread(key, t('compactSelfReview.unsupported'));
        return;
      }

      if (arg === 'on' || arg === 'off') {
        await replyToThread(key, await applyCompactSelfReview(key, isGeneral, arg === 'on'));
        return;
      }

      const isEnabled = isGeneral
        ? getState().getCompactSelfReviewGlobalDefault()
        : getState().checkIsCompactSelfReviewEnabled(key);
      const stateWord = isEnabled ? t('compactSelfReview.on') : t('compactSelfReview.off');
      const title = isGeneral
        ? t('compactSelfReview.titleGeneral', { state: stateWord })
        : t('compactSelfReview.title', { state: stateWord });
      await replyToThread(key, title, buildCompactSelfReviewKeyboard(isEnabled));
    });
  }

  function registerCompactionCallbacks(): void {
    bot.action('coi_on', (ctx) => handleCompactOnIdleCallback(ctx, (key, isGeneral) => applyCompactOnIdle(key, isGeneral, true)));

    bot.action('coi_off', (ctx) => handleCompactOnIdleCallback(ctx, (key, isGeneral) => applyCompactOnIdle(key, isGeneral, false)));

    bot.action(new RegExp(`^${growthButtonPrefix}(\\d+)$`), (ctx) => {
      const tokens = Number(ctx.match[1]);
      // Only a preset the picker offers: a stale or forged value changes nothing.
      return handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
        if (compactGrowthPresetTokens.includes(tokens)) await applyCompactGrowth(key, isGeneral, tokens);
      });
    });

    // Check both the preset and the current backend: an old keyboard can outlive an adapter switch.
    bot.action(new RegExp(`^${idleMinutesButtonPrefix}(\\d+)$`), (ctx) => {
      const minutes = Number(ctx.match[1]);
      return handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
        if (getCompactOnIdlePickerState(key, isGeneral).showsTimer && (minutes === noValueButtonNumber || userIdleCompactionMinutePresets.includes(minutes))) await applyCompactionSetting(key, { idleMinutes: minutes });
      });
    });

    bot.action(new RegExp(`^${contextCapButtonPrefix}(\\d+)$`), (ctx) => {
      const tokens = Number(ctx.match[1]);
      return handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
        if (!getCompactOnIdlePickerState(key, isGeneral).showsCap) return;
        if (tokens === (isGeneral ? noValueButtonNumber : maxContextCapTokens) || contextCapPresetTokens.includes(tokens)) {
          await applyCompactionSetting(key, { contextCapTokens: tokens === noValueButtonNumber ? null : tokens });
        }
      });
    });

    bot.action('coi_same', (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      if (isGeneral || !Object.values(getCompactOnIdlePickerState(key, false).own).some(Boolean)) return;
      await getState().clearCompactionOverrides(key);
      armThreadIdleTimer(key, { isRealActivity: false });
      armUserIdleTimer(key, { isStaggered: false });
      syncThreadCompactSelfReviewFlags(key);
      await replyToThread(key, t('compactOnIdle.setSameAsGeneral'));
    }));

    bot.action('coi_sum_on', (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      await replyToThread(key, await applyCompactSummary(key, isGeneral, true));
    }));

    bot.action('coi_sum_off', (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      await replyToThread(key, await applyCompactSummary(key, isGeneral, false));
    }));

    bot.action('coi_sr_on', (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      await replyToThread(key, await applyCompactSelfReview(key, isGeneral, true));
    }));

    bot.action('coi_sr_off', (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      await replyToThread(key, await applyCompactSelfReview(key, isGeneral, false));
    }));

    // Instance-wide: General only, a tap from a topic is a stale or forged one.
    bot.action(skillsTwiceOnButtonData, (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      if (isGeneral) await applyCompactionSetting(key, { skillsGivenTwiceAlert: true });
    }));

    bot.action(skillsTwiceOffButtonData, (ctx) => handleCompactOnIdleCallback(ctx, async (key, isGeneral) => {
      if (isGeneral) await applyCompactionSetting(key, { skillsGivenTwiceAlert: false });
    }));

    bot.action('csum_on', (ctx) => handleCompactSummaryCallback(ctx, true));

    bot.action('csum_off', (ctx) => handleCompactSummaryCallback(ctx, false));

    bot.action('csr_on', (ctx) => handleCompactSelfReviewCallback(ctx, true));

    bot.action('csr_off', (ctx) => handleCompactSelfReviewCallback(ctx, false));

    bot.action(/^reask_(\d+)$/, (ctx) => handleReAskedQuestionTap(ctx, parseInt(ctx.match[1], 10)));
  }

  return {
    getCompactionSettings,
    checkIsThreadCompacting,
    noteThreadActivity,
    notePersonClock,
    noteThreadTurnContext,
    markThreadTurnProducedOutput,
    postOwnCompactionInstructionGaps,
    noteSkillsGivenTwice,
    narrateRecoveredCompaction,
    syncThreadCompactSelfReviewFlags,
    syncAllCompactSelfReviewFlags,
    routeStreamedCompactionSummaryTail,
    clearThreadCompaction,
    noteCompactionStoppedByPerson,
    clearThreadIdleWork,
    checkIsIdleWorkArmed,
    compactBeforeSleep,
    compactAndStopForPause,
    rearmThreadIdleTimer,
    armDeferredCompaction,
    checkIsDeferredCompactionArmed,
    threadsCompacting,
    answerReAskedQuestionByNumber,
    reAskInterruptedQuestion,
    restoreReAskedQuestion,
    closeSavedReAskedQuestion,
    closeReAskedQuestion,
    showReAskedQuestionAgainWhenGone,
    registerCompactionCommands,
    registerCompactionCallbacks,
  };
}
