import { Telegraf, Markup, type Context, type NarrowedContext } from 'telegraf';
import { message } from 'telegraf/filters';
import type { Update, Message, User } from 'telegraf/typings/core/types/typegram';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

import {
  getAdapter,
  getOpenCodeProfileAdapter,
  registerOpenCodeProfileReader,
  removeOpenCodeAccount,
  getThreadAdapter,
  getThreadAdapterNameRaw,
  setThreadAdapter,
  getAvailableAdapters,
  getDefaultClaudeBackendName,
  registerAdapterEventHandlers,
  registerDisplayPrefsReader,
  registerSeenWatermarkWriter,
  registerJsonStreamTailWriter,
  registerSessionLaunchDefaultsReader,
  registerClaudeConfigDirReader,
  registerClaudeRateLimitSink,
  registerClaudeTurnCostSink,
  registerOpenCodeServerUpBudgetMs,
  registerPendingWorkHoldMs,
  registerThreadLocaleReader,
  stopAllAdaptersFor as sweepAdapters,
  stopAndWaitAllAdaptersFor as sweepAdaptersAndWait,
  getKnownAdapterNames,
  checkIsClaudeBackend,
  checkIsSameConversationSwitch,
  resolveClaudeBackendName,
  resolveStartAdapterName,
  parseClaudeBackendArg,
  getClaudeModeAction,
} from './adapters/createAdapter';
import { ClaudeJsonStreamAdapter } from './adapters/claudeJsonStreamAdapter';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName, claudeTmuxAdapterName, checkIsJsonStreamBackend, openCodeAdapterName, terminalAdapterName } from './adapters/adapterNames';
import { checkShouldPostReattachRecap, formatReattachRecap } from './resumeContext';
import type { AgentAdapter, AgentRuntimeInfo, AgentSession, DisplayVerbosityMode, OutputTransport, PendingQuestionState, AgentApiErrorClass, AgentAuthErrorReason, LimitEpisodeMarker, OpenCodeQuestion, RecentTurn, ResumeSessionOptions, SeenWatermark, SendInputOptions, SubagentStatusEvent, ThinkingEvent, ToolResultEvent, TurnEndedEvent } from './types';
import { checkIsMidTurnAnswerWatched, midTurnAnswerReminderPrompt } from './utils/midTurnAnswerWatch';
import type { PlatformId, SessionKey } from './sessionKey';
import { createOutputTransport } from './connectors/telegram/output/createOutputTransport';
import { keyToString, keyFromString, tryKeyFromString } from './sessionKey';
import {
  checkIsTelegramKey,
  getTelegramChatId,
  getTelegramThreadId,
  makeTelegramKey,
} from './connectors/telegram/sessionKeyCodec';
// Arms the Jira key codec: a Jira conversation's key read back from `state.json`
// or a tmux / json-stream name must decode in every boot mode.
import './connectors/jira/sessionKeyCodec';
import { checkSessionPickAction } from './sessionPick';
import { ClaudeCliAdapter, getClaudeReplyRoute, getClaudeTranscriptPath } from './adapters/claudeCliAdapter';
import { listSavedOpenCodeModelPicks, type OpenCodePendingQuestion } from './adapters/openCodeAdapter';
import { TerminalAdapter } from './adapters/terminalAdapter';
import {
  buildClosedQuestionPlainText,
  buildClosedQuestionText,
  buildQuestionBodyLines,
  buildQuestionBodyLinesPlain,
  recordAnswerAndAdvance,
  migratePendingQuestionState,
  getQuestionReplyRoute,
  type QuestionClosing,
  type QuestionEnd,
} from './openCodeQuestionFlow';
import { checkShouldRepostPendingQuestion } from './pendingQuestionRepost';
import { createQuestionSetAside } from './connectors/telegram/commands/questionSetAside';
import { resolveQuestionWait } from './utils/questionWaitPlan';
import { getOwnerRenameOutcome, indicatorBootWaveDelayMs, indicatorMinRenameGapMs, indicatorSettleMs, indicatorSweepIntervalMs, resolveTopicStatusPrefs, type TopicStatusInputs } from './utils/topicIndicatorPlan';
import { createTopicIndicator } from './connectors/telegram/topicIndicator';
import { installFirstUpdateBatchNote } from './connectors/telegram/firstUpdateBatchNote';
import { readWaitingTopicRenames } from './connectors/telegram/waitingTopicRenames';
import { getTopicStatusInputs } from './utils/topicIndicatorSources';
import { getRunningWorkerWatches, type TopicWorkers } from './scheduler/workerWatch';
import {
  enqueueSend,
  sendUnpaced,
  checkIsRateLimited,
  getRateLimitRemainingMs,
  getActiveChatRateSummaries,
  formatRateSummaryLine,
  enterShutdownDrain,
  drainPendingSends,
  shutdownDrainMaxMs,
  configureGlobalSendInterval,
  configureSendOperationDeadline,
  checkIsSendOutcomeUnknownError,
  type ShutdownDrainVerdict,
} from './rateLimiter';
import { formatTestTimingsBootLine, parseTestTimings, testTimingsEnvName } from './testTimings';
import { checkIsAccountsNoteCarried, createLimitNotes, getAccountsNoteQuietMs, type LimitNotes } from './limitNotes/service';
import { LimitNotesEngine } from './limitNotes/engine';
import { appendLimitNote, stripLimitNote } from './limitNotes/noteText';
import { defaultLimitNoteWindows, type LimitNoteWindows } from './limitNotes/plan';
import { getLimitReminderIntervalMs, resolveLimitRemindersMinutes } from './limitNotes/reminderChoices';
import {
  stopOpenCodeServer,
  ensureOpenCodeServer,
  checkIsInstalled,
  checkIsOpenCodeExternalHost,
} from './installManager';
import {
  buildReadinessReport,
  buildStartupStatusText,
  checkShouldSendStartupStatus,
  resolveStartupTargets,
  type BotAdminRights,
  type ReadinessFacts,
  type StartupTarget,
} from './utils/startupReadiness';
import { formatDoctorLine, getPrivacyDoctorLine, type DoctorLine } from './utils/doctorLine';
import { formatGroupWelcome } from './connectors/telegram/groupWelcome';
import {
  getNativeWindowsConsoleLine,
  getNativeWindowsDoctorLine,
  getNativeWindowsGeneralNotice,
} from './utils/nativeWindows';
import { getStateStore, KeyLock, resolveDataDir, type ParkedSession, type StateStore } from './state';
import { appendDiagLog } from './diagLog';
import { releaseLock } from './instanceLock';
import { gracefulShutdown } from './shutdown';
import {
  createUpdateDispatcher,
  installUpdateDispatcher,
  getUpdateQueueKey,
} from './connectors/telegram/updateDispatcher';
import { classifyBoot } from './bootClassifier';
import { defaultLocale, formatLanguageDisplay, getActiveLang, getLocaleEndonym, localeCodes, normalizeLocale, runWithLocale, t, type Locale } from './i18n';
import { buildLanguagePicker, languageAutoCallback } from './connectors/telegram/languagePicker';
import {
  applyProcessTimezone,
  checkIsApplicableTimezone,
  checkIsFixedOffsetZone,
  formatZoneNow,
  formatZoneNowWithDate,
  getCanonicalTimezone,
  getEffectiveTimezone,
  getHostTimezone,
} from './utils/timezone';
import {
  buildTimezoneRegionPicker,
  buildTimezoneZonePicker,
  getTimezoneAt,
  regionPageCallbackRe,
  timezoneAutoCallback,
  timezonePickerBackCallback,
  zonePickCallbackRe,
} from './connectors/telegram/timezonePicker';
import { recomputeSchedulesForTimezoneChange } from './scheduler/timezoneRecompute';
import { validateSubdir, resolveBoundWorkDir, BindError, findAutobindSubdir } from './validation';
import { BIND_PAGE_SIZE, bindCreateFolderCallback, bindLeaveCurrentCallback, bindPageNoopCallback, buildBindKeyboard, checkIsBindPickerExtra } from './connectors/telegram/bindPicker';
import { OpenBindMessages } from './connectors/telegram/openBindMessages';
import { stripStaleKeyboards, sweepOpenBindMessages } from './connectors/telegram/bindSweep';
import { buildTopicLink, createTopicCommand, type WorkFolderResult } from './connectors/telegram/commands/topicCommand';
import { getCallbackMessageId } from './connectors/telegram/commands/callbackMessage';
import { answerCallbackQuerySafely } from './connectors/telegram/commands/callbackToast';
import { formatSharedTopicList, type SharedTopic } from './connectors/telegram/bindingWelcome';
import { BindPickerClaims } from './connectors/telegram/bindPickerClaims';
import { getAutoBindTopicName, getFreshPendingTopicName, getTrustedPendingTopicName, type PendingTopicName } from './connectors/telegram/pendingTopicName';
import { getForumTopicCreatedAction } from './connectors/telegram/forumTopicCreated';
import {
  getDisconnectPickerKeysForThread,
} from './utils/providerDisconnectPlan';
import { validateNewFolderName, NewFolderNameError } from './folderName';
import {
  resolveThreadKeyForMode,
  type RouteInput,
  checkIsDmThreadKey,
  resolvePairingCandidate,
  getPairingRefusal,
  checkIsChatMode,
  type PairingRefusal,
  type CurrentGroupCreatorship,
  GENERAL_THREAD_ID,
  DM_GENERAL_THREAD_ID,
  checkIsPrivateChatMainKey,
  getOwnPrivateChatKey,
  resolveOperatorPrivateChatKey,
  type ChatMode,
} from './threadRouting';
import { AdminCache, ADMIN_CACHE_TTL_MS, getSenderRole, type SenderRole } from './accessControl';
import {
  checkShouldInvalidateAdminCache,
  createTelegramConnectorInbound,
  checkIsTelegramForward,
  getTelegramReplyTargetId,
  checkIsWrittenMessage,
  getTelegramCommand,
  checkHasJoinedGroup,
  checkHasLeftGroup,
  getDisplayName,
  getTelegramMessageContext,
  getTelegramTalkerContext,
  getTopicCreationName,
  type TelegramMessageAccess,
} from './connectors/telegram/inbound';
import { createRecentWriters, createSeenSenders, type SeenPerson } from './topicTalkerMemory';
import { checkIsTalkerCallback } from './utils/talkerAccess';
import { getAnswerWithAttribution } from './utils/authorMark';
import { formatPersonLabel } from './utils/personLabel';
import { createTelegramConnectorOutbound } from './connectors/telegram/outbound';
import { createCommandRouter, type CommandRegistrationOptions } from './platform/commandRouter';
import type { InboundCommand, InboundEvent } from './platform/inbound';
import {
  getConnectorOutbound,
  type ConnectorOutbound,
  type ConnectorOutbounds,
  type OutboundFileRequest,
  type OutboundHints,
} from './platform/outbound';
import { createJiraConnectorOutbound, type JiraFileSender } from './connectors/jira/outbound';
import { dispatchAdapterEvent } from './adapters/adapterEventRouting';
import {
  checkIsServedConversation,
  getServedConversations,
  getServedPlatforms,
  parseConnectors,
} from './platform/connectorSet';
import { installTelegramCallGuard } from './connectors/telegram/telegramCallGuard';
import { createBotApiHttpAgent, createBotApiHttpsAgent, wireBotApiClient } from './connectors/telegram/botApiConnection';
import { getPersistedConversations, getUnservedStateError } from './platform/unservedStateGuard';
import { buildJiraContextPreamble } from './connectors/jira/contextPreamble';
import { postToIdleSession, postToSession, registerPostWaitWindows, type PostToSessionDeps } from './postToSession';
import { getLimitResumeMessage, type LimitResumeMessage } from './utils/limitHeldPrompts';
import { waitForAdoptedReplay } from './utils/adoptReplayGate';
import { createTopicRequestSettler } from './requests/topicRequestSettle';
import { createTrackerTurnPoster } from './requests/trackerTurnPoster';
import { bufferedPromptDroppedError, createBufferedOutcome, deliverLatePrompt, deliverPromptOrBuffer as deliverPromptWithDeps, deliverPromptToSession, noSessionForPostError, waitForPromptInSession, type LatePromptOutcome, type LateWakeResult, type PromptDelivery, type PromptDeliveryDeps, type PromptDeliveryOptions } from './utils/promptDelivery';
import { restoreApiRetryTimers, restoreFiredLimitProbes, retargetArmedLimitWait, runApiRetryKick, type ApiRetryKickDeps, type ApiRetryTimerEntry } from './apiRetryKick';
import { LimitHeldPromptQueue } from './utils/limitHeldPromptQueue';
import type { JiraConnector } from './connectors/jira/connector';
import {
  createTelegramPrimitiveGuard,
  getTelegramConversationLocale,
  getTelegramConversations,
  getTelegramPreambleGroupTitle,
} from './connectors/telegram/foreignKeyFallbacks';
import type { UpdateType } from 'telegraf/typings/telegram-types';
import type { InlineKeyboardMarkup } from 'telegraf/typings/core/types/typegram';
import { downloadFile } from './utils/download';
import type { TranscribeResult } from './utils/transcribeAudio';
import { getNoEngineNoticeCode, getSttConfigPath, type ResolvedSttSettings } from './stt/sttSettings';
import { createSttRuntime } from './stt/sttRuntime';
import {
  createDefaultSttSidecarOwnerDeps,
  createSttSidecarOwner,
  resolveSttOwnerContext,
} from './stt/sttSidecarOwner';
import { createDefaultSttInstallJobDeps, createSttInstallJobManager } from './stt/sttAutoInstall';
import { transcribeWithEngines, warmUpFirstEngine, type WarmedEndpoint } from './stt/transcribeChain';
import { checkIsAbortError, stripCommandBotMention } from './utils';
import { checkIsConnectCommandText, getRecvTracePreview } from './utils/recvPreviewRedaction';
import {
  classifySendError,
  checkIsApiError,
  getErrorCode,
  getErrorDescription,
} from './sendErrorClassifier';
import { formatPinnedStatus } from './pinnedStatus';
import { checkIsProgressChunk, collapseProgressChunk } from './progressLine';
import { StartupPromptBuffer, type BufferedPromptSettled } from './startupPromptBuffer';
import { ConversationEndings, type ConversationEnding } from './utils/conversationEnding';
import { renderAgentFrame, renderAgentHtml, type AgentFrame } from './connectors/telegram/renderAgentHtml';
import { splitMessage, MAX_MESSAGE_LEN } from './connectors/telegram/messageSplit';
import { buildFoldedMessage } from './connectors/telegram/foldedMessage';
import { unpinMessagesReportingRetryable } from './connectors/telegram/unpinMessages';
import { addPendingOutput, checkHasPendingOutput, checkShouldMarkNewMessageAfterTurnEnd, getNewestPendingSeq, getOutputFlushPlan } from './connectors/telegram/outputFlushPlan';
import { getCallerEditResult, sendOutputChunks, type ThreadEditOutcome, type ThreadSendOutcome } from './connectors/telegram/sendOutcome';
import { getFailedSendOutcome } from './connectors/telegram/telegramFailureRetry';
import { releasePinnedNoticeSlot, surfacePinnedNotice, type PinnedNoticePorts, type PinnedNoticeSlots } from './connectors/telegram/pinnedNoticeSlot';
import { glueBacklogFrames } from './connectors/telegram/outputBacklogGlue';
import { checkShouldKeepTyping as checkShouldKeepTypingDecision } from './utils/typingActive';
import { checkIsTypingStuckByLeak } from './utils/typingLoopBackstop';
import { getOutputFlushTiming } from './utils/outputFlushTiming';
import { getOutputDebounceMs as resolveOutputDebounceMs } from './utils/outputDebounce';
import { checkIsMessageNotFoundError, checkIsRetryableTelegramError, checkIsStaleAnswerCallbackQueryError } from './utils/telegramError';
import {
  flushTraceBufferSyncOnExit,
  getForumTopicServiceName,
  installCallApiTrace,
  markOutboundTextsSecret,
  pruneTraceBuckets,
  setTraceConfig,
  traceAgentEmit,
  traceRecvUpdate,
} from './outputTrace';
import { installLinkPreviewSuppression } from './utils/linkPreviewSuppression';
import { pruneExpiredBuckets, retentionMs as logBucketRetentionMs } from './utils/rotatingLogFile';
import { consoleFileBase, consoleFileExt } from './utils/consoleFileTap';
import { clearStatusCoalescer } from './utils/clearStatusCoalescer';
import { createGroupOutputBacklog, drainGroupOutput, landGroupOutput, startFinalGroupOutputAttempt, type GroupOutputBacklog, type GroupOutputDrainDeps, type GroupOutputSendResult } from './utils/groupOutputBacklog';
import { landStreamedOutputWithinLimit } from './utils/streamedOutputLanding';
import { persistAdapterSessionIds } from './utils/persistAdapterSessionIds';
import { checkIsConversationRecorded, getEnsureSessionPlan, getPersistedSessionIdForAdapter, getResumeFailureAction, type ResumeFailureKind } from './utils/ensureSessionPlan';
import { AgentBackendUnavailableError } from './adapters/backendUnavailableError';
import { getPerTurnRefusedVersion, minAutoStopClaudeCodeVersion } from './utils/claudeCodeVersion';
import { KeyedInFlight } from './utils/keyedInFlight';
import { KeyedTransitionQueue } from './utils/keyedTransitionQueue';
import { checkIsAdoptedToolListStale } from './utils/adoptedToolList';
import { buildLostWorkNote, checkHasLostBackgroundWork, checkHasLostWork, type LostWorkRecord, type LostWorkTelling, formatLostWorkTopicLine, getHeldLostWorkPlan, getLostWorkFromTailRecord, getLostWorkPlan, getTailRecordWithoutPendingWork, lostWorkResumeCooldownMs, mergeLostWorkRecords, type LostWork, type LostWorkReason } from './utils/lostWork';
import { pendingWorkHoldDefaultMs } from './utils/jsonStreamPendingWork';
import { getAgentIdleMs } from './utils/compactOnIdle';
import { getCompactSelfReviewFlagDirs } from './utils/compactSelfReviewFlags';
import { resolveOpenCodeGlobalPluginDir } from './utils/openCodeCompactPlugin';
import { createSendFilesToThread } from './utils/fileSendService';
import { createSendMessagesToThread, MessageDeliveryUnknownError } from './utils/messageSendService';
import { createTelegramFileSendGateway } from './connectors/telegram/fileSendGateway';
import { getStatusFlushAction } from './utils/statusFlushDecision';
import { formatBindingRowState, getThreadStatusModel, getThreadStatusReport, type ThreadStatusAccount, type ThreadStatusAccountSource } from './utils/threadStatusReport';
import { createIdenticalOutputGuard } from './utils/identicalOutputGuard';
import { getTransientFrameIds, deleteTransientMessages, sweepTransientMessages, type TransientSweepThread } from './utils/transientFrames';
import {
  getThinkingEventAction,
  getThinkingAnswerStartAction,
  formatThinkingDurationSeconds,
} from './utils/thinkingRender';
import {
  getToolResultRenderAction,
  getTruncatedToolResult,
  buildFencedToolResultBody,
} from './utils/toolResultRender';
import { buildSubagentOutputPrefix } from './utils/subagentRender';
import {
  buildSubagentElapsedText,
  getSubagentStatusAction,
  checkShouldEnqueueSubagentStatus,
  checkShouldExpireSubagentStatus,
} from './utils/subagentStatusRender';
import { checkAreRequestsEnabled, checkIsAgentEventShown, checkIsStreamShown, type AgentStreamEvent } from './utils/topicView';
import {
  buildTopicRequestHeader,
  buildTopicRequestPrompt,
  checkShouldOpenTopicRequest,
  getTopicRequesterId,
  getTopicRequestOrigin,
  scheduledRunRequester,
  type TopicRequestIntake,
} from './utils/topicRequest';
import { createSerialQueue, type SerialQueue } from './utils/serialQueue';
import { getVoiceTranscriptionQueue } from './voiceQueue';
import { createVoiceProgressNoteRegistry, type VoiceProgressNote } from './voiceProgressNote';
import {
  buildClaudeLivenessFrameText,
  checkShouldForceIdleRemoval,
  checkShouldSendLivenessFrame,
  getClaudeLivenessAction,
  getClaudeLivenessShouldStop,
  getStatusFrameStoreDecision,
} from './utils/claudeLivenessAction';
import { formatIsoLocalOffset } from './utils/isoTimestamp';
import { getThreadEffortView, setInstanceDefaultEffortReader, type ThreadEffortView } from './effortLevels';
import { createBotSkillsSettingsReader, createInstanceDefaultEffortReader, createLimitRemindersSettingsReader, createQuestionWaitSettingsReader, createRunnerHostReader, createTaskAgentsMaxConcurrentReader, createTodoSettingsReader, createTopicStatusSettingsReader, createUpdateSettingsReader, createWorkerRolesSettingsReader, getInstanceSettingsPath, saveInstanceSettingsChange } from './instanceSettings';
import { readTaskAgentLimit, type TaskAgentLimitSources } from './trackers/taskAgentLimit';
import { TaskAgentSlots } from './trackers/taskAgentSlots';
import { checkIsBotSkillsEnabled, createBotSkillsReader, readBotSkillsInstanceValue, setBotSkillsReader, type BotSkillsSources } from './utils/botSkills';
import { setIdleCompactionReader } from './utils/claudeAutoCompactWindow';
import { escapeClaudeProfileLabelForMarkdown, getClaudeProfileCommandName, getClaudeProfileLabel, setClaudeProfileLabelReader } from './utils/claudeProfileLabels';
import { quietPeriodMs } from './selfUpdate/constants';
import { getLaunchEnvironment } from './selfUpdate/launchEnvironment';
import { createDefaultReexecDeps, reexecProcess } from './selfUpdate/restart';
import { createUpdateEngine, type UpdateEngine } from './selfUpdate/updateEngine';
import { renderUpdateMessage, type UpdateMessage } from './selfUpdate/updateMessages';
import { getIdleVerdict, type IdleVerdict } from './selfUpdate/updatePolicy';
import { createUpdateRuntime } from './selfUpdate/updateRuntime';
import {
  buildThreadContextPreamble,
  prependThreadContextPreamble,
  checkShouldInjectPreamble,
  checkShouldSkipPreambleForText,
} from './threadContextPreamble';
import { getPinnedBannerSkipDecision } from './utils/pinnedBannerSkipDecision';
import { checkIsForeignWords, checkIsSlashCommandPrompt, getPromptWithMessageContext, type MessageContext } from './utils/messageContext';
import {
  getTelegramFileMeta,
  getMediaGroupId,
  buildSavedFileName,
  buildFilePromptText,
  buildAlbumPromptText,
  checkIsFileTooBig,
  telegramFileDownloadCapBytes,
  incomingFileMessageFilter,
  findSavedFileName,
} from './connectors/telegram/fileIntake';
import type { TelegramFileMeta, AlbumFile } from './connectors/telegram/fileIntake';
import { createMediaGroupCollector } from './utils/mediaGroupCollector';
import { sessionTitleSnippetMaxLength } from './openCodeSessionTitle';
import {
  ensureThreadFilesDir,
  purgeThreadFiles,
  resolveFilesRoot,
  resolveThreadFilesDir,
  sweepExpiredThreadFiles,
  fileRetentionMs,
  fileSweepIntervalMs,
} from './botFileStorage';
import {
  resolveJsonStreamRoot,
  checkIsJsonStreamHostOwned,
  sweepOrphanJsonStreamDirs,
  resolveJsonStreamSessionDir,
  getJsonStreamSessionPaths,
  readFileByteRange,
} from './utils/jsonStreamHost';
import { RunLedger } from './scheduler/runLedger';
import { removeScheduleCompletely, type ScheduleRemovalPorts } from './scheduler/scheduleRemoval';
import { createScheduleDelivery, ScheduledRunTargetClosedError, unboundDeliveryError, type ScheduleDeliveryDeps } from './scheduler/delivery';
import { readWorkerProcesses, stopWorkerProcess } from './scheduler/workerStop';
import { buildSleepNote, getSleepJob, getSleepNoteWorker, getSleepSchedulePlan, getSleepWorker, getSleepWorkerPids, mergeSleepNotes, type SleepSchedulePlan, type SleepOutcome, type SleepJob, type SleepTopicAgent, type SleepTopicReading, type SleepWorker } from './utils/sleepPlan';
import { createSleep } from './connectors/telegram/commands/sleep';
import type { RiddenRequest } from './scheduler/scheduledRunTarget';
import { runCheckCommand } from './scheduler/checkRun';
import { getChildProcessEnvironment } from './utils/agentEnvironment';
import { runGitInAgentFolder } from './utils/folderGit';
import { checkIsCheckStatusShown } from './scheduler/checkStatus';
import { readWorkerActivity } from './scheduler/workerActivity';
import { createSchedulerEngine, maxTimeoutMs, type SchedulerEngine } from './scheduler/engine';
import { registerMinFireIntervalMs } from './scheduler/recurrence';
import {
  createSchedulerMcpServer,
  getSchedulerMcpPort,
  resolveSchedulerMcpPort,
  schedulerMcpShutdownDrainMs,
  type ClaudeProfilesQuery,
  type SchedulerMcpHandle,
} from './scheduler/mcpSurface';
import { checkIsBotMcpToolName, schedulerMcpServerName } from './scheduler/injection';
import { legacySchedulerMcpServerName } from './legacyNames';
import { runSessionBootPhase, startSchedulerMcpForBoot } from './scheduler/mcpBoot';
import { RequestLedger } from './requests/requestLedger';
import { answerRequest } from './requests/answerRequest';
import { TodoStore, getTodosDir } from './todos/store';
import { createTodoRegistry, type TodoReadArgs, type TodoRegistry } from './todos/registry';
import type { TodoUpdateArgs } from './todos/merge';
import { getTodoReminderIntervalMs } from './todos/nag';
import { TodoReminderEngine } from './todos/reminderEngine';
import { createRepositoryIdentityReader, createRepositoryRootCommitFile, groupTodoProjects, runGitInFolder, type RepositoryIdentityReader, type TodoProject, type TodoProjectMember } from './todos/projects';
import { createTodoBoard, type TodoBoard, type TodoPeerActivity } from './todos/board';
import { createTodoTools, type TodoTools } from './todos/tools';
import { createTodoMidTurn, type TodoMidTurn } from './todos/midTurn';
import { createMidTurnInbox, getMidTurnInboxDir, type MidTurnInbox } from './utils/midTurnInbox';
import { checkIsAgentProseOutput } from './requests/answerTail';
import { createTelegramAnswerSink } from './connectors/telegram/answerSink';
import { getAnswerSink, releaseRequestAlert, type AnswerSink, type AnswerSinks } from './platform/answerSink';
import { createSessionTurnProbe } from './requests/sessionTurnProbe';
import {
  answerOpenRequestForLimitWait,
  answerOpenRequestsWithBotNotice,
  checkIsLimitWaitStanding,
  type LimitEpisodeState,
  type LimitWaitAnswerDeps,
  type LimitWaitAnswerOutcome,
  type UsageLimitWait,
} from './requests/limitWaitAnswer';
import { LimitWaitDecisions, limitDecisionWaitCapMs } from './requests/limitWaitDecisions';
import { formatLocalClockWithDateIfNotToday } from './utils/localClock';
import { RequestWakeUpEngine } from './requests/wakeUpEngine';
import { getRequestScheduleWait, pickRequestToArmUnder } from './requests/scheduleWait';
import { checkIsWakingStopped, getRequestBackstopMs } from './requests/wakeUpRules';
import { getPromptsNotTakenIn, type WakeUpMessage } from './requests/requestHeader';
import type { OpenRequestState, RequestAlertReason, RequestPromptOutcome } from './requests/types';
import { getThreadKeysForDirectory } from './scheduler/directoryThreads';
import { resumeSchedulesPausedForUnbound, type RebindResumePorts } from './scheduler/rebindResume';
import { clearCheckAlertPins, recordCheckStatusLine } from './scheduler/store';
import { pauseSchedulesOnUnbind } from './scheduler/unbindPause';
import type { DeliveryOutcome, FireContext, ScheduleRecord } from './scheduler/types';
import { decideRetryAction, type RetryAttemptsByKind, classifyAgentApiError, checkIsUsageLimitWindowOver, getUnconfirmedLimitAction, retryRecurrenceGraceMs, unconfirmedLimitProbeDelayMs, usageLimitDefaultMs, resetBufferMs } from './apiErrorRetry';
import { checkIsReplayablePrompt, decideWedgeRecovery } from './utils/wedgeRecovery';
import {
  getLoginCommandRoute,
} from './utils/claudeAuthLogin';
import {
  buildLimitEpisodeMarker,
  decideLimitEpisodeRecovery,
  findParkedTerminalError,
  limitEpisodeTailMaxBytes,
  type ParkedTerminalError,
} from './utils/limitEpisodeRecovery';
import { readTranscriptErrorWrittenAtMs } from './utils/transcriptErrorTime';
import {
  parseSkipArmedRetryCallbackData,
  getArmedRetrySkipDecision,
  skipArmedRetryCallbackPrefix,
} from './utils/autoContinueOnLimit';
import {
  getOpenCodeAuthFilePath,
  getOpenCodeStoreDataHome,
  parseOAuthCallbackFromReply,
} from './utils/openCodeAuthLogin';
import { createAgentLogin, formatOpenCodeAccountTitle, type ClaudeLoginProfile, type OpenCodeAccountTitle } from './agentLogin/agentLogin';
import { createPendingOpenCodeMoves, type OpenCodeMoveTarget } from './utils/openCodePendingMoves';
import { checkIsOpenCodeAccountMetered, checkIsOpenCodeProfileSignedIn, checkIsOpenCodeStoreLoginBeingAdded, createOpenCodeWorkerAccounts, getOpenCodeAccountLabel, getOpenCodeAccountName, getOpenCodeProfile, getOpenCodeStoreAccountLabel, listOpenCodeProfiles, readOpenCodeAccounts, openCodeStoreAccountId, setOpenCodeAccountLabelReader, type OpenCodeProfile } from './utils/openCodeProfiles';
import { getOpenCodeProviderName, type OpenCodeProviderCatalog } from './utils/openCodeProviderCatalog';
import type { BotCore, CommandContext, ThreadMessageDeletion, ThreadMessageEdit, TopicSpeaker } from './connectors/telegram/commands/botCore';
import { buildQuestionOptionsKeyboard, buildKeyboardExtra } from './connectors/telegram/questionKeyboards';
import { createDisplayModes, formatTopicView } from './connectors/telegram/commands/displayModes';
import { createReminders, type ReminderWizardSession } from './connectors/telegram/commands/reminders';
import { checkIsConnectMenuWaiting, createModelProviders, endWaitingConnectMenus, getWaitingStoreMenuProviders, type ConnectMethodSnapshot, type PendingProviderConnect } from './connectors/telegram/commands/modelProviders';
import { answerCallbackWithFittedText, answerCallbackWithWholeText } from './connectors/telegram/commands/callbackToast';
import { createCompaction, type ThreadContextReading } from './connectors/telegram/commands/compaction';
import { readClaudeContextUsedTokens, readClaudeFirstCallContextTokens } from './utils/claudeRuntimeInfo';
import { createAutoContinueLimits, appendAutoContinueLimitsHint } from './connectors/telegram/commands/autoContinueLimits';
import { createBotSkills } from './connectors/telegram/commands/botSkills';
import { createWorkerRoles } from './connectors/telegram/commands/workerRoles';
import { createQuestionWait } from './connectors/telegram/commands/questionWait';
import { createTopicStatus } from './connectors/telegram/commands/topicStatus';
import { createTopicAccess } from './connectors/telegram/commands/topicAccess';
import { createTaskAgents } from './connectors/telegram/commands/taskAgents';
import { createRunners } from './connectors/telegram/commands/runners';
import { ensureGateWrapper } from './runners/gateWrapper';
import { scanHostKey } from './runners/hubAddress';
import { listPublicAddressCandidates } from './runners/hubAddressCandidates';
import { createHubContext } from './runners/hubPaths';
import { sweepExpiredPairings } from './runners/hubPairing';
import { applyRunnerGroups } from './runners/runnerGroups';
import { probeRunnersOverview, readRunnersOverview } from './runners/runnersOverview';
import { createClaudeAccounts, type ClaudeProfileApplyOutcome } from './connectors/telegram/commands/claudeAccounts';
import { checkIsSameClaudeConfigDir, claudeAuthStatusProbeTimeoutMs, createClaudeProfileLayout, defaultClaudeProfileName, getClaudeAuthCommandEnvironment, getProcessFailureReason, parseClaudeAuthStatus, readClaudeProfileApiKey, readDefaultClaudeProfileApiKey, readProcessErrorStdout, repairClaudeProfileFolderForLaunch, resolveClaudeProfileDir, resolveClaudeProfilesRoot, type ClaudeAuthStatus } from './utils/claudeProfiles';
import { checkIsClaudeModelClearOfLimit, checkIsClaudeUsageExhausted, fetchClaudeUsage, readClaudeOAuthToken, type ClaudeLaunchChainScope, type ClaudeProfilesReport, type ClaudeProfileUsageView, type ClaudeUsageSnapshot } from './utils/claudeUsage';
import { claudeLaunchRefreshBudgetMs, claudeUsageOnDemandMaxAgeMs, createClaudeUsageRefresher, refreshClaudeUsageForLaunch } from './utils/claudeUsageRefresher';
import { buildWorkerRoleReportForQuery, getWorkerRolePickModel, resolveWorkerRole } from './utils/workerRoles';
import { createClaudeProfileSync, type ClaudeProfileSyncResult } from './utils/claudeProfileSync';
import {
  formatClaudeAccountRefusal,
  getClaudeAccountAlertDetail,
  listClaudeAccountSignOutNames,
  planClaudeAccountAlert,
  renderClaudeAccountAlert,
  renderClaudeAccountSignOutDm,
  type ClaudeAccountAlert,
} from './utils/claudeAccountAlert';
import type { OperatorAlertChannel } from './platform/operatorAlert';
import {
  buildClaudeAuthRefusalMark,
  checkIsClaudeProfileBackByStatusCheck,
  checkIsClaudeProfileKnownUnusable,
  getClaudeAuthRefusalEnd,
  claudeAuthRefusalWords,
  describeClaudeProfileUsability,
  getClaudeProfileSignedIn,
  getClaudeProfileUsability,
  listClaudeProfileUsabilityLines,
  readClaudeLoginStamp,
  type ClaudeAuthRefusal,
  type ClaudeProfileUsability,
} from './utils/claudeAuthRefusal';
import { createNewOpenCodeLogins } from './utils/openCodeNewLogins';
import { createOpenCodeUsagePoller, readOpenCodeCredentials } from './utils/openCodeUsage';
import { refreshUsageWithinBudget } from './utils/usageRefreshBudget';
import { resolveClaudeLimitedUntil } from './utils/claudeLimitSwitch';
import { checkIsLimitSwitchPossible, decideAimedWaitEnd, decideLimitSwitch, type LimitWaitTarget } from './utils/limitSwitchPlan';
import { verifyAnthropicApiKey } from './utils/anthropicApiKeyCheck';
import { buildClaudeAuthProbeSettingsArgs } from './utils/claudeApiKeyHelper';
import { buildFallbackDeferredNotice, buildFallbackSwitchedNotice, type FallbackSwitchReason } from './utils/fallbackSwitchNotice';
import { getAdapterSwitchSessionIds } from './utils/adapterSwitchSessionIds';
import {
  buildFallbackSwitchCallbackData,
  buildOpenCodeLimitKey,
  buildOpenCodeModelLabel,
  checkIsClaudeProfileMissingFromChain,
  checkIsOpenCodeAccountMissingFromChain,
  checkIsSameFallbackEntry,
  formatFallbackEntryLabel,
  getClaudeLaunchChainScope,
  getFallbackModelToPin,
  getFallbackSwitchTapDecision,
  parseOpenCodeModelLabel,
  pickOpenCodeAccountModel,
  checkIsSameFallbackAccount,
  resolveOpenCodeLimitedUntil,
  type FallbackChainEntry,
  type FallbackDetection,
  type FallbackSwitchPlan,
} from './utils/fallbackChain';
import { buildFallbackBridgePrompt, fallbackBridgeTurnLimit } from './utils/fallbackBridge';
import { createFallbackChain } from './connectors/telegram/commands/fallbackChain';
import { createLimitsBoard } from './connectors/telegram/commands/limitsBoard';
import { createLimitReminders } from './connectors/telegram/commands/limitReminders';
import { createTodo } from './connectors/telegram/commands/todo';
import { createBackendSwitch } from './connectors/telegram/commands/backendSwitch';
import { decideOperatorSwitch, type OperatorSwitchOutcome } from './utils/operatorSwitchPlan';
import { checkNeedsBackendSwitchConfirmation, getBackendFamily, getBackendSwitchModelToPin, formatBackendFamily, formatBackendSwitchBridgeLabel, formatBackendSwitchTarget, type BackendFamily, type BackendSwitchTarget } from './utils/backendSwitchPlan';
import { createSelfUpdate } from './connectors/telegram/commands/selfUpdate';
import { createStt } from './connectors/telegram/commands/stt';
import type { ClaudeRateLimitEvent, ClaudeTurnCostReport } from './adapters/claudeConfigDir';
import { addClaudeApiSpend, computeClaudeTurnCostUsd, formatUsd, getClaudeTurnCostOutcome } from './utils/claudeApiSpend';
import {
  buildClaudeProfilesCreditReport,
  buildClaudeProfileUsageView,
  buildClaudeProfileUsageViews,
  pickClaudeProfileInstead,
  planClaudeAuthRefusalMove,
  resolveClaudeProfileForLaunch,
} from './utils/claudeProfileUsageViews';
import { getApiProfileStoppedByAgent, verifyClaudeApiAgentStop, type ClaudeApiAgentStopPorts } from './utils/claudeApiAgentStop';
import { addClaudeApiCreditSpend, getClaudeApiCreditPeriod, listProfilesWithSupersededCreditEvidence, readClaudeApiCreditAnchors, type ClaudeApiCreditAnchors } from './utils/claudeApiCredit';
import { claudeApiCreditRecheckIntervalMs, claudeApiCreditRecheckPollMs, probeClaudeApiCredit, startClaudeApiCreditRechecks, type ClaudeApiCreditRecheckPorts } from './utils/claudeApiCreditRecheck';
import { formatClaudeApiSpendWords } from './utils/claudeProfileUsageLines';
import { resolveClaudeBinary } from './utils/resolveBinary';
import { getRunnerSummaryLines } from './remoteRun/runnerSummary';
import { dataDirFs } from './dataDirFs';

// ═══════════════════════════════════════════════════════════════════════════════
//  ENV parsing & fatal validation
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Parse + validate boot environment. Throws (and ends the
 * process via `index.ts`) on any required mis-configuration so the bot
 * never silently runs in a half-broken state.
 *
 * `TELEGRAM_BOT_TOKEN` is the only normal required env var — and is not read
 * at all when `CONNECTORS` leaves the telegram connector out. `WORK_ROOT` is
 * usually supplied by the CLI wrapper as `$PWD`; the fallback here keeps a
 * direct import from silently becoming stricter than the public entrypoint.
 */
function parseEnv() {
  const errors: string[] = [];

  // The CLI preflight already refused a bad CONNECTORS set (and every connector
  // guard); this reads the same value for the boot's own branches (Jira plan J3).
  const connectorsParse = parseConnectors(process.env.CONNECTORS);
  if (!connectorsParse.ok) errors.push(connectorsParse.error);
  const connectors = connectorsParse.ok ? connectorsParse.connectors : [];
  const isTelegramServed = connectors.includes('telegram');

  // Without Telegram the token is never read, even one the CLI guard did not see.
  const botToken = isTelegramServed ? (process.env.TELEGRAM_BOT_TOKEN ?? '') : '';
  if (isTelegramServed && !botToken) errors.push('TELEGRAM_BOT_TOKEN is required');

  // CHAT_MODE selects which surface(s) the instance serves: `group` (forum
  // supergroup only), `dm` (the owner's private chat only), or `both` (one
  // instance serves the owner DM AND the group at once, decided per chat).
  // Unset → `both`, so a bare `charness` lights up both surfaces. An unknown
  // value fails fast (same intent as the ALLOWED_GROUP_ID numeric gate).
  const chatModeRaw = (process.env.CHAT_MODE ?? '').trim();
  let chatMode: ChatMode = 'both';
  if (chatModeRaw) {
    if (checkIsChatMode(chatModeRaw)) {
      chatMode = chatModeRaw;
    } else {
      errors.push(`CHAT_MODE must be "group", "dm" or "both" (got "${chatModeRaw}")`);
    }
  }

  // OWNER_USER_ID is the numeric Telegram user id allowed to use the bot in DM
  // (the owner's private-chat id equals their user id). REQUIRED for `dm`
  // (without it the DM surface would have no access authority — any user can DM a
  // bot). For `both` it is OPTIONAL: set → the DM surface is active; unset → the
  // DM surface is INERT (group-only) and boot logs a notice, so default `both`
  // stays backward-compatible with a bare group-only deploy. In `group` it only
  // decides who may pair the bot with a group (`getPairingRefusal`).
  const ownerUserIdRaw = (process.env.OWNER_USER_ID ?? '').trim();
  let ownerUserId = NaN;
  if (ownerUserIdRaw) {
    ownerUserId = Number(ownerUserIdRaw);
    if (!Number.isFinite(ownerUserId)) {
      errors.push('OWNER_USER_ID must be a numeric Telegram user id');
    }
  } else if (chatMode === 'dm') {
    errors.push('OWNER_USER_ID is required when CHAT_MODE=dm (numeric Telegram user id)');
  }
  // The DM surface is inert when no owner is configured. Impossible for `dm`
  // (owner required above) and `group` (no DM surface); only `both` without an
  // OWNER_USER_ID reaches it → that instance serves the group only.
  const isDmSurfaceInert = !Number.isFinite(ownerUserId);

  // Access authority is fully runtime: the creator + administrators of the
  // served forum group (read live via getChatAdministrators, cached). There is
  // no static user allow-list env any more — the old ALLOWED_USERS is removed.

  // ALLOWED_GROUP_ID is optional: leave it empty to auto-pair with the
  // first forum supergroup an allowed user contacts the bot from (the id
  // is then persisted to state.json). A non-numeric value is still an
  // error — Telegram addresses chats by numeric id, not by group name.
  const allowedGroupIdRaw = (process.env.ALLOWED_GROUP_ID ?? '').trim();
  let allowedGroupId = NaN;
  if (allowedGroupIdRaw) {
    allowedGroupId = Number(allowedGroupIdRaw);
    if (!Number.isFinite(allowedGroupId)) {
      errors.push(
        'ALLOWED_GROUP_ID must be a numeric chat id (e.g. -1001234567890), ' +
          'or leave it empty to auto-pair with your forum supergroup on first contact',
      );
    }
  }

  const workRoot = process.env.WORK_ROOT || process.cwd();
  try {
    if (!fs.statSync(workRoot).isDirectory()) {
      errors.push(`WORK_ROOT="${workRoot}" is not a directory`);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'unknown';
    errors.push(`WORK_ROOT="${workRoot}" is not accessible (${code})`);
  }

  // A test instance's timing overrides (never a setting); an unknown key or a bad value stops the boot, naming it.
  const testTimingsParse = parseTestTimings(process.env[testTimingsEnvName]);
  if (!testTimingsParse.ok) errors.push(...testTimingsParse.errors);

  if (errors.length > 0) {
    for (const err of errors) console.error(`[startup] ${err}`);
    process.exit(1);
  }

  return {
    testTimings: testTimingsParse.ok ? testTimingsParse.timings : {},
    botToken,
    servedPlatforms: getServedPlatforms(connectors),
    isTelegramServed,
    chatMode,
    ownerUserId,
    isDmSurfaceInert,
    allowedGroupId,
    workRoot,
  };
}

const ENV = parseEnv();

const testTimingsBootLine = formatTestTimingsBootLine(ENV.testTimings);
if (testTimingsBootLine !== null) console.log(testTimingsBootLine);
if (ENV.testTimings.telegramSendIntervalMs !== undefined) configureGlobalSendInterval(ENV.testTimings.telegramSendIntervalMs);
if (ENV.testTimings.telegramSendOperationDeadlineMs !== undefined) configureSendOperationDeadline(ENV.testTimings.telegramSendOperationDeadlineMs);
if (ENV.testTimings.backgroundHoldMaxMs !== undefined) registerPendingWorkHoldMs(ENV.testTimings.backgroundHoldMaxMs);
if (ENV.testTimings.scheduleMinFireIntervalMs !== undefined) registerMinFireIntervalMs(ENV.testTimings.scheduleMinFireIntervalMs);
registerPostWaitWindows({ busyPollMs: ENV.testTimings.postBusyPollMs, waitForIdleMs: ENV.testTimings.postWaitForIdleMs });
/** The short retry that probes an unconfirmed usage limit (a test instance may shorten it). */
const limitProbeDelayMs = ENV.testTimings.limitProbeDelayMs ?? unconfirmedLimitProbeDelayMs;

// The instance default effort (`/effort` in General) is `settings.json`'s `defaultEffort`, re-read when the file changes.
setInstanceDefaultEffortReader(createInstanceDefaultEffortReader(() => getInstanceSettingsPath(), (line) => console.error(line)));

// ═══════════════════════════════════════════════════════════════════════════════
//  Effective group id — single source of truth for the forum supergroup
//
//  A numeric `ALLOWED_GROUP_ID` env locks the id and disables auto-pairing.
//  Otherwise the id starts `null` (pairing mode) and is adopted from
//  `state.json` at boot (see startBot) or set live by the pairing middleware
//  / `/pair`. Every runtime consumer reads `getAllowedGroupId()` so a
//  pairing event takes effect without a restart.
// ═══════════════════════════════════════════════════════════════════════════════

const isGroupLockedByEnv = Number.isFinite(ENV.allowedGroupId);
let effectiveGroupId: number | null = isGroupLockedByEnv ? ENV.allowedGroupId : null;

/** The forum supergroup id currently in effect, or `null` while unpaired. */
function getAllowedGroupId(): number | null {
  return effectiveGroupId;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Served-surface mode — group (supergroup) / dm (owner private chat) / both
//
//  Selected at boot by CHAT_MODE; `both` (the default) serves the group AND the
//  owner DM at once, decided PER CHAT. The surface a given update belongs to is
//  read off its resolved SessionKey: a DM key carries the owner's chat id
//  (`resolveDmThreadKey` enforces `chat.id === ownerUserId`), so
//  `checkIsDmKey(key)` is the per-chat discriminator that replaces the old
//  global `checkIsDmMode()`. Access authority stays per surface: the owner id
//  for a DM chat, the served group's admin cache for the group chat.
// ═══════════════════════════════════════════════════════════════════════════════

/** The served surface(s) in effect for this process (fixed at boot). */
function getChatMode(): ChatMode {
  return ENV.chatMode;
}

/** The owner's Telegram user id (DM access authority), or `NaN` when no DM owner. */
function getOwnerUserId(): number {
  return ENV.ownerUserId;
}

/**
 * @description Is the DM surface live in this process? True for `dm`, and for
 * `both` only when an OWNER_USER_ID is configured (otherwise the DM surface is
 * inert and the instance serves the group only). Always false for `group`. The
 * single gate `getThreadKey` consults before trying the owner-DM resolver.
 */
function checkIsDmSurfaceActive(): boolean {
  if (getChatMode() === 'group') return false;
  return !ENV.isDmSurfaceInert;
}

/**
 * @description Per-chat discriminator: does this resolved key belong to the DM
 * surface? Thin runtime wrapper over the pure {@link checkIsDmThreadKey}: a DM
 * key's `chatId` is the owner's user id, so the equality both identifies the
 * surface and re-asserts the owner. False when the DM surface is inert — so a
 * group-only `both` is always group.
 */
function checkIsDmKey(key: SessionKey): boolean {
  return checkIsDmThreadKey(key, getOwnerUserId(), checkIsDmSurfaceActive());
}

/**
 * @description Per-context discriminator for the gated sites that decide BEFORE a
 * key is resolved (access control). A DM chat is the owner's private chat: the
 * private-chat id equals the owner's user id, so the same equality both gates the
 * chat type and identifies the owner. False when the DM surface is inert.
 */
function checkIsDmChat(ctx: Context): boolean {
  return checkIsOwnerDm(ctx.chat);
}

/** @description Whether `chat` is the owner's private chat on a surface that serves it. */
function checkIsOwnerDm(chat: { id: number; type: string } | undefined): boolean {
  if (!checkIsDmSurfaceActive()) return false;
  if (!chat || chat.type !== 'private') return false;
  return chat.id === getOwnerUserId();
}

/**
 * The per-surface output transport, selected once at boot from CHAT_MODE
 * (`registerOutputTransport`, mirroring `registerDisplayPrefsReader`). The
 * output / status / teardown sites route through it instead of branching on the
 * surface themselves; in `both` it is a dispatcher that routes each call by
 * `checkIsDmKey(key)` to the DM or group impl. Null until boot wires it.
 */
let outputTransport: OutputTransport | null = null;

/** Wire the boot-selected output transport. Called once near the adapter wiring. */
function registerOutputTransport(transport: OutputTransport): void {
  outputTransport = transport;
}

/** The boot-selected output transport. Throws if read before boot wiring. */
function getOutputTransport(): OutputTransport {
  if (!outputTransport) {
    throw new Error('outputTransport accessed before registerOutputTransport at boot');
  }
  return outputTransport;
}

const telegramAgent = createBotApiHttpsAgent();
// Without the telegram connector there is no token (an empty one), and the call
// guard below refuses every Bot API call before it is sent (Jira plan J3, D9).
// `TELEGRAM_API_ROOT` points the client at another Bot API host — the
// process-level test's fake on loopback; unset is the real `api.telegram.org`.
const telegramApiRoot = process.env.TELEGRAM_API_ROOT?.trim();
// Telegraf drops the https agent itself for an `http://` root and node-fetch then rides the global agent, whose
// pooling is not the bot's. That root gets the same pooling over `http`.
const telegramApiAgent = telegramApiRoot?.startsWith('http://') ? createBotApiHttpAgent() : telegramAgent;
const bot = new Telegraf(ENV.botToken, {
  telegram: { agent: telegramApiAgent, ...(telegramApiRoot ? { apiRoot: telegramApiRoot } : {}) },
});

// Decouple the long-polling intake/ACK from per-handler latency: wrap
// `bot.handleUpdate` so each update is enqueued into its thread's serial queue
// and the loop's `Promise.all` resolves at once (next `getUpdates` = ACK + new
// batch fires now). The real middleware chain — every `bot.use` middleware,
// every command/`on`/action, `bot.catch` — runs unchanged inside the captured
// original, just off-loop and per-thread-serial. MUST be installed before
// `bot.launch`. The graceful-shutdown path drains it (see `updateDrainTimeoutMs`).
const updateDispatcher = createUpdateDispatcher({
  getKey: getUpdateQueueKey,
  onError: (error, update) =>
    console.error(`[dispatch] unhandled error for update ${update.update_id}:`, error),
});
installUpdateDispatcher(bot, updateDispatcher);
/** Bound (well under the 10s shutdown watchdog) for draining queued updates on shutdown. */
const updateDrainTimeoutMs = 2000;

// Output-trace mode (toggled at runtime via `/trace`): record every outgoing
// Bot API call with its outcome at the single `callApi` chokepoint. Installed
// unconditionally — when tracing is off each call costs one boolean check.
// The buffered writer is flushed synchronously on process exit so the final
// window is not lost on shutdown.
installCallApiTrace(bot.telegram);
process.on('exit', flushTraceBufferSyncOnExit);

// The bot's pooling (the agent Telegraf dropped for an `http://` root) and the retry of a request that met a pooled
// connection the server had closed. AFTER the trace wrap, so the trace records both real HTTP attempts, and below the
// send queue, pacer and 429 retry. Telegraf builds a NEW client per update: see the first `bot.use` below.
wireBotApiClient(bot.telegram, telegramApiAgent);

// The first answered long poll: the updates that waited while the bot was down are in its hands from then on — the boot wave of the topic
// status marks waits for it and for the dispatcher to be idle, so an owner's rename made during the downtime is learned before the wave writes.
const firstUpdateBatch = installFirstUpdateBatchNote(bot.telegram);

// Default every text message/edit to NO link preview: a bare URL in agent
// output otherwise expanded into a large preview card, one per message, in the
// muted topic (operator complaint 2026-09-07). Installed OUTSIDE the trace wrap
// so the trace records the payload actually sent.
installLinkPreviewSuppression(bot.telegram);

// OUTERMOST: an instance that does not serve Telegram must never reach the Bot
// API — a call slipping through fails loudly before anything is sent.
if (!ENV.isTelegramServed) installTelegramCallGuard(bot.telegram);

// ═══════════════════════════════════════════════════════════════════════════════
//  Access control — who may talk to the agent
//
//  Authority is fully runtime: the creator + administrators of the served forum
//  group. The set is read live via `getChatAdministrators` and cached for an
//  hour (lazy refresh on the first access after expiry); an admin-status change
//  in the group (`chat_member` update) invalidates the cache immediately, so a
//  demoted/left admin drops out on their next message — the TTL is only the
//  fallback. There is no static allow-list env and no /grant command.
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description The Telegram connector's inbound side: the membership lookup the
 * access policy needs, and the normalization step that hands the core
 * platform-neutral events.
 */
const telegramInbound = createTelegramConnectorInbound({
  listAdministrators: (chatId) => bot.telegram.getChatAdministrators(chatId),
  getIdentity: () => ({ username: bot.botInfo?.username, userId: bot.botInfo?.id }),
});

/**
 * @description The Telegram connector's outbound side: the core delivers
 * semantic content, files and an activity state through this, and the connector
 * decides how Telegram renders, splits, pins and paces them.
 *
 * Every dependency is read lazily (through a closure) because the primitives it
 * routes to — the chat-mode transport, the file-send service — are wired later
 * in the boot sequence than this composition.
 */
const telegramOutbound = createTelegramConnectorOutbound({
  getOutputTransport,
  sendStandaloneMessage: (key, text, replyMarkup) =>
    replyChunkWithFallback(key, renderAgentHtml(text), text, replyMarkup),
  pinMessage: (key, messageId) => pinThreadQuestion(key, messageId),
  setTypingLoader: (key, isActive) => {
    if (isActive) startTypingLoader(key);
    else stopTypingLoader(key);
  },
  sendTypingPing: (key) => {
    sendThreadTypingIndicator(key).catch(() => {});
  },
  sendFiles: (threadKeyString, request) => sendFilesToThread(threadKeyString, request),
  encodeKey: keyToString,
});

/**
 * Every platform's outbound (Jira connector plan J2, D19). Core sites reach a
 * conversation only through {@link getOutboundFor}, so a Jira conversation's
 * stream never lands in a Telegram send.
 */
/** The Jira connector's file send, set once the lazily loaded connector is ready (`send_file_to_user` on an issue). */
let jiraFileSender: JiraFileSender | null = null;

const connectorOutbounds: ConnectorOutbounds = new Map<PlatformId, ConnectorOutbound>([
  ['telegram', telegramOutbound],
  ['jira', createJiraConnectorOutbound(() => jiraFileSender)],
]);

function getOutboundFor(key: SessionKey): ConnectorOutbound {
  return getConnectorOutbound(connectorOutbounds, key);
}

/** The Telegram I/O primitives below return early for a conversation of another platform (D19). */
const checkIsTelegramPrimitiveKey = createTelegramPrimitiveGuard();

const adminCache = new AdminCache({
  // Routed through the connector's membership lookup rather than calling
  // `getChatAdministrators` again here: two paths to the same API would let the
  // policy and the pairing check disagree about who counts as elevated.
  fetchElevatedMemberIds: () => {
    const groupId = getAllowedGroupId();
    // `[]` and not a rejection: with no served group there genuinely are no
    // elevated members, so this is an ANSWER, not a failed lookup (which must
    // reject — see `ConnectorInbound.listMembersWithElevatedRights`). Caching it
    // is safe because pairing calls `adminCache.invalidate()`.
    if (groupId === null) return Promise.resolve([]);
    return telegramInbound.listMembersWithElevatedRights(groupId.toString());
  },
  // The admins' @usernames, refreshed with the ids: `/access add @name` refuses an admin it has not seen write.
  fetchElevatedMemberHandles: () => {
    const groupId = getAllowedGroupId();
    if (groupId === null) return Promise.resolve([]);
    return telegramInbound.listHandlesOfMembersWithElevatedRights(groupId.toString());
  },
  ttlMs: ADMIN_CACHE_TTL_MS,
});

/**
 * The people who wrote in a topic and were ignored, and the @usernames seen writing in the served group
 * (`topicTalkerMemory.ts`): in memory only, a convenience for an admin adding a talker. Fed by `noteServedGroupSender`.
 */
const recentTopicWriters = createRecentWriters();
const seenGroupSenders = createSeenSenders();

/**
 * @description True iff the sender of `ctx` may use the bot — decided PER CHAT,
 * which is the single source of truth for access on each surface:
 *   - a DM chat (the owner's private chat) → the configured OWNER_USER_ID is the
 *     sole authority;
 *   - the group chat → a creator/admin of the served forum group (admin cache).
 * The owner-id / admin-cache split must stay per surface: gating a DM with the
 * group admins would let any group admin act in the owner's DM, and gating the
 * group with the owner id would lock out the group's real admins.
 */
async function checkIsAllowedUser(ctx: Context): Promise<boolean> {
  return checkIsAllowedSender(checkIsDmChat(ctx), ctx.from?.id);
}

/** @description {@link checkIsAllowedUser} for a sender read off a raw update (no `ctx`): `isDmChat` says which surface decides. */
async function checkIsAllowedSender(isDmChat: boolean, userId: number | undefined): Promise<boolean> {
  if (!userId) return false;
  if (isDmChat) {
    return userId === getOwnerUserId();
  }
  const adminIds = await adminCache.getAdminIds();
  return adminIds.has(userId.toString());
}

/**
 * @description Direct (uncached) check that `userId` is a creator/administrator
 * of `chatId`. Used only at pairing time, where the served group isn't fixed yet
 * so the cache (keyed to the served group) doesn't apply. Returns `false` on any
 * API failure — pairing should fail closed.
 */
async function checkIsForumAdmin(chatId: number, userId: number): Promise<boolean> {
  try {
    const elevated = await telegramInbound.listMembersWithElevatedRights(chatId.toString());
    return elevated.includes(userId.toString());
  } catch (e) {
    console.warn(`[pair] getChatAdministrators(${chatId}) failed:`, e instanceof Error ? e.message : e);
    return false;
  }
}

/**
 * @description Whether `userId` created group `chatId` (Telegram's `creator` status). A member read that fails is told apart:
 * the group itself not answering (deleted, the bot removed from it) is `unreadable`; a group that answers is `notCreator` —
 * a sender who is no member at all reads that way too.
 */
async function readGroupCreatorship(chatId: number, userId: number): Promise<CurrentGroupCreatorship> {
  try {
    return (await bot.telegram.getChatMember(chatId, userId)).status === 'creator' ? 'creator' : 'notCreator';
  } catch (memberError) {
    try {
      await bot.telegram.getChat(chatId);
      return 'notCreator';
    } catch (groupError) {
      console.warn(`[pair] the served group ${chatId} cannot be read:`, groupError instanceof Error ? groupError.message : groupError, '— member read:', memberError instanceof Error ? memberError.message : memberError);
      return 'unreadable';
    }
  }
}

/**
 * @description Why `senderId` may not pair the bot with `targetGroupId` (`null`: allowed) — the rule is
 * {@link getPairingRefusal}'s, fed with this instance's owner, the group served now and the Telegram reads it needs.
 */
function getPairingRefusalFor(senderId: number, targetGroupId: number): Promise<PairingRefusal | null> {
  const ownerUserId = getOwnerUserId();
  const currentGroupId = getAllowedGroupId();
  return getPairingRefusal(
    { ownerUserId: Number.isFinite(ownerUserId) ? ownerUserId : null, senderId, currentGroupId, targetGroupId },
    {
      checkIsTargetGroupAdmin: () => checkIsForumAdmin(targetGroupId, senderId),
      readCurrentGroupCreatorship: () => (currentGroupId === null ? Promise.resolve('notCreator') : readGroupCreatorship(currentGroupId, senderId)),
    },
  );
}

/** The refusal each {@link PairingRefusal} answers `/pair` with. */
const pairingRefusalTextKeys: Record<PairingRefusal, string> = {
  notOwner: 'pair.not_owner',
  notCurrentCreator: 'pair.not_current_creator',
  currentGroupUnreadable: 'pair.current_group_unreadable',
  notAdmin: 'pair.not_admin',
};

// Telegraf builds a NEW `Telegram` client for every update (`ctx.telegram`, behind every `ctx.reply`, `ctx.answerCbQuery`
// and `ctx.editMessageText`) from `bot.telegram.options`, so the wiring of `bot.telegram` does not reach it and an
// `http://` root drops the agent again. Wire it before any handler can use it.
bot.use((ctx, next) => {
  wireBotApiClient(ctx.telegram, telegramApiAgent);
  return next();
});

// Output-trace `recv` hook — must come before every middleware that can gate or drop an update, so every update is
// recorded before any gating (access control, group routing) can drop it.
// Security: while the thread awaits a `/connect` key paste (same
// `pendingProviderConnects` state the text handler consumes later in this
// update, or while `/stt` waits for a speech-engine key), the message text is
// an API key — the preview is redacted at record time so the secret never
// lands in the on-disk trace.
bot.use(async (ctx, next) => {
  const message = ctx.message;
  const messageText = message && 'text' in message ? message.text : undefined;
  const callbackData =
    ctx.callbackQuery && 'data' in ctx.callbackQuery ? ctx.callbackQuery.data : undefined;
  const threadKey = messageText === undefined ? null : getThreadKey(ctx);
  const isThreadPendingProviderConnect =
    threadKey !== null && pendingProviderConnects.has(keyToString(threadKey));
  const awaitedSttStep = threadKey !== null ? getAwaitedSttStep(threadKey) : null;
  traceRecvUpdate({
    updateType: ctx.updateType,
    updateId: ctx.update.update_id,
    fromId: ctx.from?.id,
    chatId: ctx.chat?.id,
    threadId: message?.message_thread_id,
    preview:
      messageText === undefined
        ? callbackData
        : getRecvTracePreview(messageText, isThreadPendingProviderConnect, awaitedSttStep),
    topicName: getForumTopicServiceName(message),
    tgDateSec: message?.date,
  });
  return next();
});

/**
 * Epoch ms of the last update a human sent (a message, a button tap), `null` since the start. The updater restarts the bot only
 * after a quiet period (`quietPeriodMs`) — somebody typing right now is the one case it must not interrupt.
 */
let lastHumanInboundAt: number | null = null;
bot.use(async (ctx, next) => {
  if (ctx.message || ctx.callbackQuery) lastHumanInboundAt = Date.now();
  return next();
});

/** The update engine of this process; built at boot (`startBot`), read by the `/update` command. */
let updateEngine: UpdateEngine | null = null;

// Locale is a Telegram-chat concern, not a process env knob. Every update runs
// inside an async i18n context: explicit `/language` override for the DM/group
// wins, else this sender's Telegram `language_code`, else the last seen Telegram
// locale for that chat (for async bot-originated events), else English.
bot.use(async (ctx, next) => runWithLocale(getLocaleForContext(ctx), () => next()));

// Auto-pairing must run before any command / `on` handler so a freshly
// discovered group id is already in effect by the time the routing gates
// fire on the same update. Registered here (right after bot creation) to
// guarantee it precedes the module-scope handler registrations below.
bot.use(async (ctx, next) => {
  await tryAutoPair(ctx);
  return next();
});

// What the bot learns from every message of the served group, before any handler gates it: the sender's name and @username
// (a talker's entries keep up with a rename), an invitation that waited for this person's first message turns into a grant — so
// a message that comes with it is already a talker's — and a stranger's message is remembered for the add screen.
bot.use(async (ctx, next) => {
  try {
    await noteServedGroupSender(ctx);
  } catch (e) {
    console.warn('[access] noting the sender of an update failed:', e instanceof Error ? e.message : e);
  }
  return next();
});

// The name a topic was created with rides on the root message a client attaches to the owner's plain messages: kept as a candidate for
// the topic's name while the bot does not know it (it is offered to the owner, never applied by itself).
bot.use(async (ctx, next) => {
  try {
    await noteTopicNameCandidate(ctx);
  } catch (e) {
    console.warn('[topic-name] noting the creation name of a topic failed:', e instanceof Error ? e.message : e);
  }
  return next();
});

// Default-deny for talkers on buttons: a person an admin let talk to the agent here may tap only the agent's own question
// buttons (`checkIsTalkerCallback`). Every other tap is refused with one toast, here, so no handler or module has to know a
// talker exists — each of them keeps asking the admin gate.
bot.use(async (ctx, next) => {
  if (ctx.callbackQuery && (await checkIsTalkerTapRefused(ctx))) {
    await ctx.answerCbQuery(t('access.adminOnlyButtonToast')).catch((e) => {
      console.warn('[access] answering a refused tap failed:', e instanceof Error ? e.message : e);
    });
    return;
  }
  return next();
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Constants
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description `GENERAL_THREAD_ID` is imported from `./threadRouting`
 * (the pure routing module owns it so unit tests can reach it without
 * booting Telegraf). Plan §4.3 point 3 / R2.
 */

/**
 * @description Update types the bot subscribes to (`allowed_updates` at
 * launch). `chat_member` is NOT in Telegram's default set and must be
 * requested explicitly — it drives the immediate admin-cache invalidation on
 * promotion/demotion in the served group. The rest reproduces exactly the
 * default-set types the registered handlers use (`message` covers text, voice,
 * media and the forum service messages; `callback_query` the inline buttons).
 * Telegram REMEMBERS `allowed_updates` between polls, so the full list must
 * ride every launch — a partial list would silently unsubscribe the rest.
 */
const botAllowedUpdates: UpdateType[] = [
  'message',
  'edited_message',
  'callback_query',
  'my_chat_member',
  'chat_member',
];

/**
 * @description The output debounce window in effect for this process. The
 * persist/`queueOutput` path is group-only in DM v2 (DM streams via the native
 * draft cursor and finalizes at boundaries), so there is one value left — the
 * group cadence. The constant lives in the pure `utils/outputDebounce` module so
 * it is unit-testable without booting Telegraf; the pure timing helper
 * `getOutputFlushTiming` just receives this value as its `normalDebounceMs`.
 */
function getOutputDebounceMs(): number {
  return resolveOutputDebounceMs();
}

/**
 * Tick cadence of the Claude liveness loop (bug #11). Re-checks `checkIsBusy`
 * and refreshes the activity frame this often. ~1s reads as alive during the
 * 300ms→1.5s scrape backoff and quiet thinking stretches, while staying at/below
 * Telegram's ~1 edit/sec/chat budget so the rolling frame never triggers a 429
 * storm. The coalescer + `lastSentText` dedup drop identical re-edits, so a
 * frozen spinner glyph costs zero Bot API calls.
 */
const CLAUDE_LIVENESS_TICK_MS = 1000;

/**
 * S1/S3: the BASE floor for how often the liveness loop RE-RENDERS+SENDS the
 * working-status frame (its live `m:ss` elapsed). Decoupled from
 * {@link CLAUDE_LIVENESS_TICK_MS} (the 1s idle-CHECK cadence) so the elapsed
 * advances visibly — proving "working" vs "hung" — without a per-second
 * `editMessageText` flood near Telegram's ~1 edit/sec/chat budget. A `create`
 * (no frame yet) bypasses this and shows immediately.
 *
 * S3: under a live 429 cooldown the actual throttle scales UP to the remaining
 * cooldown (`max(this, getRateLimitRemainingMs)` in {@link checkShouldSendLivenessFrame}),
 * mirroring the relay output debounce, so the status frame stops adding
 * `editMessageText` traffic to an already-throttling chat. The 3s→5s floor bump
 * further cuts the frame's baseline edit rate (the status frame was ~half the
 * 429-storm traffic, live 2026-06-29).
 */
const claudeWorkingStatusRefreshMs = 5000;

/**
 * S2: how long the scraped TUI pane may stay byte-identical before the liveness
 * loop treats the agent as idle and FORCE-removes the working-status frame
 * (the hard anti-hang net). A genuinely working agent repaints the pane every
 * second (animated spinner + the TUI's own elapsed timer), so 30s of a static
 * pane means the turn is over even if Claude's footer busy signal is stuck —
 * never trips mid-think. See {@link checkShouldForceIdleRemoval}.
 */
const claudeIdlePaneMs = 30_000;

/**
 * S2: how long the liveness loop keeps ticking after a busy-ONSET arm (a prompt
 * was just forwarded) while Claude's footer busy signal has not flipped yet.
 * Without this grace the first idle tick would self-stop the loop (idle, no
 * frame, nothing pending) before Claude starts thinking, so a long quiet think
 * would show NO working frame (the muted-topic "looks hung" bug). ~8s comfortably
 * spans the gap between submit and Claude going busy; once busy is observed the
 * grace is cleared and normal busy ticking owns the frame.
 */
const claudeBusyOnsetGraceMs = 8_000;

/**
 * Cadence of the dedicated OpenCode sub-agent status message's elapsed-counter
 * tick. One `editMessageText` per active delegation every 10 s — far under
 * Telegram's ~1 edit/sec/chat budget, so the live "m:ss" counter never costs a
 * 429. A failed edit just retries on the next tick.
 */
const subagentTickMs = 10_000;

/**
 * Hard upper bound on how long a dedicated sub-agent status message may stay
 * open. A session that dies SERVER-SIDE emits no clean `session.idle` / parent
 * `message.finish`, so the adapter's defensive close never fires and the
 * self-re-arming {@link subagentTickMs} timer would otherwise churn the frame
 * forever, tripping the per-group 429 flood limit and starving the topic (live
 * incident 2026-08-03). Sub-agent delegations here run ~3 min; 30 min is
 * generously above any realistic length, so this only ever fires on a genuinely
 * abandoned frame — never on a healthy in-flight delegation.
 */
const subagentStatusMaxAgeMs = 30 * 60 * 1000;

/**
 * Re-fire cadence of the native typing-indicator loader. Telegram's `typing`
 * chat action self-expires after ~5 s, so the sustained loader re-sends it on
 * this interval (comfortably under the expiry) to keep the dots visible for as
 * long as the agent is working. One `sendChatAction` per tick is negligible
 * against the rate budget.
 */
const typingLoaderRefreshMs = 4_000;

/**
 * Rotating spinner glyphs for the liveness frame's neutral fallback (used only
 * when no scraped activity line is available). Cycling them on each tick makes
 * the frame visibly alive even while the scrape is quiet. Mirrors the TUI's own
 * whimsical spinner set so the relayed indicator looks native.
 */
const CLAUDE_LIVENESS_GLYPHS = ['✻', '✽', '✶', '✢'] as const;

/**
 * Small slack added on top of the remaining 429 cooldown before a deferred
 * send is retried, so the retry fires *after* the cooldown has actually
 * lifted rather than racing its boundary. Shared by the status coalescer's
 * deferred-frame retry and the B14 interactive-reply redelivery.
 */
const COOLDOWN_RETRY_SLACK_MS = 250;

// ═══════════════════════════════════════════════════════════════════════════════
//  State store — singleton populated in startBot(), referenced by handlers
// ═══════════════════════════════════════════════════════════════════════════════

let state!: StateStore;

/**
 * @description The scheduler timer engine (S3), constructed in {@link startBot}.
 * Module-level so the `/unbind` pause path, the `/bind` resume path, and the
 * shutdown handler can reach `armJob` / `disarmJob` / `shutdown` without
 * threading the instance through every caller. `null` until boot wires it.
 */
let schedulerEngine: SchedulerEngine | null = null;
/**
 * The request wake-up engine (request/answer core S4), assigned once by
 * `startBot` after the request ledger loads. Module-level like
 * {@link schedulerEngine} because the cancel paths (`/esc`, `/c`, `/quit`,
 * `/quitall`, `/new`, `/resume`, leaving the folder, switching the topic to
 * another agent or a shell) are module-level command handlers.
 */
let requestWakeUpEngine: RequestWakeUpEngine | null = null;
/** The request ledger (S2) as the topic intake (S7) sees it, set at boot before the bot MCP server serves; `null` until then. */
let topicRequestLedger: RequestLedger | null = null;

/**
 * @name TopicRequestOpening
 * @description What {@link openTopicRequest} decided for one prompt: the header
 * to put ahead of the prompt's text (empty when no request was opened) and the
 * request's id for {@link settleTopicRequestAfterDelivery} (`null` when none).
 */
interface TopicRequestOpening {
  header: string;
  requestId: string | null;
}

const noTopicRequest: TopicRequestOpening = { header: '', requestId: null };

/**
 * @description Open a request for a prompt entering a Telegram topic (S7) when
 * the topic's view has requests on and the text is not a slash command. Called
 * at the USER entry points — text, voice, file, album, `/schedule`, the
 * scheduler's forward — BEFORE the prompt is forwarded or buffered: the ledger
 * keeps the header + text as the request's prompt, with the message context (reply
 * quote, forwarded mark) folded in (re-posted when the session never took it in), and `createRequest` resolves only once the id is on disk. A
 * conversation of another platform opens its requests itself (Jira: J5). A
 * `null` intake is a prompt that is not a request by rule — an answer to the
 * agent's own question, delivered as a prompt. The intake's requester decides
 * which open request, if any, the new one supersedes (`requestGroup.ts`); the
 * header then names the replaced ones. `onCreated` runs with the new id inside
 * the create, synchronously with the request appearing open (a person's prompt
 * marks itself in delivery there: {@link deliverPersonPromptInRequest}).
 */
async function openTopicRequest(
  key: SessionKey,
  text: string,
  intake: TopicRequestIntake | null,
  messageContext?: MessageContext,
  onCreated?: (requestId: string) => void,
): Promise<TopicRequestOpening> {
  if (intake === null || !topicRequestLedger || !checkIsTelegramKey(key)) return noTopicRequest;
  const view = state.getDisplayPrefs(key).view;
  if (!checkShouldOpenTopicRequest(view, checkIsSlashCommandPrompt(text, messageContext))) return noTopicRequest;
  // The ledger keeps the prompt as it is posted — the message context folded in — because a stored prompt is what is posted
  // AGAIN when the session never took it in; the raw text would come back without the forwarded mark or the quote.
  const promptBody = getPromptWithThreadMessageContext(key, text, messageContext);
  const request = await topicRequestLedger.createRequest(key, getTopicRequestOrigin(intake), {
    createPrompt: (requestId, supersededRequestIds) => {
      onCreated?.(requestId);
      return buildTopicRequestPrompt({ requestId, source: intake.source, view, supersededRequestIds, promptBody, sender: messageContext?.nonOperatorSender });
    },
  });
  return { header: buildTopicRequestHeader(request.id, intake.source, view, request.supersededRequestIds, messageContext?.nonOperatorSender), requestId: request.id };
}

/**
 * @description Where a topic request goes once its prompt came back from the prompt path (`requests/topicRequestSettle.ts`): the
 * wake-up engine watches the turn of a prompt that reached a session (or waits behind its start), and a prompt that found no
 * session closes the request it opened. Both ports are read at call time: the engine and the ledger are assigned at boot.
 */
const { settleAfterDelivery: settleTopicRequestAfterDelivery } = createTopicRequestSettler({
  trackTurn: async (key, requestId, { isScheduledRun }) => {
    await requestWakeUpEngine?.trackForwardedTurn(key, requestId, { isRequestPrompt: true, isScheduledRun });
  },
  cancelRequest: async (requestId) => {
    await topicRequestLedger?.closeRequest(requestId, 'cancelled');
  },
  warn: (message) => console.warn(message),
});
/** What the bot's own limit-wait answer needs (S5); set at boot next to the engine. */
let requestLimitWaitAnswerDeps: LimitWaitAnswerDeps | null = null;

/**
 * @description The answers-only gate (plan S9): whether an agent event is
 * rendered in `key`'s topic. Read per event, so a view switch applies to the
 * next event; a conversation of another platform has no topic to hide it from
 * and is never gated here (its events are routed by `dispatchAdapterEvent`).
 */
function checkIsAgentEventShownInTopic(key: SessionKey, event: AgentStreamEvent): boolean {
  if (!checkIsTelegramKey(key)) return true;
  return checkIsAgentEventShown(state.getDisplayPrefs(key).view, event);
}

/**
 * @description Resolve the live `DATA_DIR` from the state store. The store
 * owns `state.json` in that directory, so its parent is the single source of
 * truth for where bot-owned data (including intake files) lands.
 */
function getDataDir(): string {
  return path.dirname(state.stateFilePath);
}

/** The shared todo registry (`todos/`), built on first use: its store lives in `DATA_DIR`, known once the state is. */
let todoRegistry: TodoRegistry | null = null;

function getTodoRegistry(): TodoRegistry {
  todoRegistry ??= createTodoRegistry({ store: new TodoStore(getDataDir()), getNowMs: Date.now, onItemsChanged: (key) => topicIndicator.requestRefresh(key) });
  return todoRegistry;
}

/**
 * The «Bot skills» switch (`/bot_skills`, `utils/botSkills.ts`): the topic's own choice, else General's value, else `settings.json`'s
 * `botSkills` (re-read when the file changes), else ON. `state` is read when asked, so the reader is registered once it is loaded.
 */
const botSkillsSources: BotSkillsSources = {
  getGeneralValue: () => state.getBotSkillsGlobalValue(),
  getTopicOverride: (key) => state.getBotSkillsOverride(key),
  getSettingsValue: createBotSkillsSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line)),
};
const botSkillsReader = createBotSkillsReader(botSkillsSources);

/**
 * The cap on tracker task agents (`trackers/taskAgentLimit.ts`): General's value, else `settings.json`'s
 * `taskAgents.maxConcurrent` (re-read when the file changes), else the built-in default. `state` is read when asked.
 */
const taskAgentLimitSources: TaskAgentLimitSources = {
  getGeneralValue: () => state.getTaskAgentsMaxConcurrentGlobalValue(),
  getSettingsValue: createTaskAgentsMaxConcurrentReader(() => getInstanceSettingsPath(), (line) => console.error(line)),
};

/** The slots of the tracker task agents and their wait list; built at boot, once the request ledger is loaded. */
let taskAgentSlots: TaskAgentSlots | null = null;

/** `settings.json`'s `todo` (on / off, the reminder's interval), re-read when the file changes. */
const readTodoSettings = createTodoSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line));

/** The staleness reminder's interval now; `null` = off (the feature or its reminder). */
function getTodoReminderIntervalMsNow(): number | null {
  return getTodoReminderIntervalMs(readTodoSettings(), ENV.testTimings.todoReminderIntervalMs);
}

/** `settings.json`'s `limitReminders` (General's interval for the accounts note), re-read when the file changes. */
const readLimitRemindersSettings = createLimitRemindersSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line));
/** The worker roles the operator changed (`/workers`): read at every `claude_profiles` call, so a change reaches the next launch. */
const readWorkerRolesSettings = createWorkerRolesSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line));

/** The accounts note's interval of a conversation in ms (its own choice, else General's, else 1 h; the test window replaces it); `null` = Off. */
function getConversationLimitReminderIntervalMs(key: SessionKey): number | null {
  return getLimitReminderIntervalMs(resolveLimitRemindersMinutes(readLimitRemindersSettings(), state.getLimitRemindersOverride(key)), ENV.testTimings.limitReminderIntervalMs);
}

/** The quiet period, the summary floor and the orchestration window of the accounts note, with the test windows applied. */
function getLimitNoteWindows(): LimitNoteWindows {
  return {
    ...defaultLimitNoteWindows,
    minQuietMs: ENV.testTimings.limitNoteQuietMs ?? defaultLimitNoteWindows.minQuietMs,
    summaryFloorMs: ENV.testTimings.limitNoteSummaryFloorMs ?? defaultLimitNoteWindows.summaryFloorMs,
  };
}

let limitNotes: LimitNotes | null = null;

/**
 * The accounts note (`limitNotes/`): what a carrier prompt, a bot send tool's result and the two orchestration calls
 * (`claude_profiles`, a worker watch) say to it. It reads the usage cache and the conversation's record and writes only the record —
 * it never stamps activity, writes to an agent, wakes a session or opens a request (`limitNotes/README.md` § Lifecycle safety).
 */
function getLimitNotes(): LimitNotes {
  limitNotes ??= createLimitNotes({
    getRecord: (key) => state.getLimitNoteRecord(key),
    setRecord: (key, record) => state.setLimitNoteRecord(key, record),
    getIntervalMs: getConversationLimitReminderIntervalMs,
    getWindows: getLimitNoteWindows,
    // The report `claude_profiles` answers a new worker's launch with: the same pick and order, never a second ranking.
    getReport: (nowMs) => buildClaudeProfilesCreditReport(getClaudeProfileUsageViews(), null, nowMs, { chainScope: getClaudeLaunchChainScope(state.getFallbackChain()) }),
    getOpenCodeUsage: () => state.getOpenCodeProviderUsages(),
    getTimezone: getCurrentTimezone,
    getBackendName: (key) => getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name,
    getNowMs: Date.now,
    log: (line) => console.log(line),
  });
  return limitNotes;
}

/**
 * The reminder line a prompt forwarded now carries (D11 form a), or `null`; taking it counts as delivered. The lists
 * are a courtesy to the agent: a failure here is logged and the prompt goes on without the line.
 */
function takeTodoPromptReminder(key: SessionKey): string | null {
  try {
    return getTodoRegistry().takePromptReminder(key, getTodoReminderIntervalMsNow(), Date.now());
  } catch (e) {
    console.error(`[todos] ${keyToString(key)}: the reminder line could not be taken:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/** The staleness reminder's poll (`todos/reminderEngine.ts`), built at boot and started once the sessions are restored. */
let todoReminderEngine: TodoReminderEngine | null = null;
/** The accounts note's mid-turn delivery (`limitNotes/engine.ts`); built at boot, started with the sessions restored. */
let limitNotesEngine: LimitNotesEngine | null = null;

let todoRepositories: RepositoryIdentityReader | null = null;

/** Which folders are one git repository (`todos/projects.ts`), cached; the root commits persist in `DATA_DIR/todos`. */
function getTodoRepositories(): RepositoryIdentityReader {
  todoRepositories ??= createRepositoryIdentityReader({
    runGit: runGitInFolder,
    rootCommitStore: createRepositoryRootCommitFile(getTodosDir(getDataDir())),
  });
  return todoRepositories;
}

/** What the boards need of the Jira connector (D55, D57); set at boot when it is loaded. */
let todoJiraConversations: Pick<JiraConnector, 'getConversationRepositoryNames' | 'getConversationTitle'> | null = null;

/**
 * A bound conversation as the project grouping sees it before git is asked: complete (a Jira issue, a folder that does
 * not resolve), or still needing its folder's repository.
 */
function describeTodoProjectMember({ key, data }: ReturnType<typeof state.listBindings>[number]): { member: TodoProjectMember } | { conversationKey: string; workDir: string } {
  const conversationKey = keyToString(key);
  if (key.platform === 'jira') {
    return { member: { conversationKey, workDir: null, identity: null, jiraRepositoryNames: todoJiraConversations?.getConversationRepositoryNames(key) ?? null } };
  }
  const decision = resolveBoundWorkDir(ENV.workRoot, data);
  return decision.kind === 'proceed' ? { conversationKey, workDir: decision.workDir } : { member: { conversationKey, workDir: null, identity: null } };
}

/** The instance's project boards (D15, D16, D57), waiting for git where a folder's read is due. */
async function listTodoProjects(): Promise<TodoProject[]> {
  const repositories = getTodoRepositories();
  const members = await Promise.all(state.listBindings().map(async (binding): Promise<TodoProjectMember | undefined> => {
    const described = describeTodoProjectMember(binding);
    if ('member' in described) return described.member;
    const identity = await repositories.read(described.workDir);
    return identity === undefined ? undefined : { ...described, identity };
  }));
  return groupTodoProjects(members.filter((member) => member !== undefined), state.getTodoProjectOverrides());
}

/**
 * The project boards as known NOW, never waiting for git and never yielding (a prompt, the mid-turn poll): `null` while a
 * bound folder was never read — its read starts now, with every other one due.
 */
function peekTodoProjects(): TodoProject[] | null {
  const repositories = getTodoRepositories();
  const members = state.listBindings().map((binding): TodoProjectMember | undefined => {
    const described = describeTodoProjectMember(binding);
    if ('member' in described) return described.member;
    const identity = repositories.peek(described.workDir);
    return identity === undefined ? undefined : { ...described, identity };
  });
  return members.every((member) => member !== undefined) ? groupTodoProjects(members, state.getTodoProjectOverrides()) : null;
}

/** The bound folders' due repository reads start in the background (boot, a bind), so the next prompts find the grouping known. */
function warmTodoProjects(): void {
  if (!readTodoSettings().isEnabled) return;
  try {
    peekTodoProjects();
  } catch (e) {
    console.error('[todos] the bound folders\' repositories could not be read:', e instanceof Error ? e.message : e);
  }
}

/** The project of `key`'s conversation, waiting for git; `null` = in none. */
async function getTodoProjectOf(key: SessionKey): Promise<TodoProject | null> {
  const conversationKey = keyToString(key);
  return (await listTodoProjects()).find((project) => project.memberKeys.includes(conversationKey)) ?? null;
}

/** The project of `key`'s conversation as known now; `null` = in none, `undefined` = not known without waiting. */
function peekTodoProjectOf(key: SessionKey): TodoProject | null | undefined {
  const conversationKey = keyToString(key);
  const projects = peekTodoProjects();
  return projects === null ? undefined : (projects.find((project) => project.memberKeys.includes(conversationKey)) ?? null);
}

/** How a conversation is named on a board and in the picker: `#topic (folder)`, or the issue `PROJ-123 «summary»` (D55). */
function getTodoConversationLabel(conversationKey: string): string {
  const key = tryKeyFromString(conversationKey);
  if (key === null) return conversationKey;
  if (key.platform === 'jira') {
    const title = todoJiraConversations?.getConversationTitle(key) ?? null;
    return title === null ? key.thread : `${key.thread} «${title}»`;
  }
  const binding = state.getBinding(key);
  return `#${binding?.topicName ?? `topic ${key.thread}`}${binding ? ` (${binding.subdir})` : ''}`;
}

/**
 * How a conversation stands for the project board and `/todo`: its session (working as the topic's name mark reads it —
 * `checkIsAdapterWorking`, so a json-stream agent's own background work counts) and the workers its agent watches.
 */
function getTodoPeerActivity(conversationKey: string): TodoPeerActivity {
  const key = tryKeyFromString(conversationKey);
  if (key === null) return { session: 'asleep', workerCount: 0 };
  const adapter = getThreadAdapter(key);
  const workerCount = getTopicWorkers(key).count;
  if (!adapter.checkIsActive(key)) return { session: 'asleep', workerCount };
  return { session: checkIsAdapterWorking(adapter, key) ? 'working' : 'idle', workerCount };
}

let todoBoard: TodoBoard | null = null;

/** The project boards (`todos/board.ts`), built on first use like the registry. */
function getTodoBoard(): TodoBoard {
  todoBoard ??= createTodoBoard({
    store: getTodoRegistry().getStore(),
    getProjectOf: getTodoProjectOf,
    peekProjectOf: peekTodoProjectOf,
    getPeerLabel: getTodoConversationLabel,
    getPeerActivity: getTodoPeerActivity,
    getNowMs: Date.now,
  });
  return todoBoard;
}

/** The agent lost its context: its next prompt carries the whole board (D20). Logged, never thrown, on a lifecycle path. */
function noteTodoFreshContext(key: SessionKey): void {
  try {
    getTodoBoard().noteFreshContext(key);
  } catch (e) {
    console.error(`[todos] ${keyToString(key)}: the board's seen state could not be reset:`, e instanceof Error ? e.message : e);
  }
}

let midTurnInbox: MidTurnInbox | null = null;

/**
 * The per-session mid-turn inbox a running Claude agent reads after its next tool call (`utils/midTurnInbox.ts`): the project board's
 * section and the accounts note's. One `PostToolUse` hook serves both; each section is offered and withdrawn on its own rules.
 */
function getMidTurnInbox(): MidTurnInbox {
  midTurnInbox ??= createMidTurnInbox({ inboxDir: getMidTurnInboxDir(getDataDir()) });
  return midTurnInbox;
}

let todoMidTurn: TodoMidTurn | null = null;

/** Mid-turn delivery of the board (`todos/midTurn.ts`): the Claude inbox hook, the note into a running OpenCode turn. */
function getTodoMidTurn(): TodoMidTurn {
  todoMidTurn ??= createTodoMidTurn({
    board: getTodoBoard(),
    inbox: getMidTurnInbox(),
    getClaudeSessionId: (key) => {
      const adapterName = getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name;
      return adapterName !== undefined && checkIsClaudeBackend(adapterName) ? getResumableSessionId(key) : null;
    },
    // Into the running turn only (D21): never a new turn, never through the prompt path that resets the turn.
    postRunningTurnNote: async (key, text) => getThreadAdapter(key).queueNoteIntoRunningTurn?.(key, text) ?? false,
  });
  return todoMidTurn;
}

let todoTools: TodoTools | null = null;

function getTodoTools(): TodoTools {
  todoTools ??= createTodoTools({ registry: getTodoRegistry(), board: getTodoBoard(), onBoardShown: discardTodoInbox });
  return todoTools;
}

/** A turn start the bot makes carries the board itself: a waiting mid-turn inbox is withdrawn (or counted, if taken). */
function discardTodoInbox(key: SessionKey): void {
  try {
    getTodoMidTurn().discardInbox(key);
  } catch (e) {
    console.error(`[todos] ${keyToString(key)}: the mid-turn inbox could not be withdrawn:`, e instanceof Error ? e.message : e);
  }
}

/**
 * A turn start the bot makes, a session boundary: the accounts note's mid-turn section of the inbox is withdrawn unseen — a tool call of
 * the old turn must not take a note the prompt may carry itself, or one meant for a session that is gone — and the note stays due.
 */
function withdrawAccountsInbox(key: SessionKey): void {
  try {
    getMidTurnInbox().withdraw(key, 'accounts');
  } catch (e) {
    console.error(`[limit-notes] ${keyToString(key)}: the mid-turn inbox could not be withdrawn:`, e instanceof Error ? e.message : e);
  }
}

/**
 * The board block a prompt forwarded now carries (D20), or `null`; taking it counts as seen. A failure never stops the prompt.
 * Synchronous: it sits between the forward's decision and the write (see `TodoBoard.takePromptBoard`).
 */
function takeTodoPromptBoard(key: SessionKey): string | null {
  if (!readTodoSettings().isEnabled) return null;
  try {
    return getTodoBoard().takePromptBoard(key);
  } catch (e) {
    console.error(`[todos] ${keyToString(key)}: the project board could not be built:`, e instanceof Error ? e.message : e);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Per-thread in-memory state
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description UI state per `SessionKey` — tracks the editable message id,
 * status indicator, and loader message used for the typing UX. Lives in
 * memory only (re-derived on bot restart from the next outgoing message).
 *
 * Persistent state — bindings, agent choice, message-id history — lives
 * in `state.json` via {@link StateStore}, not here.
 */
interface ThreadMessageState {
  /** Most recent assistant-message id we can edit in place. */
  lastMessageId: number | null;
  /** Source (pre-render) text currently shown in `lastMessageId` — the append base for streaming continuations. */
  lastMessageText: string | null;
  /** True when next output should send a new message instead of editing. */
  needsNewMessage: boolean;
  /**
   * The sole "agent is working" loader: a timer that re-fires the native typing
   * indicator (`sendChatAction('typing')`) while the bot waits for output (a
   * self-greeting boot, every prompt forward). `null` = no loader running.
   * Re-fired because Telegram's typing action self-expires after a few seconds.
   * Cleared ONLY by a real event (first output / status / question / teardown /
   * start-fail) — never by a timeout, so a long-thinking agent keeps the loader.
   */
  typingLoaderTimer: NodeJS.Timeout | null;
  /** Transient status/spinner message id — replaced by permanent text. */
  statusMessageId: number | null;
  /**
   * Thinking (chain-of-thought) message id — owned independently of
   * {@link statusMessageId} so the live "☁️ thinking …" indicator can persist
   * across tool-status churn. Lifecycle per the thinking
   * {@link DisplayVerbosityMode}: edited live while reasoning, then (per mode)
   * collapsed to "💭 thought for {N}s", left as-is, or deleted when the answer
   * starts. `null` = no thinking message. The accumulated reasoning text
   * mirrors what the adapter sent, so a `full`-mode live frame can re-render
   * the full body on each edit.
   */
  thinkingMessageId: number | null;
  /**
   * Monotonic generation for the thinking-message lifecycle, bumped on every
   * {@link clearThinkingMessage} (session end / question takeover). A create in
   * flight captures it before its `await` and re-checks after: a clear that
   * lands mid-create bumps the generation, so the just-created message is
   * DELETED instead of resurrecting `thinkingMessageId` as an orphan under the
   * "session ended" / question UI. (Mirror of {@link statusFrameGeneration} —
   * the persist path `finishThinkingMessage` does NOT bump it, so a normal
   * collapse/keep leaves the message in the chat.)
   */
  thinkingFrameGeneration: number;
  /**
   * Monotonic generation for the status-frame lifecycle, bumped on every
   * `deleteStatusMessage`. `sendStatusFrame` captures it before creating a new
   * message and re-checks after the `await` (see `getStatusFrameStoreDecision`):
   * a delete that lands mid-create bumps the generation, so the just-created
   * message is discarded instead of resurrecting `statusMessageId` as an orphan.
   * The anti-thrash guard that keeps the spinner a SINGLE, reliably-removed frame.
   */
  statusFrameGeneration: number;
  /**
   * Claude liveness loop (bug #11): a self-disarming per-thread timer that keeps
   * an activity frame on screen for the WHOLE busy period, driven by
   * `checkIsBusy` rather than opportunistic scrape emits. `null` = no loop armed.
   */
  livenessTimer: NodeJS.Timeout | null;
  /**
   * Latest activity text the Claude scrape produced (the `✻ Verb… (Ns · tokens)`
   * line), fed in from `handleAdapterStatus`. The liveness frame prefers this
   * over the neutral `agent.workingIndicator` fallback. `null` = none seen yet.
   */
  lastActivityText: string | null;
  /** Rotating index into {@link CLAUDE_LIVENESS_GLYPHS} for the fallback frame. */
  livenessGlyphIndex: number;
  /** Last `checkIsBusy` reading, so the loop can detect a busy→idle edge. */
  wasBusy: boolean;
  /**
   * Epoch ms the current busy turn started — the base for the working-status
   * frame's live `m:ss` elapsed (S1 un-freeze). Set when the liveness loop arms
   * a FRESH turn (idle→busy edge) and reset when a new prompt is forwarded;
   * cleared (`null`) when the loop stops, so the next turn restarts at 0:00.
   * Held STABLE across a turn's output-delete→recreate churn so the counter
   * stays monotonic within the turn.
   */
  workingSince: number | null;
  /**
   * Epoch ms the liveness loop last RE-RENDERED+SENT the working frame, gating
   * the {@link claudeWorkingStatusRefreshMs} send throttle so the 1s idle-CHECK
   * tick does not push a per-second `editMessageText`. `0` = never sent this
   * process; a fresh turn's first tick always passes (its base is far in the past).
   */
  lastLivenessSentAt: number;
  /**
   * Idle-removal latch (S2): set true when the loop force-removed the frame
   * because the scraped pane went static for ≥ {@link claudeIdlePaneMs}. While
   * latched the loop must NOT recreate a working frame (the hard guarantee: a
   * finished/idle agent never leaves a status hanging). Cleared when a new
   * prompt is forwarded / the loop next arms a fresh turn — so the status is
   * not recreated until genuine new activity re-arms it.
   */
  statusIdleSuppressed: boolean;
  /**
   * Busy-onset arming grace deadline (epoch ms), S2: set when the liveness loop
   * is armed by a freshly-forwarded prompt (not a scrape emit). Until Claude's
   * footer busy signal flips — or this deadline passes — the loop keeps ticking
   * instead of self-stopping on the first idle reading, so a long quiet think
   * still shows a working frame. `0` = not in a busy-onset grace. Cleared the
   * moment busy is observed and on teardown.
   */
  busyOnsetArmedUntil: number;
  /**
   * Dedicated OpenCode sub-agent (delegation) status message id, owned
   * INDEPENDENTLY of {@link statusMessageId} (the fix for the flood bug — the
   * shared status re-`sendMessage`d a new message on every child-text burst).
   * The `minimal`/`short` `/subagent` "working" indicator: ONE message, edited
   * in place with a ticking elapsed counter. `null` = none open. Created on
   * delegation start, deleted on its end / session teardown / question takeover.
   */
  subagentStatusMessageId: number | null;
  /**
   * Epoch ms when the current sub-agent status message opened — the base for
   * the elapsed `m:ss` counter. `null` when no message is open.
   */
  subagentStartedAt: number | null;
  /**
   * Sticky last non-null delegation title for the open sub-agent status
   * message, re-rendered on every elapsed tick. `null` = the delegation never
   * carried a title (falls back to the generic label at render time).
   */
  subagentTitle: string | null;
  /**
   * Self-re-arming unref'd timer that re-edits the sub-agent status message
   * with the updated elapsed time every {@link subagentTickMs}. `null` = not
   * armed (no message open). Mirrors {@link livenessTimer}'s lifecycle.
   */
  subagentTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Last text the sub-agent status refresh DECIDED to enqueue — recorded
   * synchronously at decision time, not after the send resolves (S1' coalescing
   * dedup, see {@link checkShouldEnqueueSubagentStatus}). `refreshSubagentStatus`
   * skips the edit when the freshly rendered line equals this. Recording it at
   * decision time (rather than the old "last delivered" semantics) is what stops
   * a burst of same-second refreshes from stacking identical `editMessageText`
   * closures into the per-thread FIFO while the pacer drains them one every 2s —
   * that backlog head-of-line-blocked the agent's own answer and hung the topic
   * (live 2026-08-07; earlier 400-churn variant 2026-08-03). `null`
   * on open / post-clear so the first real edit always lands.
   */
  lastSubagentText: string | null;
  /**
   * Whether a sub-agent status `editMessageText` is currently in flight (from
   * {@link refreshSubagentStatus} enqueue to resolve). Guards against enqueuing a
   * second edit while one is still draining the pacer — the coalescing half of
   * the fix above; at most ONE status edit rides the FIFO at a time. `false` when
   * idle / no message open.
   */
  subagentEditInFlight: boolean;
  /**
   * The «🎙 Transcribing the voice message…» notes on screen — one per voice message that waits for its text longer than
   * `voiceProgressNoteDelayMs` (voices queue per topic, so there can be several). Kept here so the graceful-shutdown sweep
   * and, through the persisted transient-frame set, the boot reconciliation delete a note a restart would otherwise strand.
   * Empty = none.
   */
  voiceProgressNoteIds: number[];
  /**
   * Leftovers of an earlier process — a status frame or a voice note a graceful stop or a crash left on screen — whose delete
   * FAILED in a way a retry can fix (a network error, a 429, a 5xx). Kept (and persisted with the other transient ids) so the
   * next sweep and the next boot try again instead of forgetting a message nothing else records; a final answer (already gone,
   * too old, refused) settles an id. During a shutdown sweep it also holds every id the sweep is deleting right now. Empty = none.
   */
  undeletedMessageIds: number[];
}

/** A topic's group-mode output: its ordered backlog of unsent text and the loop that sends it (`utils/groupOutputBacklog.ts`). */
type OutputQueueState = GroupOutputBacklog;

/**
 * @description Per-thread coalescer for `status` (thinking / spinner) events.
 *
 * Claude's tmux poller can emit a status update every ~300 ms while the
 * agent is thinking, and each one used to translate into its own
 * `editMessageText` call going through the rate-limiter FIFO. A burst of
 * 10 thinking-text changes would put 10 edit operations into the queue —
 * and any real `output` arriving in the middle of that burst had to wait
 * behind them all (this was the "thinking blocks output even within one
 * thread" symptom).
 *
 * The coalescer enforces "at most one status send in flight per thread"
 * and "latest text always wins":
 *
 * - When a status arrives, `pendingText` is overwritten unconditionally.
 *   Stale intermediate frames are dropped before they ever reach Telegram.
 * - If no flush is currently running, one is started; otherwise the
 *   in-flight flush will pick up the new text after it finishes the
 *   current send.
 * - When real `output` arrives (`handleAgentOutput`), `pendingText` is
 *   cleared — there's no point sending a "Thinking…" frame that the
 *   output is about to replace anyway.
 */
interface StatusCoalesceState {
  /** Latest status text not yet sent. `null` = nothing pending. */
  pendingText: string | null;
  /** A `flushStatusCoalescer` loop is currently running. */
  inFlight: boolean;
  /**
   * Last status frame that actually reached Telegram for this thread.
   * Lets the flush loop skip a re-send of identical text (which only earns
   * a `400 "message is not modified"` and wastes a send-budget token).
   */
  lastSentText: string | null;
  /**
   * Armed timer that resumes a flush deferred during a 429 cooldown. While
   * set, new status events only refresh `pendingText` (the newest frame
   * wins) instead of arming a second timer. `null` = none armed.
   */
  deferRetryTimer: NodeJS.Timeout | null;
  /**
   * How many times the status frames were superseded so far (`supersedeStatusFrames`). A status frame waits for the
   * ordering `finalize` in `handleAgentStatus`; if this count grew by the time it resumes, something newer than the
   * frame (real output, a question, an error, the forced idle removal) came meanwhile and the frame is dropped.
   */
  supersedeCount: number;
}

/**
 * @description Per-thread coalescer for the live "☁️ thinking …" indicator.
 *
 * The OpenCode reasoning stream is chatty: even after the adapter's 400 ms
 * debounce, a long chain-of-thought emits many `live` frames. Routing each one
 * into its own `editMessageText` would burn the chat-wide send budget that
 * real output and interactive replies need. The coalescer enforces "at most one
 * thinking edit in flight per thread" and "latest frame wins" (same shape as
 * {@link StatusCoalesceState} but for the dedicated thinking message id).
 */
interface ThinkingCoalesceState {
  /** Latest thinking frame not yet sent — its HTML and its plain twin as ONE value. `null` = nothing pending. */
  pending: AgentFrame | null;
  /** A `flushThinkingCoalescer` loop is currently running. */
  inFlight: boolean;
  /** Last frame that actually reached Telegram — skip an identical re-send. */
  lastSentHtml: string | null;
  /**
   * When `true`, the pending frame is the response's FINAL one (the short-mode
   * "thought for {N}s" collapse). The flush loop edits it onto the SAME message,
   * THEN detaches the tracked id (`finishThinkingMessage`) — doing the detach
   * before the edit would make the collapse create a new message instead of
   * replacing the live indicator in place.
   */
  detachAfterDrain: boolean;
}

const threadMessageStates = new Map<string, ThreadMessageState>();
const outputQueues = new Map<string, OutputQueueState>();
const pendingQuestions = new Map<string, PendingQuestionState>();
/**
 * @description Per-thread id of the question message currently PINNED in the
 * topic (in-memory only). A pinned message pierces a MUTED topic, so pinning the
 * pending question is how the operator — who keeps every topic muted — gets a
 * Telegram notification about it. Source of truth for {@link unpinThreadQuestion};
 * re-established after a restart by the OpenCode persisted-`messageId` fallback
 * and Claude's live re-scrape, so it needs no persistence of its own.
 */
const questionPinnedMessageId = new Map<string, number>();
/**
 * @description Per-thread id of the PINNED "logged-out" notice (in-memory). Its
 * presence is ALSO the one-notice-per-logout-episode guard: while set, a repeat
 * `apiError('auth')` is a no-op. Deliberately SEPARATE from
 * {@link questionPinnedMessageId} — an auth notice must never clobber a real
 * pending question's pin. Cleared (and the message unpinned) on recovery (the
 * first real output after re-login) and at the session-END / teardown sites
 * (session closed/stopped, `/new` release, `/quit`, leaving the folder) — but
 * NOT at the user-takeover {@link cancelApiRetry} sites, which must not
 * re-notify (see the NOTE in {@link cancelApiRetry}).
 */
const authNoticePinnedMessageId: PinnedNoticeSlots = new Map();
/**
 * @description Per-thread id of the PINNED "the limit reset, work resumed" notice
 * (in-memory). A limit wait can run for hours in a MUTED topic, so the one message
 * announcing that work is moving again is pinned WITH a notification — the pin is
 * the only thing that pierces mute. Its presence doubles as the one-pin-per-episode
 * guard. Retired (unpinned, guard dropped) by {@link cancelApiRetry}, i.e. on the
 * thread's next genuine user message and at every session-end / teardown site, so
 * pins never accumulate one per episode.
 */
const limitResumeNoticePinnedMessageId: PinnedNoticeSlots = new Map();
/**
 * @description Threads that already got the "auto-continue is OFF for this topic"
 * notice for the CURRENT limit episode. Without it every repeated limit frame
 * (Claude re-scrapes, OpenCode can repeat `session.error`) would post the notice
 * again — the arming path gets that dedup for free from `decideRetryAction`'s
 * `pending` check, but the OFF path arms nothing and so needs its own guard.
 * Cleared by {@link cancelApiRetry} (the user took over / the session went away).
 */
const autoContinueOffNoticedThreads = new Set<string>();
/**
 * @description Threads that already got the «API credits used up» notice for the CURRENT episode
 * ({@link handleBalanceExhausted}): that flow arms no retry either, so — like the OFF notice above — a repeated frame
 * of the same error needs its own guard. Cleared by {@link cancelApiRetry} (the user took over / the session went away).
 */
const balanceExhaustedNoticedThreads = new Set<string>();
/**
 * The OPEN «switch» offer per thread (`utils/fallbackChain.ts`): the limit episode the buttons on the notice
 * were posted for, the rung the topic was on and the candidate list the buttons index into. A tap is honoured
 * only while the thread's open offer is the button's episode; retired with the episode in {@link cancelApiRetry}.
 */
const fallbackSwitchOffers = new Map<string, { episodeId: number; from: FallbackChainEntry | null; candidates: FallbackChainEntry[] }>();
const threadModelLists = new Map<string, string[]>();
const awaitingModelSelection = new Set<string>();
const statusCoalescers = new Map<string, StatusCoalesceState>();
const thinkingCoalescers = new Map<string, ThinkingCoalesceState>();

/**
 * @description Per-thread backstop against a runaway flood of byte-identical
 * PERMANENT output (flood 2026-06-16: a Claude topic re-emitted one table ~500
 * times). Defense-in-depth behind the table-emit root-cause fix (S1) — caps ANY
 * emit path that re-sends the same large block. Reset on every session
 * stop/closed/unbind via `clearThreadQueues`. See `utils/identicalOutputGuard`.
 */
const identicalOutputGuard = createIdenticalOutputGuard();

/**
 * @description Register/replace a thread's pending interactive question in BOTH
 * the in-memory `pendingQuestions` map and the persisted store, so a restart
 * can restore it (the in-memory map is otherwise lost — see `state.ts`). Single
 * choke point for every `pendingQuestions.set(...)` / `messageId` patch so the
 * two copies never drift. The store write is debounced + fire-and-forget; the
 * in-memory set is what the live button handlers read, so it must be synchronous.
 */
function setPendingQuestion(key: SessionKey, value: PendingQuestionState): void {
  pendingQuestions.set(keyToString(key), value);
  topicIndicator.requestRefresh(key);
  state.setPendingQuestion(key, value).catch(e =>
    console.error('[pendingQuestion] persist failed:', e),
  );
}

/**
 * @description The ONE place a thread's pending interactive question is removed: from the in-memory map, the persisted store
 * and the re-post and set-aside-timer bookkeeping, so memory and disk stay in lockstep. Everything it does is STARTED in the
 * same tick, in order — the saved-state clear and the pin step queue behind whatever else touches them — so a question the
 * agent asks right after cannot be wiped by a removal that is still finishing: its own writes queue after this one's.
 *
 * `isPinKept`: the bot SET the question aside, so its pin stays — it belongs to the set-aside record now. The map entry that
 * tracks «the pinned question» is dropped WITHOUT unpinning, so the pin of the question the agent asks next neither retires it
 * nor counts as a re-pin (which is silent); taken under the pin lock, after any pin of this question still in flight. Otherwise
 * the pin is released. Resolves once the saved state and the pin step are done.
 */
function dropPendingQuestion(key: SessionKey, options: { isPinKept: boolean }): Promise<void> {
  const kStr = keyToString(key);
  let pinStep: Promise<void>;
  if (options.isPinKept) {
    pinStep = questionPinLock.withLock(kStr, async () => {
      questionPinnedMessageId.delete(kStr);
    });
  } else {
    // Post-restart OpenCode: the in-memory pin map was lost on restart but the
    // question message is still pinned on Telegram (its id lives on the persisted
    // `pendingQuestions` entry). Seed the map from it so the unpin below finds the
    // id — deterministic, with no reliance on sync execution order against the
    // `delete` that follows. The live case is a no-op (the map already holds the
    // id; `has` is true).
    const pending = pendingQuestions.get(kStr);
    if (pending?.messageId != null && !questionPinnedMessageId.has(kStr)) {
      questionPinnedMessageId.set(kStr, pending.messageId);
    }
    pinStep = unpinThreadQuestion(key);
  }
  pendingQuestions.delete(kStr);
  topicIndicator.requestRefresh(key);
  const savedStateStep = state.clearPendingQuestion(key).catch(e =>
    console.error('[pendingQuestion] clear failed:', e),
  );
  clearQuestionRepostState(key);
  clearQuestionSetAsideTimer(key);
  return Promise.all([pinStep, savedStateStep]).then(() => undefined);
}

/** @description Drop a thread's pending question and release its pin ({@link dropPendingQuestion}); not awaited. */
function clearPendingQuestion(key: SessionKey): void {
  void dropPendingQuestion(key, { isPinKept: false });
}

// ── keep a pending question at the bottom of its topic (plan S3) ──

/**
 * @description Per-thread bookkeeping for the "keep the question at the bottom"
 * re-post (S3). `wasLastSendTheQuestion` is the loop guard: true right after the
 * question is (re-)posted, flipped false by {@link onThreadActivityWhileQuestionPending}
 * as soon as anything else is sent below it. `repostTimer` debounces a burst of
 * output into ONE re-post.
 */
interface QuestionRepostState {
  wasLastSendTheQuestion: boolean;
  repostTimer: NodeJS.Timeout | null;
  /**
   * True while {@link postPendingQuestionAt} is between starting its send and
   * storing the new `messageId`. The re-post path must not run in that window:
   * it would read the PREVIOUS question's `messageId` and delete the wrong
   * message (live race 2026-06-10 — answered-Q1 "✅" deleted, Q2 duplicated).
   */
  isPostInFlight: boolean;
}

const questionRepostStates = new Map<string, QuestionRepostState>();

/**
 * Per-thread serial queues for QUESTION-LIFECYCLE transitions (initial post,
 * re-post-to-bottom, answer→advance→post-next). Each transition spans several
 * awaited sends through the rate-limited send queue, so two transitions
 * running concurrently interleave across SECONDS — live race 2026-06-10: a
 * re-post armed by output below the question executed its delete AFTER the
 * user had already answered, removing the message the answer path was about
 * to ✅-edit ("message to edit not found") and orphaning/duplicating posts.
 * Serializing the transitions makes each one see the other's COMPLETED state.
 * Entries are tiny (an idle queue holds one resolved promise) and bounded by
 * the number of topics, so they are never evicted.
 */
const questionLifecycleQueues = new Map<string, SerialQueue>();

function runQuestionLifecycleOp<T>(key: SessionKey, op: () => Promise<T>): Promise<T> {
  const kStr = keyToString(key);
  let queue = questionLifecycleQueues.get(kStr);
  if (!queue) {
    queue = createSerialQueue();
    questionLifecycleQueues.set(kStr, queue);
  }
  return queue.run(op);
}

/**
 * Debounce window for the S3 re-post: a busy sub-agent streams many chunks back
 * to back; collapse the whole burst into a single delete+re-post of the
 * question instead of thrashing it per chunk.
 */
const questionRepostDebounceMs = 1_200;

function getQuestionRepostState(key: SessionKey): QuestionRepostState {
  const kStr = keyToString(key);
  let s = questionRepostStates.get(kStr);
  if (!s) {
    s = { wasLastSendTheQuestion: false, repostTimer: null, isPostInFlight: false };
    questionRepostStates.set(kStr, s);
  }
  return s;
}

function clearQuestionRepostState(key: SessionKey): void {
  const s = questionRepostStates.get(keyToString(key));
  if (s?.repostTimer) clearTimeout(s.repostTimer);
  questionRepostStates.delete(keyToString(key));
}

/**
 * @description Record that the question message itself was just (re-)posted —
 * so the next {@link onThreadActivityWhileQuestionPending} knows the question is
 * currently at the bottom and must NOT re-post in reaction to its own send (the
 * loop guard). Called by {@link postPendingQuestionAt} after a successful send.
 */
function markQuestionMessageSent(key: SessionKey, _messageId: number): void {
  const s = getQuestionRepostState(key);
  s.wasLastSendTheQuestion = true;
}

/**
 * @description Hook called right after ANY non-question output is sent into a
 * topic (agent output, status frame, sub-agent/tool emit, api-retry notice).
 * If a question is pending and it is no longer the last message, schedule a
 * debounced re-post so the question returns to the bottom (S3). Cheap no-op when
 * no question is pending — safe to call from every emit handler.
 */
function onThreadActivityWhileQuestionPending(key: SessionKey): void {
  if (!pendingQuestions.has(keyToString(key))) return;
  const s = getQuestionRepostState(key);
  // Something other than the question just landed below it.
  s.wasLastSendTheQuestion = false;
  if (!checkShouldRepostPendingQuestion({
    isQuestionPending: true,
    wasLastSendTheQuestion: s.wasLastSendTheQuestion,
    isQuestionPostInFlight: s.isPostInFlight,
  })) {
    return;
  }
  // Debounce: a burst of output re-posts the question ONCE, not per chunk.
  if (s.repostTimer) clearTimeout(s.repostTimer);
  s.repostTimer = setTimeout(() => {
    s.repostTimer = null;
    void withThreadLocale(key, () => repostPendingQuestionToBottom(key));
  }, questionRepostDebounceMs);
}

/**
 * @description Re-post the current pending question as the newest thread message
 * (S3): send the current question again via {@link postPendingQuestionAt} (which
 * re-renders with S1 descriptions / S2 current index and re-owns `messageId`), then
 * end the old message. The ORIGINAL message of the question is its record: it is closed as «asked again
 * below» (text stays, buttons go) and never deleted. A copy that an earlier re-post made is only a duplicate of that record
 * and is deleted, so a question that waits through a long stream of output leaves two messages, not a pile. No-op if the
 * question was answered meanwhile, or if it is already the last message (the loop guard re-checked at
 * fire time, since the debounce window may have closed the gap).
 */
async function repostPendingQuestionToBottom(key: SessionKey): Promise<void> {
  // Serialized with the other lifecycle transitions; all guards re-read state
  // INSIDE the critical section, since the world may have moved on between
  // the debounce arming and this op's turn in the queue.
  await runQuestionLifecycleOp(key, async () => {
    const kStr = keyToString(key);
    const pending = pendingQuestions.get(kStr);
    if (!pending) return;
    const s = getQuestionRepostState(key);
    if (s.wasLastSendTheQuestion) return; // already at the bottom — nothing to do
    // A post that started during the debounce window owns `messageId` —
    // deleting based on the stale value would remove the previous (answered)
    // question's message (the live 2026-06-10 race).
    if (s.isPostInFlight) return;
    const oldMessageId = pending.messageId;
    const oldQuestion = pending.data.questions[pending.currentIndex];
    // The first message of the question is its record. A state that predates the mark has none: the message found is the
    // original then, which is never deleted.
    if (oldMessageId !== null) pending.originalMessageId ??= oldMessageId;
    await postPendingQuestionAt(key);
    // The old message is touched only once there IS a copy below. A post that failed leaves the question where it was (its
    // message id unchanged) and still answerable there.
    const newMessageId = pendingQuestions.get(kStr)?.messageId ?? null;
    if (oldMessageId === null || !oldQuestion || newMessageId === null || newMessageId === oldMessageId) return;
    if (oldMessageId === pending.originalMessageId) {
      // The original: it stays as the record of the question, saying where the live copy is.
      await closeQuestionMessage(key, oldMessageId, oldQuestion, 'askedAgain');
    } else {
      // An earlier copy: the record already tells the question, so this one only duplicates it.
      await deleteThreadMessage(key, oldMessageId);
    }
  });
}

/**
 * @description The note a question's message ends with, by how it ended (see {@link QuestionClosing}). An answer's
 * note is built where the chosen label is known (`agent.question_answered_note`).
 */
const questionClosingNoteKeys: Record<QuestionClosing, string> = {
  unanswered: 'agent.question_unanswered_note',
  askedAgain: 'agent.question_asked_again_note',
};

/**
 * @description Put a note under a question's message in the topic WITHOUT deleting it or re-posting it: the header, the question
 * and its options stay, so what the agent asked can still be read, and `note` says what became of it. Without `keyboard` the
 * buttons are taken off (a question that ended — every way one ends goes through this, a delete would take the record away);
 * with `keyboard` they are replaced by it (a question the bot set aside keeps option buttons, which now name its record).
 * Resolves whether the text edit landed.
 *
 * Telegram that cannot parse the Markdown render gets the plain one (no escape marks shown), and a question too long for
 * the note gets a shortened plain one. An edit that fails (the message gone, say) leaves the old text — and with it the buttons
 * of a question that is NO LONGER the one waiting here, which would answer whatever the agent asks next: they are replaced by
 * `keyboard`, or taken off when there is none or that edit fails too.
 */
async function editQuestionMessageWithNote(key: SessionKey, messageId: number, question: OpenCodeQuestion, note: string, keyboard?: InlineKeyboardMarkup): Promise<boolean> {
  const markdownText = buildClosedQuestionText(question, note, escapeMarkdown);
  const plainText = buildClosedQuestionPlainText(question, note, MAX_MESSAGE_LEN);
  // A question that filled a message when it was asked has no room for the note under it, and Telegram refuses the text:
  // the note is the result, so the body gives way (descriptions first) and goes out as plain text, which cutting cannot break.
  const isEdited = markdownText.length <= MAX_MESSAGE_LEN
    ? await editThreadMessage(key, messageId, markdownText, buildKeyboardExtra(keyboard, { parse_mode: 'Markdown' }), plainText)
    : await editThreadMessage(key, messageId, plainText, buildKeyboardExtra(keyboard));
  if (isEdited) return true;
  const isKeyboardReplaced = keyboard !== undefined && await editThreadKeyboard(key, messageId, keyboard, 'questionNote');
  if (!isKeyboardReplaced) await editThreadKeyboard(key, messageId, null, 'questionNote');
  return false;
}

/**
 * {@link editQuestionMessageWithNote} for a question that ended some way ({@link QuestionEnd}). The note speaks the topic's
 * language whatever called it — a boot or a session teardown runs in no request, so no locale is set by one.
 */
async function closeQuestionMessage(key: SessionKey, messageId: number, question: OpenCodeQuestion, ending: QuestionEnd): Promise<boolean> {
  const note = withThreadLocale(key, () => (typeof ending === 'string' ? t(questionClosingNoteKeys[ending]) : t('agent.question_answered_note', { answer: ending.answer })));
  return editQuestionMessageWithNote(key, messageId, question, note);
}

/**
 * @description End a question message the bot holds no record of — a copy a restart left while its re-ask was being sent, an
 * older copy whose close Telegram refused — when somebody taps its buttons: its own text stays (`messageText`, as the tap
 * delivered it) and «not answered» takes the place of the buttons, so the question does not end with no result at all. Without
 * the text, or when the note does not fit under it, only the buttons come off. Resolves whether the message was changed at all
 * (the text edit or the removal of the buttons landed): when not, the buttons are still there and the next tap tries again.
 */
async function closeOrphanQuestionMessage(key: SessionKey, messageId: number, messageText: string | null): Promise<boolean> {
  const note = withThreadLocale(key, () => t(questionClosingNoteKeys.unanswered));
  const closedText = messageText === null ? null : `${messageText}\n\n${note}`;
  const isEdited = closedText !== null && closedText.length <= MAX_MESSAGE_LEN && await editThreadMessage(key, messageId, closedText);
  return isEdited || editThreadKeyboard(key, messageId, null, 'reask');
}

// ── auto-retry after a provider-side API error (plan S4/S5/S6) ──

/** One minute in ms — used only to render the "in N min" notices. */
const apiRetryMsPerMinute = 60_000;

const apiRetryTimers = new Map<string, ApiRetryTimerEntry>();

/**
 * @description Drop the thread's saved retry (`state.json` `apiRetries`). The saved
 * record means ARMED: it is set when a retry is armed and cleared whenever the
 * retry stops being armed — a cancel, a give-up, or a kick that ran its course — so
 * a restart never restores a retry that is already spent.
 */
function clearSavedApiRetry(key: SessionKey): void {
  void state.clearApiRetry(key).catch(e => console.error('[apiRetry] clear failed:', e));
}
/** Drop the saved fire time of `key`'s limit probe: a retry armed, cancelled or given up after it ends what it decided. */
function clearSavedFiredLimitProbe(key: SessionKey): void {
  void state.clearLimitProbeFired(key).catch(e => console.error('[apiRetry] fired-probe clear failed:', e));
}
/**
 * Threads whose retry timer FIRED and whose "continue" nudge is not forwarded
 * yet ({@link fireApiRetry}). The retry is no longer armed then, but the idle
 * the error left behind is still not a turn end — the request wake-up probe
 * reads this set so it never reminds on top of the nudge.
 */
const apiRetryKicksInFlight = new Set<string>();

/**
 * @description `fireAt` of the thread's currently PENDING usage-limit resume, or
 * `null` when none is armed. Scoped to the `usageLimit` class on purpose: «skip
 * once» belongs to the limit feature, and the short transient retries are not
 * user-controllable at all. A record whose timer already fired (`timer === null`)
 * is history, not something to skip.
 */
function getArmedLimitRetryFireAt(key: SessionKey): number | null {
  return getArmedUsageLimit(key)?.fireAt ?? null;
}

/** The thread's usage-limit wait while it is still ARMED, else `null` ({@link getArmedApiRetry} of the `usageLimit` class). */
function getArmedUsageLimit(key: SessionKey): ApiRetryTimerEntry | null {
  const entry = getArmedApiRetry(key);
  return entry?.kind === 'usageLimit' ? entry : null;
}

/**
 * @description The thread's API-error retry or usage-limit wait while it is still
 * ARMED, else `null`. A record whose timer already fired stays in
 * {@link apiRetryTimers} for its grace window (see {@link fireApiRetry}) — it is
 * history, not a wait in progress.
 */
function getArmedApiRetry(key: SessionKey): ApiRetryTimerEntry | null {
  const entry = apiRetryTimers.get(keyToString(key));
  return entry && entry.timer !== null ? entry : null;
}

/**
 * Prompts held during an armed usage-limit wait (Jira plan R23), in `state.json`
 * apart from the retry record so they outlive a wait that ends without its
 * resume. Released by {@link forwardPromptToAgent} (they ride the first prompt
 * forwarded after the wait) and by {@link replayBufferedPrompts} (a new session).
 */
const limitHeldPrompts = new LimitHeldPromptQueue({
  store: {
    getLimitHeldPrompts: (key) => state.getLimitHeldPrompts(key),
    setLimitHeldPrompts: (key, prompts) => state.setLimitHeldPrompts(key, prompts),
  },
  checkIsLimitWaitArmed: (key) => getArmedApiRetry(key)?.kind === 'usageLimit',
});

/**
 * Last RAW prompt forwarded to each thread (pre-preamble), kept so a wedged
 * OpenCode session (accepted a prompt but ran no turn) can be recovered by
 * restarting fresh and replaying it. Slash commands and recovery replays are
 * not cached (see {@link forwardPromptToAgent}).
 */
const lastForwardedPrompt = new Map<string, string>();
/**
 * Per-thread wedge-recovery tier: how many recovery attempts were already made
 * for the CURRENT prompt episode. Escalates resend(0) → fork(1) → restart(2) →
 * give-up, one attempt each, so the last dialog is preserved when possible and a
 * persistently-wedging session can't loop. Reset (deleted) when a genuine new
 * prompt is forwarded. See {@link decideWedgeRecovery}.
 */
const wedgeRecoveryTier = new Map<string, number>();
/**
 * Threads whose wedge recovery ({@link handleNoResponse}) is under way: from the
 * `noResponse` event until the replay was forwarded (or the recovery gave up).
 * The request wake-up probe reads it as "not a turn end" — the wedged idle looks
 * like one, and a reminder on top would be a second recovery of the same turn.
 */
const wedgeRecoveriesInFlight = new Set<string>();
/**
 * Threads whose API error the bot is still handling — «wait for reset» off, a used-up credit balance, an account refusal, a logged-out
 * notice, or the usage-limit plan of an armed wait ({@link handleApiError}), by how many such errors are in hand: from the error, which
 * the adapter reports right before the turn's end, until that handling's stop, move or wait has landed. The request wake-up probe reads
 * it as «not a turn end»: decided at once, the turn that ended on the error would be a silent one, and its reminder written into the
 * limited or refused session would end on the same error — the second silent turn, the give-up. The OpenCode login move waiting for
 * the turn's end reads it the same way, so it never moves the topic beside the limit plan (which claims that move itself).
 */
const apiErrorsInHandling = new KeyedInFlight();

/** Hold `key`'s turn end ({@link apiErrorsInHandling}) until `handling` — an API error's stop, move or wait — has settled. */
function holdTurnEndWhileHandlingApiError(key: SessionKey, handling: Promise<void>): void {
  void handling.finally(apiErrorsInHandling.begin(keyToString(key)));
}

/**
 * The usage-limit waits being DECIDED — from the error until `announceUsageLimitOrSwitch` knows whether the work moves to another account
 * or waits for a reset. The wait is armed from the error on, but a move cancels it, so until the decision is made it is no fact a
 * requester may be told: a request opened in that time hears nothing from `announceLimitWaitToNewRequest`, and the decision tells every
 * request open when it ends — that one included — only if the wait still stands (`requests/limitWaitDecisions.ts`).
 */
const limitWaitDecisions = new LimitWaitDecisions();

/** @description Where an {@link handleApiError} call comes from, when it is not a live `apiError`. */
interface HandleApiErrorOptions {
  /** A parked error the boot recovery found on disk (`recoverLimitEpisodesFromDisk`), not one the agent just hit. */
  isRecoveredEpisode?: boolean;
  /**
   * A recovered episode only: when its error was written. A usage reading taken before it proves nothing about it — an
   * unconfirmed wording is then probed, not taken as a confirmed limit on an old reading the boot's usage poll has not yet
   * re-read or marked stale.
   */
  episodeWrittenAtMs?: number;
}

/**
 * @description `apiError` from the adapter — arm (or escalate) an auto-retry, or
 * give up. The pure decision lives in {@link decideRetryAction}; this handler is
 * the I/O shell: it posts the class-specific notice, persists the armed record,
 * and arms one unref'd timer whose fire callback is {@link fireApiRetry}.
 *
 * Dedup is delegated to `decideRetryAction` (a `pending` retry → `ignore`), so a
 * repeated Claude scrape frame or a duplicate `session.error` never double-arms.
 *
 * The «wait for the reset» setting (`/limits_autoswitch`, formerly `/auto_continue_limits`) gates the `usageLimit` class ONLY: with it OFF the bot says so
 * once per topic (and once per open request, which also stops being woken) and
 * stops, arming nothing and persisting nothing. `transient` (the short
 * 5/10/20-min retries) and `auth` (surfaced, never retried) are untouched by the
 * toggle — a rate-limit hiccup always wants the automatic retry.
 */
function handleApiError(key: SessionKey, cls: AgentApiErrorClass, options: HandleApiErrorOptions = {}): void {
  const k = keyToString(key);
  // The copy of a limit error that the adopt's replay reads: it ended a turn BEFORE this boot, and the boot recovery has armed
  // that very episode (with the error's own time, which the replay cannot know). Handling it again announced a limit for a
  // window that was over, and resumed the topic a second time.
  if (cls.isReplayed === true && cls.kind === 'usageLimit' && limitEpisodesOwnedByRecovery.has(k)) {
    console.log(`[limitRecovery] ${k}: the replayed limit error is the episode the recovery re-armed — not handled twice`);
    return;
  }
  // A used-up API credit balance: no wait refills it — the account is marked, and the chain or the operator takes over.
  if (cls.kind === 'usageLimit' && cls.isBalanceExhausted === true) {
    holdTurnEndWhileHandlingApiError(key, handleBalanceExhausted(key, cls));
    return;
  }
  // An unconfirmed usage limit is probed first; it reaches the wait below only once confirmed.
  if (cls.kind === 'usageLimit' && cls.isUnconfirmed === true && handleUnconfirmedLimit(key, options.isRecoveredEpisode === true ? options.episodeWrittenAtMs : undefined)) return;
  if (cls.kind === 'usageLimit' && !state.checkIsAutoContinueOnLimitEnabled(key)) {
    const isFirstOffNotice = !autoContinueOffNoticedThreads.has(k);
    autoContinueOffNoticedThreads.add(k);
    topicIndicator.requestRefresh(key);
    // Each repeat is offered to the open request: the dedup is per request, so one
    // opened after the first notice still hears about the limit (and is stopped).
    const wait: UsageLimitWait = { kind: 'autoResumeOff' };
    holdTurnEndWhileHandlingApiError(key, announceUsageLimitOrSwitch(key, cls, Date.now(), wait, 0, isFirstOffNotice));
    return;
  }
  const entry = apiRetryTimers.get(k);
  const prev = entry
    ? { attemptsByKind: entry.attemptsByKind, firedAt: entry.firedAt, pending: entry.timer !== null }
    : null;

  const now = Date.now();
  const action = decideRetryAction({
    kind: cls.kind,
    resetAt: cls.resetAt,
    now,
    prev,
  });

  // auth / logged out → never a timer. A json-stream Claude conversation moves to another signed-in account and goes on
  // there (`handleClaudeAuthRefusal`; the frozen tmux backend keeps the notice alone); anything else, or nowhere to go,
  // surfaces a pinned notice — deduped to one per episode inside `surfaceLoggedOutNotice`.
  if (action.action === 'surface') {
    holdTurnEndWhileHandlingApiError(key, getThreadAdapter(key) instanceof ClaudeJsonStreamAdapter ? handleClaudeAuthRefusal(key, cls) : surfaceLoggedOutNotice(key));
    return;
  }

  if (action.action === 'ignore') return;

  if (action.action === 'giveUp') {
    void replyToThread(key, t('apiRetry.giveUp', { attempts: action.attempts }));
    clearSavedApiRetry(key);
    apiRetryTimers.delete(k);
    clearSavedFiredLimitProbe(key);
    // Nothing resumes this limit any more: a reminder would hit it and arm a fresh episode, endlessly.
    if (cls.kind === 'usageLimit') {
      void requestWakeUpEngine?.stopWakingForLimitWait(key);
      markLimitEpisodeSettled(key);
    }
    return;
  }

  // action === 'arm'. A LIMIT notice ends with the shared pointer at
  // `/limits` and `/limits_autoswitch` (the escape hatches: skip this one resume, or turn the
  // mode off). The transient notice gets none — it is not governed by the toggle
  // and resumes within minutes anyway.
  let limitWait: UsageLimitWait | undefined;
  if (cls.kind === 'usageLimit') {
    // A previous episode's pinned "work resumed" notice is stale now (we are
    // limited again) → retire it, which also re-opens the one-pin guard so THIS
    // episode's resume pins and notifies again. Without it the guard survived
    // across episodes whenever no user message intervened — exactly the
    // autonomous case this feature exists for — leaving the old pin up and the
    // next resume silent.
    clearLimitResumeNotice(key);
    limitWait = cls.resetAt !== undefined
      ? { kind: 'afterReset', resetAt: cls.resetAt, fireAt: action.fireAt }
      : { kind: 'nextAttempt', fireAt: action.fireAt };
    // A recovered episode whose window is already over is no limit: the retry fires
    // at once and its "work resumed" notice says it all. A LIVE error is always
    // announced, whatever its reset says (a clock behind the provider's included).
    if (options.isRecoveredEpisode === true && checkIsUsageLimitWindowOver(cls, now)) {
      console.log(`[apiRetry] ${k}: the recovered limit window has already reset — resuming without a limit notice`);
    } else {
      holdTurnEndWhileHandlingApiError(key, announceUsageLimitOrSwitch(key, cls, action.fireAt, limitWait, action.attempt, true));
    }
  } else if (cls.kind === 'conversationTail') {
    // The topic's one line for it: the retry follows in a moment, and its raw provider text was not posted.
    void replyToThread(key, t('apiRetry.conversationTailNotice'));
  } else {
    void replyToThread(key, t('apiRetry.transientNotice', {
      minutes: Math.round(action.delayMs / apiRetryMsPerMinute),
      attempt: action.attempt,
    }));
  }

  armApiRetryTimer(key, { kind: cls.kind, attempt: action.attempt, fireAt: action.fireAt, delayMs: action.delayMs, attemptsByKind: action.attemptsByKind, limitWait });
}

/** @description What {@link armApiRetryTimer} arms: the retry's class, attempt and instant, and its extras. */
interface ApiRetryArming {
  kind: AgentApiErrorClass['kind'];
  attempt: number;
  fireAt: number;
  delayMs: number;
  /** The episode's attempts per class after this one (`decideRetryAction`); absent = this class's attempt alone. */
  attemptsByKind?: RetryAttemptsByKind;
  limitWait?: UsageLimitWait;
  isLimitProbe?: boolean;
  /** A usage-limit wait that ends on another rung of the chain: the resume moves the topic there first. */
  resumeOn?: FallbackChainEntry;
}

/**
 * @description Arm a thread's retry once its notice is posted: keep a pending question last, persist the record
 * (it means ARMED), start the unref'd timer whose callback is {@link fireApiRetry}, and keep the in-memory entry.
 */
function armApiRetryTimer(key: SessionKey, arming: ApiRetryArming): void {
  // One armed timer per thread: a still-pending one it replaces must not fire as well.
  const previousTimer = apiRetryTimers.get(keyToString(key))?.timer;
  if (previousTimer) clearTimeout(previousTimer);

  // S3: the notice landed below any pending question — bring it back to the
  // bottom (debounced; no-op when no question is pending).
  onThreadActivityWhileQuestionPending(key);

  topicIndicator.requestRefresh(key);
  void state
    .setApiRetry(key, { kind: arming.kind, attempt: arming.attempt, fireAt: arming.fireAt, ...(arming.isLimitProbe ? { isLimitProbe: true } : {}), ...(arming.resumeOn ? { resumeOn: arming.resumeOn } : {}) })
    .catch(e => console.error('[apiRetry] persist failed:', e));
  clearSavedFiredLimitProbe(key);

  const timer = setTimeout(() => {
    void fireApiRetry(key);
  }, Math.min(arming.delayMs, maxTimeoutMs));
  timer.unref?.();
  apiRetryTimers.set(keyToString(key), {
    timer,
    attempt: arming.attempt,
    attemptsByKind: arming.attemptsByKind ?? { [arming.kind]: arming.attempt },
    kind: arming.kind,
    firedAt: null,
    fireAt: arming.fireAt,
    limitWait: arming.limitWait,
    isLimitProbe: arming.isLimitProbe,
    resumeOn: arming.resumeOn,
  });
}

/**
 * @description An UNCONFIRMED usage limit (`isUnconfirmed`) of `key`: the probe retry it gets first — or `false` when the
 * limit is confirmed and takes the usual usage-limit wait. Confirmed when it came again right after the probe fired, or
 * the topic's account shows a window at 100 % ({@link checkIsTopicAccountUsageExhausted}) — in a reading taken no earlier than
 * `readingNotBeforeMs` when given (a recovered episode's own time); a retry already pending — the probe or a short retry — takes
 * it with it (`true`, nothing more to do).
 */
function handleUnconfirmedLimit(key: SessionKey, readingNotBeforeMs?: number): boolean {
  const k = keyToString(key);
  const entry = apiRetryTimers.get(k);
  // A retry already pending (the probe itself, or a short retry) takes this error with it — as `decideRetryAction`
  // ignores a repeat while armed. A probe armed over it replaced its record and left its timer: two "continue" nudges.
  if (entry?.timer != null) {
    console.log(`[apiRetry] ${k}: an unconfirmed usage limit — a retry is already pending, it stays`);
    return true;
  }
  const isRepeatAfterProbe = entry?.isLimitProbe === true && entry.firedAt !== null && Date.now() - entry.firedAt <= retryRecurrenceGraceMs;
  const action = getUnconfirmedLimitAction({ isRepeatAfterProbe, isUsageExhausted: checkIsTopicAccountUsageExhausted(key, readingNotBeforeMs) });
  if (action === 'waitForReset') {
    console.log(`[apiRetry] ${k}: the unconfirmed usage limit is confirmed (${isRepeatAfterProbe ? 'it came again after the probe' : 'the account is marked limited or reads a window at 100 %'}) — waiting for the reset`);
    return false;
  }
  console.log(`[apiRetry] ${k}: an unconfirmed usage limit — probing with a short retry before waiting for the reset`);
  void replyToThread(key, t('apiRetry.transientNotice', { minutes: Math.round(limitProbeDelayMs / apiRetryMsPerMinute), attempt: 1 }));
  const now = Date.now();
  armApiRetryTimer(key, { kind: 'transient', attempt: 1, fireAt: now + limitProbeDelayMs, delayMs: limitProbeDelayMs, isLimitProbe: true });
  return true;
}

/**
 * @description Whether the topic's account usage reading proves its limit: a Claude topic's live profile marked limited
 * (a rejected `rate_limit_event`) or showing a window its model drains at 100 % — in a reading taken no earlier than
 * `readingNotBeforeMs` when given (`checkIsClaudeUsageExhausted`). Other backends carry no reading for the account an
 * unconfirmed wording names: `false`, and only a repeat confirms it.
 */
function checkIsTopicAccountUsageExhausted(key: SessionKey, readingNotBeforeMs?: number): boolean {
  if (!checkIsClaudeProfileBackend(key)) return false;
  const info = state.getClaudeProfileInfo(resolveLiveClaudeProfileName(key));
  const limitedUntilMs = info?.limitedUntil ? Date.parse(info.limitedUntil) : Number.NaN;
  const nowMs = Date.now();
  return (Number.isFinite(limitedUntilMs) && limitedUntilMs > nowMs)
    || checkIsClaudeUsageExhausted(info?.usage, getThreadClaudeModel(key), nowMs, { readNotBeforeMs: readingNotBeforeMs });
}

/**
 * @description R23: hold a prompt that arrives while `key` waits out an ARMED
 * usage limit — posting it would only hit the limit again. `false` when no
 * usage-limit wait is armed: post as usual. The open request's own prompt is
 * not copied into {@link limitHeldPrompts}: its request keeps it (R21), the
 * resume posts it from there, and a request superseded meanwhile is never posted.
 */
function holdPromptForLimitResume(key: SessionKey, text: string, heldText?: string): boolean {
  if (getArmedApiRetry(key)?.kind !== 'usageLimit') return false;
  if (requestLimitWaitAnswerDeps?.ledger.listOpenRequestsOf(key).some((request) => request.prompt === text)) {
    console.log(`[apiRetry] ${keyToString(key)}: request held until the usage-limit wait resumes`);
    return true;
  }
  return limitHeldPrompts.holdPrompt(key, text, heldText);
}

/**
 * @description The retry kick (timer callback): make sure a session is up (after
 * an OpenCode `session.error` it still is, so `ensureAgentSession` is a no-op and
 * the nudge lands in the SAME live session — context intact; only a
 * genuinely-dead session is restarted via the thread's last adapter), tell the
 * user we're resuming, then hand over a neutral "continue" nudge. With no session
 * to resume the topic gets the reason instead, and nothing is forwarded. The kick
 * itself lives in `apiRetryKick.ts`, on the ports {@link apiRetryKickDeps}.
 *
 * CRITICAL: the nudge goes through the prompt path ({@link deliverPromptOrBuffer}),
 * NEVER a scheduler wait-for-idle path — OpenCode's optimistic `isBusy` is not
 * cleared on `session.error`, so a wait-for-idle kick would stall the full 10-min cap.
 *
 * The IN-MEMORY entry is intentionally KEPT after firing (timer nulled, `firedAt`
 * stamped): a recurrence within the grace window re-arms at attempt+1 via
 * {@link handleApiError}; a recovery leaves a harmless stale entry that the next,
 * later error resets to attempt 1. The SAVED record is not: it means ARMED, so the
 * kick clears it once it has run its course ({@link clearSavedApiRetry}), or a
 * restart would restore it and fire the kick again. A nudge still waiting in the
 * startup buffer has not run its course — the buffer is in memory and a restart loses
 * it — so the record stays until the buffer replays or drops the nudge.
 *
 * The notice differs by class: a `usageLimit` wait can have lasted hours, so its
 * resume is the PINNED, notifying {@link surfaceLimitResumedNotice} (the operator
 * keeps topics muted and wants to know work restarted). The `transient` retries
 * fire every few minutes and stay a plain line — pinning those would notify
 * relentlessly.
 */
async function fireApiRetry(key: SessionKey): Promise<void> {
  try {
    return await withThreadLocale(key, () => runApiRetryKick(apiRetryKickDeps, key));
  } finally {
    // The wait is no longer armed (the entry stays in memory, its timer is gone): the topic is no longer stuck on it.
    topicIndicator.requestRefresh(key);
  }
}

/**
 * The ports of the retry kick (`apiRetryKick.ts`): the bot's own retry map and
 * in-flight set, and what the kick does to the world.
 */
const apiRetryKickDeps: ApiRetryKickDeps = {
  entries: apiRetryTimers,
  kicksInFlight: apiRetryKicksInFlight,
  now: () => Date.now(),
  // A sleeping conversation (a tracker issue's for good, D5; a topic's since the idle stop) is RESUMED by the
  // ensure itself (L-D4) — the kick never starts a fresh session over one that can be resumed.
  ensureSession: (key) => ensureAgentSession(key),
  postTopicNotice: (key, notice) => {
    if (notice.kind === 'noSession') void replyToThread(key, notice.message);
    else if (notice.retryKind === 'usageLimit') void surfaceLimitResumedNotice(key);
    else void replyToThread(key, t('apiRetry.resuming'));
  },
  getResumeMessage: (key, retryKind) => getLimitResumeMessage({
    continueNudge: t('apiRetry.continueNudge'),
    untakenRequestPrompts: retryKind === 'usageLimit'
      ? getPromptsNotTakenIn(requestLimitWaitAnswerDeps?.ledger.listOpenRequestsOf(key) ?? [])
      : undefined,
  }),
  // `ensureAgentSession` is already satisfied by a start ANOTHER caller has under way — the session is
  // not there to take the nudge yet, so it goes through the startup buffer, not straight to the adapter.
  // The buffer is in memory: the kick keeps the saved record until the buffer settles the nudge.
  deliverNudge: (key, text, onBufferedSettled) => deliverPromptOrBuffer(key, text, onBufferedSettled),
  trackContinuation: async (key, options) => {
    await requestWakeUpEngine?.trackContinuationTurn(key, options);
  },
  resumeOnRung: async (key, rung) => {
    const from = getTopicFallbackPosition(key);
    const ownLimitedUntil = from?.backend === 'claude' ? state.getClaudeProfileInfo(from.profile)?.limitedUntil : undefined;
    const end = decideAimedWaitEnd({
      isTelegram: checkIsTelegramKey(key),
      isAutoSwitchEnabled: state.checkIsClaudeAutoSwitchOnLimitEnabled(key),
      ownLimitedUntilMs: ownLimitedUntil === undefined ? null : Date.parse(ownLimitedUntil),
      nowMs: Date.now(),
    });
    if (end.action === 'waitOwnReset') {
      await rearmLimitWaitForOwnReset(key, end.untilMs);
      return 'waitingAgain';
    }
    if (end.action === 'resumeHere') return 'notMoved';
    if (from !== null && checkIsSameFallbackAccount(from, rung)) return 'notMoved'; // already there
    const outcome = await switchTopicToFallbackEntry(key, from, rung, { isAnnounced: true, isAutomatic: true });
    return outcome.isSwitched ? 'moved' : 'notMoved';
  },
  waitForLimitDecision: async (key, wait) => {
    const outcome = await limitWaitDecisions.whenDecided(keyToString(key), wait, limitDecisionWaitCapMs);
    if (outcome === 'capped') console.warn(`[apiRetry] ${keyToString(key)}: the limit's switch decision still runs after ${limitDecisionWaitCapMs} ms — resuming anyway`);
  },
  clearSavedRetry: clearSavedApiRetry,
  saveFiredLimitProbe: (key, firedAt) => {
    void state.setLimitProbeFired(key, firedAt).catch(e => console.error('[apiRetry] fired-probe persist failed:', e));
  },
};

/**
 * @description Post a usage-limit wait (request/answer core S5): as the bot's own
 * `progress` answer to the open request when there is one — it REPLACES the plain
 * notice, which would say the same thing twice. The plain notice goes out only
 * when it is due (`isPlainNoticeDue`) and no answer said it — no open request,
 * or the answer could not be delivered.
 */
async function announceLimitWait(
  key: SessionKey,
  wait: UsageLimitWait,
  texts: LimitWaitTexts,
  isPlainNoticeDue: boolean,
  plainNoticeExtra?: object,
): Promise<{ isPlainNoticePosted: boolean }> {
  let outcome: LimitWaitAnswerOutcome = 'notAnswered';
  if (requestLimitWaitAnswerDeps) {
    try {
      outcome = await answerOpenRequestForLimitWait(requestLimitWaitAnswerDeps, key, wait, texts.answerBody);
    } catch (e) {
      console.warn('[requests] limit answer failed:', e instanceof Error ? e.message : e);
    }
  }
  if (outcome !== 'notAnswered' || !isPlainNoticeDue) return { isPlainNoticePosted: false };
  const noticeId = await replyToThread(key, texts.plainNotice, plainNoticeExtra);
  // A notice that promises a resume is remembered with the wait: `/sleep`, which cancels the wait, rewrites it.
  if (noticeId !== null && wait.kind !== 'autoResumeOff' && getArmedUsageLimit(key) !== null) await state.setLimitWaitNoticeId(key, noticeId);
  return { isPlainNoticePosted: true };
}

/**
 * @description A usage limit on a topic, with the fallback switch in front of the wait (`utils/fallbackChain.ts`):
 * when a rung of the chain (or, without a chain, another signed-in Claude profile with room) can take the work
 * over, auto-switch ON moves the topic there at once and the wait is never announced (the work continues — one
 * line says so); OFF puts «switch to …» buttons on the wait notice (on a line of their own when an open request's
 * answer replaced the notice). No rung available, or a backend without accounts: the wait is announced as before.
 * Nothing is announced before the decision is made ({@link limitWaitDecisions}): a request that opens while the move is under way
 * is told nothing of the wait the move cancels. And a wait is announced only while it stands: a move that failed after it cancelled the wait
 * (or a wait cancelled while the plan was made — `/quit`, `/new`, a message of the operator, the process gone) leaves nothing to tell.
 */
async function announceUsageLimitOrSwitch(
  key: SessionKey,
  cls: AgentApiErrorClass,
  episodeId: number,
  initialWait: UsageLimitWait,
  attempt: number,
  isPlainNoticeDue: boolean,
): Promise<void> {
  const endDecision = limitWaitDecisions.begin(keyToString(key), initialWait, episodeId);
  try {
    let wait = initialWait;
    let plan: Awaited<ReturnType<typeof planFallbackSwitch>> = { action: 'none', from: null, earliest: null };
    try {
      plan = await planFallbackSwitch(key, cls, episodeId);
    } catch (e) {
      console.warn(`[fallback] ${keyToString(key)}: the limit switch plan failed:`, e instanceof Error ? e.message : e);
    }
    if (plan.action === 'auto') {
      const to = plan.to;
      const outcome = await switchTopicToFallbackEntry(key, plan.from, to, { isAnnounced: true, isAutomatic: true }).catch((e) => {
        console.warn(`[fallback] ${keyToString(key)}: the auto-switch to ${formatFallbackEntryById(to)} failed:`, e instanceof Error ? e.message : e);
        return { isSwitched: false };
      });
      if (outcome.isSwitched) return;
    }
    if (!checkIsLimitWaitStanding(initialWait, getLimitEpisode(key))) {
      console.log(`[fallback] ${keyToString(key)}: the limit wait is gone (cancelled, or replaced by another) — nothing to announce`);
      return;
    }
    // Every rung is limited and another one comes back before this one: the wait (armed for this rung's reset)
    // is re-targeted to that rung — the resume moves the topic there first.
    let resumeOn: FallbackChainEntry | undefined;
    if (plan.earliest && wait.kind !== 'autoResumeOff') {
      const retargeted = retargetLimitWait(key, episodeId, plan.earliest);
      if (retargeted) {
        wait = retargeted;
        resumeOn = plan.earliest.entry;
      }
    }
    const texts = getLimitWaitTexts(key, wait, attempt, resumeOn);
    const keyboard = plan.action === 'offer' ? buildFallbackSwitchKeyboard(episodeId, plan.candidates) : undefined;
    // The wait stands: a request opened from here on hears it by itself, and every request open now hears it below.
    endDecision();
    const { isPlainNoticePosted } = await announceLimitWait(key, wait, texts, isPlainNoticeDue, keyboard);
    if (keyboard && !isPlainNoticePosted) await replyToThread(key, t('fallback.switchOffer'), keyboard);
  } finally {
    endDecision();
  }
}

/** The «🔁 Switch to …» buttons of a limit episode's notice, one per candidate (best first; the index is into that episode's list). */
function buildFallbackSwitchKeyboard(episodeId: number, candidates: readonly FallbackChainEntry[]): ReturnType<typeof Markup.inlineKeyboard> {
  return Markup.inlineKeyboard(candidates.map((entry, index) => [
    Markup.button.callback(t('fallback.switchButton', { label: formatFallbackEntry(entry) }), buildFallbackSwitchCallbackData(episodeId, index)),
  ]));
}

/** Whose API credits a balance notice names: a Claude account by its display name `«Console»`, an OpenCode `provider/model`. */
function formatBalanceOwner(from: FallbackChainEntry | null): string {
  if (from === null) return t('fallback.backendClaude');
  return from.backend === 'claude' ? `«${getClaudeProfileLabel(from.profile)}»` : buildOpenCodeModelLabel(from);
}

/**
 * @description A used-up API credit balance on `key` («Credit balance is too low», `isBalanceExhausted`): nothing resets
 * it, so no wait for a reset is armed and no hourly retry runs. The Claude account is marked out of credits
 * (`creditExhaustedAt`, until the operator picks it or signs it in again, or a billed turn on it goes through), the parked
 * episode is settled (a restart does not run this again), and the fallback chain decides as for a limit, with that
 * account out: switching ON moves the topic at once; OFF puts «switch to …» buttons on the notice. With no rung free
 * now, the topic waits only for a rung that comes back at a KNOWN time (the earliest reset, and only with «wait for
 * reset» on) and resumes there; otherwise the notice is all, and an open request is answered and no longer woken. A
 * repeat of the same episode (another frame, another scrape of the line, a scheduled run into the same balance) says
 * nothing in the topic again; a request opened since — a scheduled run's — is still answered and no longer woken, unless
 * a wait for another rung's reset is armed.
 */
async function handleBalanceExhausted(key: SessionKey, cls: AgentApiErrorClass): Promise<void> {
  const k = keyToString(key);
  markLimitEpisodeSettled(key);
  const position = getTopicFallbackPosition(key);
  if (position?.backend === 'claude') state.setClaudeProfileCreditExhausted(position.profile, new Date().toISOString());
  const notice = `${t('apiRetry.balanceExhaustedNotice', { name: formatBalanceOwner(position) })}${getBalanceSpentLine(position)}`;
  const texts: LimitWaitTexts = { plainNotice: notice, answerBody: t('requests.limit.answerBalanceExhaustedNotice') };
  const stopped: UsageLimitWait = { kind: 'autoResumeOff' };
  if (balanceExhaustedNoticedThreads.has(k)) {
    // Like the «wait for reset» OFF repeat: without it the wake-up engine re-prods that request into the same refused
    // balance and ends in an alert.
    if (getArmedApiRetry(key) === null) await announceLimitWait(key, stopped, texts, false);
    return;
  }
  balanceExhaustedNoticedThreads.add(k);
  topicIndicator.requestRefresh(key);
  const episodeId = Date.now();
  let plan: Awaited<ReturnType<typeof planFallbackSwitch>> = { action: 'none', from: position, earliest: null };
  try {
    plan = await planFallbackSwitch(key, cls, episodeId);
  } catch (e) {
    console.warn(`[fallback] ${k}: the switch plan after a used-up balance failed:`, e instanceof Error ? e.message : e);
  }
  if (plan.action === 'auto') {
    const to = plan.to;
    // A move onto the other backend ends the conversation it leaves, known now: held ahead of the paced notice, so a stop under way
    // drops what it held instead of resuming the backend whose credit is used up (review 24, own pass).
    const ending = checkIsFallbackMoveAcrossBackends(key, plan.from, to) ? conversationEndings.hold(key) : undefined;
    let outcome: { isSwitched: boolean };
    try {
      if (checkIsTelegramKey(key)) await replyToThread(key, notice);
      outcome = await switchTopicToFallbackEntry(key, plan.from, to, { isAnnounced: true, isAutomatic: true, ending }).catch((e) => {
        console.warn(`[fallback] ${k}: the auto-switch to ${formatFallbackEntryById(to)} failed:`, e instanceof Error ? e.message : e);
        return { isSwitched: false };
      });
    } finally {
      ending?.release();
    }
    // The notice is already in the topic; an open request still hears that the work stopped.
    if (!outcome.isSwitched) await announceLimitWait(key, stopped, texts, false);
    return;
  }
  if (plan.action === 'offer') {
    const keyboard = buildFallbackSwitchKeyboard(episodeId, plan.candidates);
    const { isPlainNoticePosted } = await announceLimitWait(key, stopped, texts, true, keyboard);
    if (!isPlainNoticePosted) await replyToThread(key, t('fallback.switchOffer'), keyboard);
    return;
  }
  if (plan.earliest && state.checkIsAutoContinueOnLimitEnabled(key)) {
    const fireAt = plan.earliest.untilMs + resetBufferMs;
    const wait: UsageLimitWait = { kind: 'afterReset', resetAt: plan.earliest.untilMs, fireAt };
    clearLimitResumeNotice(key);
    armApiRetryTimer(key, { kind: 'usageLimit', attempt: 1, fireAt, delayMs: Math.max(fireAt - Date.now(), 0), limitWait: wait, resumeOn: plan.earliest.entry });
    const waitTexts = getLimitWaitTexts(key, wait, 1, plan.earliest.entry);
    await announceLimitWait(key, wait, { plainNotice: `${notice}\n\n${waitTexts.plainNotice}`, answerBody: waitTexts.answerBody }, true);
    return;
  }
  await announceLimitWait(key, stopped, texts, true);
}

/**
 * @description Re-aim the ARMED usage-limit wait of `key` at the rung that comes back first (`retargetArmedLimitWait`), and save
 * it: the persisted retry record carries the rung (`resumeOn`), so the resume — also after a restart — moves the topic there before
 * the continue nudge. `null` (nothing changed) when the wait the episode armed is gone or was replaced meanwhile.
 */
function retargetLimitWait(key: SessionKey, episodeId: number, earliest: LimitWaitTarget): UsageLimitWait | null {
  const wait = retargetArmedLimitWait(apiRetryTimers, key, episodeId, earliest, { nowMs: Date.now(), fire: (target) => { void fireApiRetry(target); } });
  const entry = apiRetryTimers.get(keyToString(key));
  if (!wait || !entry) return null;
  void state
    .setApiRetry(key, { kind: 'usageLimit', attempt: entry.attempt, fireAt: entry.fireAt, resumeOn: earliest.entry })
    .catch((e) => console.error('[apiRetry] persist failed:', e));
  return wait;
}

/**
 * @description The end of a wait aimed at another account, for a tracker conversation whose automatic switch was turned OFF
 * meanwhile (`decideAimedWaitEnd`): it stays where it is, and a new wait is armed for its own account's reset (`untilMs` + the
 * usual buffer), its record replacing the one that fired, and told to the open request like any limit wait.
 */
async function rearmLimitWaitForOwnReset(key: SessionKey, untilMs: number): Promise<void> {
  const k = keyToString(key);
  const fired = apiRetryTimers.get(k);
  const attempt = fired?.attempt ?? 1;
  const fireAt = untilMs + resetBufferMs;
  const wait: UsageLimitWait = { kind: 'afterReset', resetAt: untilMs, fireAt };
  armApiRetryTimer(key, { kind: 'usageLimit', attempt, fireAt, delayMs: Math.max(fireAt - Date.now(), 0), attemptsByKind: fired?.attemptsByKind, limitWait: wait });
  console.log(`[fallback] ${k}: auto switch is off now — the wait aimed at another account goes on until its own account is back (${new Date(untilMs).toISOString()})`);
  await announceLimitWait(key, wait, getLimitWaitTexts(key, wait, attempt), false);
}

/**
 * @description A request opened during a usage-limit wait hears about it too
 * (the ledger's create hook): a scheduled run or a tracker event does not cancel
 * the wait, and without the answer — and, with auto-resume off, the stop — it
 * would be woken straight into the limit and end in a false alert.
 */
function announceLimitWaitToNewRequest(key: SessionKey): void {
  // A wait whose limit is still being decided is told by that decision, if it stands then (`limitWaitDecisions`).
  const wait = limitWaitDecisions.getWaitForNewRequest(keyToString(key), getLimitEpisode(key));
  if (!wait) return;
  const armedLimit = getArmedUsageLimit(key);
  void withThreadLocale(key, () =>
    announceLimitWait(key, wait, getLimitWaitTexts(key, wait, armedLimit?.attempt ?? 0, armedLimit?.resumeOn), false),
  );
}

/** The usage-limit situation of `key` as the create hook and the limit decision read it: the armed wait, and the auto-resume-off notice. */
function getLimitEpisode(key: SessionKey): LimitEpisodeState {
  const armedLimit = getArmedUsageLimit(key);
  return {
    armedLimitWait: armedLimit ? { fireAt: armedLimit.fireAt, wait: armedLimit.limitWait } : null,
    isAutoResumeOffNoticed: autoContinueOffNoticedThreads.has(keyToString(key)),
    isAutoResumeOn: state.checkIsAutoContinueOnLimitEnabled(key),
  };
}

/** The two texts a usage-limit wait is told with: the topic's plain notice and the request's answer. */
interface LimitWaitTexts {
  plainNotice: string;
  answerBody: string;
}

/**
 * @description Both texts of a limit wait, from ONE branch on how it ends, in the
 * thread's locale. A wait ending on another day names the date. The
 * `/limits` + `/limits_autoswitch` pointer names Telegram commands — elsewhere it would
 * be noise; the "auto-resume is off" text carries its own. A wait aimed at another
 * rung names it in a topic only (`resumeOn`).
 */
function getLimitWaitTexts(key: SessionKey, wait: UsageLimitWait, attempt: number, resumeOn?: FallbackChainEntry): LimitWaitTexts {
  if (wait.kind === 'autoResumeOff') {
    const text = t('autoContinueLimits.limitReachedDisabled');
    // The topic text names a Telegram command; another surface's requester gets the neutral wording (Jira plan J6).
    return { plainNotice: text, answerBody: checkIsTelegramKey(key) ? text : t('requests.limit.answerAutoResumeOffNotice') };
  }
  const nowMs = Date.now();
  // R31: a tracker's requester may sit in another zone — the time names the instance's.
  const zoneSuffix = checkIsTelegramKey(key) ? '' : ` ${getCurrentTimezone()}`;
  const time = `${formatLocalClockWithDateIfNotToday(wait.kind === 'afterReset' ? wait.resetAt : wait.fireAt, nowMs)}${zoneSuffix}`;
  const model = resumeOn ? formatFallbackEntry(resumeOn) : '';
  // A tracker's requester learns when the answer comes, not on which of the operator's accounts.
  const [noticeText, answerText] = wait.kind === 'afterReset' && resumeOn && checkIsTelegramKey(key)
    ? [t('apiRetry.usageLimitResetOnRungNotice', { time, model }), t('requests.limit.answerAfterResetOnRungNotice', { time, model })]
    : wait.kind === 'afterReset'
    ? [t('apiRetry.usageLimitResetNotice', { time }), t('requests.limit.answerAfterResetNotice', { time })]
    : [
      t('apiRetry.usageLimitDelayNotice', { minutes: Math.round((wait.fireAt - nowMs) / apiRetryMsPerMinute), attempt }),
      t('requests.limit.answerNextAttemptNotice', { time }),
    ];
  const addHint = (text: string): string => (checkIsTelegramKey(key) ? appendAutoContinueLimitsHint(text) : text);
  return { plainNotice: addHint(noticeText), answerBody: addHint(answerText) };
}

/**
 * @description Cancel a thread's armed retry SILENTLY — the user took over, so
 * there is nothing to resume and no give-up notice to post (cancel and give-up
 * must never share a code path). Clears the timer, the in-memory entry, and the
 * persisted record. Wired at the session-end sites (`handleAgentClosed` /
 * `handleAgentStopped`); the remaining user-takeover call-sites are S6.
 */
function cancelApiRetry(key: SessionKey): void {
  const k = keyToString(key);
  const entry = apiRetryTimers.get(k);
  if (entry?.timer) clearTimeout(entry.timer);
  // A limit wait that ends here ends without its resume: the error it waited on stays the log's last word.
  if (entry?.kind === 'usageLimit') markLimitEpisodeSettled(key);
  // Prompts held during the wait (R23) are not dropped with it: they ride the next
  // prompt forwarded to the session — the operator's message that cancelled the
  // wait — or go to the next session on their own (`limitHeldPrompts`).
  apiRetryTimers.delete(k);
  clearSavedApiRetry(key);
  clearSavedFiredLimitProbe(key);
  // The limit episode is over for this thread → retire its two one-shot markers.
  // Unlike the logged-out notice below, BOTH are safe to drop here: the pinned
  // "work resumed" message announces a PAST event (nothing re-posts it), and the
  // "auto-continue is off" notice can only reappear after a genuinely NEW limit
  // error — so neither can re-notify per message.
  clearLimitResumeNotice(key);
  autoContinueOffNoticedThreads.delete(k);
  balanceExhaustedNoticedThreads.delete(k);
  fallbackSwitchOffers.delete(k);
  topicIndicator.requestRefresh(key);
  // NOTE: intentionally does NOT touch the logged-out notice. `cancelApiRetry`
  // fires on EVERY inbound message (user takeover); clearing the auth notice here
  // would drop the one-notice guard so the user's next prompt (into the STILL
  // logged-out session) re-pins and re-notifies — the exact "notifies per
  // message" bug. The notice is retired only on genuine teardown (the explicit
  // `clearAuthNotice` calls at session-end sites) and on recovery (first real
  // output, in `handleAgentOutput`).
}

/**
 * @description `noResponse` from the OpenCode adapter — the prompt was accepted
 * (HTTP 204) but the agent ran no turn at all (a WEDGED session: its loop exits
 * at step 0 with no output; verified live 2026-08-15/16 on the my-news digest).
 * The topic would otherwise look dead, so the bot auto-recovers AND restores the
 * last dialog where possible, escalating one tier per repeat (pure
 * {@link decideWedgeRecovery}):
 *
 *   resend  — replay into the SAME session (a transient stall recovers, dialog intact);
 *   fork    — fork the session into a fresh one carrying the full conversation, then replay
 *             (recovers an instance-level wedge while KEEPING the dialog);
 *   restart — blank fresh session + replay (the conversation itself is the poison,
 *             e.g. a bloated session — dialog dropped, but the trigger still runs);
 *   giveUp  — surface the actionable notice instead of looping.
 *
 * The tier is bumped BEFORE the replay (which rides `isRecoveryReplay` so it does
 * not reset it), so each repeat escalates and a persistent wedge ends at giveUp.
 * A wedge only fires on a genuinely stuck session (a healthy turn always produces
 * assistant activity), so this never disturbs a working thread.
 */
function handleNoResponse(key: SessionKey): void {
  const k = keyToString(key);
  // Marked synchronously, in the same tick as the wedged idle: the wake-up poll
  // must never see that idle without the recovery already claiming it.
  wedgeRecoveriesInFlight.add(k);
  void withThreadLocale(key, () => handleNoResponseWithLocale(key)).finally(() => wedgeRecoveriesInFlight.delete(k));
}

async function handleNoResponseWithLocale(key: SessionKey): Promise<void> {
  const k = keyToString(key);
  const replayPrompt = lastForwardedPrompt.get(k);
  const adapter = getThreadAdapter(key);
  const tier = wedgeRecoveryTier.get(k) ?? 0;
  const action = decideWedgeRecovery({
    tier,
    hasReplayPrompt: replayPrompt !== undefined,
    canFork: typeof adapter.forkSession === 'function',
  });

  if (action === 'giveUp') {
    wedgeRecoveryTier.delete(k);
    await replyToThread(key, t('agent.no_response'));
    return;
  }

  // Record this attempt BEFORE the replay so a repeat escalates to the next tier
  // (the replay forward rides `isRecoveryReplay`, which does NOT reset the tier).
  wedgeRecoveryTier.set(k, tier + 1);
  try {
    if (action === 'resend') {
      // Transient-stall retry: same session, dialog fully intact.
      await replyToThread(key, t('agent.session_recovering'));
    } else if (action === 'fork') {
      // Restore the last dialog into a fresh, unwedged session — as the conversation's one transition, like every start.
      await replyToThread(key, t('agent.session_recovering'));
      const startMsg = await runCommandSessionTransition(key, async () => {
        const forkedId = await adapter.forkSession!(key);
        if (forkedId) {
          await persistSessionStart(key, adapter);
          return '';
        }
        // Fork failed → fall back immediately to a blank restart this tier.
        await releaseThreadSession(key);
        return startAgentSession(key);
      });
      if (startMsg) await replyToThread(key, startMsg);
    } else {
      // action === 'restart': blank fresh session (dialog dropped).
      await replyToThread(key, t('agent.session_restarting'));
      const startMsg = await runCommandSessionTransition(key, async () => {
        await releaseThreadSession(key);
        return startAgentSession(key);
      });
      if (startMsg) await replyToThread(key, startMsg);
    }
    // Re-trigger the original prompt into the (same / forked / fresh) session.
    await forwardPromptToAgent(key, getThreadAdapter(key), replayPrompt!, undefined, {
      isRecoveryReplay: true,
    });
  } catch (e) {
    console.error(`[wedgeRecovery] ${action} failed:`, e instanceof Error ? e.message : e);
    wedgeRecoveryTier.delete(k);
    await replyToThread(key, t('agent.no_response'));
  }
}

/**
 * @description Surface a logged-out / bad-credentials error as ONE PINNED notice
 * (a pin pierces the muted topic → a Telegram notification), backend-aware
 * (Claude → re-`/login`; OpenCode → restart the server). No timer, no persisted
 * retry record — a wait never recovers auth. Deduped to exactly one notice per
 * logout episode via {@link authNoticePinnedMessageId} ({@link surfacePinnedNotice}:
 * the slot is reserved BEFORE the post so a burst of `apiError` frames can't race
 * two notices out, and a post of unknown outcome is never repeated). The pin is removed on recovery — the first
 * real output after re-login ({@link clearAuthNotice}, wired in
 * {@link handleAgentOutput}) — and at the session-end / teardown sites (NOT the
 * user-takeover {@link cancelApiRetry} sites; see its NOTE).
 */
async function surfaceLoggedOutNotice(key: SessionKey): Promise<void> {
  const messageKey =
    getThreadAdapterNameRaw(key) === openCodeAdapterName ? 'apiRetry.loggedOutOpenCode' : 'apiRetry.loggedOutClaude';
  await surfacePinnedNotice(authNoticePinnedMessageId, keyToString(key), getPinnedNoticePorts(key, t(messageKey)));
  topicIndicator.requestRefresh(key);
}

/** @description The post and the notifying pin of a pinned notice of `key`'s topic ({@link surfacePinnedNotice}). */
function getPinnedNoticePorts(key: SessionKey, text: string): PinnedNoticePorts {
  return {
    send: () => replyToThreadDetailed(key, text),
    // The pin of the episode's one notice notifies (disableNotification: false).
    pin: async (messageId) => {
      await pinMessageQuiet(key, messageId, { disableNotification: false });
    },
  };
}

/**
 * @description Retire a thread's pinned logged-out notice: unpin it (if a real
 * message was pinned — the sentinel means the pin hadn't landed yet) and drop the
 * one-notice guard so a LATER logout notifies again. Called on recovery (first
 * real output) and at the session-end / teardown sites (NOT folded into
 * {@link cancelApiRetry} — see its NOTE). No-op when none is active.
 */
function clearAuthNotice(key: SessionKey): void {
  const pinnedId = releasePinnedNoticeSlot(authNoticePinnedMessageId, keyToString(key));
  if (pinnedId !== null) void unpinMessageQuiet(key, pinnedId);
  topicIndicator.requestRefresh(key);
}

/**
 * @description Announce that a usage/session-limit window reset and work is moving
 * again, as ONE PINNED, NOTIFYING message. A limit wait runs for up to an hour per
 * attempt in a topic the operator keeps muted, so a plain line would go unseen —
 * the pin is what fires the Telegram notification. Posted through
 * {@link surfacePinnedNotice}, as {@link surfaceLoggedOutNotice} is: one notice per
 * episode, never repeated after a post of unknown outcome, and never pinned after a
 * concurrent teardown dropped its slot mid-send.
 */
async function surfaceLimitResumedNotice(key: SessionKey): Promise<void> {
  await surfacePinnedNotice(limitResumeNoticePinnedMessageId, keyToString(key), getPinnedNoticePorts(key, t('apiRetry.limitResetResuming')));
}

/**
 * @description Retire a thread's pinned limit-resumed notice: unpin it (if a real
 * message was pinned — the sentinel means the pin hadn't landed yet) and drop the
 * one-pin guard so a LATER limit episode notifies again. Folded into
 * {@link cancelApiRetry}, which covers both the next genuine user message and every
 * session-end / teardown site, so pins never accumulate one per episode. No-op when
 * none is active.
 */
function clearLimitResumeNotice(key: SessionKey): void {
  const pinnedId = releasePinnedNoticeSlot(limitResumeNoticePinnedMessageId, keyToString(key));
  if (pinnedId !== null) void unpinMessageQuiet(key, pinnedId);
}

/**
 * Where a profile sign-in's final auth status goes: the `/account` module, built further down (it needs the
 * sign-in driver built here), so the driver reaches it through this late-bound slot.
 */
let claudeProfileAuthStatusSink: ((key: SessionKey, profile: ClaudeLoginProfile, status: ClaudeAuthStatus | null) => Promise<void>) | null = null;
/** Where an API key pasted into an API account's sign-in goes: the `/account` module too, through the same late-bound idiom. */
let claudeProfileApiKeySink: ((key: SessionKey, profile: ClaudeLoginProfile, apiKey: string) => Promise<string>) | null = null;

// Out-of-band sign-in drivers (`/login`, `/connect` OAuth): `agentLogin/README.md`.
const {
  cancelPendingLogin,
  checkIsAuthLoginAwaitingCode,
  cancelClaudeAuthLogin,
  startClaudeAuthLogin,
  submitClaudeAuthLoginCode,
  checkIsOpenCodeOAuthAwaitingReply,
  cancelOpenCodeOAuthLogin,
  cancelOpenCodeOAuthLoginsOfAccount,
  checkIsOpenCodeSignInRunning,
  startOpenCodeOAuthLogin,
  submitOpenCodeOAuthReply,
  checkIsAnyLoginInProgress,
} = createAgentLogin({
  replyToThread,
  deleteThreadMessage,
  clearAuthNotice,
  execFileAsync,
  onClaudeProfileAuthStatus: (key, profile, status) => claudeProfileAuthStatusSink?.(key, profile, status) ?? Promise.resolve(),
  onClaudeProfileApiKey: (key, profile, apiKey) => claudeProfileApiKeySink?.(key, profile, apiKey) ?? Promise.resolve(t('account.apiKeyNoDirectory', { name: getClaudeProfileLabel(profile.name) })),
  checkIsProfileMissingFromLimitsList: (name) => checkIsClaudeProfileMissingFromChain(state.getFallbackChain(), name),
  getOpenCodeAccountTitle,
  // A named login's sign-in that ended without one frees the login a ➕ Add just created at once (its name can be given again).
  onOpenCodeSignInEnded: () => { void newOpenCodeLogins.releaseAbandoned(); },
  checkIsNewOpenCodeLogin: (profileId) => newOpenCodeLogins.checkIsNew(profileId),
  getTopicLabel: (key) => {
    const name = state.getBinding(key)?.topicName;
    return name === undefined ? null : `«${name}»`;
  },
  checkIsOpenCodeAccountMissingFromLimitsList: (providerId, accountId) => checkIsOpenCodeAccountMissingFromChain(state.getFallbackChain(), providerId, accountId),
});

/**
 * The shared OpenCode server's provider catalog (`GET /provider`, cached by the adapter); `null` when it cannot be read. `isServerStartAllowed`
 * false (a screen): never start the server for it — `null` while it is down.
 */
async function readOpenCodeProviderCatalog(options: { isServerStartAllowed: boolean }): Promise<OpenCodeProviderCatalog | null> {
  const adapter = getAdapter(openCodeAdapterName);
  const read = options.isServerStartAllowed ? adapter.getProviderCatalog?.() : adapter.peekProviderCatalog?.();
  return await read?.catch((e: unknown) => {
    console.warn('[accounts] the OpenCode provider catalog cannot be read:', e instanceof Error ? e.message : e);
    return null;
  }) ?? null;
}

/**
 * @description What sign-in messages call an OpenCode account (`profile` absent = OpenCode's own store): its name and its
 * provider's name from the default server's catalog (the provider id when the catalog cannot be read).
 */
async function getOpenCodeAccountTitle(providerId: string, profile: OpenCodeProfile | undefined): Promise<OpenCodeAccountTitle> {
  const catalog = await readOpenCodeProviderCatalog({ isServerStartAllowed: true });
  return {
    name: profile?.label ?? getOpenCodeStoreAccountLabel(state.getOpenCodeDefaultLabels(), providerId),
    providerName: getOpenCodeProviderName(catalog, providerId),
  };
}

/**
 * @description Buffers prompts typed while an agent session is still booting so
 * they are replayed once it's ready, instead of being dropped into the
 * "no agent running" guidance. Adapter-agnostic — covers both Claude (tmux
 * boot) and OpenCode (server boot). See {@link StartupPromptBuffer}.
 */
const startupPromptBuffer = new StartupPromptBuffer();

/**
 * @description Per-thread snapshot of the last `/sessions` listing. Audit
 * S4 / #7: Telegram caps `callback_data` at 64 bytes, so encoding a full
 * OpenCode session id (UUID-like, often > 60 chars) used to require
 * `.slice(0, 60)` which then resolved to a non-existent id on click. We
 * keep the full ids on the bot side and use `resume_<index>` as the
 * callback payload instead.
 */
const threadSessionLists = new Map<string, string[]>();

/**
 * @description Per-thread `/connect` state. The next plain text message is
 * treated as the provider API key and deleted from Telegram before the adapter
 * stores it in OpenCode auth.
 */
const pendingProviderConnects = new Map<string, PendingProviderConnect>();

/**
 * @description The sign-in method menus, kept per MESSAGE (`buildMessageSnapshotKey`, bounded): the account each signs
 * in and its methods in catalog order. The `connm_<idx>` callback resolves its tapped method against its own message's
 * menu (labels are long / > 64-byte callback_data, so the index is the payload), so an older menu of another account
 * never signs in a newer one's.
 */
const connectMethodLists = new Map<string, ConnectMethodSnapshot>();

/**
 * @description Snapshots of the bare-`/disconnect` pickers, keyed per picker
 * MESSAGE (`buildDisconnectPickerKey`), holding the active provider ids in the
 * order that message's buttons were rendered. The `dscp_<idx>` callback
 * resolves its tap against ITS OWN message's snapshot rather than carrying the
 * provider name (Telegram's 64-byte `callback_data` rule, same as
 * {@link connectMethodLists}).
 *
 * Keyed per message, not per thread, because disconnect is DESTRUCTIVE: a
 * second `/disconnect` leaves the first picker's buttons tappable forever, and
 * a thread-keyed snapshot would resolve that old keyboard's index against the
 * NEW list — deleting a different provider's credentials than the one the user
 * tapped. Bounded by {@link disconnectPickerSnapshotLimit}; a thread's teardown
 * drops all of its keys.
 */
const disconnectProviderLists = new Map<string, string[]>();

/**
 * @description Per-thread "session-pick" arming flag. A thread is added here
 * by `/sessions` (or its `/resume` synonym) and removed when the user picks
 * a number, cancels, or sends non-numeric text. Only while a key is in this
 * set is a bare digit reply interpreted as a session pick — so a normal "2"
 * prompt is never hijacked. Mirrors the existing `awaitingModelSelection`
 * pattern (see the `/model` numeric-selection flow).
 */
const awaitingSessionSelection = new Set<string>();

/**
 * @description Per-thread "create-new-folder" arming flag. Added when the
 * user taps the «create new folder» option in the `/bind` picker; removed
 * when the user sends the name, cancels, or runs any other command. While a
 * key is in this set the next text message is treated as the folder name to
 * create + bind. Mirrors the `awaitingSessionSelection` pattern. Stays armed
 * on an invalid name so the user can retry.
 */
const awaitingFolderName = new Set<string>();
/**
 * The `/bind` picker message a «create new folder» tap came from, per thread: once the typed name is bound, that picker is
 * deleted. Written only together with the arming of {@link awaitingFolderName}, and read only by the bind that arming
 * leads to — so a leftover entry of an abandoned attempt is overwritten by the next tap.
 */
const bindPickerMessageIds = new Map<string, number>();
/** The `/bind` picker messages a bind or a leave holds (in flight or done), so a second tap on the same keyboard acts on nothing again. */
const bindPickerClaims = new BindPickerClaims(ENV.testTimings.bindPickerClaimLimit);
/**
 * The messages open in each topic that offer a bind or ask for a folder's name (every `/bind` picker, the «not bound» replies
 * that carry one, the «create new folder» prompt): any bind or leave of the topic deletes them all — see
 * {@link closeOpenBindMessages}. In memory: a picker sent before a restart is not known, and only its own tap removes it.
 */
const openBindMessages = new OpenBindMessages();
/**
 * The welcome each topic last got (per topic, newest last): its ▶️ Claude / ▶️ OpenCode / 📋 Resume buttons act on the topic's
 * CURRENT folder whatever the message says, so the next bind or a leave strips the buttons of the ones before. In memory, like
 * {@link openBindMessages}: a welcome sent before a restart keeps its buttons. The same per-topic, bounded, timestamped list of
 * message ids as {@link openBindMessages}, reused: these messages are never deleted, only stripped.
 */
const openWelcomeMessages = new OpenBindMessages();

/** Max sessions shown in a `/sessions` list (Telegram-friendly, plan S3). */
const sessionsDisplayLimit = 10;

/**
 * @description Forum-topic names that arrived via `forum_topic_created`
 * but couldn't be processed because the creator wasn't an authorised user
 * (a group admin/creator) (audit S2 / #5). We can't read a thread's title
 * later via Telegram Bot API in any portable way, so keeping the name here
 * lets the first message from an authorised user trigger fuzzy auto-bind.
 *
 * Also holds the name of a topic an authorised user made (or renamed) that matched
 * no folder, so the binding made through the picker later can keep it
 * (`PendingTopicName.isFromAdmin`: only such a name may reach a binding).
 *
 * In-memory by design: this is a UX nicety, not a security boundary —
 * losing the cache on restart just means the user has to bind manually
 * once. The TTL guards against unbounded growth in a busy group where
 * non-authorised members keep creating topics.
 */
const pendingTopicNames = new Map<string, PendingTopicName>();
const PENDING_TOPIC_NAME_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * @description In-memory `chatId → chat.title` cache for the served group.
 * Every authorised group update carries `chat.title`, so we refresh it for
 * free on each accepted message; read at thread-context-preamble build time
 * so the agent learns the group name. Not persisted — the next authorised
 * update repopulates it after a restart, and the preamble simply omits an
 * unknown group title until then.
 */
const groupTitleCache = new Map<number, string>();

/**
 * @description Per-thread marker holding the last thread-context preamble the
 * bot injected ahead of a prompt (keyed by `keyToString`). The preamble rides
 * the next prompt only when the freshly-built text differs from this marker
 * (see `checkShouldInjectPreamble`): a fresh session (marker cleared on
 * start/stop/closed), a rename (built text changes), or `/clear` (marker
 * reset) all trigger a re-inject. In-memory by design — a duplicate preamble
 * after a bot restart / session resume is acceptable (the marker isn't
 * persisted).
 */
const threadContextMarkers = new Map<string, string>();

/**
 * @description Forget the last-injected preamble for a thread so the next
 * prompt re-carries it. Called on every session lifecycle boundary (start,
 * stop, closed) and on forwarding a bare `/clear`.
 */
function clearThreadContextMarker(key: SessionKey): void {
  threadContextMarkers.delete(keyToString(key));
  // The same boundary for the project board: the next turn start carries it whole (D20), and an inbox no tool call of
  // this session will take is withdrawn.
  noteTodoFreshContext(key);
  discardTodoInbox(key);
  // …and for the accounts notes: a mid-turn note waiting for a tool call of a session that is going away is withdrawn FIRST — a
  // file the hook already took is counted as delivered there, and that record must not land after the reset below — then the agent no
  // longer holds the picture its last note showed (the reminder clock stays).
  withdrawAccountsInbox(key);
  state.clearLimitNoteFingerprint(key);
}

function getThreadMessageState(key: SessionKey): ThreadMessageState {
  const k = keyToString(key);
  let s = threadMessageStates.get(k);
  if (!s) {
    s = { lastMessageId: null, lastMessageText: null, needsNewMessage: true, typingLoaderTimer: null, statusMessageId: null, thinkingMessageId: null, thinkingFrameGeneration: 0, statusFrameGeneration: 0, livenessTimer: null, lastActivityText: null, livenessGlyphIndex: 0, wasBusy: false, workingSince: null, lastLivenessSentAt: 0, statusIdleSuppressed: false, busyOnsetArmedUntil: 0, subagentStatusMessageId: null, subagentStartedAt: null, subagentTitle: null, subagentTimer: null, lastSubagentText: null, subagentEditInFlight: false, voiceProgressNoteIds: [], undeletedMessageIds: [] };
    threadMessageStates.set(k, s);
  }
  return s;
}

/**
 * @description Persist the thread's CURRENT transient message ids (the
 * non-null `statusMessageId` / `thinkingMessageId` / `subagentStatusMessageId`
 * and the `voiceProgressNoteIds` and `undeletedMessageIds`) so an UNGRACEFUL restart (crash / SIGKILL — no graceful sweep ran) can delete
 * whatever frame was on screen on the next boot (S2). The in-memory
 * `ThreadMessageState` is the live source of truth; this just keeps disk in step.
 * Debounced + fire-and-forget. Single collection point shared by the frame-id
 * setters below so memory and disk never drift.
 */
function persistTransientFrames(key: SessionKey): void {
  const ids = getTransientFrameIds(getThreadMessageState(key));
  state.setTransientFrames(key, ids).catch(e =>
    console.error('[transientFrames] persist failed:', e),
  );
}

/**
 * @description The three choke points for mutating a transient frame id: assign
 * the in-memory `ThreadMessageState` field AND mirror the resulting id set to the
 * persisted store (S2). Callers keep their generation-guard checks (only null
 * when the id still equals the one they created); the setter just routes the
 * same write through one place.
 */
function setStatusFrameId(key: SessionKey, id: number | null): void {
  getThreadMessageState(key).statusMessageId = id;
  persistTransientFrames(key);
}
function setThinkingFrameId(key: SessionKey, id: number | null): void {
  getThreadMessageState(key).thinkingMessageId = id;
  persistTransientFrames(key);
}
function setSubagentFrameId(key: SessionKey, id: number | null): void {
  getThreadMessageState(key).subagentStatusMessageId = id;
  persistTransientFrames(key);
}
/** The voice notes' list is edited by value: a thread can have several, each owned by its own voice message. */
function addVoiceProgressNoteId(key: SessionKey, id: number): void {
  getThreadMessageState(key).voiceProgressNoteIds.push(id);
  persistTransientFrames(key);
}
function removeVoiceProgressNoteId(key: SessionKey, id: number): void {
  const noteState = getThreadMessageState(key);
  noteState.voiceProgressNoteIds = noteState.voiceProgressNoteIds.filter((noteId) => noteId !== id);
  persistTransientFrames(key);
}
/** The leftovers still to delete (see {@link ThreadMessageState.undeletedMessageIds}): replaced as a whole, then mirrored to disk. */
function setUndeletedMessageIds(key: SessionKey, ids: number[]): void {
  getThreadMessageState(key).undeletedMessageIds = ids;
  persistTransientFrames(key);
}

function getOutputQueueState(key: SessionKey): OutputQueueState {
  const k = keyToString(key);
  let s = outputQueues.get(k);
  if (!s) {
    s = createGroupOutputBacklog();
    outputQueues.set(k, s);
  }
  return s;
}

/**
 * @description Is real agent output currently mid-flight for this thread —
 * queued, debouncing, or actively sending? The Claude liveness loop checks this
 * to stay out of the output's way: while output owns the rolling message, the
 * activity frame must not be created/ticked/deleted (anti-thrash). Reads with
 * `.get()` so a thread that never streamed output is trivially "not streaming".
 */
function checkIsOutputStreaming(key: SessionKey): boolean {
  // The DM draft transport streams via drafts, not the output queue, so ask it
  // too — otherwise the Claude liveness loop, blind to an active draft, inserts a
  // heartbeat status frame between prose deltas and chops the draft mid-answer.
  if (getOutboundFor(key).checkIsDelivering(key)) return true;
  const q = outputQueues.get(keyToString(key));
  if (!q) return false;
  return checkHasPendingOutput(q) || q.isDraining || q.debounceTimer !== null;
}

function getStatusCoalesceState(key: SessionKey): StatusCoalesceState {
  const k = keyToString(key);
  let s = statusCoalescers.get(k);
  if (!s) {
    s = { pendingText: null, inFlight: false, lastSentText: null, deferRetryTimer: null, supersedeCount: 0 };
    statusCoalescers.set(k, s);
  }
  return s;
}

/**
 * @description The status frames that exist so far are stale (real output, a question UI, an error, the forced idle
 * removal came): drop the parked text, and tell every status still waiting for its ordering `finalize` in
 * `handleAgentStatus` not to be created afterwards. A status that arrives after this call is newer and shows.
 */
function supersedeStatusFrames(key: SessionKey): void {
  const coalescer = getStatusCoalesceState(key);
  coalescer.pendingText = null;
  coalescer.supersedeCount += 1;
}

function getThinkingCoalesceState(key: SessionKey): ThinkingCoalesceState {
  const k = keyToString(key);
  let s = thinkingCoalescers.get(k);
  if (!s) {
    s = { pending: null, inFlight: false, lastSentHtml: null, detachAfterDrain: false };
    thinkingCoalescers.set(k, s);
  }
  return s;
}

/**
 * @description Tear down a thread's thinking message + coalescer. Called on
 * every session-end / takeover path (close, stop, question) so a live
 * "☁️ thinking …" frame never lingers after the reasoning it described is gone
 * (mirrors `deleteStatusMessage` for the dedicated thinking id). Best-effort:
 * the delete is fire-and-forget; the in-memory id/coalescer are cleared
 * synchronously so a racing emit can't resurrect a stale frame.
 */
function clearThinkingMessage(key: SessionKey): void {
  const s = getThreadMessageState(key);
  const coalescer = thinkingCoalescers.get(keyToString(key));
  if (coalescer) {
    coalescer.pending = null;
    coalescer.lastSentHtml = null;
    coalescer.detachAfterDrain = false;
  }
  // Bump UNCONDITIONALLY (even with no id tracked): a `sendThinkingFrame` create
  // may be mid-`await` with its id not yet stored. The bump tells that in-flight
  // create to DISCARD its message instead of resurrecting an orphan.
  s.thinkingFrameGeneration += 1;
  if (s.thinkingMessageId === null) return;
  const id = s.thinkingMessageId;
  setThinkingFrameId(key, null);
  deleteThreadMessage(key, id).catch(() => {});
}

/**
 * @description A stop's handling of a thread's not-yet-sent output: the agent's text gets ONE final attempt (never dropped up
 * front — S2), the pending status frame is dropped so no stale frame appears after the stop. Looks the existing state up with
 * `.get()` — no lazy creation, since a thread that never queued anything has nothing to land. The pure parts live in
 * `utils/groupOutputBacklog.ts` and `utils/clearStatusCoalescer.ts` for unit testing.
 */
function clearThreadQueues(key: SessionKey): void {
  const k = keyToString(key);
  // A teardown never discards the agent's last words (S2). This is the convergence point for `/quit` release, session
  // `closed`/`stopped`, `/unbind`, and topic-delete — all route through here. The group backlog (also the one of a DM topic
  // on an adapter without a draft) gives everything queued so far ONE final attempt, in order after the send under way; a
  // 429 then drops what it keeps, logged, and nothing is retried after the stop. The DM transport turns its live draft into
  // a permanent message. Fire-and-forget.
  const queue = outputQueues.get(k);
  if (queue) void startFinalGroupOutputAttempt(queue, getGroupOutputDrainDeps(key, queue));
  void getOutboundFor(key).finalize(key);
  clearStatusCoalescer(statusCoalescers.get(k));
  // A new session starts with empty context — forget the last-sent outputs so
  // the identical-output backstop can't suppress a legitimate repeat across a
  // session boundary (the same convergence point that clears the other
  // per-thread relay state: /quit release, session closed/stopped, /unbind).
  identicalOutputGuard.reset(k);
}

function markNeedsNewMessage(key: SessionKey): void {
  getThreadMessageState(key).needsNewMessage = true;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Threading helpers — gating, key extraction
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Thin Telegraf adapter over `resolveThreadKeyForMode` (the pure
 * bi-surface composition lives in `./threadRouting`, where it can be
 * unit-tested). The bot only translates `ctx` shapes into the routing module's
 * plain inputs and supplies the runtime surface config.
 */
function getThreadKey(ctx: Context): SessionKey | null {
  const msg = ctx.message as Message | undefined;
  const cbMsg = ctx.callbackQuery?.message as Message | undefined;
  const routeInput = {
    chat: getRouteChat(ctx),
    message: msg
      ? {
          message_thread_id: 'message_thread_id' in msg ? msg.message_thread_id : undefined,
          is_topic_message: 'is_topic_message' in msg ? msg.is_topic_message : undefined,
        }
      : undefined,
    callbackQueryMessage: cbMsg
      ? {
          message_thread_id: 'message_thread_id' in cbMsg ? cbMsg.message_thread_id : undefined,
          is_topic_message: 'is_topic_message' in cbMsg ? cbMsg.is_topic_message : undefined,
        }
      : undefined,
  };
  return getThreadKeyForRoute(routeInput);
}

/** @description The thread key of a route, under the instance's surface settings — for a `ctx` and for a raw update alike. */
function getThreadKeyForRoute(routeInput: RouteInput): SessionKey | null {
  return resolveThreadKeyForMode(routeInput, {
    mode: getChatMode(),
    ownerUserId: getOwnerUserId(),
    allowedGroupId: getAllowedGroupId() ?? NaN,
    isDmSurfaceActive: checkIsDmSurfaceActive(),
  });
}

/**
 * @description Is this thread the General topic? The General marker differs per
 * surface — `1` in the supergroup, `0` (no `message_thread_id`) in the DM — so
 * the check is per-chat (the key's surface), not a global mode.
 */
function checkIsGeneral(key: SessionKey): boolean {
  // A predicate answers for a conversation of another platform instead of throwing.
  if (!checkIsTelegramKey(key)) return false;
  const generalThreadId = checkIsDmKey(key) ? DM_GENERAL_THREAD_ID : GENERAL_THREAD_ID;
  return getTelegramThreadId(key) === generalThreadId;
}

type LocaleSource = 'override' | 'telegram' | 'storedTelegram' | 'fallback';

interface ResolvedChatLocale {
  locale: Locale;
  source: LocaleSource;
}

function getTelegramLocale(ctx: Context): Locale | null {
  return normalizeLocale(ctx.from?.language_code);
}

function getResolvedChatLocale(chatId: number, telegramLocale: Locale | null): ResolvedChatLocale {
  const override = state.getChatLocaleOverride(chatId);
  if (override) return { locale: override, source: 'override' };
  if (telegramLocale) return { locale: telegramLocale, source: 'telegram' };
  const storedTelegramLocale = state.getChatTelegramLocale(chatId);
  if (storedTelegramLocale) return { locale: storedTelegramLocale, source: 'storedTelegram' };
  return { locale: defaultLocale, source: 'fallback' };
}

function getLocaleForContext(ctx: Context): Locale {
  const telegramLocale = getTelegramLocale(ctx);
  const chatId = ctx.chat?.id;
  if (chatId === undefined) return telegramLocale ?? defaultLocale;
  if (telegramLocale) {
    void state
      .setChatTelegramLocale(chatId, telegramLocale)
      .catch(e => console.error('[i18n] failed to persist Telegram locale:', e));
  }
  return getResolvedChatLocale(chatId, telegramLocale).locale;
}

function getLocaleForKey(key: SessionKey): Locale {
  // `state` is assigned at boot; a lookup before that gets the default.
  return getTelegramConversationLocale(key, state ?? null);
}

function withThreadLocale<T>(key: SessionKey, fn: () => T): T {
  return runWithLocale(getLocaleForKey(key), fn);
}

/**
 * @description Build the minimal `RouteChat` shape from a Telegraf context
 * (the `is_forum` flag isn't on every chat variant in the union).
 */
function getRouteChat(ctx: Context): { id: number; type: string; is_forum?: boolean } | undefined {
  const chat = ctx.chat;
  if (!chat) return undefined;
  return { id: chat.id, type: chat.type, is_forum: 'is_forum' in chat ? chat.is_forum : undefined };
}

/**
 * @description Auto-pairing entrypoint, invoked as the first middleware on
 * every update. No-op unless the bot is in pairing mode (no effective group
 * id and not locked by env). On the first qualifying update from an allowed
 * user in a forum supergroup it adopts that chat as the bot's group, persists
 * the id, and confirms in-chat — so the operator never looks up the `-100…`
 * id by hand. Re-pointing later is done explicitly via `/pair`.
 */
async function tryAutoPair(ctx: Context): Promise<void> {
  // Pairing adopts a forum supergroup, so it is inert only when there is NO
  // group surface — pure `dm` mode. In `both` it must still run (the group
  // surface is live); a DM update is harmless here (`resolvePairingCandidate`
  // rejects private chats), and the served chat is fixed only in `dm`.
  if (getChatMode() === 'dm') return;

  const chat = getRouteChat(ctx);

  // While unpaired, log every incoming update so the operator can see
  // exactly what reaches the bot. Without this, the ways pairing can
  // silently fail — privacy mode (no update at all), a non-forum chat, or a
  // sender who may not pair (not the owner, not a group admin) — are
  // indistinguishable from "bot is broken". Gated to pairing mode so normal
  // operation stays quiet.
  if (!isGroupLockedByEnv && getAllowedGroupId() === null) {
    console.log(
      `[pair] incoming ${ctx.updateType} update: chat=${chat?.id} type=${chat?.type} ` +
        `is_forum=${chat?.is_forum} from=${ctx.from?.id}`,
    );
  }

  const candidate = resolvePairingCandidate({
    chat,
    currentGroupId: getAllowedGroupId(),
    isEnvLocked: isGroupLockedByEnv,
  });
  if (candidate === null) return;

  // Who may pair (`getPairingRefusal`): with an owner set, the owner alone; without one, an administrator of the group —
  // the first pairing only, which is all auto-pairing ever is. Administering the group alone proves nothing: anyone who
  // makes a group and adds the bot is its creator.
  const userId = ctx.from?.id;
  const refusal = userId ? await getPairingRefusalFor(userId, candidate) : 'notAdmin';
  if (refusal !== null) {
    console.warn(`[pair] ignored pairing from chat ${candidate} user ${userId ?? '?'} (${refusal})`);
    return;
  }

  effectiveGroupId = candidate;
  await state.setPairedGroupId(candidate);
  await state.dropTopicTalkersOfOtherChats(candidate);
  adminCache.invalidate();
  console.log(`[pair] auto-paired forum supergroup ${candidate} (persisted to state.json)`);

  const key = getThreadKey(ctx) ?? makeTelegramKey(candidate, GENERAL_THREAD_ID);
  await replyToThread(key, t('pair.success', { groupId: candidate })).catch(() => {});
}

/**
 * @description Combined access check. Returns the `SessionKey` if the
 * context is from an authorised user (a creator/admin of the served forum
 * group) in the configured forum supergroup, else `null`. Logs (but does not
 * reply to) chats / users we don't accept so foreign chats / spam stay silent
 * (plan §13.13, D21).
 */
async function authoriseContext(ctx: Context): Promise<SessionKey | null> {
  const userId = ctx.from?.id;
  if (!userId || !(await checkIsAllowedUser(ctx))) {
    if (ctx.chat) {
      console.warn(
        `[security] ignored update from chat ${ctx.chat.id} user ${userId ?? '?'} (not a group admin)`,
      );
    }
    return null;
  }
  const key = getThreadKey(ctx);
  if (!key) {
    if (ctx.chat) {
      const surface = checkIsDmChat(ctx) ? "the owner's DM" : 'the forum supergroup we listen to';
      console.warn(`[security] ignored update from chat ${ctx.chat.id} (not ${surface})`);
    }
    return null;
  }
  noteGroupTitle(ctx, key);
  return key;
}

/**
 * @description The gate of a tap on a pairing line's «jobs at once» row (`/runners`): the line is sent to the admin who asked for it in a
 * PRIVATE message, so the tap comes from their own chat with the bot — which the DM surface does not serve unless it is the owner's
 * (`authoriseContext` refuses it). A group admin tapping in a chat that is theirs gets that chat's key (`getOwnPrivateChatKey`); every
 * other tap — the group, the owner's DM — takes the usual admin gate. The key, or `null` when refused.
 */
async function authorisePairingTap(ctx: Context): Promise<SessionKey | null> {
  if (ctx.chat?.type === 'private' && !checkIsDmChat(ctx)) {
    const key = getOwnPrivateChatKey({ chatType: ctx.chat.type, chatId: ctx.chat.id, userId: ctx.from?.id, adminIds: await adminCache.getAdminIds() });
    if (key === null) console.warn(`[security] ignored update from chat ${ctx.chat.id} user ${ctx.from?.id ?? '?'} (not a group admin in their own private chat)`);
    return key;
  }
  return authoriseContext(ctx);
}

/**
 * Refresh the group-title cache from an accepted update — supergroups always carry `chat.title`. Feeds the thread-context
 * preamble (S2). Cheap, idempotent, and the one place every accepted update funnels through. A private chat (DM key) has
 * no `title`, so there is nothing to cache (the preamble falls back to the bot name) — skip it explicitly.
 */
function noteGroupTitle(ctx: Context, key: SessionKey): void {
  if (!checkIsDmKey(key) && ctx.chat && 'title' in ctx.chat && ctx.chat.title) {
    groupTitleCache.set(ctx.chat.id, ctx.chat.title);
  }
}

/** The General topic of the group `key` is in — the one whose talker list is group-wide. */
function getGroupGeneralKey(key: SessionKey): SessionKey {
  return makeTelegramKey(getTelegramChatId(key), GENERAL_THREAD_ID);
}

/**
 * @description What the sender of a group update is to the bot in its topic — an admin, a talker, or nobody — with the
 * topic's key; `null` outside a group topic (a foreign chat, no sender, the owner's DM, which has no talkers). The ONE place
 * the role is computed: the speaker gate, the sender tracking and the button check all read it.
 */
async function getGroupSpeakerRole(ctx: Context): Promise<{ key: SessionKey; role: SenderRole } | null> {
  const userId = ctx.from?.id;
  if (userId === undefined) return null;
  const key = getThreadKey(ctx);
  if (key === null || checkIsDmKey(key)) return null;
  const role = getSenderRole({
    userId: userId.toString(),
    adminIds: await adminCache.getAdminIds(),
    talkerIds: state.getEffectiveTalkerIds(key, getGroupGeneralKey(key)),
  });
  return { key, role };
}

/**
 * @description The speaker gate: an admin anywhere (the owner in the DM), or a talker in the group topic whose list — or
 * General's — holds them; nobody else. It sits NEXT TO {@link authoriseContext}, which stays the admin-only gate: only the
 * routes a talker may use call this one (talking to the agent: text, voice, files, albums; answering its questions), and the
 * role travels from here as a value, so a route cannot ask «is this a talker?» a second way. Everything else keeps asking
 * `authoriseContext` and so refuses a talker without knowing one exists.
 */
async function authoriseTopicSpeaker(ctx: Context): Promise<TopicSpeaker | null> {
  const groupSpeaker = await getGroupSpeakerRole(ctx);
  if (groupSpeaker?.role === 'talker') {
    noteGroupTitle(ctx, groupSpeaker.key);
    return { key: groupSpeaker.key, role: 'talker' };
  }
  const adminKey = await authoriseContext(ctx);
  return adminKey === null ? null : { key: adminKey, role: 'admin' };
}

/** @description Whether a tap is a talker's on a button that is not the agent's own question — refused with a toast, never handled. */
async function checkIsTalkerTapRefused(ctx: Context): Promise<boolean> {
  const callbackData = ctx.callbackQuery && 'data' in ctx.callbackQuery ? ctx.callbackQuery.data : undefined;
  if (checkIsTalkerCallback(callbackData)) return false;
  return (await getGroupSpeakerRole(ctx))?.role === 'talker';
}

/**
 * @description Learn from a message of the served group, whoever sent it and whatever the gates later decide: remember the
 * @username (so `/access add @name` can name a person the Bot API cannot look up), keep a talker's entries in step with a
 * rename, turn an invitation that waited for this person into a grant (announced in the topic that waited), and — for a
 * stranger — remember the topic they wrote in. An admin is never invited and never offered as a stranger; a bot is nobody's talker.
 */
async function noteServedGroupSender(ctx: Context): Promise<void> {
  const user = ctx.from;
  // A post made as a channel or as the group (a linked channel's post carries Telegram's service user in `from`) is no person: it is
  // never remembered, never offered as a stranger to add, never an invitation's match.
  if (!ctx.message || !user || user.is_bot || ctx.message.sender_chat) return;
  // A join or a leave is not writing: `from` of such a service message is a person who only came or went, and an invitation that
  // waits for «the first message» must not be spent on it (nor the person offered as a writer, nor announced while leaving).
  if (!checkIsWrittenMessage(ctx.message)) return;
  const groupSpeaker = await getGroupSpeakerRole(ctx);
  if (groupSpeaker === null) return;
  const person: SeenPerson = { userId: user.id.toString(), username: user.username, name: getDisplayName(user) };
  seenGroupSenders.noteSender(person);
  state.updateTalkerIdentity(person);
  if (groupSpeaker.role === 'admin') return;
  const grants = await state.resolveTopicInvites(person);
  for (const grant of grants) {
    const topicKey = tryKeyFromString(grant.threadKey);
    if (topicKey === null) continue;
    await replyToThread(topicKey, withThreadLocale(topicKey, () => t('access.inviteResolvedNotice', { person: formatPersonLabel(person) })));
  }
  // The role is read AGAIN: a grant that came from General's invitation makes the person a talker in this topic too, and one for
  // another topic does not.
  const isTalkerNow = state.getEffectiveTalkerIds(groupSpeaker.key, getGroupGeneralKey(groupSpeaker.key)).has(person.userId);
  if (groupSpeaker.role === 'none' && !isTalkerNow) recentTopicWriters.noteIgnoredWriter(keyToString(groupSpeaker.key), person);
}

/**
 * @description Keep the name a bound topic was created with as the candidate for its name, when an admin writes in it and the bot
 * knows no name for it yet. The topic may have been renamed since: the candidate is only offered by `/topic_status`, never applied.
 */
async function noteTopicNameCandidate(ctx: Context): Promise<void> {
  if (!ctx.message) return;
  const creationName = getTopicCreationName(ctx.message);
  if (creationName === null) return;
  const key = getThreadKey(ctx);
  if (!key || checkIsGeneral(key)) return;
  const binding = state.getBinding(key);
  if (!binding || binding.topicName !== undefined || binding.topicNameCandidate === creationName) return;
  if (!(await checkIsAllowedUser(ctx))) return;
  await state.setBindingTopicNaming(key, { topicNameCandidate: creationName });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Send helpers — replyToThread + auto-track + error routing
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Central handler for failed sends.
 *
 * Delegates the classification rules to `./sendErrorClassifier` (so the
 * Telegram-400-text matching is unit-testable, plan §11 Этап 7 / R8),
 * then performs the imperative side-effects that depend on bot state.
 *
 * Categories (plan §13.10, E5):
 *   - **thread-deleted** → wipe binding + in-memory state.
 *   - **topic-closed** → preserve binding (closures are reversible),
 *     mark `closed: true`, notify in General.
 *   - **other** → log; no state mutation.
 */
async function handleSendError(key: SessionKey, err: unknown): Promise<void> {
  const kind = classifySendError(err);

  if (kind === 'thread-deleted') {
    console.log(`[gc] thread ${keyToString(key)} not found — removing binding`);
    await state.removeBinding(key);
    clearInMemoryThreadState(key);
    // The in-flight reminder wizard is dropped HERE rather than inside
    // `clearInMemoryThreadState`, which also runs on `/unbind`: a reminder needs
    // neither a folder nor an agent, so leaving a folder must NOT abandon a wizard
    // mid-flow. Only the topic actually being gone does.
    reminderWizards.delete(keyToString(key));
    return;
  }
  if (kind === 'topic-closed') {
    console.log(`[skip] thread ${keyToString(key)} is closed — binding preserved`);
    await state.setBindingClosed(key, true);
    // Notify in General so user is not silent. Use low-level send (no
    // recursion through replyToThread, which would re-enter this handler).
    // Notify General. We use the low-level send (no `replyToThread`) to
    // avoid re-entering this handler if the notification itself fails;
    // omit `message_thread_id` so the message lands in General — see the
    // `buildSendExtra` rationale for why `1` on outbound is now a 400.
    enqueueSend(key, () =>
      bot.telegram.sendMessage(
        getTelegramChatId(key),
        t('error.tg.thread.closed', { key: keyToString(key) }),
      ),
    ).catch(e2 => console.error('[send] failed to notify General about TOPIC_CLOSED:', e2));
    return;
  }

  // Fallthrough: keep enough context in the log to recognise repeat
  // offenders without hauling state.json into the log line.
  if (checkIsApiError(err)) {
    console.error(
      `[send] ${keyToString(key)} ${getErrorCode(err) ?? '?'} ${getErrorDescription(err) || '(no description)'}`,
    );
  } else {
    console.error(`[send] ${keyToString(key)} unknown error:`, err);
  }
}

/**
 * @description Drop all in-memory traces of a thread.
 *
 * Used after a `forum_topic_deleted` event or a 400-thread-not-found
 * cleanup. Does NOT touch state.json bindings/agents/messages — the caller
 * already removed those. The ONE persisted thing cleared here is the pending
 * question (`clearPendingQuestion`): leaving it on disk after the binding is
 * gone would orphan an unreachable entry that boot-restore would just drop
 * anyway, so we release it eagerly to keep `state.json` clean.
 */
function clearInMemoryThreadState(key: SessionKey): void {
  const k = keyToString(key);
  // Drop queued output AND status frame (incl. cancelling the output
  // debounce timer) BEFORE deleting the map entries — otherwise an armed
  // `debounceTimer` would survive the `outputQueues.delete` as an orphan and
  // still fire into a freshly-bound session.
  clearThreadQueues(key);
  // Clear the liveness timer BEFORE dropping the message-state entry, otherwise
  // it survives the `threadMessageStates.delete` as an orphan that fires into a
  // freshly-bound session (same reasoning as the output debounce timer above).
  stopClaudeLiveness(key);
  // Same orphan-prevention for the typing-loader timer (it lives in the
  // message-state entry too) — covers /unbind and a deleted topic.
  getOutboundFor(key).setActivity(key, 'idle');
  threadMessageStates.delete(k);
  outputQueues.delete(k);
  clearPendingQuestion(key);
  // The thread is going away (/unbind, topic deleted) → cancel any pending
  // API-error retry silently; there's nothing left to resume into.
  cancelApiRetry(key);
  cancelClaudeAuthLogin(key); // teardown → kill any in-flight /login pty
  cancelOpenCodeOAuthLogin(key); // teardown → kill any in-flight /connect oauth pty
  clearAuthNotice(key); // teardown → retire any pinned logged-out notice
  threadModelLists.delete(k);
  awaitingModelSelection.delete(k);
  threadSessionLists.delete(k);
  awaitingSessionSelection.delete(k);
  pendingProviderConnects.delete(k);
  void cancelSttInput(key, { isSilent: true }); // teardown → drop an armed /stt step and its timer
  // Compound (thread + message) keys — drop every picker this thread rendered.
  for (const pickerKey of getDisconnectPickerKeysForThread(disconnectProviderLists.keys(), k)) {
    disconnectProviderLists.delete(pickerKey);
  }
  awaitingFolderName.delete(k);
  bindPickerMessageIds.delete(k);
  pinnedStatusTextCache.delete(k);
  statusCoalescers.delete(k);
  // `clearThreadQueues` → `finalizeInFlight` above already finalized any accumulated
  // draft text (synchronously capturing it + clearing the timers); drop the now-
  // reset per-transport state so it doesn't leak across a rebind (DM: the draft map
  // entry; group: noop).
  getOutboundFor(key).dispose(key);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Pinned per-thread status banner (plan §11 Этап 7 / §20.5)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Threads currently inside a `/unbind` critical section.
 *
 * `/unbind` deletes the pinned banner and stops the agent in one logical
 * step; the adapter's synchronous `stopped` event would otherwise race the
 * teardown and re-pin a stale "idle" banner inside the dying thread. Guard
 * is keyed by serialised `SessionKey` and held only while the handler runs.
 */
const unbindingKeys = new Set<string>();

/**
 * @description In-memory dedup for the pinned-banner edit pipeline.
 *
 * Telegram answers `400 message is not modified` when we try to edit a
 * pinned message with identical text; the call is harmless but burns a
 * token-bucket slot. Remembering the last sent text per thread skips the
 * round-trip entirely when nothing actually changed (rapid succession of
 * `started → status → output` events on a busy agent).
 *
 * In-memory, but seeded at boot from `binding.pinnedStatusText` (persisted
 * in state.json) via `getPinnedBannerSkipDecision` — so a restart's banner
 * refresh wave skips unchanged banners without burning API calls (B8).
 */
const pinnedStatusTextCache = new Map<string, string>();

/**
 * @description Per-thread lock for the pinned-banner send/edit pipeline.
 * Audit S6 / #8: `updatePinnedStatus` reads `binding.pinnedStatusMessageId`,
 * awaits several `enqueueSend` round-trips, then writes the id back.
 * Two concurrent adapter events (`started` + `status`) could both observe
 * a missing id, both send + pin, and overwrite each other → duplicate
 * stacked pins. We deliberately don't reuse `state.withLock` here: the
 * banner pipeline does multi-second network work, and holding the state
 * lock that long would stall every other persistence op on the key.
 */
const pinnedStatusLock = new KeyLock();

/**
 * @description Per-thread lock for the question pin/unpin read-modify-write
 * (`questionPinnedMessageId`). Same rationale as {@link pinnedStatusLock}: both
 * `pinThreadQuestion` and `unpinThreadQuestion` read the map, `await` an
 * `enqueueSend` round-trip, then set/delete the map — interleaving two of them
 * (e.g. an S3 repost racing the answer's unpin) could double-notify or leave a
 * phantom id that makes the NEXT question pin silently (zero notification — the
 * worst outcome for a muted topic). Holding ONE lock across both helpers
 * serialises every pin/unpin for a key.
 */
const questionPinLock = new KeyLock();

/**
 * @description Single source of truth for turning a failed Telegram send into a
 * log string: prefer the API error description, fall back to the JS message.
 * Used by every pin/unpin/banner swallow-and-log site so the extraction never
 * drifts between them.
 */
function describeSendError(e: unknown): string {
  return checkIsApiError(e) ? getErrorDescription(e) : (e instanceof Error ? e.message : String(e));
}

/**
 * @description Pin `messageId` for `key` through the rate-limit queue, swallowing
 * + logging failures (missing `can_pin_messages`, closed topic, network). Returns
 * `true` on success so the caller can keep its bookkeeping in sync with what is
 * actually pinned. Bot-owned plumbing primitive for the question pin helpers.
 */
async function pinMessageQuiet(key: SessionKey, messageId: number, options: { disableNotification: boolean }): Promise<boolean> {
  if (!checkIsTelegramPrimitiveKey(key, 'pinMessage')) return false;
  try {
    await enqueueSend(key, () =>
      bot.telegram.pinChatMessage(getTelegramChatId(key), messageId, { disable_notification: options.disableNotification }),
    );
    return true;
  } catch (e) {
    console.warn(`[question-pin] pin ${keyToString(key)} msg ${messageId} failed: ${describeSendError(e)}`);
    return false;
  }
}

/** @description One unpin call through the rate-limit queue; rejects with Telegram's error. */
async function sendUnpin(key: SessionKey, messageId: number): Promise<void> {
  await enqueueSend(key, () => bot.telegram.unpinChatMessage(getTelegramChatId(key), messageId));
}

/**
 * @description Unpin `messageId` for `key` through the rate-limit queue,
 * swallowing + logging failures (already-unpinned / deleted / lost permission).
 * Fire-and-forget sibling of {@link pinMessageQuiet}.
 */
async function unpinMessageQuiet(key: SessionKey, messageId: number): Promise<void> {
  if (!checkIsTelegramPrimitiveKey(key, 'unpinMessage')) return;
  try {
    await sendUnpin(key, messageId);
  } catch (e) {
    console.warn(`[question-pin] unpin ${keyToString(key)} msg ${messageId} failed: ${describeSendError(e)}`);
  }
}

/**
 * @description Whether this thread's binding is eligible for a pinned
 * banner. General has no per-thread state to mirror; closed topics get
 * the banner left as-is (Telegram refuses edits in closed topics).
 */
function shouldHavePinnedStatus(key: SessionKey): boolean {
  if (checkIsGeneral(key)) return false;
  return state.getBinding(key) !== null;
}

/**
 * @description Compute the current pinned status text for `key` from live
 * adapter + state. Returns `null` if the thread shouldn't have a banner
 * (no binding, or in the General topic).
 */
function computePinnedStatusText(key: SessionKey): string | null {
  const binding = state.getBinding(key);
  if (!binding) return null;

  let agentLabel: string | null = null;
  let model: string | null = null;
  let effortView: ThreadEffortView | null = null;
  let isActive = false;

  const agent = state.getAgent(key);
  if (agent?.name) {
    try {
      const adapter = getAdapter(agent.name, key);
      agentLabel = adapter.label;
      isActive = adapter.checkIsActive(key);
      model = adapter.getCurrentModel?.(key) ?? agent.model ?? null;
      effortView = getThreadEffortView(adapter, key);
    } catch {
      // Unknown adapter name from a stale binding — fall back to raw name
      // so the banner is still informative.
      agentLabel = agent.name;
      model = agent.model ?? null;
    }
  }

  return formatPinnedStatus({ binding, agentLabel, model, effort: effortView?.level ?? null, effortNextStart: effortView?.nextStartLevel ?? null, isActive, workerCount: getTopicWorkers(key).count });
}

/**
 * Conversations whose agent went wrong on its own — a crash, an error after the start, a conversation that was lost — until their
 * next turn begins: the topic's status mark says «stuck» meanwhile. In memory: a restart starts the conversation clean.
 */
const topicsStuckUntilNextTurn = new Set<string>();

/**
 * @description Whether the agent of `key`'s topic cannot go on by itself: logged out, a usage-limit wait ARMED (a fired one — its entry kept in memory — is the agent going on) or its notice waiting for
 * the owner (auto-continue off, an API account used up), or a crash / lost conversation not yet followed by a turn.
 */
function checkIsTopicStuck(key: SessionKey): boolean {
  const k = keyToString(key);
  return (
    authNoticePinnedMessageId.has(k) ||
    getArmedApiRetry(key)?.kind === 'usageLimit' ||
    autoContinueOffNoticedThreads.has(k) ||
    balanceExhaustedNoticedThreads.has(k) ||
    topicsStuckUntilNextTurn.has(k)
  );
}

/**
 * The workers the agent of `key`'s topic watches that still run (`getRunningWorkerWatches`): the one source of the name mark, the
 * pinned banner, `/status`, `/list` and the project board.
 */
function getTopicWorkers(key: SessionKey): TopicWorkers {
  return getRunningWorkerWatches(state.getThreadSchedules(key));
}

/** What the bot reads of a topic's agent in one go: which backend it runs, whether its process is up and whether its turn runs. */
interface TopicAgentReading {
  adapterName: string;
  isActive: boolean;
  /** The agent's own turn runs (background tasks and a compaction included): `checkIsWorking`, else `checkIsBusy`. */
  isTurnRunning: boolean;
}

/** The adapter names a topic held that no adapter answers to, told once each. */
const unknownTopicAdapterNamesLogged = new Set<string>();

/**
 * @description Read the agent of `key`'s topic once: `null` for a topic with no agent states — a terminal topic, one that never started an
 * agent. A name no adapter answers to (a stale binding) is a topic with an agent that is not up, said once in the log.
 */
function readTopicAgent(key: SessionKey): TopicAgentReading | null {
  const adapterName = getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name;
  if (adapterName === undefined || adapterName === terminalAdapterName) return null;
  if (!getKnownAdapterNames().includes(adapterName)) {
    if (!unknownTopicAdapterNamesLogged.has(adapterName)) {
      unknownTopicAdapterNamesLogged.add(adapterName);
      console.warn(`[topic-indicator] ${keyToString(key)}: the topic holds the backend "${adapterName}", which no adapter answers to — no agent states for it`);
    }
    return { adapterName, isActive: false, isTurnRunning: false };
  }
  const adapter = getAdapter(adapterName, key);
  const isActive = adapter.checkIsActive(key);
  return { adapterName, isActive, isTurnRunning: isActive && checkIsAdapterWorking(adapter, key) };
}

/** Whether the agent of `key` works now: its turn, or its own background work where the backend tells (`checkIsWorking`), else `checkIsBusy`. */
function checkIsAdapterWorking(adapter: AgentAdapter, key: SessionKey): boolean {
  return adapter.checkIsWorking ? adapter.checkIsWorking(key) : adapter.checkIsBusy?.(key) === true;
}

/**
 * @description The facts the status mark of `key`'s topic name is chosen from (`utils/topicIndicatorPlan.ts`), read live: an open question
 * (waiting or set aside), a stuck agent, a turn or a watched worker at work, a process that is up and idle (finished) or stopped with the
 * conversation kept (asleep; for the per-turn backend, whose process stops after every turn, finished). The rules are `getTopicStatusInputs`.
 */
function getTopicIndicatorInputs(key: SessionKey): TopicStatusInputs {
  const k = keyToString(key);
  const agent = readTopicAgent(key);
  return getTopicStatusInputs({
    hasAgent: agent !== null,
    isActive: agent?.isActive ?? false,
    isTurnRunning: agent?.isTurnRunning ?? false,
    isPerTurnBackend: agent?.adapterName === claudePerTurnAdapterName,
    watchedWorkerCount: getTopicWorkers(key).count,
    hasOpenQuestion: pendingQuestions.has(k) || (state.getSetAsideQuestions()[k]?.length ?? 0) > 0,
    isStuck: checkIsTopicStuck(key),
    hasResumableSession: getResumableSessionId(key) !== null,
  });
}

/** The agents at work in `key`'s topic: its own while it works, plus each worker it watches. */
function getTopicIndicatorAgentsCount(key: SessionKey): number {
  return (readTopicAgent(key)?.isTurnRunning ? 1 : 0) + getTopicWorkers(key).count;
}

/** The tasks the topic's agent published as queued (`todo_update`); `inWork` ones are being done and show as working. */
function getTopicIndicatorQueuedCount(key: SessionKey): number {
  return getTodoRegistry().getTopic(key).items.filter((item) => item.status === 'queued').length;
}

/**
 * @description Send-or-edit the pinned status banner for a thread.
 *
 * Idempotent — safe to call from every adapter lifecycle event. Failures
 * (missing `can_pin_messages`, closed topic, network) are logged but do
 * not surface to the user: the banner is convenience UI, not blocking UX.
 *
 * NB: pinned messages must NOT be auto-tracked into `state.messages[key]`,
 * otherwise `/clear` would delete the banner. We call `bot.telegram.*`
 * directly through `enqueueSend` to skip `replyToThread`'s tracking step.
 */
async function updatePinnedStatus(key: SessionKey): Promise<void> {
  if (!checkIsTelegramPrimitiveKey(key, 'updatePinnedStatus')) return;
  const k = keyToString(key);
  if (unbindingKeys.has(k)) return;
  if (!shouldHavePinnedStatus(key)) return;
  // The banner is refreshed at every start, stop, suspension and close of the topic's agent: the same moments its name's mark changes.
  topicIndicator.requestRefresh(key);

  // Audit S6 / #8: serialise all banner work for a key — without this,
  // two near-simultaneous adapter events could both observe a missing
  // `pinnedStatusMessageId` and stack duplicate pins. Errors from one
  // invocation must not poison followers, so `KeyLock` swallows them
  // internally (the body's own try/catch already handles user-facing
  // outcomes).
  await pinnedStatusLock.withLock(k, async () => {
    if (unbindingKeys.has(k)) return;
    if (!shouldHavePinnedStatus(key)) return;

    const text = computePinnedStatusText(key);
    if (text === null) return;

    const binding = state.getBinding(key);
    if (!binding) return;

    // Skip the edit when nothing changed since the last send/edit. The
    // in-memory cache is empty on every restart, so fall back to the text
    // persisted in state.json — this lets the boot-time refresh wave skip
    // re-editing banners that are already current (B8) instead of spending a
    // wasted "message is not modified" 400 per binding on the chat-wide budget.
    const skipDecision = getPinnedBannerSkipDecision({
      computedText: text,
      cachedText: pinnedStatusTextCache.get(k),
      persistedText: binding.pinnedStatusText,
    });
    if (skipDecision === 'skip') return;
    if (skipDecision === 'seedAndSkip') {
      pinnedStatusTextCache.set(k, text);
      return;
    }

    const existingId = binding.pinnedStatusMessageId;

    if (existingId !== undefined) {
      try {
        await enqueueSend(key, () =>
          bot.telegram.editMessageText(getTelegramChatId(key), existingId, undefined, text),
        );
        pinnedStatusTextCache.set(k, text);
        persistPinnedStatusText(key, text);
        return;
      } catch (e) {
        const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
        if (/message is not modified/i.test(desc)) {
          pinnedStatusTextCache.set(k, text);
          persistPinnedStatusText(key, text);
          return;
        }
        if (!/message to edit not found|MESSAGE_ID_INVALID|message can't be edited/i.test(desc)) {
          // Other errors — log and bail without churning state. The next
          // call will retry; we don't want to spam new banners on every
          // transient API hiccup.
          console.warn(`[pinned] edit ${k} failed: ${desc || (e instanceof Error ? e.message : e)}`);
          return;
        }
        // Pinned message was deleted out from under us — fall through to
        // send a fresh one. Clear BOTH the id and the persisted text: the
        // stale text must never suppress the edit for the NEW banner message
        // (B8). The in-memory cache is cleared too so the fresh send isn't
        // short-circuited by a leftover match.
        pinnedStatusTextCache.delete(k);
        await state.setBindingPinnedStatusMessageId(key, null).catch(() => {});
        await state.setBindingPinnedStatusText(key, null).catch(() => {});
      }
    }

    let messageId: number;
    try {
      const sent = await enqueueSend(key, () =>
        bot.telegram.sendMessage(getTelegramChatId(key), text, {
          message_thread_id: getTelegramThreadId(key),
          disable_notification: true,
        }),
      );
      messageId = (sent as { message_id: number }).message_id;
    } catch (e) {
      await handleSendError(key, e);
      return;
    }

    try {
      await enqueueSend(key, () =>
        bot.telegram.pinChatMessage(getTelegramChatId(key), messageId, {
          disable_notification: true,
        }),
      );
    } catch (e) {
      // Most common reason: bot is not admin or lacks `can_pin_messages`.
      // We still keep the message id so subsequent edits keep refreshing it
      // (so the user at least sees a fresh status line in the topic body
      // even without a pin).
      console.warn(`[pinned] pin ${k} failed: ${describeSendError(e)}`);
    }

    await state.setBindingPinnedStatusMessageId(key, messageId).catch(err =>
      console.warn(`[pinned] persist id for ${k} failed:`, err),
    );
    pinnedStatusTextCache.set(k, text);
    persistPinnedStatusText(key, text);
  });
}

/**
 * @description Fire-and-forget persist of the banner text for a thread so a
 * later restart can seed `pinnedStatusTextCache` and skip identical-banner
 * edits (B8). Mirrors the `state.setBindingPinnedStatusMessageId(...).catch`
 * pattern used for the id — the banner is convenience UI, so a failed persist
 * is logged, not surfaced.
 */
function persistPinnedStatusText(key: SessionKey, text: string): void {
  state.setBindingPinnedStatusText(key, text).catch(err =>
    console.warn(`[pinned] persist text for ${keyToString(key)} failed:`, err),
  );
}

/**
 * @description Unpin and delete the banner for a thread; clear the cached
 * id. Called from `/unbind` before `state.removeBinding` wipes the row.
 *
 * Both Telegram calls swallow errors — if the banner is already gone or
 * the bot lost pin permissions mid-flight, the user-facing /unbind ack
 * shouldn't fail because of it.
 */
async function clearPinnedStatus(key: SessionKey): Promise<void> {
  if (!checkIsTelegramPrimitiveKey(key, 'clearPinnedStatus')) return;
  const k = keyToString(key);
  // Same lock as `updatePinnedStatus` so an `/unbind` mid-flight doesn't
  // race a concurrent banner refresh and leak a freshly-pinned message.
  await pinnedStatusLock.withLock(k, async () => {
    pinnedStatusTextCache.delete(k);

    const binding = state.getBinding(key);
    const existingId = binding?.pinnedStatusMessageId;
    if (existingId === undefined) return;

    try {
      await enqueueSend(key, () =>
        bot.telegram.unpinChatMessage(getTelegramChatId(key), existingId),
      );
    } catch (e) {
      console.warn(`[pinned] unpin ${k} failed: ${describeSendError(e)}`);
    }
    try {
      await enqueueSend(key, () =>
        bot.telegram.deleteMessage(getTelegramChatId(key), existingId),
      );
    } catch {
      // Older than 48h or already deleted — silently ignored.
    }
    await state.setBindingPinnedStatusMessageId(key, null).catch(() => {});
    // Clear the persisted text alongside the id so a future /bind in the same
    // thread can't have its first banner edit suppressed by a stale match (B8).
    await state.setBindingPinnedStatusText(key, null).catch(() => {});
  });
}

/**
 * @description Pin the pending question's message so the topic — which the
 * operator keeps muted — fires a Telegram notification (a pin pierces a muted
 * topic). Mirrors the {@link updatePinnedStatus} pin pattern: routed through
 * `enqueueSend`, errors swallowed + logged (missing `can_pin_messages`, closed
 * topic, network) — the pin is convenience UI and must never fail the question
 * flow. A DIFFERENT question already pinned for this thread is unpinned first, so
 * the topic never keeps a stale pinned question (Q1→Q2 advance, or an S3
 * re-post-to-bottom that replaced the message id).
 *
 * Notifies ONLY on the FIRST pin of a thread's pending question; every RE-pin is
 * SILENT (`disable_notification: true`) so one question = one notification. The
 * first-vs-repin signal is the in-memory map: `existingId === undefined` ⇒ nothing
 * pinned yet ⇒ first pin ⇒ notify; an `existingId` ⇒ a repin from the S3 repost /
 * Q1→Q2 advance ⇒ silent (the entry only clears on resolve via
 * {@link unpinThreadQuestion}, so it survives reposts). Unpinning is per-message-id,
 * so the banner's own (silent) pin is never disturbed.
 */
async function pinThreadQuestion(key: SessionKey, messageId: number): Promise<void> {
  if (!checkIsTelegramPrimitiveKey(key, 'pinThreadQuestion')) return;
  const kStr = keyToString(key);
  // Hold the lock across the whole read-modify-write (F2): re-read the map INSIDE
  // the critical section so a concurrent pin/unpin for this key can't make us
  // act on a stale `existingId` (double-notify, or a phantom id that silences
  // the next first-pin).
  await questionPinLock.withLock(kStr, async () => {
    const existingId = questionPinnedMessageId.get(kStr);
    // A pinned entry already present ⇒ this is a repin (S3 repost / Q1→Q2), which
    // must NOT re-notify — only the FIRST pin pierces the muted topic, once.
    const isRepin = existingId !== undefined;
    // Same message already pinned (and already notified) — nothing to do.
    if (existingId === messageId) return;
    // Retire a DIFFERENT previous question pin so the topic never keeps a stale one.
    if (existingId !== undefined) await unpinMessageQuiet(key, existingId);
    const pinned = await pinMessageQuiet(key, messageId, { disableNotification: isRepin });
    // Keep the map in lockstep with what is actually pinned: store on success;
    // on failure (e.g. lost `can_pin_messages` — we just unpinned any previous)
    // clear it so a later unpin doesn't chase a message we never pinned AND the
    // next pin counts as a first pin (notifies).
    if (pinned) questionPinnedMessageId.set(kStr, messageId);
    else questionPinnedMessageId.delete(kStr);
  });
}

/**
 * @description Remove the thread's pinned question once it resolves (answered /
 * cancelled / session torn down / binding left). Fire-and-forget, errors
 * swallowed. Purely map-driven under {@link questionPinLock}; the post-restart
 * OpenCode case (in-memory map lost but the message still pinned on Telegram) is
 * handled by {@link clearPendingQuestion} seeding the map from the persisted
 * `pendingQuestions` entry BEFORE calling this, so there is no cross-map timing
 * dependency.
 */
async function unpinThreadQuestion(key: SessionKey): Promise<void> {
  const kStr = keyToString(key);
  await questionPinLock.withLock(kStr, async () => {
    const pinnedId = questionPinnedMessageId.get(kStr);
    questionPinnedMessageId.delete(kStr);
    if (pinnedId === undefined) return;
    await unpinMessageQuiet(key, pinnedId);
  });
}

/**
 * @description Send a message into a specific thread, going through the
 * per-chat rate-limit queue and auto-tracking the message id in state.json.
 *
 * This is the **only** function bot code should use to send new messages.
 * Direct `bot.telegram.sendMessage(...)` calls bypass tracking and the
 * `/clear` command will then leave orphan messages behind (plan §13.11, D19).
 *
 * Returns the message id on success, `null` on failure (the error has
 * already been logged / handled — caller doesn't need to wrap in try/catch).
 */
/**
 * `extra` is intentionally typed as a loose object so Telegraf `Markup<>`
 * values (which expose `reply_markup` but don't satisfy a string index
 * signature) and plain `{ parse_mode: 'Markdown' }` records both work.
 */
type SendExtra = Record<string, unknown> | object;

/**
 * @description Build the `extra` object for outbound `send*` calls so the
 * General topic gets NO `message_thread_id` while topical threads get one.
 *
 * Telegram historically reserved `message_thread_id == 1` for the General
 * topic on inbound updates, but on **outbound** sends `1` now returns
 * `400 Bad Request: message thread not found` in current Bot API versions
 * (confirmed against this group, 2026-05). The fix is to omit the field
 * entirely for General — the message lands in General by default.
 *
 * Our internal routing still keeps `GENERAL_THREAD_ID = 1` as the marker
 * for "this update came from / belongs to General" because incoming
 * updates may still carry `message_thread_id: 1`. Translation happens
 * only at the API boundary.
 */
function buildSendExtra(key: SessionKey, extra: SendExtra): Record<string, unknown> {
  const base = extra as Record<string, unknown>;
  // The main thread of ANY private chat — the owner's DM and an admin's own chat alike — has no topic to name: Telegram answers a
  // `message_thread_id` there with «message thread not found».
  if (checkIsGeneral(key) || checkIsPrivateChatMainKey(key)) return { ...base };
  // Audit S20 / #36: spread `base` BEFORE `message_thread_id` so a
  // caller passing `message_thread_id: undefined` in `extra` can't
  // accidentally suppress our routing. With this order, our explicit
  // value wins regardless of what the caller passed.
  return { ...base, message_thread_id: getTelegramThreadId(key) };
}

/**
 * @description Options for {@link replyToThread}.
 */
interface ReplyToThreadOptions {
  /**
   * Route the send OUTSIDE the global message pacer (via {@link sendUnpaced})
   * instead of the paced {@link enqueueSend}. Default `false`. Reserved for
   * user-input acknowledgements — e.g. the voice-transcript echo — that must
   * surface immediately and not queue behind the thread's streaming agent
   * output. Still 429-safe and traced; do NOT use it for ordinary agent output.
   */
  unpaced?: boolean;
  /**
   * The text is a credential (a pairing line): the output trace records its length and nothing else, see
   * `markOutboundTextsSecret` — for `plainFallbackText` too, which goes out in its place when the markup is refused. Default `false`.
   */
  isSecret?: boolean;
  /**
   * Cancels a send that has NOT started yet (one waiting out a 429 or its place in the pacer); a request already on the wire
   * is not called back. A send cancelled this way resolves `null` without a word — the caller asked for it.
   */
  signal?: AbortSignal;
  /**
   * The text to send, without `parse_mode`, when Telegram rejects the markup of `text` ("can't parse entities"). Default: `text`
   * itself, which suits a template whose stray `*` broke legacy Markdown — and shows the tags literally when `text` IS HTML. So
   * every caller that sends `parse_mode: 'HTML'` passes the plain twin of its text here (the folded scheduler message, a rendered
   * agent chunk, a sub-agent frame, a pairing message).
   */
  plainFallbackText?: string;
}

async function replyToThread(
  key: SessionKey,
  text: string,
  extra: SendExtra = {},
  options: ReplyToThreadOptions = {},
): Promise<number | null> {
  const outcome = await replyToThreadDetailed(key, text, extra, options);
  return outcome.kind === 'sent' ? outcome.messageId : null;
}

/**
 * @description {@link replyToThread} telling a send whose outcome is unknown from one that failed, and a failure worth another
 * try later from a refusal for good — see {@link ThreadSendOutcome}.
 */
async function replyToThreadDetailed(
  key: SessionKey,
  text: string,
  extra: SendExtra = {},
  options: ReplyToThreadOptions = {},
): Promise<ThreadSendOutcome> {
  if (!checkIsTelegramPrimitiveKey(key, 'replyToThread')) return { kind: 'failed', isRetryable: false };
  const sendOnce = (sendExtra: Record<string, unknown>, sentText: string = text) => {
    const send = () =>
      bot.telegram.sendMessage(
        getTelegramChatId(key),
        sentText,
        sendExtra as Parameters<typeof bot.telegram.sendMessage>[2],
      );
    return options.unpaced ? sendUnpaced(key, send, options.signal) : enqueueSend(key, send, options.signal);
  };

  // A sent message is tracked for `/clear_messages`, and a `/bind` picker is remembered to be closed by the next bind or leave.
  const trackSent = async (sent: unknown): Promise<ThreadSendOutcome> => {
    const messageId = (sent as { message_id: number }).message_id;
    await state.pushMessageId(key, messageId);
    if (checkIsBindPickerExtra(extra)) openBindMessages.remember(keyToString(key), messageId, Date.now());
    return { kind: 'sent', messageId };
  };
  // A send the Bot API did not answer in time may have landed: it is reported, never sent again (no plain retry either).
  const reportUnknown = (): ThreadSendOutcome => {
    console.warn(`[send] ${keyToString(key)} a message got no answer from the Bot API in time; it may or may not be in the topic, and is not sent again`);
    return { kind: 'unknown' };
  };

  // The plain twin goes out in place of `text` when Telegram refuses the markup: it is as much a secret, and the trace must not quote it.
  const releaseSecret = options.isSecret ? markOutboundTextsSecret([text, options.plainFallbackText]) : null;
  try {
    return await trackSent(await sendOnce(buildSendExtra(key, extra)));
  } catch (e) {
    if (options.signal?.aborted && checkIsAbortError(e)) return { kind: 'failed', isRetryable: false };
    if (checkIsSendOutcomeUnknownError(e)) return reportUnknown();
    // Markdown parse failure fallback. Several `t(...)` templates interpolate
    // user-controlled content (subdir names, branch names, error strings)
    // into Markdown body — a backtick or stray `*` inside the content
    // breaks Telegram's parser and the whole message gets dropped with a
    // 400. The right reflex is to retry WITHOUT `parse_mode` so the user
    // sees raw text instead of silence (review of the live "wrote 3 times,
    // bot silent" repro). Logged for follow-up so we still find and escape
    // the culprit at source.
    const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
    const hasParseMode =
      typeof (extra as Record<string, unknown>).parse_mode === 'string';
    if (hasParseMode && /can't parse entities/i.test(desc)) {
      console.warn(
        `[send] ${keyToString(key)} markdown parse failed (${desc}); retrying as plain text`,
      );
      const plainExtra = { ...(extra as Record<string, unknown>) };
      delete plainExtra.parse_mode;
      try {
        return await trackSent(await sendOnce(buildSendExtra(key, plainExtra), options.plainFallbackText ?? text));
      } catch (e2) {
        if (checkIsSendOutcomeUnknownError(e2)) return reportUnknown();
        await handleSendError(key, e2);
        return getFailedSendOutcome(e2);
      }
    }

    // A double-429 (rate-limited even after withRateLimitRetry's single
    // retry-after wait) surfaces as a RateLimitedError. The global 1/2s send
    // pacer (S1) makes a sustained 429 essentially impossible, so we no longer
    // re-arm a bounded redelivery (its late re-send was the OUT-OF-ORDER cause
    // the user reported) — the rare 429 is just logged via handleSendError.
    await handleSendError(key, e);
    return getFailedSendOutcome(e);
  } finally {
    releaseSecret?.();
  }
}

/**
 * @description Edit an existing assistant message in the thread.
 *
 * Returns `true` on success — or when the outcome is unknown, see
 * {@link editThreadMessageDetailed} — and `false` if the edit failed for any
 * other reason — caller decides whether to fall back to a new `replyToThread`.
 * We don't track edits as new ids (the original was already tracked).
 *
 * `plainFallbackText`: the text for the retry without `parse_mode` when Telegram cannot parse the Markdown one — the
 * same text when absent, which shows a Markdown render's escape marks as they are; a caller that has a real plain
 * rendering passes it.
 */
async function editThreadMessage(
  key: SessionKey,
  messageId: number,
  text: string,
  extra: SendExtra = {},
  plainFallbackText: string = text,
): Promise<boolean> {
  return (await editThreadMessageDetailed(key, messageId, text, extra, plainFallbackText)) === 'edited';
}

/**
 * @description {@link editThreadMessage} telling a message that is not there (deleted by hand: «message to edit not found») from any
 * other failure — see {@link ThreadMessageEdit}. The failure is logged either way, as before. An edit whose outcome is unknown
 * counts as made ({@link getCallerEditResult}): a caller answers a failed edit by posting the content anew, which could show it twice.
 */
async function editThreadMessageDetailed(
  key: SessionKey,
  messageId: number,
  text: string,
  extra: SendExtra = {},
  plainFallbackText: string = text,
): Promise<ThreadMessageEdit> {
  return getCallerEditResult(await editThreadMessageWithOutcome(key, messageId, text, extra, plainFallbackText));
}

/**
 * @description {@link editThreadMessageDetailed}, plus `unknown`: the Bot API did not answer within the send queue's deadline, the
 * edit may or may not be applied. The output flush reads it through `sendOutputChunks`, which counts it as made.
 */
async function editThreadMessageWithOutcome(
  key: SessionKey,
  messageId: number,
  text: string,
  extra: SendExtra = {},
  plainFallbackText: string = text,
): Promise<ThreadEditOutcome> {
  if (!checkIsTelegramPrimitiveKey(key, 'editThreadMessage')) return 'failed';
  const editOnce = (editText: string, editExtra: Record<string, unknown>) =>
    enqueueSend(key, () =>
      bot.telegram.editMessageText(
        getTelegramChatId(key), messageId, undefined, editText,
        editExtra as Parameters<typeof bot.telegram.editMessageText>[4],
      ),
    );

  try {
    await editOnce(text, extra as Record<string, unknown>);
    return 'edited';
  } catch (e) {
    if (checkIsSendOutcomeUnknownError(e)) return reportUnknownEdit(key, messageId);
    const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
    if (/message is not modified/i.test(desc)) return 'edited'; // benign
    if (
      /thread not found|TOPIC_CLOSED|topic is closed/i.test(desc)
    ) {
      await handleSendError(key, e);
      return 'failed';
    }
    // Symmetric markdown-parse-fail fallback to `replyToThread`. See the
    // long comment there — same rationale: prefer a plain-text edit over
    // a silent drop.
    const hasParseMode =
      typeof (extra as Record<string, unknown>).parse_mode === 'string';
    if (hasParseMode && /can't parse entities/i.test(desc)) {
      console.warn(
        `[edit] ${keyToString(key)}#${messageId} markdown parse failed (${desc}); retrying as plain text`,
      );
      const plainExtra = { ...(extra as Record<string, unknown>) };
      delete plainExtra.parse_mode;
      try {
        await editOnce(plainFallbackText, plainExtra);
        return 'edited';
      } catch (e2) {
        if (checkIsSendOutcomeUnknownError(e2)) return reportUnknownEdit(key, messageId);
        const desc2 = checkIsApiError(e2) ? getErrorDescription(e2) : '';
        if (/message is not modified/i.test(desc2)) return 'edited';
        console.error(`[edit] ${keyToString(key)}#${messageId} retry failed:`, desc2 || e2);
        return checkIsMessageNotFoundError(e2) ? 'gone' : 'failed';
      }
    }
    console.error(`[edit] ${keyToString(key)}#${messageId}:`, desc || e);
    return checkIsMessageNotFoundError(e) ? 'gone' : 'failed';
  }
}

function reportUnknownEdit(key: SessionKey, messageId: number): 'unknown' {
  console.warn(`[edit] ${keyToString(key)}#${messageId} got no answer from the Bot API in time; it may or may not be applied`);
  return 'unknown';
}

/**
 * @description Replace the inline keyboard of a message of the thread (`null` removes it) through the paced send queue.
 * Returns `true` when the keyboard is as asked — a no-change edit («message is not modified») counts — and `false`
 * when the edit failed, which is logged under `logTag` and left to the caller to act on (a re-render may simply skip it).
 */
async function editThreadKeyboard(
  key: SessionKey,
  messageId: number,
  keyboard: InlineKeyboardMarkup | null,
  logTag: string,
): Promise<boolean> {
  if (!checkIsTelegramPrimitiveKey(key, 'editThreadKeyboard')) return false;
  try {
    await enqueueSend(key, () => bot.telegram.editMessageReplyMarkup(getTelegramChatId(key), messageId, undefined, keyboard ?? undefined));
    return true;
  } catch (e) {
    const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
    if (/message is not modified/i.test(desc)) return true;
    console.warn(`[${logTag}] keyboard edit failed:`, desc || e);
    return false;
  }
}

/**
 * @description {@link deleteThreadMessage} telling a message that was already gone from one that stayed — see {@link ThreadMessageDeletion}. None of them is logged: all are expected.
 * `isUnpaced` sends the delete outside the global pacer, for a message whose disappearance is part of an answer that is already
 * on screen (the «transcribing…» note, which must not outlive the 🎤 echo behind queued agent output).
 */
async function deleteThreadMessageDetailed(
  key: SessionKey,
  messageId: number,
  options: { isUnpaced?: boolean } = {},
): Promise<ThreadMessageDeletion> {
  if (!checkIsTelegramPrimitiveKey(key, 'deleteThreadMessage')) return 'stayed';
  try {
    const deleteMessage = () => bot.telegram.deleteMessage(getTelegramChatId(key), messageId);
    await (options.isUnpaced ? sendUnpaced(key, deleteMessage) : enqueueSend(key, deleteMessage));
    return 'deleted';
  } catch (e) {
    return checkIsMessageNotFoundError(e) ? 'gone' : 'stayed';
  }
}

/**
 * @description Delete a message of the thread. Resolves `false` when it is still there — older than 48 hours, refused, or no
 * Telegram topic's key — which a caller that needs it gone can act on.
 */
async function deleteThreadMessage(
  key: SessionKey,
  messageId: number,
): Promise<boolean> {
  return (await deleteThreadMessageDetailed(key, messageId)) === 'deleted';
}

/** The most message ids one `deleteMessages` call takes (the Bot API documents 1-100). */
const deleteMessagesPerCallLimit = 100;

/**
 * @description Delete several messages of the thread in ONE paced send (`deleteMessages`: «if some of the specified messages
 * can't be found, they are skipped»). Resolves `true` when the call went through; `false` when Telegram refused it — the docs do
 * not say what it does with a message that is there but may not be deleted — and the caller tries the messages one by one.
 */
async function deleteThreadMessages(
  key: SessionKey,
  messageIds: readonly number[],
): Promise<boolean> {
  if (!checkIsTelegramPrimitiveKey(key, 'deleteThreadMessages')) return false;
  try {
    for (let start = 0; start < messageIds.length; start += deleteMessagesPerCallLimit) {
      const chunk = messageIds.slice(start, start + deleteMessagesPerCallLimit);
      await enqueueSend(key, () => bot.telegram.deleteMessages(getTelegramChatId(key), chunk));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @description `sendChatAction('typing')` in a thread. Best-effort; we
 * don't fail the caller if the API rejects it (e.g. action briefly not
 * supported for forum threads on older clients).
 *
 * Sent via {@link sendUnpaced}, NOT the paced {@link enqueueSend}: the typing
 * action is not a Telegram message and is not subject to the flood limit, yet
 * at one tick / thread / few seconds it used to eat ~60% of the global send
 * budget and push real message sends (voice echoes, acks) minutes behind. It
 * stays 429-safe and traced (both live at the `callApi` chokepoint), it just no
 * longer takes a pacer permit or queues behind the thread's other sends.
 */
async function sendThreadTypingIndicator(key: SessionKey): Promise<void> {
  if (!checkIsTelegramPrimitiveKey(key, 'sendThreadTypingIndicator')) return;
  try {
    await sendUnpaced(key, () =>
      bot.telegram.sendChatAction(
        getTelegramChatId(key),
        'typing',
        // Omit thread_id for General; see buildSendExtra docs.
        checkIsGeneral(key) ? undefined : { message_thread_id: getTelegramThreadId(key) },
      ),
    );
  } catch (e) {
    console.log(`[typing] ${keyToString(key)} failed:`, e instanceof Error ? e.message : e);
  }
}

/** Whether the thread's adapter is still working (its optional `checkIsBusy`). */
function checkIsAdapterBusy(key: SessionKey): boolean {
  return getThreadAdapter(key).checkIsBusy?.(key) === true;
}

/**
 * @description S3 — should the native typing state keep showing for `key`? True
 * while output is mid-flight, the agent is still working, OR a bot-issued
 * compaction is running. The pure rule lives in `utils/typingActive`; this wraps
 * it with the three live readings.
 */
function checkShouldKeepTyping(key: SessionKey): boolean {
  return checkShouldKeepTypingDecision({
    isOutputStreaming: checkIsOutputStreaming(key),
    isAdapterBusy: checkIsAdapterBusy(key),
    isCompacting: checkIsThreadCompacting(key),
  });
}

/**
 * @description Start the sustained "agent is working" loader for `key`: fire the
 * native typing indicator NOW, then keep re-firing it every
 * {@link typingLoaderRefreshMs} (Telegram's `typing` action self-expires). This
 * is the ONLY loader — it replaced the old `⏳` placeholder message. Idempotent:
 * an already-running loader is cleared first so a second start can't leave two
 * timers.
 *
 * S3: the loader is a PERSISTENT state — each tick keeps firing `typing` while
 * {@link checkShouldKeepTyping} holds (output streaming, agent busy, OR a
 * bot-issued compaction in flight) and self-stops once the topic is truly drained
 * + idle + not compacting. It is NOT cleared on the first output any more; hard
 * teardown paths (session end / question UI / unbind) still call
 * {@link stopTypingLoader} directly.
 */
function startTypingLoader(key: SessionKey): void {
  const s = getThreadMessageState(key);
  if (s.typingLoaderTimer) clearInterval(s.typingLoaderTimer);
  sendThreadTypingIndicator(key).catch(() => {});
  s.typingLoaderTimer = setInterval(() => {
    if (!checkShouldKeepTyping(key)) {
      stopTypingLoader(key);
      return;
    }
    // Loop-level backstop: `checkShouldKeepTyping` still holds, but is it a
    // GENUINE working/streaming state, or a leaked one? A live debounce timer is
    // always armed WITH pending text; an armed handle over an otherwise-empty,
    // not-busy queue is the dead handle from the `isFinal` fast-path — it pins
    // `isOutputStreaming` true forever and the indicator hangs unbounded (the
    // hour+ hang). The pure decision (`utils/typingLoopBackstop`) fires ONLY on
    // that provable inconsistency, never on a legit long silent-tool turn (which
    // keeps the adapter busy). Diagnose which input kept the loop alive, repair
    // the leaked handle, and stop — so a FUTURE unknown leak is self-recorded too.
    if (checkIsTypingLoopStuck(key)) {
      const q = outputQueues.get(keyToString(key));
      console.warn(
        `[typing] ${keyToString(key)} force-stop: kept alive by leaked output-queue state — ` +
        `isOutputStreaming=${checkIsOutputStreaming(key)} isAdapterBusy=${checkIsAdapterBusy(key)} ` +
        `pendingOutput=${q !== undefined && checkHasPendingOutput(q)} ` +
        `isDraining=${q?.isDraining === true} debounceTimer=${q?.debounceTimer !== null && q?.debounceTimer !== undefined}`,
      );
      if (q?.debounceTimer) { clearTimeout(q.debounceTimer); q.debounceTimer = null; }
      stopTypingLoader(key);
      return;
    }
    sendThreadTypingIndicator(key).catch(() => {});
  }, typingLoaderRefreshMs);
  // Don't keep the event loop alive just for a loader (mirrors the liveness timer).
  s.typingLoaderTimer.unref?.();
}

/**
 * @description Loop-level backstop check: is the typing loop being kept alive
 * PURELY by a leaked output-queue state (an armed debounce handle over an empty,
 * not-busy queue) rather than genuine work? Wraps the pure
 * {@link checkIsTypingStuckByLeak} with the live queue + adapter readings. Only
 * fires on a provable inconsistency, so it never truncates a legit long turn.
 */
function checkIsTypingLoopStuck(key: SessionKey): boolean {
  const q = outputQueues.get(keyToString(key));
  return checkIsTypingStuckByLeak({
    isAdapterBusy: checkIsAdapterBusy(key),
    isCompacting: checkIsThreadCompacting(key),
    isTransportStreaming: getOutboundFor(key).checkIsDelivering(key),
    hasPendingOutput: q !== undefined && checkHasPendingOutput(q),
    isProcessing: q?.isDraining === true,
    hasDebounceTimer: q?.debounceTimer != null,
  });
}

/**
 * @description Stop the typing loader for `key` (clear the re-fire timer). The
 * typing indicator itself self-expires within a few seconds, so there is nothing
 * to delete — just stop refreshing it. Idempotent (no-op when no loader runs).
 */
function stopTypingLoader(key: SessionKey): void {
  const s = getThreadMessageState(key);
  if (s.typingLoaderTimer) {
    clearInterval(s.typingLoaderTimer);
    s.typingLoaderTimer = null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Output rendering — split, escape, queued edits
// ═══════════════════════════════════════════════════════════════════════════════

function escapeMarkdownChars(text: string): string {
  return text
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/`/g, '\\`');
}

// Audit S13 / #29: hoisted to module scope so `escapeMarkdown` doesn't
// recompile the regex on every output chunk. `g`-flag regexes are stateful
// (`lastIndex`), so we explicitly reset before each use.
const ESCAPE_BOLD_REGEX = /\*([^*\n]+)\*/g;

/**
 * @description Best-effort escape that preserves existing `*bold*` runs
 * while escaping incidental Markdown chars elsewhere. Same heuristic as
 * the legacy bot — Telegram's classic Markdown is loose enough that this
 * holds for the agent output we render.
 */
function escapeMarkdown(text: string): string {
  ESCAPE_BOLD_REGEX.lastIndex = 0;
  const boldMatches: Array<{ start: number; end: number; content: string }> = [];

  let match;
  while ((match = ESCAPE_BOLD_REGEX.exec(text)) !== null) {
    boldMatches.push({
      start: match.index,
      end: match.index + match[0].length,
      content: match[1],
    });
  }

  let result = '';
  let lastIndex = 0;
  for (const m of boldMatches) {
    const before = text.slice(lastIndex, m.start);
    result += escapeMarkdownChars(before);
    const escapedContent = m.content.replace(/_/g, '\\_').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
    result += `*${escapedContent}*`;
    lastIndex = m.end;
  }
  result += escapeMarkdownChars(text.slice(lastIndex));
  return result;
}

/**
 * @description Queue an output text for a thread with debounce.
 *
 * Multiple `output` events from the adapter are coalesced into one pending
 * buffer (see {@link addPendingOutput}), not overwritten — every emitted
 * chunk reaches Telegram. A continuation tail concatenates as-is (it may be
 * cut mid-word); a standalone output joins the buffer with `\n`. The first
 * batch's `isContinuation` is recorded so the flush knows whether the buffer
 * extends the last sent message or starts a new one. During a 429 cooldown
 * the delay stretches so we don't keep hammering the API.
 */
/**
 * Audit S13 / #30: extracted from two near-identical ternaries; lengthens
 * the debounce window during a 429 cooldown so we don't keep hammering
 * Telegram while it's already throttling us. Now a thin wrapper over the pure
 * {@link getOutputFlushTiming} — used by the re-trigger timer (always non-final,
 * so it never returns `'now'`).
 */
function getOutputDelay(chatId: number): number {
  const normalDebounceMs = getOutputDebounceMs();
  const timing = getOutputFlushTiming({
    isFinal: false,
    isRateLimited: checkIsRateLimited(chatId),
    normalDebounceMs,
    // S3: while throttled, scale the debounce to the live remaining cooldown so
    // a long 429 batches into one larger edit instead of a backlog of tiny ones.
    remainingCooldownMs: getRateLimitRemainingMs(chatId),
  });
  // Non-final input can only yield a numeric delay, never `'now'`.
  return timing === 'now' ? normalDebounceMs : timing;
}

/**
 * @param isFinal True when this is the turn's last frame (the OpenCode session
 *   went idle). The frame is appended exactly like any other (continuation
 *   semantics unchanged), but instead of waiting out the possibly-429-stretched
 *   debounce it is flushed immediately so the turn never looks hung behind a
 *   cooldown.
 */
function queueOutput(
  key: SessionKey,
  output: string,
  isContinuation = false,
  isFinal = false,
  isComplete = false,
  startsNewParagraph = false,
): void {
  const q = getOutputQueueState(key);
  // A batch joins the newest pending segment; one queued after a turn boundary was marked starts a segment of its own, which
  // opens a new message, and leaves the earlier segment to flush where it was going.
  addPendingOutput(q, getThreadMessageState(key), { output, isContinuation, startsNewParagraph });
  // `isFinal` / `isComplete` still drive the immediate-flush timing below (a
  // finished turn must not wait out the debounce) — they no longer mark the
  // buffer for redelivery (retired with the global send pacer, S4).
  // NULL the handle, don't just clear it: the `timing === 'now'` branch below
  // RETURNS without reassigning `q.debounceTimer`, so a bare `clearTimeout` left
  // the field holding a dead-but-non-null handle. `checkIsOutputStreaming` reads
  // `q.debounceTimer !== null`, so that stale handle pinned "output streaming"
  // true forever after the final flush → the native typing indicator hung for
  // an hour+ on an idle topic (live 2026-07-19, a json-stream group topic whose
  // turn ended with a residual `isFinal` flush). Nulling here keeps the field
  // authoritative on every path; the else-branch reassigns it a fresh timer.
  if (q.debounceTimer) { clearTimeout(q.debounceTimer); q.debounceTimer = null; }

  const timing = getOutputFlushTiming({
    // A complete one-shot flushes immediately like a final frame — ready content
    // must not wait out the (dm-stretched) debounce.
    isFinal: isFinal || isComplete,
    isRateLimited: checkIsRateLimited(getTelegramChatId(key)),
    normalDebounceMs: getOutputDebounceMs(),
    // S3: scale the in-cooldown debounce to the live remaining cooldown.
    remainingCooldownMs: getRateLimitRemainingMs(getTelegramChatId(key)),
  });
  const newestSeq = getNewestPendingSeq(q);
  // Final frame: send everything now. The send loop runs once per topic, so a call while it sends only moves its target on.
  if (timing === 'now') {
    drainGroupOutput(q, newestSeq, getGroupOutputDrainDeps(key, q));
    return;
  }
  // An earlier segment, sealed by a boundary, has nothing more to wait for: its turn is over. The newest one still grows and
  // waits out the debounce.
  if (q.pendingSegments.length > 1) drainGroupOutput(q, newestSeq - 1, getGroupOutputDrainDeps(key, q));
  q.debounceTimer = setTimeout(() => {
    q.debounceTimer = null;
    flushGroupOutput(key, q);
  }, timing);
}

/** @description Send everything the topic's backlog holds — the debounce flush and its retry. */
function flushGroupOutput(key: SessionKey, q: OutputQueueState): void {
  drainGroupOutput(q, getNewestPendingSeq(q), getGroupOutputDrainDeps(key, q));
}

/**
 * @description What the send loop of a topic's backlog does through the bot: the send itself, the retry a leftover that failed
 * for now needs (a 429, the network), and the log of what was dropped (refused for good, or failed at a stop) or a send threw.
 */
function getGroupOutputDrainDeps(key: SessionKey, q: OutputQueueState): GroupOutputDrainDeps {
  return {
    sendSegment: (segment) => sendOutputImmediate(key, segment.output, segment.isContinuation, segment.startsNewMessage),
    onStalled: () => {
      console.warn(`[send] ${keyToString(key)} output remainder failed for now (a 429 or the network) and was put back at the head for a retry`);
      armOutputRetry(key, q);
    },
    onDropped: (segment, unsentRemainder, reason) => {
      const remainderSize = `${unsentRemainder.length} chars`;
      if (reason === 'refused') console.warn(`[send] ${keyToString(key)} output remainder (${remainderSize}) was refused by Telegram for good and was dropped`);
      else console.warn(`[send] ${keyToString(key)} output remainder (${remainderSize}) failed on its final attempt at a stop and was dropped`);
      // Text that took the new-message mark and is dropped leaves the mark with the thread again.
      if (segment.startsNewMessage) markNeedsNewMessage(key);
    },
    onSendError: (error) => console.error(`[send] ${keyToString(key)} output send failed; it is not sent again:`, error.message),
  };
}

/**
 * @description Arm the timer that sends again what a failure for now (a 429, the network) put back at the head of the backlog.
 * Several segments go at once; one waits out the debounce, stretched while the chat is in a 429 cooldown.
 */
function armOutputRetry(key: SessionKey, q: OutputQueueState): void {
  // Audit S13 / #30: the re-trigger `setTimeout` used to be a bare
  // call whose handle was never stored. A `queueOutput` call between
  // here and the timer firing would `clearTimeout(null)` and
  // schedule a duplicate timer, leaving one orphan callback alive.
  // Routing through `queueOutput`-equivalent code keeps `q.debounceTimer`
  // authoritative.
  if (q.debounceTimer) clearTimeout(q.debounceTimer);
  q.debounceTimer = setTimeout(() => {
    q.debounceTimer = null;
    flushGroupOutput(key, q);
  }, q.pendingSegments.length > 1 ? 0 : getOutputDelay(getTelegramChatId(key)));
}

/**
 * @description Group-path `finalizeInFlight`: land everything the topic's backlog holds — and the send under way — before the
 * caller posts what must come after it: a tool call's status frame, a question, an answer of `answer_request`, the messages of
 * `send_messages_to_user` (`landStreamedOutputOfThread`). Those go straight to the topic and would otherwise overtake the
 * text the agent streamed before them, which still waits out the debounce. Resolves once that text has settled
 * ({@link landGroupOutput}); a 429 leftover goes back to the head and the wait goes on until its retry lands it. A stop gives
 * the backlog its final attempt separately (`clearThreadQueues`).
 */
async function finalizeGroupOutput(key: SessionKey): Promise<void> {
  const q = outputQueues.get(keyToString(key));
  if (!q) return;
  await landGroupOutput(q, getGroupOutputDrainDeps(key, q));
}

/**
 * @description Render `output` as the agent's permanent message in a thread.
 *
 * Append semantics for continuations: when `isContinuation` is true and the
 * last message is still editable, the flush re-renders `lastMessageText +
 * output` and edits that message in place — the one message GROWS as the
 * streamed reply arrives, spilling into fresh messages once it outgrows the
 * Telegram cap. The pre-render append base lives in `msgState.lastMessageText`.
 *
 * Fresh outputs ALWAYS send a new message — never edit. The old edit-in-place
 * for fresh outputs was the data-loss bug: each interim tail replaced the whole
 * previous text on the same message id, so the user could read only the last
 * tail. Editing is now reserved for explicit continuations of the SAME reply.
 *
 * `startsNewMessage`: the text was queued after a turn boundary, so it opens a
 * message of its own — decided when the text was queued ({@link addPendingOutput}),
 * not read from the thread here, where a flush of EARLIER text finishing after the
 * boundary would have spent the mark.
 *
 * On Markdown rejection by Telegram we fall back to plain text (`parse_mode`
 * unset) — the message lands either way. If the in-place edit fails (message
 * deleted / API hiccup) we send every chunk fresh so the full combined text
 * still reaches the user ({@link sendOutputChunks}, which also keeps a call of
 * unknown outcome from being made twice).
 */
async function sendOutputImmediate(
  key: SessionKey,
  output: string,
  isContinuation = false,
  startsNewMessage = false,
): Promise<GroupOutputSendResult> {
  // The typing loader is stopped upstream in `handleAgentOutput` (the shared
  // onOutput entry for BOTH transports), so it's not repeated here.
  await deleteStatusMessage(key);

  const msgState = getThreadMessageState(key);
  const { chunks: planChunks, shouldEditFirstChunk } = getOutputFlushPlan({
    output,
    isContinuation,
    needsNewMessage: startsNewMessage,
    lastMessageId: msgState.lastMessageId,
    lastMessageText: msgState.lastMessageText,
  });
  // S2b: when this flush starts FRESH (no in-place edit) and its backlog is ≥3
  // messages, glue them into the fewest \n\n-joined messages so a burst drains in
  // one send, not a per-2s trickle behind the global pacer. The edit-in-place
  // (continuation) path is left untouched — chunks[0] must still match the
  // message being edited. Glue uses the same rendered-length measure the plan
  // split with, so a glued block never exceeds Telegram's cap.
  const chunks = shouldEditFirstChunk
    ? planChunks
    : glueBacklogFrames(planChunks, MAX_MESSAGE_LEN, (chunk) => renderAgentHtml(chunk).length);

  // An edit whose outcome is unknown counts as made, and a chunk whose outcome is unknown as sent: sent (again) they could show
  // twice. A chunk that FAILED stops the run; the rest is the remainder the backlog puts back, or drops when Telegram refused it
  // for good. The cursor is the thread's own message state.
  const result = await sendOutputChunks(chunks, shouldEditFirstChunk, msgState, {
    editLastMessage: (messageId, chunk) => editThreadMessageWithOutcome(key, messageId, renderAgentHtml(chunk), { parse_mode: 'HTML' }, chunk),
    sendChunk: (chunk) => replyChunkDetailed(key, renderAgentHtml(chunk), chunk),
  });

  // S3: output just landed below any pending question — bring the question back
  // to the bottom (debounced; no-op when no question is pending).
  onThreadActivityWhileQuestionPending(key);

  return result;
}

/**
 * @description Send a chunk as HTML first; if Telegram rejects the entities,
 * fall back to plain text so the message reaches the user either way.
 */
async function replyChunkWithFallback(
  key: SessionKey,
  renderedHtml: string,
  plainFallback: string,
  replyMarkup?: InlineKeyboardMarkup,
): Promise<number | null> {
  const outcome = await replyChunkDetailed(key, renderedHtml, plainFallback, replyMarkup);
  return outcome.kind === 'sent' ? outcome.messageId : null;
}

/**
 * @description {@link replyChunkWithFallback} telling an unknown outcome from a failure: a chunk whose send got no answer in time
 * is NOT sent again as plain text — it may already be in the topic.
 */
async function replyChunkDetailed(
  key: SessionKey,
  renderedHtml: string,
  plainFallback: string,
  replyMarkup?: InlineKeyboardMarkup,
): Promise<ThreadSendOutcome> {
  if (!checkIsTelegramPrimitiveKey(key, 'replyChunkWithFallback')) return { kind: 'failed', isRetryable: false };
  const markupExtra = replyMarkup ? { reply_markup: replyMarkup } : {};
  // Telegram refusing the markup is answered INSIDE replyToThread, with the plain twin — without it the retry would show the tags.
  const outcome = await replyToThreadDetailed(key, renderedHtml, { parse_mode: 'HTML', ...markupExtra }, { plainFallbackText: plainFallback });
  if (outcome.kind !== 'failed') return outcome;
  return replyToThreadDetailed(key, plainFallback, markupExtra);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Shared output send primitives + the DM draft channel's `sendMessageDraft` call
//
//  The DM live-draft MANAGER moved to `output/dmOutputTransport.ts` (the
//  OutputTransport seam). `callSendMessageDraft` and `sendAgentChunks` stay here
//  because they are SHARED: `sendAgentChunks` lands permanent messages for the
//  group path / the `isComplete` one-shot too, and the draft channel's untyped
//  `callApi` view is injected into the DM transport. Both are passed in via the
//  factory deps at boot.
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * `sendMessageDraft` is a real Bot API method but is absent from this telegraf /
 * typegram version's `Telegram` type, so `callApi('sendMessageDraft', …)` won't
 * typecheck against the `M extends keyof Telegram` signature. We narrow a
 * локализованный untyped view of `callApi` here (the `deleteMessages` precedent
 * at the top of this file is typed; this one genuinely isn't in the vendored
 * types). Payload is the locked shape from the P0/P0.5 live probes.
 */
type SendMessageDraftCall = (
  method: 'sendMessageDraft',
  payload: Record<string, unknown>,
) => Promise<unknown>;

const callSendMessageDraft = bot.telegram.callApi.bind(
  bot.telegram,
) as unknown as SendMessageDraftCall;

/**
 * @description Send each already-split chunk as a permanent message, tracking the
 * last one as the thread's `lastMessageId`/`lastMessageText` so a later
 * continuation can append onto it. The shared send loop behind the DM finalize /
 * overflow-spill / one-shot paths.
 */
async function sendAgentChunks(key: SessionKey, chunks: string[]): Promise<void> {
  const msgState = getThreadMessageState(key);
  // S2b: collapse a ≥3-message backlog into the fewest \n\n-joined messages so a
  // burst (DM finalize / overflow-spill) lands in one send, not a trickle.
  const toSend = glueBacklogFrames(chunks, MAX_MESSAGE_LEN, (chunk) => renderAgentHtml(chunk).length);
  for (const chunk of toSend) {
    const id = await replyChunkWithFallback(key, renderAgentHtml(chunk), chunk);
    if (id) {
      msgState.lastMessageId = id;
      msgState.lastMessageText = chunk;
      msgState.needsNewMessage = false;
    }
  }
}

async function deleteStatusMessage(key: SessionKey): Promise<void> {
  const s = getThreadMessageState(key);
  // The next status frame will create a *new* message, so the dedup baseline
  // is stale — clear it, otherwise an identical-text frame after a delete
  // would be wrongly skipped and the fresh status message never appear.
  getStatusCoalesceState(key).lastSentText = null;
  // Bump UNCONDITIONALLY (even when no id is tracked): a `sendStatusFrame`
  // create may be mid-`await` with its id not yet stored. The bump signals that
  // in-flight create to DISCARD its message instead of storing it as an orphan
  // (`getStatusFrameStoreDecision`). Without this, a delete that races a still
  // null `statusMessageId` removes nothing and the create resurrects a frame
  // that idle/output already meant to clear → the leftover spinner of bug #11.
  s.statusFrameGeneration += 1;
  if (s.statusMessageId === null) return;
  const id = s.statusMessageId;
  setStatusFrameId(key, null);
  await deleteThreadMessage(key, id);
}

/**
 * Internal bound (ms) on the graceful-shutdown transient-frame sweep. Well under
 * the 10s shutdown watchdog so a slow Telegram API can't eat into the budget
 * `state.flush()` needs to land the last state to disk.
 */
const shutdownFrameSweepMs = 1500;

/**
 * @description Best-effort delete of every TRANSIENT status frame still on
 * screen at graceful shutdown — the "✽ working…" liveness frame, the live
 * thinking indicator, and the dedicated sub-agent status. Their ids live ONLY in
 * volatile in-memory {@link ThreadMessageState}, so a restart that doesn't clean
 * them up orphans the messages forever in the topic (the reported incident:
 * ~25 hot reloads left "✽ работаю…" frames stuck; and a 🔧 tool status stranded
 * as a topic's last message when a hot reload landed mid-tool). Iterates every
 * tracked thread, and for each `clearTransientFramesForShutdown` (inside `sweepTransientMessages`) BUMPS both
 * frame generations (so a `sendStatusFrame`/thinking create still mid-`await`
 * discards its just-sent message instead of orphaning it — see that helper) and
 * nulls the in-memory ids so a racing per-thread tick can't re-edit a just-deleted
 * message; the returned on-screen ids are deleted in parallel.
 *
 * The generation bump MUST run for every thread, including one whose ids are
 * already null (its racing create hasn't stored an id yet) — that is exactly the
 * case the old `if (ids.length === 0) continue` skipped, letting the create store
 * an orphan after the sweep. Threads that had nothing on screen still skip the
 * (fire-and-forget) persist + delete work.
 *
 * A delete that fails for a reason a later try can fix (no answer from Telegram, a
 * 429, a 5xx) no longer forgets the message: the collected ids are PARKED in the
 * thread's in-memory `undeletedMessageIds` (the clear does that), the deletes run, and
 * the list is replaced by the ones to try again through `setUndeletedMessageIds` — the
 * same save every other writer of the persisted set uses, so a late frame setter or
 * note removal that persists the thread meanwhile still carries them, and so does a
 * sweep cut short by its bound. The next boot's {@link reconcileTransientFrames}
 * tries again. Final answers (already gone, too old, refused) settle an id.
 *
 * Wired into {@link gracefulShutdown} as `clearTransientFrames`: runs AFTER
 * `cleanupTimers()` (no interval re-creates a frame mid-sweep) and BEFORE
 * `bot.stop()` (the Telegram client must still send the deletes). Self-bounded by
 * {@link shutdownFrameSweepMs} — a slow API must not starve `state.flush()`.
 */
async function sweepTransientFramesOnShutdown(): Promise<void> {
  // The voice notes first: their timers and sends in flight are stopped and cleaned (bounded), so nothing can register an id
  // behind the sweep. `cleanupTimers` already started this; the sweep waits for it.
  await voiceProgressNotes.shutDown();
  const threads: TransientSweepThread<SessionKey>[] = [];
  for (const [keyStr, msgState] of threadMessageStates) {
    try {
      threads.push({ key: keyFromString(keyStr), state: msgState });
    } catch {
      continue;
    }
  }
  const sweeping = sweepTransientMessages(threads, {
    deleteMessage: async (key, messageId) => { await bot.telegram.deleteMessage(getTelegramChatId(key), messageId); },
    checkIsRetryable: checkIsRetryableTelegramError,
    saveKeptIds: setUndeletedMessageIds,
    logProblem: (line) => console.warn(line),
  });
  let boundTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      sweeping,
      new Promise<void>((resolve) => {
        boundTimer = setTimeout(resolve, shutdownFrameSweepMs);
        boundTimer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(boundTimer);
  }
}

/**
 * Hard bound (ms) on the whole shutdown output flush (finalize + FIFO drain):
 * the drain budget plus headroom for the finalize sends themselves. Under the
 * 10s shutdown watchdog so the later steps (frame sweep, update drain,
 * `state.flush()`) keep their budgets.
 */
const shutdownOutputFlushMaxMs = shutdownDrainMaxMs + 1000;

/**
 * @description Flush every thread's not-yet-delivered agent output at graceful
 * shutdown, so a hot-reload restart can't swallow it (live 2026-07-05):
 * already-emitted answer chunks died in the send pipeline with the
 * process and were never re-sent). Two buffers drain, in order:
 *
 *  [A] per-thread COALESCE state — the group backlogs (enumerated here from
 *      {@link outputQueues}; each gets its final attempt, as at a stop) and the
 *      DM transport's active drafts (enumerated via `listUnfinalizedKeys`), each
 *      finalized to a permanent message;
 *  [B] the per-thread send FIFOs already parked on the global pacer — drained
 *      by `drainPendingSends` after `enterShutdownDrain()` flips the pacer to
 *      immediate release (at 1 send/2s a 5-message backlog alone outlives any
 *      sane shutdown window; every drained send keeps `withRateLimitRetry`).
 *
 * `enterShutdownDrain()` is flipped BEFORE the finalizes: their awaits resolve
 * only when their sends land, and with the pacer still spacing each queued
 * send would wait out its 2s slot and bust the bound. Still strictly inside
 * the shutdown sequence — live operation never runs unpaced.
 *
 * Wired into {@link gracefulShutdown} as `finalizePendingOutput`: runs AFTER
 * `cleanupTimers()` and BEFORE `clearTransientFrames` / `bot.stop()` (content
 * lands first, then transient frames are deleted, all while the Telegram
 * client is alive). Self-bounded by {@link shutdownOutputFlushMaxMs} — the
 * outer watchdog stays the backstop.
 */
async function finalizePendingOutputOnShutdown(): Promise<void> {
  const drainDeadlineMs = Date.now() + shutdownDrainMaxMs;
  let flushedCount = 0;
  const flushWork = (async (): Promise<ShutdownDrainVerdict> => {
    enterShutdownDrain();
    // [A] every group backlog with text queued or being sent — the group topics', and the DM topics' on an adapter without
    // a draft (they coalesce there too) — gets its final attempt; the connectors land their own unfinalized content (the
    // DM drafts). Deduped by serialised key for the count.
    const flushedKeys = new Set<string>();
    const landings: Promise<void>[] = [];
    for (const [keyStr, q] of outputQueues) {
      if (!checkHasPendingOutput(q) && !q.isDraining) continue;
      let key: SessionKey;
      try {
        key = keyFromString(keyStr);
      } catch {
        continue; // malformed key — nothing to flush for it
      }
      flushedKeys.add(keyStr);
      landings.push(startFinalGroupOutputAttempt(q, getGroupOutputDrainDeps(key, q)));
    }
    for (const outbound of connectorOutbounds.values()) {
      for (const key of outbound.listUnfinalizedKeys()) {
        flushedKeys.add(keyToString(key));
        landings.push(outbound.finalize(key));
      }
    }
    flushedCount = flushedKeys.size;
    await Promise.allSettled(landings);
    // [B] wait for the released FIFOs to empty, bounded by what is left of the
    // shared drain budget.
    return drainPendingSends(Math.max(drainDeadlineMs - Date.now(), 0));
  })();
  const verdict = await Promise.race([
    flushWork,
    new Promise<ShutdownDrainVerdict>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), shutdownOutputFlushMaxMs);
      timer.unref?.();
    }),
  ]);
  console.log(`[shutdown] flushed ${flushedCount} threads, ${verdict}`);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Voice download + transcribe
// ═══════════════════════════════════════════════════════════════════════════════

// Voice download timeout is shared with the transcription request below so a
// single constant governs the whole voice path. `downloadFile` itself (retries,
// redirects, warm-agent reuse) lives in `./utils/download` so it stays
// side-effect-free and unit-testable.
const DOWNLOAD_TIMEOUT_MS = 20_000;

/**
 * Bot API download cap in MB, surfaced in the `file.too_big` reply. Derived
 * from `telegramFileDownloadCapBytes` so the user-facing number and the
 * pre-download size check can never drift apart.
 */
const FILE_DOWNLOAD_CAP_MB = Math.floor(telegramFileDownloadCapBytes / (1024 * 1024));

/**
 * Quiet period after the LAST album item before the batched album prompt is
 * forwarded. Telegram delivers an album's messages in a sub-second burst, so a
 * couple of seconds comfortably catches every item (album max is 10) without a
 * user-perceptible lag before the agent starts.
 */
const ALBUM_DEBOUNCE_MS = 2_000;

/**
 * The local speech engine's process (started on demand, adopted across hot reloads, stopped with its owner),
 * the voice settings resolved against it, and the install job that fetches the engine. See `src/stt/README.md`.
 */
const sttOwner = createSttSidecarOwner(createDefaultSttSidecarOwnerDeps(resolveDataDir));
const sttInstallJobs = createSttInstallJobManager(createDefaultSttInstallJobDeps(resolveDataDir));
const sttRuntime = createSttRuntime({
  getDataDir: resolveDataDir,
  getConfigPath: () => getSttConfigPath(),
  owner: sttOwner,
  getOwnerContext: () => resolveSttOwnerContext(),
  logInfo: (line) => console.log(line),
  logProblem: (line) => console.warn(line),
  // A hand edit (or a save) that names the local engine before it is installed: fetch it by itself.
  onNeedsAutoInstall: () => { void startSttAutoInstall(); },
});

/**
 * @description The speech-engine chain in effect NOW: `stt.json` is re-read when its stamp changes (a hand edit
 * or a `/stt` save applies to the next voice, no restart), and a change in what is wrong with it is logged once
 * as `[STT] …`.
 */
function getResolvedSttSettings(): ResolvedSttSettings {
  return sttRuntime.getResolved();
}

/**
 * @description The local engine at boot, after the state is loaded: NO process is started (the first voice that
 * needs it does that); a stale record of a dead or foreign sidecar is cleaned; an install a reload interrupted
 * is picked up (or settled, when it ended while the bot was down); and a `stt.json` that names the engine before
 * it is installed starts the install.
 */
async function bootSttLocalEngine(): Promise<void> {
  await sttOwner.cleanupAtBoot();
  await resumeSttInstallAtBoot();
}

/**
 * @description Transcribe a downloaded voice note for thread `key` through the
 * engine chain. A failing engine falls through to the next one at once (logged
 * only); the LAST engine retries transient failures, and before each retry the
 * topic gets a short notice naming the error and the pause, so the user knows
 * the voice note isn't lost. The notice is UNPACED like the transcript echo it
 * precedes: queued behind agent output it could land after the retry already
 * succeeded.
 */
async function transcribeVoiceFile(
  key: SessionKey,
  filePath: string,
  durationSeconds: number,
  warmedEndpoint: WarmedEndpoint | null,
): Promise<TranscribeResult> {
  const { engines, settings } = getResolvedSttSettings();
  if (engines.length === 0) return { ok: false, error: 'no speech engine available' };
  const startedAtMs = Date.now();
  const result = await transcribeWithEngines(filePath, engines, {
    durationSeconds,
    language: settings.language,
    warmedEndpoint,
    onFallback: ({ from, to, error }) => {
      console.warn(`[transcribe] ${from} failed (${error}); falling back to ${to}`);
    },
    onRetry: ({ attemptNumber, error, delayMs }) => {
      console.warn(`[transcribe] attempt ${attemptNumber} failed (${error}); retrying in ${delayMs}ms`);
      const seconds = Math.round(delayMs / 1000);
      void replyToThread(key, t('voice.retrying', { error, seconds }), {}, { unpaced: true }).catch(() => {});
    },
  });
  if (result.ok) {
    console.log(`[transcribe] ok via ${result.engine} in ${Date.now() - startedAtMs}ms (${durationSeconds}s audio)`);
  } else {
    console.warn(`[transcribe] failed: ${result.error}`);
  }
  return result;
}

/**
 * The notes armed right now: a shutdown stops them (`cleanupTimers` and the sweep), so a timer that fires or a send that lands
 * after the sweep cannot strand a message past the last state flush.
 */
const voiceProgressNotes = createVoiceProgressNoteRegistry();

/**
 * @description Arm the «🎙 Transcribing the voice message…» note for a voice message that just arrived in `key`. While the
 * local engine loads (up to 2 minutes, `src/stt/README.md`) the topic would show nothing and the voice would look lost; the note
 * appears only when the text is later than `voiceProgressNoteDelayMs`, is SILENT (a muted topic stays quiet, an unmuted one makes
 * no sound), goes out UNPACED like the 🎤 echo it makes way for, and is deleted unpaced the moment the text arrives or the
 * transcription fails (`VoiceProgressNote.finish`, which the voice job AWAITS before it answers — bounded, so a stalled delete
 * cannot hold the transcript back). Its id is kept in the thread's transient-message set, so a restart that kills the voice job
 * still deletes the note: the graceful sweep, or the next boot after a crash.
 */
function startVoiceProgressNote(key: SessionKey): VoiceProgressNote {
  return voiceProgressNotes.start({
    postNote: (signal) => replyToThread(
      key,
      withThreadLocale(key, () => t('voice.transcribing')),
      { disable_notification: true },
      { unpaced: true, signal },
    ),
    rememberNote: (messageId) => addVoiceProgressNoteId(key, messageId),
    deleteNote: async (messageId) => {
      const deletion = await deleteThreadMessageDetailed(key, messageId, { isUnpaced: true });
      // A note that stayed keeps its place in the set: the next sweep or boot retries it.
      if (deletion !== 'stayed') removeVoiceProgressNoteId(key, messageId);
    },
    logProblem: (line) => console.warn(line),
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Adapter lifecycle helpers
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Resolve the working directory for an adapter session in
 * this thread, or `null` when the thread has no binding.
 *
 * The bind IS the agent's working folder — an agent must never run outside it,
 * so there is deliberately NO fallback to `WORK_ROOT` itself. The old Этап-3
 * "smoke-test against WORK_ROOT before any /bind" behavior is retired: every
 * agent-facing entry point (start / list / resume) refuses with
 * `thread.bind_required` when this returns `null`.
 */
function formatBindErrorMessage(error: BindError, rawSubdir: string): string {
  switch (error.code) {
    case 'BIND_INVALID_CHARS': return t('bind.invalid_chars');
    case 'BIND_NOT_FOUND':     return t('bind.not_found', { subdir: rawSubdir, workRoot: ENV.workRoot });
    case 'BIND_OUTSIDE_ROOT':  return t('bind.outside_root');
    case 'BIND_NOT_DIRECTORY': return t('bind.not_directory', { subdir: rawSubdir });
    default:                   return `❌ ${error.message}`;
  }
}

function getWorkDirStartDecision(key: SessionKey): { ok: true; workDir: string } | { ok: false; message: string } {
  const binding = state.getBinding(key);
  const decision = resolveBoundWorkDir(ENV.workRoot, binding);
  if (decision.kind === 'proceed') return { ok: true, workDir: decision.workDir };
  return withThreadLocale(key, () => {
    if (decision.kind === 'refuse') return { ok: false as const, message: t('thread.bind_required') };
    return { ok: false as const, message: formatBindErrorMessage(decision.error, binding?.subdir ?? '') };
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Subdir validation + discovery (plan §13.7 / T1)
// ═══════════════════════════════════════════════════════════════════════════════

// `validateSubdir` + `BindError` live in `src/validation.ts` so the
// security-critical bits can be unit-tested without booting Telegraf
// (plan §11 Этап 7, R3). The import at the top of this file pulls them in.

/**
 * @description List immediate subdirectories of `WORK_ROOT` for the `/bind`
 * inline-button picker and the `forum_topic_created` welcome message.
 *
 * Filters out hidden (`.*`) and synthetic (`__*`, `node_modules`, etc.) names
 * — those are almost never project roots and would push real options off
 * Telegram's inline-keyboard limit.
 *
 * Filters out names whose `bind_<name>` `callback_data` would exceed Telegram's
 * 64-byte UTF-8 hard limit (Cyrillic / CJK / emoji names trip this fast at
 * 2-4 bytes per char). Those folders are still bindable via the `/bind <name>`
 * slash command — only the inline-button shortcut is hidden.
 *
 * `fs.readdirSync` is intentional: this is a low-cadence path (per /bind, per
 * topic_created event), and the synchronous block is dwarfed by the Telegram
 * round-trip that follows it.
 */
/**
 * Audit S13 / #28: `fs.readdirSync` on every no-binding text reply / every
 * `/bind` keyboard rebuild is a synchronous blocker on the event loop for
 * any WORK_ROOT with thousands of entries. Cache the result for 30 s —
 * the only realistic way the list changes is the operator creating a
 * folder, which `/bind` after that interval picks up naturally.
 */
const SUBDIR_CACHE_TTL_MS = 30_000;
const subdirCache = new Map<string, { value: string[]; ts: number }>();

function listAvailableSubdirs(workRoot: string, limit = 200): string[] {
  const cacheKey = `${workRoot}|${limit}`;
  const cached = subdirCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SUBDIR_CACHE_TTL_MS) {
    return cached.value;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    subdirCache.set(cacheKey, { value: [], ts: Date.now() });
    return [];
  }
  const skip = new Set(['node_modules', '.git', '.cache', '.idea', '.vscode']);
  const callbackPrefix = 'bind_';
  const result = entries
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('__') && !skip.has(e.name))
    .map(e => e.name)
    .filter(name => Buffer.byteLength(callbackPrefix + name, 'utf8') <= 64)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, limit);
  subdirCache.set(cacheKey, { value: result, ts: Date.now() });
  return result;
}

/**
 * @description Bot-level wrapper around the pure sweep helper in
 * `createAdapter.ts`. Binds the production adapter resolver so callers
 * don't have to thread it through; tests in `stopAllAdapters.test.ts`
 * cover the sweep logic directly with fakes.
 */
function stopAllAdaptersFor(key: SessionKey, adapterNames?: string[]) {
  return sweepAdapters(key, (name) => getAdapter(name, key), adapterNames);
}

/** {@link stopAllAdaptersFor} that resolves once every process it stopped is gone (`stopSessionAndWait` where the adapter has it). */
function stopAndWaitAllAdaptersFor(key: SessionKey, adapterNames?: string[]) {
  return sweepAdaptersAndWait(key, (name) => getAdapter(name, key), adapterNames);
}

/**
 * @description Explicit-stop teardown used by `/new`:
 * sweep every adapter active for the thread, then RELEASE the persisted session
 * ids (even when nothing was running) so a later bot restart won't auto-reattach
 * and any half-dead state from a crash/SSE-giveup is cleared. The session stays
 * on disk → still reachable via `/sessions`. Returns the sweep result so callers
 * can decide what to reply.
 */
async function releaseThreadSession(key: SessionKey): Promise<ReturnType<typeof stopAllAdaptersFor>> {
  // User took over (/new) → cancel any pending API-error retry silently
  // before the session is released, so the kick never lands in a torn-down
  // session.
  cancelApiRetry(key);
  cancelClaudeAuthLogin(key); // session released → kill any in-flight /login pty
  cancelOpenCodeOAuthLogin(key); // session released → kill any in-flight /connect oauth pty
  clearAuthNotice(key); // session released → retire any pinned logged-out notice
  // Session is going away → no output is coming, so stop the "working" loader
  // (covers the release half of /new before its fresh start re-arms it).
  getOutboundFor(key).setActivity(key, 'idle');
  // Close any still-pending OpenCode question on the server BEFORE stopping the
  // session — a stopped session can't accept the reject, and an unrejected
  // question re-surfaces on the next reattach (`restoreOpenQuestion`). No-op for
  // Claude / no pending question.
  getThreadAdapter(key).rejectQuestion?.(key);
  const result = stopAllAdaptersFor(key);
  await releaseConversationIds(key);
  return result;
}

/**
 * @description Release a conversation for good: its saved session ids go, so nothing resumes it, and the question the idle
 * compaction re-asked for it is closed (its message stays, without its buttons). A conversation that is asleep has no process
 * whose stop would say so, so the release itself has to — every release of a conversation that may be asleep goes through here.
 */
async function releaseConversationIds(key: SessionKey): Promise<void> {
  await pendingOpenCodeMoves.drop(key);
  await state.clearAgentSessionIds(key);
  clearThreadCompaction(key);
  closeSetAsideQuestionsInBackground(key);
}

/**
 * @description The conversation ended or was replaced (released for good, another conversation or backend picked): every question
 * the bot had set aside for it ends as «not answered», its pin released — its buttons would send an answer into a conversation that
 * is not the one that asked. NOT the idle stop, the sleep or a crash: the conversation is still there, and a late answer wakes it.
 * Not awaited (the edits go through the send pacer); a failure is logged.
 */
function closeSetAsideQuestionsInBackground(key: SessionKey): void {
  closeSetAsideQuestions(key).catch((e) => console.error('[questionSetAside] closing the set-aside questions failed:', e));
}

/**
 * @description Switch a thread's adapter and clear the previous adapter's
 * persisted session id, so a later restart can't re-attach to the wrong
 * one. Audit S12 / #21: `setAgent({ name })` patched `agents[key].name`
 * but left `claudeSessionId` / `opencodeSessionId` behind. After a
 * restart the reattach loop saw both fields, treated the binding as a
 * claude session (because `claudeSessionId` was non-null), and re-spawned
 * a tmux pane while the UI insisted the thread used OpenCode.
 *
 * Also stops any live session belonging to the *previous* adapter so two
 * adapters can't end up polling/streaming the same thread at once — that
 * desync caused mixed output, silent `/stop`, and the "I keep getting
 * 'Login successful' on every message" bug reported 2026-05-15.
 *
 * Resolves the work the stop cut off that the agent's next prompt is told about (`null`: none), so a caller's line to
 * the operator is derived from the very record the note lists.
 *
 * Onto another agent or a shell it closes the conversation's requests (`cancelEndingConversationRequests`), telling a person whose words
 * the agent never took in; `options.promptsReachedOrHeld` is a reading of «taken in» a bridged move took ahead of its bridge (absent: read
 * here, before the old process is stopped). `options.isConversationKept` keeps the set-aside questions (an automatic move).
 * `options.openCodeAccount` names the OpenCode login the topic moves onto (`null`: the provider's own store login); absent, a topic that stays
 * on OpenCode keeps its login and one that comes back to a parked OpenCode session gets that session's login (`getAdapterSwitchSessionIds`).
 */
async function switchThreadAdapter(key: SessionKey, newName: string, options: { isConversationKept?: boolean; promptsReachedOrHeld?: ReadonlySet<string>; openCodeAccount?: string | null } = {}): Promise<LostWork | null> {
  const prevName = getThreadAdapterNameRaw(key);
  // Another agent or a shell takes the topic over: the open request belonged to
  // the old conversation, so it closes instead of a later wake-up reminding (or,
  // in a terminal, TYPING into) a session that never saw it — and a person whose
  // words the agent never read is told (review 25 #3).
  if (prevName && !checkIsSameConversationSwitch(prevName, newName)) {
    // A bridged move hands in what it read ahead of its bridge, so the reading and the bridge describe the same moment (review 27 nit 5).
    cancelEndingConversationRequests(key, options.promptsReachedOrHeld);
    // Nor does the conversation left behind get its re-asked question answered: its buttons would send the label into the new one.
    closeReAskedQuestion(key);
    // The same for the questions it had set aside — unless the bot moved the conversation itself (an automatic usage-limit
    // fallback): it parks the conversation and bridges its context, so a late answer goes to the one now running.
    if (options.isConversationKept !== true) closeSetAsideQuestionsInBackground(key);
  }
  let switchCutOffWork: LostWork | null = null;
  if (prevName && prevName !== newName) {
    try {
      // With the topic: a named OpenCode login has an adapter of its own (the record still names it here).
      const prev = getAdapter(prevName, key);
      // What dies with the stopped process: its own background work and the turn it was in (an explicit stop records nothing).
      if (prev.checkIsActive(key)) switchCutOffWork = prev.getPendingWork?.(key) ?? null;
      if (prev.checkIsActive(key)) {
        // `stopSession` is `void` in the AgentAdapter contract — OpenCode
        // queues teardown behind its lifecycle lock and returns
        // immediately. A handful of stragger `output`/`status` events
        // can still fire between this call and the actual teardown.
        // They route through the *new* adapter's `outputsDeltas` after
        // the map switch below, which is bounded and never lands them
        // in the wrong topic. A fully-awaited stop would need an async
        // hook on the adapter interface — follow-up if anyone hits a
        // real artefact from this window.
        prev.stopSession(key);
      }
    } catch (e) {
      // Unknown previous adapter (renamed/removed): nothing to stop.
      console.warn(`[switchThreadAdapter] could not stop previous adapter ${prevName}:`, e instanceof Error ? e.message : e);
    }
  }
  setThreadAdapter(key, newName);
  const agent = state.getAgent(key);
  // The named OpenCode login the topic moves onto goes into the same record write, so no start in between lands on the store login.
  const namedOpenCodeAccount = newName === openCodeAdapterName ? options.openCodeAccount : undefined;
  if (!agent) {
    if (typeof namedOpenCodeAccount === 'string') await state.setAgent(key, { name: newName, openCodeProfileId: namedOpenCodeAccount });
    return null;
  }
  // Wipe ids that don't belong to the new adapter. We persist via
  // setAgent (which merges), so build a fresh record with only the
  // surviving fields.
  const next: { name: string; model?: string; claudeSessionId?: string; opencodeSessionId?: string; startedAt?: string; seenWatermark?: SeenWatermark; openCodeProfileId?: string } = { name: newName };
  if (agent.model !== undefined) next.model = agent.model;
  // Preserve the session-start time across a same-conversation backend switch
  // (`/claude_mode` tmux↔json-stream). A truly fresh start (the
  // `ensureAgentSession` → switch → `startAgentSession` path) overwrites it
  // with "now" afterwards, so carrying it here can't wrongly age a new session.
  if (agent.startedAt !== undefined) next.startedAt = agent.startedAt;
  // The ids the new family keeps, and the parked slot: the family the thread LEAVES is parked and the parked id of the
  // family it RETURNS to is restored, in the same step (`utils/adapterSwitchSessionIds.ts`) — a cross-backend
  // fallback switch or a plain /claude ↔ /opencode comes back to the conversation it left
  // (L-D4: a sleeping conversation is woken, `/new` is the fresh start). The reattach loop never reads the parked
  // slot, so the audit S12 bug (both ids on the live row) stays fixed.
  const parkedBefore = state.getParkedSession(key);
  const switched = getAdapterSwitchSessionIds({ previousName: prevName, nextName: newName, agent, parked: parkedBefore, parkedAt: new Date().toISOString() });
  if (switched.ids.claudeSessionId) next.claudeSessionId = switched.ids.claudeSessionId;
  if (switched.ids.opencodeSessionId) next.opencodeSessionId = switched.ids.opencodeSessionId;
  // The login: the caller's target when it names one (`null` = the store login), else the one the topic keeps or gets back.
  const openCodeAccount = namedOpenCodeAccount === undefined ? switched.ids.openCodeProfileId : namedOpenCodeAccount ?? undefined;
  // A login removed since (its folder gone) is no login: the topic runs on the store login, and its record says so (final review 2 W2).
  if (newName === openCodeAdapterName && openCodeAccount !== undefined && getOpenCodeProfile(resolveDataDir(), openCodeAccount) !== undefined) {
    next.openCodeProfileId = openCodeAccount;
  }
  // Work the switch cut off is told twice, once to each agent: the next prompt (the hand-over bridge, the next message)
  // tells the agent the topic moves to, and the parked conversation keeps it for its own agent's first prompt back.
  const cutOffRecord: LostWorkRecord | null = switchCutOffWork ? { ...switchCutOffWork, reason: 'switched', lostAt: Date.now() } : null;
  // The parked copy knows the agent the topic moves to hears it first (it may restart some of the work itself).
  const parkedLoss: LostWorkRecord | null = switchCutOffWork && cutOffRecord ? { ...cutOffRecord, otherAgentTold: switchCutOffWork } : null;
  if (switched.parked !== undefined) await state.setParkedSession(key, switched.parked && parkedLoss ? { ...switched.parked, lostWork: parkedLoss } : switched.parked);
  // Back to a parked conversation (the side being left may be parked in the same step): what its agent was never told
  // rides its first prompt.
  if (switched.isRestored && parkedBefore?.lostWork) await foldLostWorkIntoNextPrompt(key, parkedBefore.lostWork);
  if (cutOffRecord) await foldLostWorkIntoNextPrompt(key, cutOffRecord);
  // The watermark is scoped to its session: it rides along while that session is kept. Every wake of a sleeping
  // conversation passes through here, and the wake reads it as the proof the conversation took a turn.
  if (agent.seenWatermark && [next.claudeSessionId, next.opencodeSessionId].includes(agent.seenWatermark.sessionId)) {
    next.seenWatermark = agent.seenWatermark;
  }
  // Overwrite by removing the row first; setAgent then writes only the
  // fields we kept.
  await state.removeAgent(key);
  await state.setAgent(key, next);
  return switchCutOffWork;
}

/**
 * @description The post-start "ready" notice for an agent that just came up — or
 * the empty string when none should be posted. Pure decision extracted from
 * {@link startAgentSession} so the capability gate is unit-testable without the
 * whole start machinery (tmux/HTTP/state):
 *  - a self-greeting agent (Claude — `selfGreetsOnStart`) returns `''`: it prints
 *    its OWN banner to the topic, so the bot's notice would be a redundant,
 *    slightly-early "ready" line above it (the typing loader covers the gap);
 *  - terminal returns the shell-specific `terminal.ready` copy (a shell isn't an
 *    agent that takes a prompt);
 *  - any other backend (OpenCode) returns the generic `agent.ready` notice —
 *    without it the user would have no cue the session is up, since nothing greets.
 *
 * The `agent.ready` notice also names WHAT the session will run with — the model
 * and the reasoning effort — plus the `/effort` pointer, because "ready" alone
 * told the user nothing about the two settings that decide cost and quality. The
 * `{infoBlock}` those lines fill sits directly above the closing "Send a message:"
 * line in every locale; with both values absent it collapses to the empty string,
 * so the notice renders exactly as it did before. `terminal.ready` is NOT given
 * the block: a shell has neither a model nor an effort level.
 *
 * Both values arrive ALREADY RESOLVED so this stays pure (no adapter/state reads
 * here — see the caller in {@link startAgentSession}).
 *
 * @param model Resolved model label, or `null` when no source knows one — then
 * the row still renders, carrying the `model.current_default` text that `/status`
 * and `/model` already use for "whatever the backend defaults to".
 * @param effort Effort level in force, or `null` for a backend with no effort
 * concept — then no effort line (and no `/effort` pointer) is rendered.
 */
function getStartReadyInfoBlock(model: string | null, effort: string | null): string {
  // Nothing known about either setting — collapse to empty so the notice reads
  // exactly as it did before the block existed (no stray blank line).
  if (model === null && effort === null) return '';
  // Once anything is known the model row always renders: showing a bare effort
  // level without saying which model runs it would be more confusing than the
  // honest "default" marker `/status` and `/model` already use.
  const lines = [t('agent.ready_model', { model: model ?? t('model.current_default') })];
  if (effort !== null) lines.push(t('effort.current_hint', { effort }));
  // Trailing newline keeps the template's closing "Send a message:" on its own line.
  return `${lines.join('\n')}\n`;
}

export function getStartReadyMessage(
  adapter: AgentAdapter,
  subdir: string,
  args: string | undefined,
  model: string | null,
  effort: string | null,
): string {
  if (adapter.selfGreetsOnStart) return '';
  const isTerminal = adapter.name === 'terminal';
  const vars: Record<string, string> = {
    label: adapter.label,
    subdir,
    argsSuffix: args ? ` (${args})` : '',
  };
  if (isTerminal) return t('terminal.ready', vars);
  return t('agent.ready', { ...vars, infoBlock: getStartReadyInfoBlock(model, effort) });
}

/**
 * The bot-MCP tool digest of a conversation (its platform's tools, its «Bot skills» instructions), from the scheduler handle
 * once it is wired at boot; `null` before that (no digest is persisted, which reads as stale).
 */
let botMcpToolDigestReader: ((key: SessionKey) => string) | null = null;

/**
 * @description The conversation's last known Claude Code version (L-D10): the one
 * its live json-stream process reported, else the one persisted with its tail
 * record by an earlier process; `null` when none ever reported one.
 */
function getLastKnownClaudeCodeVersion(key: SessionKey): string | null {
  for (const name of [claudeJsonStreamAdapterName, claudePerTurnAdapterName]) {
    const adapter = getAdapter(name);
    if (adapter instanceof ClaudeJsonStreamAdapter && adapter.checkIsActive(key)) {
      const liveVersion = adapter.getClaudeCodeVersion(key);
      if (liveVersion !== null) return liveVersion;
    }
  }
  return state.getAgent(key)?.jsonStreamTail?.claudeCodeVersion ?? null;
}

/**
 * @description The per-turn lifecycle refused for this conversation (L-D10,
 * narrowed): its last known Claude Code version is below the gate. `null` when
 * the switch is allowed — unknown version included. One log line per refusal.
 */
function getPerTurnRefusal(key: SessionKey): { version: string } | null {
  const version = getPerTurnRefusedVersion(getLastKnownClaudeCodeVersion(key));
  if (version === null) return null;
  console.log(`[lifecycle] ${keyToString(key)}: per-turn refused — Claude Code ${version} is below ${minAutoStopClaudeCodeVersion}`);
  return { version };
}

/**
 * @description Persist what a (re)started session needs for the next boot: the
 * backend session id and adapter name, and — for a json-stream process, which
 * is adopted across restarts with the tool list it got at THIS start — the
 * digest of the bot-MCP tools it connected to (lifecycle plan L4).
 */
async function persistSessionStart(key: SessionKey, adapter: AgentAdapter): Promise<void> {
  await persistAdapterSessionIds(key, adapter, state);
  // The session id is new or changed: the hook's and the plugin's flags for it (`/compact_self_review`) are due.
  syncThreadCompactSelfReviewFlags(key);
  if (checkIsJsonStreamBackend(adapter.name) && botMcpToolDigestReader) {
    await state.setAgentMcpToolDigest(key, botMcpToolDigestReader(key));
  }
}

/**
 * @description A per-turn json-stream process that outlived the bot (L5) is stopped as soon as it is idle — its turn
 * (if any) ended and none of its own work is pending — the per-turn backend's after-turn stop, which the downtime
 * swallowed. Polled, since the turn may have ended before the adopt. The first look waits for the adopt's replay:
 * until the tail has consumed what stdout held at the adopt, the live state is the persisted one plus nothing, and a
 * turn that ended or began during the downtime would be misread. The idle-lifecycle backend has no such stop: its
 * adopted process, stale tool list or not, is stopped by the idle fire after the compaction.
 */
function stopAdoptedPerTurnSessionWhenIdle(key: SessionKey, adapter: ClaudeJsonStreamAdapter): void {
  const kStr = keyToString(key);
  const tick = (): void => {
    if (!adapter.checkIsActive(key)) return; // gone meanwhile (a stop, a crash): nothing left to stop
    if (adapter.checkIsWorking?.(key)) {
      const timer = setTimeout(tick, adoptedPerTurnStopPollMs);
      timer.unref?.();
      return;
    }
    // L-D10: a record written before the version was persisted (or an old CLI) cannot be auto-stopped —
    // the suspend would decline on every poll. Stop looking: a later turn's `init` reports the version,
    // and the lifecycle's own stop (the idle timer, the per-turn `turnEnded`) takes over from there.
    if (!adapter.checkIsAutoStopSupported(key)) {
      console.log(`[reattach] ${kStr}: the adopted process is kept (the per-turn lifecycle): its Claude Code version is unknown or too old for the auto-stop; its own lifecycle stop takes over once a turn reports it`);
      return;
    }
    console.log(`[reattach] ${kStr}: stopping the adopted process (the per-turn lifecycle); the next trigger resumes it`);
    void suspendThreadSession(key)
      .then(() => {
        // The suspend declines when a turn began between the look and the transition: look again.
        if (adapter.checkIsActive(key)) setTimeout(tick, adoptedPerTurnStopPollMs).unref?.();
      })
      .catch((e) => console.warn(`[reattach] ${kStr}: the per-turn stop of the adopted process failed:`, e instanceof Error ? e.message : e));
  };
  void adapter.whenAdoptReplayed(key).then(tick);
}

/** How often an adopted per-turn process that is still working is re-checked for idleness (L5). */
const adoptedPerTurnStopPollMs = 5000;

async function startAgentSession(key: SessionKey, args?: string): Promise<string> {
  const kStr = keyToString(key);
  // The bound folder IS the agent's cwd — refuse to start without one. The
  // command callers gate on the binding too, but a binding
  // can vanish (/unbind) between their check and here, so re-check before any
  // side effect (startup window / markers) opens.
  const workDirDecision = getWorkDirStartDecision(key);
  if (!workDirDecision.ok) {
    // A failed resume's window this start was to take over has nowhere to go either (a start with no window discards nothing).
    startupPromptBuffer.discardPrompts(kStr);
    return workDirDecision.message;
  }
  const workDir = workDirDecision.workDir;
  // Open the startup window synchronously (before the first await) so text
  // typed right after `/claude` / `/opencode` is buffered, not dropped. A failed resume's window may be open already: this start takes
  // it over, and its replay writes what the resume held.
  startupPromptBuffer.markStarting(kStr);
  markNeedsNewMessage(key);
  // Fresh session — the agent's context is empty, so the next prompt must
  // re-carry the thread-context preamble. Forget the last-injected marker.
  clearThreadContextMarker(key);
  // Here, at the start (C6): a request whose ensure finds this start under way builds its prompt against an
  // empty sent-set, so it carries the whole issue even though its own ensure did not start anything.
  noteConversationContextReset(key, 'fresh session');
  const adapter = getThreadAdapter(key);

  // Boot loader. A self-greeting agent (Claude) prints its banner shortly — keep
  // the SUSTAINED loader up from now until that first output covers the gap. A
  // non-self-greeting agent (OpenCode/terminal) emits nothing until the user
  // prompts, so a one-shot typing ping is enough — its `ready` notice (below)
  // tells the user the session is up; a sustained loader would dangle forever.
  // A surface with no such cue (a tracker issue, R6) ignores `starting`.
  getOutboundFor(key).setActivity(key, adapter.selfGreetsOnStart ? 'working' : 'starting');

  try {
    await adapter.startSession(key, workDir, args);

    // Persist backend session ids so a bot restart can re-attach without
    // losing the live conversation (Claude tmux UUID; OpenCode server UUID).
    await persistSessionStart(key, adapter);
    // Stamp the session-start time (surfaced by /status). A fresh start is
    // "now"; the agent row already exists (just persisted above), so this
    // merge-only write lands. `/new` cleared the old value via
    // releaseThreadSession first, so this correctly resets it.
    await state.setAgentStartedAt(key, formatIsoLocalOffset(Date.now()));

    // Session is active now — replay anything the user typed while it booted,
    // in arrival order, through the normal forward path. Fire-and-forget so the
    // `ready` message isn't delayed; `replayPrompts` closes the window synchronously
    // (before the first await inside) so it is already closed by the time we
    // return — no message can slip into a second buffer.
    void replayBufferedPrompts(key);

    const subdir = state.getBinding(key)?.subdir ?? path.basename(ENV.workRoot);
    // Resolve what the fresh session will actually run with, for the ready
    // notice. Effort follows the `/status` rule: a backend without `getEffort`
    // has no effort concept (null → no effort line), otherwise an unset pref
    // means the default the agent really applies. The model resolution
    // DELIBERATELY skips the runtime self-report `/status` consults — that is an
    // async transcript/HTTP read and must not be added to the start path. The
    // agent row was just written by `persistAdapterSessionIds`, so the persisted
    // fallback is populated by now.
    const effort = getThreadEffortView(adapter, key)?.level ?? null;
    const model = getThreadStatusModel({
      adapterModel: adapter.getCurrentModel?.(key) ?? null,
      runtimeModel: null,
      persistedModel: state.getAgent(key)?.model ?? null,
    });
    return getStartReadyMessage(adapter, subdir, args, model, effort);
  } catch (e) {
    // Start failed — the buffered prompts have nowhere to go, so drop them
    // rather than replaying into a dead session. Stop the boot loader too: a
    // self-greeting start armed the sustained loader, and no output is coming.
    startupPromptBuffer.discardPrompts(kStr);
    getOutboundFor(key).setActivity(key, 'idle');
    return getAgentStartFailureText(adapter.label, e, (error) => t('agent.start_failed', { label: adapter.label, error }));
  }
}

/**
 * @description The topic's text for a session start or resume that threw: a backend whose server could not be
 * brought up gets one localized line (its cause is already in the log, and means nothing to the reader); any other
 * failure keeps its own text, rendered by `formatError`.
 */
function getAgentStartFailureText(adapterLabel: string, error: unknown, formatError: (errorText: string) => string): string {
  if (error instanceof AgentBackendUnavailableError) return t('agent.serverUnavailableNotice', { label: adapterLabel });
  return formatError(error instanceof Error ? error.message : String(error));
}

/**
 * @name EnsureAgentSessionResult
 * @description Outcome of {@link ensureAgentSession}. `ok` means a session is
 * ready to receive prompts NOW — either it was already active, it is in its
 * async startup window (prompts get buffered + replayed on ready), or it was
 * just started. `message` is the localized text the caller MAY surface (the
 * `agent.ready` notice on a fresh start, empty when nothing user-facing
 * happened). On failure, `reason` distinguishes a missing binding (`unbound`),
 * a bound topic that has never picked an agent and none was supplied
 * (`no-adapter` — refuse rather than silently launch a default), and a start
 * that threw (`start-failed` — also a resume whose backend server could not be
 * brought up); `message` carries the matching localized text.
 */
export type EnsureAgentSessionResult =
  | { ok: true; message: string; isFresh: boolean }
  | { ok: false; reason: EnsureAgentSessionFailureReason; message: string };

/**
 * `unbound` / `no-adapter` / `start-failed` as before; `nothing-to-resume` and
 * `resume-failed` only for a resume-only caller (no fresh start allowed).
 */
export type EnsureAgentSessionFailureReason = 'unbound' | 'no-adapter' | 'start-failed' | 'nothing-to-resume' | 'resume-failed';

/**
 * @name EnsureAgentSessionOptions
 * @description Tuning for {@link ensureAgentSession}.
 *  - `fallbackAdapterName` — the LAST resort when nothing else resolves (the
 *    scheduler passes a job's `lastAdapterName` snapshot for a start after a
 *    rebind, where the thread has no live or persisted adapter). When it too is
 *    absent and nothing resolved, `ensureAgentSession` fails with `no-adapter`
 *    rather than silently launching a default backend.
 *  - `args` — forwarded to `startAgentSession` (e.g. the text typed after
 *    `/claude`; the command picks its adapter with `switchThreadAdapter` first).
 */
export interface EnsureAgentSessionOptions {
  fallbackAdapterName?: string;
  args?: string;
  /**
   * Resume a sleeping session but never start a fresh one — a wake-up reminder or
   * a topic's retry has nothing to say to a session that does not know the work.
   */
  isResumeOnly?: boolean;
}

/**
 * @description Ensure the thread `key` has an agent session ready to take a
 * prompt, starting one if needed — the single choke point shared by the
 * `/schedule` command (S7), the voice and text prompt routes, and the scheduler
 * delivery (S4). It does NOT itself send any user-facing reply: it returns the
 * outcome (and the message to show) so each caller decides its own messaging
 * (e.g. the scheduler annotates the run ledger instead of replying).
 *
 * Cases:
 *  - already active                → `{ ok: true }` (no message; nothing started).
 *  - mid-startup (window open)     → `{ ok: true }` (prompts will buffer + replay).
 *  - no session, no binding        → `{ ok: false, reason: 'unbound' }`.
 *  - no session, has binding, but no adapter resolves (no explicit pick, no
 *    in-memory/persisted choice, no `fallbackAdapterName`) →
 *    `{ ok: false, reason: 'no-adapter' }` — refuse rather than silently launch
 *    a default backend (an interactive start picks its adapter first, so this
 *    only bites a `/schedule`/scheduler fire on a never-started topic).
 *  - no session, has binding       → resolve the adapter name (in-memory
 *    thread pick → persisted `agents[key].name` → `fallbackAdapterName`), `switchThreadAdapter`
 *    + `startAgentSession`, then report `ok` from whether the session came up.
 */
async function ensureAgentSession(
  key: SessionKey,
  options: EnsureAgentSessionOptions = {},
): Promise<EnsureAgentSessionResult> {
  // One transition per key: a second trigger waits for the first and finds the session live; a trigger
  // during the idle stop waits for it, then resumes (L2 review, L3).
  return sessionTransitions.run(keyToString(key), () => ensureAgentSessionNow(key, options));
}

/**
 * Starts, resumes and idle stops of one conversation run one after another — see
 * {@link ensureAgentSession} and {@link suspendThreadSession}.
 */
const sessionTransitions = new KeyedTransitionQueue();

/**
 * @description Run a start or resume a COMMAND makes — `/new`, a first `/claude` / `/opencode`, `/claude_mode`'s switch, `/resume`'s
 * pick, the wedge recovery's restart or fork — as the conversation's one transition, like an ensure or an idle stop. No two of them
 * overlap, so no startup window is opened by one and ended by another, and an ensure that comes meanwhile waits for it instead of
 * starting or resuming a second session beside it (review 20 nit 3). Never call it from inside a transition: the queue would wait for
 * itself.
 */
function runCommandSessionTransition<TResult>(key: SessionKey, transition: () => Promise<TResult>): Promise<TResult> {
  return sessionTransitions.run(keyToString(key), async () => {
    await waitForPendingRespawn(key);
    return transition();
  });
}

/**
 * Conversations a command is about to END or REPLACE — `/new`, a `/resume` pick, `/quit`, leaving the folder, `/quitall`, a move across
 * backends, a start onto another agent or a shell —, each held from the moment the bot knows the command ends it (ahead of the toast of
 * its tap, a paced send, a move's bridge: review 24 #1) until its OWN transition begins (`utils/conversationEnding.ts`): a transition
 * queued ahead of it — a stop's resume for the prompts it held, a start's or a resume's replay of its window — drops those prompts instead
 * of writing them into the conversation the command ends, where they would start a turn the command then kills, unread and untold; a
 * person is told, and nothing is resumed or started for them (review 21 nit 4, review 22 nit 3, review 23 #1). Not `/claude_mode`: it
 * keeps the conversation, and a prompt written to the old backend's process is posted again by the turn's wake (R21).
 */
const conversationEndings = new ConversationEndings<SessionKey>({ toConversationKey: keyToString, runTransition: runCommandSessionTransition });

/**
 * @description A json-stream re-spawn (a model, effort or account change, a deferred one at a turn's end) replaces the process inside the
 * adapter, outside this queue, with the process down for seconds: an ensure or a command transition waits for it first, and then reads the
 * re-spawned process live instead of starting or resuming a second one beside it (review 21 nit 6).
 */
async function waitForPendingRespawn(key: SessionKey): Promise<void> {
  await getThreadAdapter(key).waitForRespawn?.(key);
}

async function ensureAgentSessionNow(
  key: SessionKey,
  options: EnsureAgentSessionOptions,
): Promise<EnsureAgentSessionResult> {
  await waitForPendingRespawn(key);
  // Resolve which adapter to run. `getThreadAdapterNameRaw` returns the
  // in-memory pick WITHOUT any default fallback, so "no pick yet" stays
  // distinguishable and the chain never silently defaults to a backend. When
  // nothing resolves (bound topic that never picked an agent, no caller
  // fallback) we REFUSE — the user must start/pick an agent first.
  const adapterName =
    getThreadAdapterNameRaw(key) ??
    state.getAgent(key)?.name ??
    options.fallbackAdapterName ??
    null;
  // L-D10: a session start or resume on the per-turn pick for a conversation whose last known CLI is below
  // the gate keeps the PICK (a Jira `jira.json` pick included) and runs this one session without the per-turn
  // stop — the stop gate refuses every auto-stop of an old process, which is the idle lifecycle on that CLI.
  // After a CLI upgrade the next process reports a newer version and the per-turn stops return by themselves.
  if (adapterName === claudePerTurnAdapterName && getPerTurnRefusal(key) !== null) {
    console.log(`[lifecycle] ${keyToString(key)}: the per-turn pick is kept; this session runs without the per-turn stop`);
  }
  const plan = getEnsureSessionPlan({
    // Whether the process takes input, as a prompt reads it: a process the adapter is stopping by itself (a torn stdin frame's suspend,
    // outside this queue) is resumed — the resume joins that stop — instead of read `ready` while the prompt meets a dying process (review
    // 25 nit 4). Every other stop runs in this queue and is over before the plan reads.
    isActive: checkIsAcceptingInput(key),
    isStarting: startupPromptBuffer.checkIsStarting(keyToString(key)),
    hasBinding: state.getBinding(key) !== undefined,
    adapterName,
    isClaudeBackend: adapterName !== null && checkIsClaudeBackend(adapterName),
    persistedIds: state.getAgent(key) ?? null,
    isResumeOnly: options.isResumeOnly === true,
  });
  switch (plan.kind) {
    case 'ready':
      return { ok: true, message: '', isFresh: false };
    case 'unbound':
      return { ok: false, reason: 'unbound', message: t('thread.bind_required') };
    case 'noAdapter':
      return { ok: false, reason: 'no-adapter', message: t('agent.no_session') };
    case 'nothingToResume':
      return { ok: false, reason: 'nothing-to-resume', message: t('agent.no_session') };
    case 'resume': {
      await switchThreadAdapter(key, plan.adapterName);
      const resumeFailure = await resumeSleepingSession(key, plan.sessionId);
      if (resumeFailure === null) return { ok: true, message: '', isFresh: false };
      const failureAction = getResumeFailureAction(resumeFailure, options.isResumeOnly === true);
      // The failed resume's window is still open with what it holds (`resumeSleepingSession`): a way that starts nothing ends it here,
      // its prompts dropped; a fresh start takes it over and its replay writes them into the fresh session.
      if (failureAction === 'reportUnavailable') {
        startupPromptBuffer.discardPrompts(keyToString(key));
        return { ok: false, reason: 'start-failed', message: t('agent.serverUnavailableNotice', { label: getThreadAdapter(key).label }) };
      }
      if (failureAction === 'fail') {
        startupPromptBuffer.discardPrompts(keyToString(key));
        return { ok: false, reason: 'resume-failed', message: t('agent.resume_failed_fresh') };
      }
      // The previous conversation is lost to this topic: say so in one line, then start fresh. A fresh start that
      // fails too says only why: "a fresh session was started" would be false. The fresh start writes the people's prompts the resume
      // held; what the bot made for the lost conversation is dropped, for its caller to post again its own way.
      startupPromptBuffer.discardBotPrompts(keyToString(key));
      const startMessage = await startAgentSession(key, options.args);
      if (!getThreadAdapter(key).checkIsActive(key)) return { ok: false, reason: 'start-failed', message: startMessage };
      const message = [t('agent.resume_failed_fresh'), startMessage].filter(Boolean).join('\n');
      return { ok: true, message, isFresh: true };
    }
    case 'start': {
      await switchThreadAdapter(key, plan.adapterName);
      const message = await startAgentSession(key, options.args);
      return getThreadAdapter(key).checkIsActive(key)
        ? { ok: true, message, isFresh: true }
        : { ok: false, reason: 'start-failed', message };
    }
  }
}

/**
 * @description The sleeping session's id a conversation would resume, or `null`
 * when it has none for its adapter (never started, released by `/quit` / `/new`,
 * or an id of another backend family). The "is there something to wake" probe
 * behind the prompt handlers and the commands that need a live agent.
 */
function getResumableSessionId(key: SessionKey): string | null {
  const adapterName = getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name;
  if (!adapterName) return null;
  return getPersistedSessionIdForAdapter(state.getAgent(key) ?? null, adapterName, checkIsClaudeBackend(adapterName));
}

/**
 * @description Resume a sleeping conversation SILENTLY (L-D4): no "started" notice,
 * no recap — the next prompt simply continues it. Opens the startup window first so
 * a message typed meanwhile is buffered and replayed, like a fresh start. The
 * conversation keeps its compaction bookkeeping, its thread-context marker and its
 * start time: nothing about it changed, only the process is back. Resolves
 * `null` once resumed, else how it failed — the backend refused the id or the
 * process did not come up, or the backend's server could not be brought up; the
 * caller decides what follows ({@link getResumeFailureAction}).
 *
 * A failed resume leaves its window OPEN, with every prompt it holds: the caller ends it — a fresh start that follows takes it over
 * (its replay writes them into the fresh session), and a way that starts nothing discards them. Settled `dropped` here, they were lost
 * although a fresh session came up a moment later (review 19 #1).
 */
async function resumeSleepingSession(
  key: SessionKey,
  sessionId: string,
  resumeOptions: Partial<Pick<ResumeSessionOptions, 'isWithRecentContext'>> = {},
): Promise<ResumeFailureKind | null> {
  const kStr = keyToString(key);
  const workDirDecision = getWorkDirStartDecision(key);
  if (!workDirDecision.ok) return 'refused';
  const adapter = getThreadAdapter(key);
  startupPromptBuffer.markStarting(kStr);
  markNeedsNewMessage(key);
  try {
    // A conversation the bot saw take a turn whose transcript is now missing is lost, not new: the resume fails.
    const isConversationRecorded = checkIsConversationRecorded(state.getAgent(key)?.seenWatermark, sessionId);
    await adapter.resumeSession(key, workDirDecision.workDir, sessionId, { ...resumeOptions, isConversationRecorded });
    await persistSessionStart(key, adapter);
    // A resume that did not come up takes nothing: the window stays for the caller's fresh start, or its discard.
    if (!adapter.checkIsActive(key)) return 'refused';
    console.log(`[ensure] resumed the sleeping session of ${kStr}`);
    void replayBufferedPrompts(key);
    return null;
  } catch (e) {
    console.warn(`[ensure] could not resume the sleeping session of ${kStr}:`, e instanceof Error ? e.message : e);
    return e instanceof AgentBackendUnavailableError ? 'backendUnavailable' : 'refused';
  }
}

/**
 * @description A command that needs a live agent (`/compact`, `/model`, `/effort`)
 * on a topic whose session sleeps, or is being stopped: wake it first, through the
 * conversation's queue. Returns the notice to post (only when the resume failed and
 * a fresh session took its place), `''` when nothing was said (a live session too),
 * `null` when there is no conversation to wake.
 */
function wakeSleepingSession(key: SessionKey): Promise<string | null> {
  // Through the queue even when the process still looks live: a stop under way (the seconds after every per-turn answer) is waited for
  // and the conversation resumed after it, so the pick that follows applies to the resumed process; a live one is `ready` at once
  // (review 23 nit 3). Whether there is a conversation to wake is read INSIDE the queue: a release queued ahead (`/quitall` from General)
  // leaves none, and a fresh agent is not started for the pick; a move hands the topic over first, and the caller reads the adapter
  // after this (review 24 nit 2). A resume that fails still starts fresh, as any ensure's does.
  return sessionTransitions.run(keyToString(key), async () => {
    if (getResumableSessionId(key) === null) return null;
    return (await ensureAgentSessionNow(key, {})).message;
  });
}

/**
 * @description The idle stop (lifecycle plan L3): stop the topic's process, the
 * session kept resumable. Runs as the key's one transition, so no resume races it.
 * The startup window is held open while the process stops, so a prompt arriving
 * meanwhile is buffered instead of written to a dying process; once the process
 * is gone the window closes WITHOUT dropping those prompts, and if any wait the
 * session is resumed for them at once (its own window replays them) — also when
 * the stop threw, so a held prompt never waits in a closed buffer. A conversation
 * a command queued behind it ends or replaces (every release, `/new`, the `/resume` pick,
 * a move or a start onto another backend: held from the moment the bot knows the command
 * ends it until its own transition begins) starts nothing for them: they are dropped (a person is told). The
 * "working" check is repeated inside the transition: a turn may have started
 * while the fire waited its turn in the queue.
 */
async function suspendThreadSession(key: SessionKey, options: { isForced?: boolean } = {}): Promise<void> {
  const adapter = getThreadAdapter(key);
  const isForced = options.isForced === true;
  const stopProcess = getSuspendStop(adapter, isForced);
  if (stopProcess === null) return;
  const kStr = keyToString(key);
  const logTag = isForced ? '[sleep]' : '[compact-on-idle]';
  // L-D10: a CLI that does not report its background tasks is never auto-stopped — a stop could kill
  // work the bot cannot see. One line per session, not per fire. `/sleep` is the operator's own stop, whatever the work.
  if (!isForced && !(adapter.checkIsAutoStopSupported?.(key) ?? false)) {
    if (!autoStopUnsupportedLoggedKeys.has(kStr)) {
      autoStopUnsupportedLoggedKeys.add(kStr);
      console.log(`[lifecycle] ${kStr} is not auto-stopped: Claude Code ${minAutoStopClaudeCodeVersion} or newer is needed (the version is unknown until the process reports it)`);
    }
    return;
  }
  autoStopUnsupportedLoggedKeys.delete(kStr);
  try {
    await sessionTransitions.run(kStr, async () => {
      // A json-stream re-spawn under way or about to start (a model, effort or account change) is over first, as for every transition
      // in the queue: a stop beside it would terminate the process it replaces, and the prompts it held would be left in a closed
      // buffer (review 22 #1 b). The stop then reads the re-spawned process.
      await waitForPendingRespawn(key);
      // Decide on what the process wrote up to now, not on the last tail poll: a background task's turn may have just begun.
      adapter.refreshWorkingState?.(key);
      if (!adapter.checkIsActive(key) || (!isForced && adapter.checkIsWorking?.(key))) return;
      startupPromptBuffer.markStarting(kStr);
      console.log(`${logTag} ${kStr} stopping the ${isForced ? '' : 'idle '}process; a prompt that comes meanwhile is held`);
      try {
        await stopProcess(key);
        console.log(`${logTag} ${kStr} process stopped; the session sleeps and resumes on the next message`);
      } finally {
        startupPromptBuffer.closeWindow(kStr);
        // Still the stop's transition, also when the stop threw: a start or resume a command makes (`/new`, …) waits for it in the
        // queue, so the prompts the stop held go to the conversation they were written in (review 20 nit 3).
        await resumeForHeldPrompts(key);
      }
    });
  } finally {
    // A sleeping per-turn session with a compaction due gets its idle timer from the persisted stamps (L-D7).
    rearmThreadIdleTimer(key);
  }
}

/**
 * @description How a stop that keeps the conversation ends the process: the adapter's own suspend (json-stream, both lifecycles); for
 * `/sleep` (`isForced`) also an adapter's plain stop that keeps the persisted session id (OpenCode: the next message resumes the same
 * session). `null`: this adapter is never stopped that way.
 */
function getSuspendStop(adapter: AgentAdapter, isForced: boolean): ((key: SessionKey) => Promise<void>) | null {
  if (adapter.suspendSession) return adapter.suspendSession.bind(adapter);
  if (isForced && adapter.stopSessionAndWait) return adapter.stopSessionAndWait.bind(adapter);
  return null;
}

/**
 * @description After an idle stop, whatever its end, inside the stop's own transition: the prompts its window held go to the
 * conversation resumed for them (`ensureAgentSessionNow`: the queued ensure would wait for this very transition). A conversation a
 * command queued behind the stop ends or replaces — a release, `/new`, a `/resume` pick, a move or a start onto another backend:
 * {@link conversationEndings} — must not be resumed only to be killed by that command: they are dropped, a person told to send
 * theirs again, and nothing starts (review 23 #1). A conversation with no id left (its topic deleted) is the same drop, as a guard. A
 * conversation that is already live when the ensure returns (it found it `ready`) gets them replayed into it; one the ensure could not
 * bring up without discarding them has them dropped — no way out of a stop leaves them in a closed buffer.
 */
async function resumeForHeldPrompts(key: SessionKey): Promise<void> {
  const kStr = keyToString(key);
  if (!startupPromptBuffer.checkHasPrompts(kStr)) return;
  if (conversationEndings.checkIsEnding(kStr) || getResumableSessionId(key) === null) {
    console.log(`[compact-on-idle] ${kStr}: a command ends the conversation (or it has no id left); the prompts the stop held are dropped`);
    startupPromptBuffer.discardPrompts(kStr);
    return;
  }
  const ensured = await ensureAgentSessionNow(key, {});
  // A resume (or the fresh start after a failed one) took them over; nothing is left to do.
  if (!startupPromptBuffer.checkHasPrompts(kStr) || startupPromptBuffer.checkIsStarting(kStr)) return;
  // The ensure found the conversation already live (`ready`) and replayed nothing: they are written into it here (review 22 #1 c). Not
  // awaited, as a resume's replay: a write on the adopted-session path may wake the conversation, and that ensure queues behind this very
  // transition.
  if (ensured.ok) void replayBufferedPrompts(key);
  // The ensure failed without discarding them (an unbound or deleted topic, no adapter): dropped, a person told (review 23 nit 6).
  else startupPromptBuffer.discardPrompts(kStr);
}

/** Conversations already told once that their CLI is too old for the auto-stop (L-D10). */
const autoStopUnsupportedLoggedKeys = new Set<string>();

/**
 * @description `turnEnded` from a json-stream adapter. The idle countdown runs from
 * the end of the last turn: an idle fire that found the turn still running is not
 * rescheduled (the turn's own end re-arms it), and a turn whose answer went out through `answer_request`
 * produces no later output to re-arm it — the process would never reach its idle
 * compaction and stop, and its pending-work hold would never be enforced. (A
 * bot-issued compaction's own turn end is skipped by the arming's loop guard.)
 * In the per-turn lifecycle (L5, L-D3) the process is then stopped right after
 * the turn — unless a deferred compaction is armed (its drain compacts first,
 * and that turn ends here too) or the process still works (a background task,
 * input not yet taken in). The session sleeps; the next trigger resumes it with
 * the prompt cache warm.
 *
 * The stop is QUEUED here, in the same tick the adapter marks the turn done (nothing awaits in between): a
 * `postToSession` that polled the session idle and ensures it again (`postToSession.ts`) therefore always finds
 * the stop already on the transition queue and runs after it. Keep it that way — an await ahead of the queueing
 * would let that ensure run beside the stop and forward to the process it ends.
 *
 * It is also where the next turn's boundary is marked when a prompt was forwarded before this turn ended
 * (`checkShouldMarkNewMessageAfterTurnEnd`): the adapter emits the turn's closing text synchronously BEFORE this event,
 * and the group transport queues it in the same tick, so the mark set here is the one the next turn's first text takes.
 */
function handleAgentTurnEnded(key: SessionKey, turnEnd: TurnEndedEvent): void {
  // No tool call of this turn is left to take a mid-turn accounts note: withdrawn unseen, it stays due.
  withdrawAccountsInbox(key);
  getLimitNotes().noteTurnEnd(key);
  noteThreadActivity(key);
  // Started here, before the per-turn stop below is queued: the process is read while it is still the session's.
  noteThreadTurnContext(key);
  topicIndicator.requestRefresh(key);
  const adapter = getThreadAdapter(key);
  // The boundary of the next turn, reported by the adapter: the turn's closing text was queued before this event (the adapter emits it first,
  // in the same tick), so a mark the forward of the next prompt set earlier is spent by now. Input still on its way is that turn's — after a
  // turn that ended in an error too.
  if (checkIsTelegramKey(key) && checkShouldMarkNewMessageAfterTurnEnd({ outputsDeltas: adapter.outputsDeltas === true, hasInputOnItsWay: turnEnd.hasInputOnItsWay })) markNeedsNewMessage(key);
  if (adapter.name === claudePerTurnAdapterName && !checkIsDeferredCompactionArmed(key) && !adapter.checkIsWorking?.(key)) {
    void suspendThreadSession(key).catch((e) =>
      console.warn(`[lifecycle] the per-turn stop of ${keyToString(key)} failed:`, e instanceof Error ? e.message : e),
    );
  }
  // The turn's end is decided at the adapter's own turn-end event (json-stream Claude, both lifecycles) — after the per-turn stop is
  // queued: its window opens only in a later tick, and once it is over the session is gone, which a watch reads as «tracking lost», never
  // as an end. A reminder this decides is handed to a post waiting for this turn, which writes its own prompt first; with none waiting it
  // resumes the session through the ensure, which queues behind the stop (`requests/README.md` § Turn starts).
  settleEndedTurnsAndHandOver(key);
}

/**
 * @description A turn took a person's message in mid-turn and ended with no delivered answer after it — no successful call of the
 * send tools or `answer_request` (an answer in plain text may have gone into a hidden reasoning block, or read like narration): the
 * conversation is continued at once with one line asking for the answer through the send tool. The line is the
 * bot's own prompt, never a person's, so its turn arms no watch: one reminder per such turn, never a loop.
 */
function remindMidTurnAnswerMissing(key: SessionKey): void {
  console.log(`[mid-turn] ${keyToString(key)}: a message taken in mid-turn got no answer through the send tools — reminding the agent`);
  void deliverPromptOrBuffer(key, midTurnAnswerReminderPrompt).catch((e) =>
    console.warn(`[mid-turn] ${keyToString(key)}: the reminder was not delivered:`, e instanceof Error ? e.message : e));
}

/**
 * @description Settle `key`'s watches whose turn already ended (`RequestWakeUpEngine.settleEndedTurnsOf`, synchronous up to the
 * decisions) and hand the reminders they decided, once persisted, to a post on its way to its write (`deliverOrHandOverWake`), else
 * deliver them at once — at the adapter's turn end ({@link handleAgentTurnEnded}) and at the write choke point, whose write runs in
 * this tick, so a reminder follows that write, and a post that waited writes its prompt first. Never rejects.
 */
function settleEndedTurnsAndHandOver(key: SessionKey): void {
  const engine = requestWakeUpEngine;
  if (!engine) return;
  void engine.settleEndedTurnsOf(key).then((deliverSettledWakes) => engine.deliverOrHandOverWake(key, deliverSettledWakes));
}

/** No reminder to deliver: what a settle resolves, and what a post's release is, while the wake-up engine is not up yet. */
const deliverNoSettledWakes = async (): Promise<void> => {};

/**
 * @description A prompt (text, voice, file, a re-asked question's answer) arrives
 * in a topic whose conversation sleeps: resume it so the prompt continues it.
 * Resolves whether a live session now takes the prompt; `false` when there was
 * nothing to wake (the caller's idle-topic guidance follows) or the topic is
 * General / unbound. A failed resume starts fresh and the one-line notice goes
 * out through `sendNotice` (the topic by default).
 */
async function resumeSleepingSessionForPrompt(
  key: SessionKey,
  sendNotice: (text: string) => Promise<unknown> = (text) => replyToThread(key, text),
): Promise<boolean> {
  return (await wakeSleepingSessionForPrompt(key, sendNotice)).isAwake;
}

/**
 * @description {@link resumeSleepingSessionForPrompt}, also saying whether it posted a notice (a start that failed says why). Whether there
 * is a conversation to wake is read again INSIDE the conversation's queue, as the wake of `/model`, `/effort` and `/compact` does: a release
 * queued ahead (`/quitall` from General, a `/quit` that a voice note's transcript waited behind) clears the ids, and the wake then starts
 * nothing — `isEnded`, which a person's prompt is told as the release's refusal — instead of a fresh conversation the operator just quit
 * (review 25 #2). A resume that fails still starts fresh, as any ensure's does.
 */
async function wakeSleepingSessionForPrompt(
  key: SessionKey,
  sendNotice: (text: string) => Promise<unknown> = (text) => replyToThread(key, text),
): Promise<LateWakeResult> {
  if (checkIsGeneral(key) || !state.getBinding(key) || getResumableSessionId(key) === null) return { isAwake: false, isNoticePosted: false };
  const ensured = await sessionTransitions.run(keyToString(key), async () => {
    if (!state.getBinding(key) || getResumableSessionId(key) === null) return null;
    return ensureAgentSessionNow(key, {});
  });
  if (ensured === null) return { isAwake: false, isNoticePosted: false, isEnded: true };
  if (ensured.message) await sendNotice(ensured.message);
  return { isAwake: ensured.ok && getThreadAdapter(key).checkIsActive(key), isNoticePosted: Boolean(ensured.message) };
}

/**
 * @description Replay prompts buffered during the startup window to the now-active
 * agent, preserving arrival order. Each prompt goes through the same forward
 * routine as a live message (new-message marker + loader + `sendInput`).
 */
async function replayBufferedPrompts(key: SessionKey): Promise<void> {
  // A command that ends or replaces the conversation (a release, `/new`, a `/resume` pick, a move or a start onto another backend) waits
  // behind the start or resume replaying this window: what the window holds was not sent for the conversation the command ends, so it is
  // dropped — a person told to send it again — not written there (review 22 nit 3, review 23 #1).
  if (conversationEndings.checkIsEnding(keyToString(key))) {
    console.log(`[startup] ${keyToString(key)}: a command ends the conversation; the prompts its window held are dropped`);
    startupPromptBuffer.discardPrompts(keyToString(key));
    return;
  }
  const adapter = getThreadAdapter(key);
  const isSessionActive = adapter.checkIsActive(key);
  // The buffer closes the window synchronously and settles every prompt it held (a sender waiting on one,
  // like the API-error retry's nudge, hears whether it reached the session).
  // The whole replay — the buffered prompts and the held ones after them — is still the start for the wake-up engine's turn probe
  // (`StartupPromptBuffer.checkIsReplaying`): no watch made during the start is read as a turn that ended (`requests/README.md` § Turn starts).
  await startupPromptBuffer.replayPrompts(keyToString(key), {
    isSessionActive,
    forward: async (prompt, options) => {
      const outcome = await forwardPromptToAgent(key, adapter, prompt, undefined, options);
      // A guard: the replay writes into the process the start brought up, never an adopted one, so no wake can come up empty here. If
      // one did, the buffer settles the prompt `dropped` — never «replayed» for a prompt no agent got (review 21, own pass).
      if (outcome === 'noSession') throw new Error(noSessionForPostError);
    },
    afterReplay: async () => {
      // A command that ends or replaces the conversation runs (a move's own start among them): the held prompts wait for the first
      // prompt it hands over — a replayable one, which carries them after its own text (R23) — instead of reaching the new agent ahead of
      // the move's bridge; with none, the next prompt carries them (review 26 #5).
      if (conversationEndings.checkIsRefusingMessages(keyToString(key))) return;
      // R23: prompts held during a usage-limit wait that ended with the previous
      // session go to this one — on their own when nothing above carried them. They
      // are what people asked for meanwhile: a write that fails is told in the topic
      // like a person's own message, never only logged.
      const heldText = limitHeldPrompts.releaseAll(key);
      if (heldText === null) return;
      try {
        await forwardPromptToAgent(key, adapter, heldText, undefined, { isPersonInput: true });
      } catch (err) {
        console.error('[replayBufferedPrompts] forwarding the held prompts failed:', err);
      }
    },
  });
}

/**
 * @description Forward one user prompt to a live agent: mark the thread for a
 * fresh output message, start the typing loader (the sole "agent is working"
 * cue), and hand the text to the adapter. Shared by the text handler, the voice
 * handler, and startup-prompt replay so the loader/marker behaviour stays
 * identical across all three. The loader is cleared by the agent's first output
 * (or status / question / teardown) — never by a timeout.
 *
 * If the adapter implements `interruptAndWaitIdle`, we interrupt the running
 * turn and wait until it is actually idle before handing over the text. Only
 * Claude implements it (Escape + a TUI poll) — its TUI ignores typed input for
 * a long stretch of a running turn, so interrupting is what makes it read the
 * new message promptly. OpenCode deliberately does NOT interrupt a HEALTHY busy
 * turn: `prompt_async` queues the prompt and the agent picks it up quickly, so
 * aborting would lose work. Its adapter handles the one exception internally:
 * `session.status=retry` will not read queued prompts until the provider retry
 * time, so a new prompt aborts that stale wait before using the current model.
 * An adapter without the method forwards directly.
 *
 * Resolves where the prompt went (`LatePromptOutcome`): `forwarded` to the session, `buffered` behind a stop window, `noSession`
 * (nothing took it: the topic is told — unless a wake's own notice already said so —, except for a bot-made prompt that the buffer's
 * re-route after its wait found with no session: that one is only logged), `dropped` (a technical prompt found no live idle session).
 * Only a prompt that waited for an adopt replay can come out as anything but `forwarded`; most callers have no use for the answer.
 */
async function forwardPromptToAgent(
  key: SessionKey,
  adapter: AgentAdapter,
  text: string,
  sentAtMs?: number,
  options: PromptForwardOptions = {},
): Promise<LatePromptOutcome> {
  // The next turn begins: an agent that went wrong is no longer stuck (`checkIsTopicStuck`), and its name follows.
  if (topicsStuckUntilNextTurn.delete(keyToString(key))) topicIndicator.requestRefresh(key);
  // An adopted session replays what its process wrote during the downtime first: a prompt written meanwhile would reset
  // the answer and error state those frames still use, and the replayed text would join the new reply's message (the
  // «new message» mark would go to the replayed text). Nothing is awaited when no replay is pending: the forward then runs
  // in the caller's tick, as it always did — an await ahead of it would let a stop queued meanwhile begin first.
  if (!adapter.checkIsAdoptReplayPending?.(key)) {
    await forwardPromptToLiveAgent(key, adapter, text, sentAtMs, options);
    return 'forwarded';
  }
  await waitForAdoptedReplay(adapter, key);
  // The wait let the replay run: the replayed turn's end may have queued the per-turn stop, which holds the window open and
  // ends the process — a prompt written now would go to a process being killed and be lost. Routed again, as a late prompt is.
  // A technical prompt (the standalone todo reminder) goes only into a session that is live and idle now, and is otherwise
  // dropped without a word: never buffered, never a resume, never a "no session" line to the person.
  const isTechnicalPrompt = options.isTechnicalPrompt === true;
  const isPersonInput = options.isPersonInput === true;
  // Where the buffer port's own routing put a bot-made prompt: one that found no session there answers `noSession` below.
  const reroute: { delivery: 'forwarded' | 'noSession' } = { delivery: 'forwarded' };
  const outcome = await deliverLatePrompt({
    isTechnical: isTechnicalPrompt,
    // A post waits again here, after the replay wait: a move may have begun during it (review 28 nit 2).
    waitBeforeRoute: options.waitBeforeRoute,
    checkIsWindowOpen: () => startupPromptBuffer.checkIsStarting(keyToString(key)),
    // Whether the process takes input, as every routing point reads it: one a release or a move is stopping takes nothing (review 25
    // nit 7). A technical prompt goes only into an idle one.
    checkIsSessionActive: () => checkIsAcceptingInput(key) && !(isTechnicalPrompt && (adapter.checkIsBusy?.(key) ?? false)),
    // A person's prompt is refused while a command ends or replaces the conversation, as at its own write (review 25 #1).
    ...(isPersonInput ? {
      checkIsRefused: () => checkIsPersonPromptRefused(key, options.requestId ?? null),
      reportRefused: () => reportDroppedPersonPrompt(key, options.requestId ?? null, true),
    } : {}),
    buffer: async () => {
      const bufferedText = `${options.requestHeader ?? ''}${getPromptWithThreadMessageContext(key, text, options.messageContext)}`;
      // A post's wait is for this delivery's own routing; the startup buffer keeps none for the replay (`deliverPromptOrBuffer`).
      const bufferedOptions: PromptDeliveryOptions = { isPersonInput: options.isPersonInput, isMidTurnAnswerWatched: options.isMidTurnAnswerWatched, isAccountsNoteCarrier: options.isAccountsNoteCarrier, lostWorkTelling: options.lostWorkTelling, waitBeforeRoute: options.waitBeforeRoute };
      // A person's prompt that is dropped there is told about and closes its request, as at the person's own buffer.
      if (isPersonInput) {
        await deliverPromptOrBuffer(key, bufferedText, createPersonBufferedSettle(key, options.requestId ?? null), bufferedOptions);
        return;
      }
      // A bot-made prompt (a wake-up) that waits here counts only once its replay reached the agent, as at any other buffer. The
      // delivery routes again after its own `waitBeforeRoute`: a window that closed meanwhile forwards it, or finds no session — kept,
      // so the caller closes what it opened for the prompt.
      reroute.delivery = await waitForPromptInSession((onBufferedSettled) => deliverPromptOrBuffer(key, bufferedText, onBufferedSettled, bufferedOptions));
    },
    wake: () => wakeSleepingSessionForPrompt(key),
    forward: async () => {
      await forwardPromptToLiveAgent(key, getThreadAdapter(key), text, sentAtMs, options);
      return 'forwarded';
    },
    reportNoSession: async (isAlreadyTold) => {
      console.warn(`[adopt] ${keyToString(key)}: no session is left to take the prompt that waited for the replay; it is dropped`);
      if (!isAlreadyTold) await replyToThread(key, t('agent.no_session'));
    },
  });
  if (outcome === 'dropped') console.log(`[adopt] ${keyToString(key)}: the technical prompt found no live, idle session after the replay wait; it is dropped`);
  if (outcome === 'buffered' && reroute.delivery === 'noSession') return 'noSession';
  return outcome;
}

/** What a forward may carry besides the text (see {@link forwardPromptToAgent}). */
interface PromptForwardOptions {
  /**
   * A person typed, spoke or sent it (`PromptDeliveryOptions.isPersonInput`): the forward does not wait for the write into the
   * agent, and a write that fails is told in the topic. Every other prompt waits for it.
   */
  isPersonInput?: boolean;
  /** Its mid-turn answer is watched (`PromptDeliveryOptions.isMidTurnAnswerWatched`, decided at the person's write). */
  isMidTurnAnswerWatched?: boolean;
  isRecoveryReplay?: boolean;
  isRequestReminder?: boolean;
  /** How the lost-work note this prompt carries asks to tell about the loss (`LostWorkTelling`; absent: `plain`). */
  lostWorkTelling?: LostWorkTelling;
  isTechnicalPrompt?: boolean;
  /**
   * The prompt starts a turn the person or the scheduler made, so it may carry the accounts note (`limitNotes/`): a person's
   * message that opened a request, a tracker's post, a scheduled run or a fired check's wake — set by those callers ONLY; a
   * bookkeeping prompt (a compaction, a retry's nudge, a hand-over, a replay, a wake-up, the todo reminder, the lost-work note, an
   * answer to the agent's question) leaves it off.
   */
  isAccountsNoteCarrier?: boolean;
  messageContext?: MessageContext;
  requestHeader?: string;
  /** The request a person's prompt opened (absent or `null`: none) — closed if the prompt waits in a startup buffer and is dropped there. */
  requestId?: string | null;
  /** A bot-made post's wait while a command ends or replaces the conversation, before the routing after an adopt replay (review 28 nit 2). */
  waitBeforeRoute?: () => Promise<void>;
}

/** @description The forward itself, for a session that is ready to take the prompt: {@link forwardPromptToAgent} minus the replay wait. */
async function forwardPromptToLiveAgent(
  key: SessionKey,
  adapter: AgentAdapter,
  text: string,
  sentAtMs?: number,
  options: PromptForwardOptions = {},
): Promise<void> {
  // A new prompt starts or joins a turn: the watches whose turn already ENDED are settled first, synchronously and before the write
  // (no await may precede it), so the new turn never runs under the watch of the turn before it (`requests/README.md` § Turn starts).
  // Their reminders are delivered once persisted — after this write, which runs in this tick, or, while a post is on its way to its
  // write, after that post's prompt (the todo reminder written at a turn end is such a write).
  settleEndedTurnsAndHandOver(key);
  // Any write during the replay of a start's buffer — a replayed prompt, the held prompts after them, a prompt written at once while it
  // runs — goes to the process the replay writes the buffer into (`noteReplayedWrite`); no write outside a replay names anything.
  if (startupPromptBuffer.checkIsReplaying(keyToString(key))) requestWakeUpEngine?.noteReplayedWrite(key);
  // Every write stamps the process it goes to, so a watch tracked once that process went down (a re-spawn right after a post's write)
  // is named from the write (review 22 nit 2).
  requestWakeUpEngine?.noteWrite(key);
  // A forwarded prompt is thread activity — reset the compact-on-idle watchdog (F2).
  noteThreadActivity(key);
  const isTechnicalPrompt = options.isTechnicalPrompt ?? false;
  // A slash command typed by the operator is a control token; the same words FORWARDED from elsewhere are
  // content (the mark ahead of them says so) and are decorated and replayed like any prompt.
  const isSlashCommand = checkIsSlashCommandPrompt(text, options.messageContext);
  // Skip slash commands (not worth replaying), the recovery replay itself (keeps
  // the once-per-episode guard intact), a request reminder (the request's own
  // prompt stays the one to replay) and a bot-made technical prompt.
  const isReplayable = checkIsReplayablePrompt({
    isSlashCommand,
    isRecoveryReplay: options.isRecoveryReplay ?? false,
    isRequestReminder: options.isRequestReminder ?? false,
    isTechnicalPrompt,
  });
  // R23: prompts held during a usage-limit wait ride the first such prompt
  // forwarded to a live session once no wait holds them — after it, in arrival
  // order (the resume's, the operator's message that ended the wait, a later
  // post). Only a replayable one carries them, so a wedge recovery replays them too.
  // Fold the message-context block (the reply quote of a Telegram REPLY, the mark of a
  // FORWARD) ahead of the user's text so the agent sees WHAT is being referenced and
  // WHOSE words these are — only for a normal prompt, since a slash command forwarded to
  // the agent is a control token a prefixed block would corrupt, and a terminal's input
  // is a shell line the block's `> ` lines would turn into file-overwriting redirections.
  // The held prompts come AFTER the folded text, under a header line of their own: the
  // block describes the message's own words, and a held scheduled run must not read as
  // part of a forwarded message. The folded `body` is what gets cached,
  // preamble-wrapped and timestamped below.
  const ownBody = getPromptWithMessageContext(text, {
    context: options.messageContext,
    isShellInput: adapter.name === 'terminal',
  });
  const quotedBody = isReplayable && adapter.checkIsActive(key) ? limitHeldPrompts.releaseWithForward(key, ownBody) : ownBody;
  // The request header (S7) leads the per-message body, like the message context and
  // unlike the once-per-change thread preamble: it names THIS message's request.
  const messageBody = options.requestHeader ? `${options.requestHeader}${quotedBody}` : quotedBody;
  // A loss the agent was not told about yet (`utils/lostWork.ts`) rides the first real prompt, once, ahead of it — a
  // request's reminder included: the wake of a tracker request whose process a restart left behind is how its agent hears.
  const isLostWorkNoteCarried = (isReplayable || options.isRequestReminder === true) && adapter.name !== 'terminal';
  const lostWorkRecord = isLostWorkNoteCarried ? state.getLostWork(key) : undefined;
  // What `/sleep` did rides the prompt that wakes the agent the same way, ONE block with the loss of its process merged in.
  const sleepNote = isLostWorkNoteCarried ? state.getSleepNote(key) : undefined;
  const replyLanguage = getLocaleEndonym(getActiveLang());
  let wakeNote: string | null = null;
  if (sleepNote) wakeNote = buildSleepNote(sleepNote, lostWorkRecord ?? null, replyLanguage);
  else if (lostWorkRecord) wakeNote = buildLostWorkNote(lostWorkRecord, replyLanguage, { telling: options.lostWorkTelling ?? 'plain' });
  const body = wakeNote === null ? messageBody : `${wakeNote}\n\n${messageBody}`;
  // Cache the (reply-folded) prompt so a wedged OpenCode session can be recovered
  // by restarting fresh and replaying it — replaying WITH the quote is correct.
  // A genuine new prompt also opens a fresh recovery episode (clears the guard).
  if (isReplayable) {
    lastForwardedPrompt.set(keyToString(key), body);
    wedgeRecoveryTier.delete(keyToString(key));
  }
  // Glue the thread-context preamble (topic / group / thread / folder) ahead
  // of the prompt so the agent knows WHERE it works. Slash commands forwarded
  // to the agent (`/clear`, `/compact`, …) are skipped — a preamble would
  // corrupt them into plain text. The preamble rides only when it differs
  // from the last one we injected this session (fresh session, rename, or
  // post-`/clear` marker reset). See `threadContextPreamble.ts`.
  //
  // `/timestamps` injection (S2): when the thread toggle is ON, the send-time
  // rides EVERY prompt as the very top line (local-offset ISO + blank line,
  // above the on-change preamble) — agent-facing only, never posted to the
  // topic. `sentAtMs` is the originating Telegram message's real send time
  // (plumbed from the text/voice handlers); prompts with no live message
  // (scheduled runs, buffered replay, api-retry nudge, file intake) fall back
  // to now. Slash commands skip it for the same reason they skip the preamble.
  let promptText = getPromptWithThreadContext(key, body);
  if (state.checkIsTimestampsEnabled(key) && !isSlashCommand) {
    promptText = `${formatIsoLocalOffset(sentAtMs ?? Date.now())}\n\n${promptText}`;
  }
  // The project board rides every turn start the bot makes (D20: whole on a fresh context, else only what changed),
  // then the todo list's staleness reminder rides the next real prompt from any source (D11 form a) — never a slash
  // command or a shell line; the reminder never rides the standalone reminder itself.
  const isTodoDecorated = !isSlashCommand && adapter.name !== 'terminal';
  // Any forward is a turn start (a slash command too: `/compact` opens a held turn): the accounts note's mid-turn section goes.
  withdrawAccountsInbox(key);
  if (isTodoDecorated) discardTodoInbox(key);
  const todoBoardBlock = isTodoDecorated ? takeTodoPromptBoard(key) : null;
  if (todoBoardBlock !== null) promptText = `${promptText}\n\n${todoBoardBlock}`;
  const todoReminderLine = isTodoDecorated && !isTechnicalPrompt ? takeTodoPromptReminder(key) : null;
  if (todoReminderLine !== null) promptText = `${promptText}\n\n${todoReminderLine}`;
  // The accounts note (`limitNotes/`) is the LAST block of a carrier prompt — a turn the person or the scheduler starts — inside the
  // ONE text written to the agent: never a write of its own, never an activity stamp (`limitNotes/README.md` § Lifecycle safety).
  // Told only once the prompt that carries it reached a live session, like the lost-work note below.
  const accountsNote = checkIsAccountsNoteCarried({ isCarrier: options.isAccountsNoteCarrier, isSlashCommand, adapterName: adapter.name })
    ? getLimitNotes().takeTurnStartNote(key, getAccountsNoteQuietMs({ lastTurnEndAt: state.getCompactIdleTracking(key).lastTurnEndAt, isBusy: adapter.checkIsBusy?.(key), nowMs: Date.now() }))
    : null;
  if (accountsNote !== null) promptText = appendLimitNote(promptText, accountsNote.text);
  markNeedsNewMessage(key);
  // A new prompt is a new turn: lift the S2 idle-suppress latch and re-base the
  // working-status elapsed so the next busy period shows a fresh 0:00 counter
  // (the single prompt-forward choke point — covers user text, scheduled runs,
  // and the auto-retry "continue" nudge). Harmless for OpenCode threads (they
  // never arm the Claude liveness loop, so these fields stay unread).
  const msgState = getThreadMessageState(key);
  msgState.statusIdleSuppressed = false;
  msgState.workingSince = Date.now();
  // The native typing indicator is the loader: it shows immediately, can't be
  // delayed behind a chat-wide 429 cooldown (unlike a sent message), and (S3)
  // persists while output is streaming OR the agent is busy — self-stopping only
  // when the topic drains + idles.
  getOutboundFor(key).setActivity(key, 'working');
  // A technical prompt is posted only into an idle session: there is no turn to interrupt or sub-agent to detach.
  if (adapter.interruptAndWaitIdle && !isTechnicalPrompt) {
    await adapter.interruptAndWaitIdle(key);
  }
  // OpenCode: if a sub-agent is synchronously blocking this session, detach it to
  // the background so this prompt is answered promptly instead of queuing behind
  // the whole (possibly long) sub-agent run — the sub-agent keeps working and its
  // result is injected back when it finishes. No-op for other adapters and when
  // no sub-agent is running. Best-effort; never blocks the forward on failure.
  if (adapter.detachRunningSubagents && !isTechnicalPrompt) {
    await adapter.detachRunningSubagents(key);
  }
  // A backend that can tell whether the prompt reached the agent (the json-stream host's stdin write) is asked to: a
  // write that failed rejects this forward, so its caller — a tracker post, a wake-up — knows the prompt never arrived
  // and retries, instead of believing it delivered. The input is handed over synchronously either way; only its outcome is awaited.
  // The turn this prompt opens on an idle session is a BOOKKEEPING turn unless a person, a tracker or the scheduler started it (a slash
  // command is neither: a skill's turn does real work, a compaction's is held open anyway): the mid-turn engine gives such a turn no
  // reminder, as its start carried none. Read after the interrupt above, so a person's prompt that ended a bookkeeping turn is judged
  // on its own.
  getLimitNotes().noteTurnStart(key, { isBookkeeping: options.isAccountsNoteCarrier !== true && !isSlashCommand, isSessionIdle: adapter.checkIsBusy?.(key) === false });
  // A watched message (decided at the person's write) that the backend takes into a running turn has its answer watched.
  const sendInputOptions: SendInputOptions = { isMidTurnAnswerWatched: options.isMidTurnAnswerWatched === true };
  const written = adapter.sendInputAndWait ? adapter.sendInputAndWait(key, promptText, sendInputOptions) : (adapter.sendInput(key, promptText, sendInputOptions), Promise.resolve());
  // S2 busy-onset arm: start the Claude liveness loop the moment the prompt is
  // forwarded — driven by `checkIsBusy`, not by waiting for an opportunistic
  // scrape emit that may never come during a long quiet think. The arming grace
  // keeps the loop alive until Claude flips busy. Claude-only + idempotent
  // (no-op for OpenCode / an already-armed loop). This is the single prompt
  // choke point (user text, voice, scheduled run, api-retry continue, buffered
  // replay), so every path that makes Claude busy now raises the working frame.
  startClaudeLiveness(key, 'busyOnset');
  // Told only once the prompt carrying the note reached a live session: a forward that failed keeps it for the next.
  const noteToldIfDelivered = (): void => {
    if (lostWorkRecord && adapter.checkIsActive(key)) void state.clearLostWork(key);
    // The agent is awake and told: the watches `/sleep` made quiet wake it again from here.
    if (sleepNote && adapter.checkIsActive(key)) void state.endSleep(key);
    // The note is in flight until here: recorded when the session got the prompt, given back when it was gone.
    if (accountsNote !== null) {
      if (adapter.checkIsActive(key)) accountsNote.markDelivered();
      else accountsNote.release();
    }
  };
  // A write that failed gives the note back too: the next carrier prompt carries it (the failure itself is handled below, as ever).
  if (accountsNote !== null) void written.catch(() => accountsNote.release());
  // A person's own message never holds the topic's update queue on its write — a CLI that stops reading its input would
  // keep `/esc` and every tap behind it for minutes —: they are told when it failed. Every other prompt (a tracker's post,
  // a wake-up, a scheduled run, a retry's nudge, the todo reminder) awaits it: one that never arrived is retried.
  if (options.isPersonInput === true) {
    void written.then(noteToldIfDelivered, (error: unknown) => reportUndeliveredTopicPrompt(key, error));
    return;
  }
  await written;
  noteToldIfDelivered();
}

/** @description A topic's prompt whose write into the agent failed (the forward did not wait for it): one line says so. */
function reportUndeliveredTopicPrompt(key: SessionKey, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[forward] ${keyToString(key)}: the prompt did not reach the agent: ${message}`);
  void withThreadLocale(key, () => replyToThread(key, t('agent.prompt_not_delivered', { error: message }))).catch(() => {});
}

/**
 * @description Return the prompt text with the thread-context preamble glued
 * in front when it should ride this turn, or the text unchanged otherwise.
 *
 * Slash commands forwarded to the agent skip the preamble (gluing it on would
 * turn `/clear` into plain text). For normal prompts we build the preamble
 * from the thread's binding (subdir + known topic name) and the cached group
 * title, then inject only when it differs from the last preamble sent for this
 * thread — a fresh session (marker cleared on start/stop/closed), a topic
 * rename, or a `/clear` (marker reset) all flip the decision to inject. On
 * inject we record the preamble as the new marker so identical follow-up
 * prompts don't repeat it.
 */
/**
 * @description Resolve the `group:` label for the thread-context preamble.
 * For a group key it's the cached supergroup title (empty until the first
 * authorised update after a restart). A DM key's chat is a private chat with no
 * title, so it falls back to the bot's own display name — a stable, non-fatal
 * label so the agent still gets a "where" even though there is no group.
 */
function getPreambleGroupTitle(key: SessionKey): string | undefined {
  return getTelegramPreambleGroupTitle(key, {
    getCachedGroupTitle: (chatId) => groupTitleCache.get(chatId),
    checkIsDmKey,
    getBotName: () => bot.botInfo?.username ?? bot.botInfo?.first_name,
  });
}

function getPromptWithThreadContext(key: SessionKey, text: string): string {
  if (checkShouldSkipPreambleForText(text)) return text;

  const binding = state.getBinding(key);
  const subdir = binding?.subdir ?? path.basename(ENV.workRoot);
  // A Jira issue gets its own context (Jira plan J5, R5): where, and for whom — not a topic's.
  const preamble = key.platform === 'jira'
    ? buildJiraContextPreamble({ key, subdir, timezone: getCurrentTimezone() })
    : buildThreadContextPreamble({
      topicName: binding?.topicName,
      groupTitle: getPreambleGroupTitle(key),
      key,
      subdir,
      timezone: getCurrentTimezone(),
      hasTalkers: checkIsTelegramKey(key) && getMessageAccess(key).talkerIds.size > 0,
    });

  const kStr = keyToString(key);
  if (!checkShouldInjectPreamble(preamble, threadContextMarkers.get(kStr))) {
    return text;
  }
  threadContextMarkers.set(kStr, preamble);
  return prependThreadContextPreamble(preamble, text);
}

/**
 * @description Bridge a telegraf message (text, voice, or a file) to the
 * agent-facing message-context block. When the operator uses Telegram's REPLY
 * feature, this folds the replied-to message's content into the forwarded prompt
 * so the agent sees WHAT is being referenced; when the message was FORWARDED, it
 * folds the mark that says whose words they are. Returns the block, or `undefined`
 * when there is nothing to inject — the connector's
 * {@link getTelegramMessageContext} decides. The bot's own id
 * (`bot.botInfo.id`) drives the `from: assistant` attribution; a replied-to file
 * is looked up among the files this thread took in.
 */
function getMessageContext(key: SessionKey, message: Message): MessageContext | undefined {
  return getTelegramMessageContext(message, { userId: bot.botInfo?.id }, getMessageAccess(key), (meta) => findThreadSavedFile(key, meta));
}

/**
 * @description Who is the operator and who may talk in the conversation `key`: the two sets the agent-facing marks tell the
 * operator's words from anyone else's by (a talker's message, a reply to a stranger's). Read synchronously off the admin cache
 * the gate refreshed a moment ago and the talker lists, so a route cannot be handed a role that disagrees with the gate's, and
 * none can forget to ask. The DM surface is the owner's private chat: the owner is the operator and nobody else writes there.
 * In a group the talkers are the topic's own list plus General's, which is group-wide.
 */
function getMessageAccess(key: SessionKey): TelegramMessageAccess {
  if (checkIsDmKey(key)) return { adminIds: new Set([getOwnerUserId().toString()]), talkerIds: new Set() };
  return { adminIds: adminCache.getCachedAdminIds(), talkerIds: state.getEffectiveTalkerIds(key, getGroupGeneralKey(key)) };
}

/**
 * @description The bot's saved copy of a file sent to this thread earlier
 * ({@link findSavedFileName}), or `undefined` when the thread never took it in,
 * `/clear` purged it or the retention sweep removed it.
 */
function findThreadSavedFile(key: SessionKey, meta: TelegramFileMeta): string | undefined {
  const dir = resolveThreadFilesDir(getDataDir(), key);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined; // No file was ever saved for this thread.
  }
  const name = findSavedFileName(entries, meta);
  return name === undefined ? undefined : path.join(dir, name);
}

/**
 * @description Fold a message-context block into a prompt that leaves as finished
 * text through {@link deliverPromptOrBuffer} — one buffered behind a session
 * start, whose replay forwards it as is, or a file announcement — by the one
 * rule `forwardPromptToAgent` applies to a live prompt. The thread's adapter is
 * the one the text reaches, so a terminal keeps the block out of its shell line.
 */
function getPromptWithThreadMessageContext(key: SessionKey, text: string, messageContext: MessageContext | undefined): string {
  return getPromptWithMessageContext(text, {
    context: messageContext,
    isShellInput: getThreadAdapter(key).name === 'terminal',
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Model selection helper — used by /model and the numeric-reply flow
// ═══════════════════════════════════════════════════════════════════════════════

function formatTimeAgo(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Commands
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description The core's name → handler table for commands. Platform-neutral:
 * it knows `/status` as the name `status`, never as Telegram syntax. The
 * Telegram trigger below is what recognises `/status@thisbot` and hands this
 * router an already-normalized {@link InboundEvent}.
 */
const commandRouter = createCommandRouter();

// Arm the connector's inbound side. Synchronous in practice (it only stores the
// handler), and done at module scope so no update can arrive before it: the
// telegraf trigger below is registered here too, and `bot.launch` is much later.
void telegramInbound.start(async (event) => {
  // `checkIsRegistered` already gated the name, so a `false` here means the
  // table changed under us — surface it instead of silently eating the message.
  const wasDispatched = await commandRouter.dispatch(event);
  if (!wasDispatched) {
    console.warn(`[command] ${keyToString(event.key)} no handler for "${event.command?.name}"`);
  }
});

/**
 * @description Register a command handler on the neutral router.
 *
 * Each handler gets the resolved `key` (gating already applied by the trigger
 * below, so it can never be null here) plus the already-parsed
 * {@link InboundCommand}, so no handler re-splits the raw text itself.
 *
 * The `raw` assertion below is a KNOWN, deliberate exception to the repo's
 * no-casts rule, and the only typing the seam permits: `InboundEvent.raw` is
 * `unknown` BY DESIGN (a connector-private payload the core must not interpret),
 * so no core-side type can describe it. Parameterising `InboundEvent` on it
 * would type the neutral router against a Telegram type and undo the seam; a
 * structural type guard for a ~100-member telegraf `Context` would be an
 * unsound assertion wearing a guard's signature. It disappears only when the
 * command handlers stop reading the telegraf context and move into
 * `connectors/telegram/` — the follow-up decomposition, not a typing change.
 */
function command(
  name: string | string[],
  handler: (ctx: CommandContext, key: SessionKey, parsed: InboundCommand) => Promise<void> | void,
  options?: CommandRegistrationOptions,
): void {
  commandRouter.register(name, (event, parsed) =>
    handler(event.raw as CommandContext, event.key, parsed),
    options,
  );
}

/**
 * The ports the Telegram command modules (`connectors/telegram/commands/`) take from this file. `state` is
 * assigned in {@link startBot}, after the handlers are registered, hence the getter.
 */
const botCore: BotCore = {
  bot,
  command,
  getState: () => state,
  replyToThread,
  replyToThreadDetailed,
  editThreadMessage,
  editThreadMessageDetailed,
  editThreadKeyboard,
  deleteThreadMessage,
  deleteThreadMessageDetailed,
  authoriseContext,
  authoriseSpeaker: authoriseTopicSpeaker,
  withThreadLocale,
  checkIsGeneral,
  updatePinnedStatus,
  cancelConversationRequest,
  wakeSleepingSession,
};

const {
  checkIsThreadCompacting,
  noteThreadActivity,
  noteThreadTurnContext,
  markThreadTurnProducedOutput,
  postOwnCompactionInstructionGaps,
  routeStreamedCompactionSummaryTail,
  clearThreadCompaction,
  clearThreadIdleWork,
  checkIsIdleWorkArmed,
  compactBeforeSleep,
  rearmThreadIdleTimer,
  armDeferredCompaction,
  checkIsDeferredCompactionArmed,
  threadsCompacting,
  answerReAskedQuestionByNumber,
  reAskInterruptedQuestion,
  restoreReAskedQuestion,
  closeSavedReAskedQuestion,
  closeReAskedQuestion,
  syncThreadCompactSelfReviewFlags,
  syncAllCompactSelfReviewFlags,
  registerCompactionCommands,
  registerCompactionCallbacks,
} = createCompaction({
  ...botCore,
  startTypingLoader,
  forwardPromptToAgent: async (key, adapter, text) => { await forwardPromptToAgent(key, adapter, text); },
  pendingQuestions,
  clearPendingQuestion,
  closeQuestionMessage,
  // The module that sets questions aside is built just below (it needs nothing from this one): the idle fire reaches it through this.
  setQuestionAsideAtIdle: (key) => setPendingQuestionAsideAtIdle(key),
  idleWindowMs: getAgentIdleMs(process.env.AGENT_IDLE_MINUTES),
  checkIsLimitWaitArmed: (key) => getArmedApiRetry(key)?.kind === 'usageLimit',
  suspendThreadSession,
  // L-D7: a sleeping per-turn session is woken for its idle compaction — a resume only, never a fresh start.
  resumeSleepingSessionForCompaction: async (key) => (await ensureAgentSession(key, { isResumeOnly: true })).ok && getThreadAdapter(key).checkIsActive(key),
  checkIsPutToSleep: (key) => state.getSleepNote(key) !== undefined,
  readSleepingContext: readSleepingConversationContext,
  getThreadAdapter,
  // An answer to the agent's own question is never a request (S7), even delivered as a prompt.
  // The label of a re-asked question reaches the agent as a prompt; a topic member's carries their mark, the operator's stays bare.
  deliverLabel: (key, label, messageContext) => withThreadLocale(key, () => deliverActivePrompt(key, getThreadAdapter(key), label, null, undefined, messageContext)),
  resumeSleepingSessionForPrompt: (key) => resumeSleepingSessionForPrompt(key),
  checkIsStarting: (key) => startupPromptBuffer.checkIsStarting(keyToString(key)),
  closeOrphanQuestionMessage,
  notePersonActivity,
  compactSelfReviewFlagDirs: getCompactSelfReviewFlagDirs(resolveDataDir(), resolveOpenCodeGlobalPluginDir(process.env)),
});

/** The instance's question wait, re-read from `settings.json` when the file changes (`null`: not set, the default applies). */
const readInstanceQuestionWait = createQuestionWaitSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line));

const {
  armQuestionSetAsideTimer,
  clearQuestionSetAsideTimer,
  setPendingQuestionAsideAtIdle,
  answerQuestionAskedAgain,
  checkIsSetAsideQuestionMessage,
  answerLiveTapOnSetAsideQuestion,
  registerQuestionSetAsideCallbacks,
  answerSetAsideQuestionByReply,
  closeSetAsideQuestions,
} = createQuestionSetAside({
  ...botCore,
  pendingQuestions,
  getThreadAdapter,
  runQuestionLifecycleOp,
  setPendingQuestion,
  clearPendingQuestion,
  releasePendingQuestionToSetAside: (key) => dropPendingQuestion(key, { isPinKept: true }),
  editQuestionMessageWithNote,
  closeQuestionMessage,
  unpinMessage: unpinMessageQuiet,
  pinMessageSilently: (key, messageId) => pinMessageQuiet(key, messageId, { disableNotification: true }),
  sendQuestionMessage,
  deliverLateAnswer: (key, text) => withThreadLocale(key, () => deliverLateAnswerPrompt(key, text)),
  markNeedsNewMessage,
  // The topic's own choice (`/question_wait`), else the instance value `settings.json` holds (`questionWait`), else the default.
  getQuestionWaitChoice: (key) => resolveQuestionWait(state.getQuestionWaitOverride(key), readInstanceQuestionWait() ?? undefined),
  shortenedWaitMs: ENV.testTimings.questionSetAsideWaitMs,
  retryDelayMs: ENV.testTimings.questionSetAsideRetryMs,
  postQuestionAnew: postAgentQuestion,
});

/**
 * @description True iff the neutral router owns `name`, i.e. a `/name` message
 * is claimed by the routed-command trigger instead of falling through.
 *
 * Exported so the fall-through contract can be asserted against the REAL
 * registration table: `pair` must stay OFF it (it is a raw `bot.command` that
 * has to run in a not-yet-paired group, which authorisation would reject).
 */
export function checkIsRoutedCommand(name: string): boolean {
  return commandRouter.checkIsRegistered(name);
}

/**
 * The names a talker may run, sorted. Exported so a test pins the exact set against the REAL registration table: a new command
 * is admin-only unless somebody flags it on purpose, and the flag cannot be added unnoticed.
 */
export function getTalkerAllowedCommandNames(): string[] {
  return commandRouter.listTalkerAllowedNames();
}

/** `/esc` and its other names: the interrupt, which also cancels a pending sign-in or `/topic` prompt first. */
const escapeCommandNames = ['esc', 'escape', 'interrupt'];

/** @description Whether `messageText` is one of the {@link escapeCommandNames} (`@botmention` tolerated). */
function checkIsEscapeCommandText(messageText: string): boolean {
  const [commandToken = ''] = stripCommandBotMention(messageText.trim()).split(/\s+/, 1);
  return escapeCommandNames.includes(commandToken.replace(/^\//, '').toLowerCase());
}

/**
 * @description Running ANY command exits the single-purpose input modes an
 * earlier command armed:
 *  - `/bind`'s create-folder await-name mode — that flow only expects a plain
 *    folder-name message, never a command (the picker's create button re-arms
 *    it afterwards via its own callback);
 *  - `/connect`'s pending provider connect — cancelled out loud, unless the
 *    command IS another `/connect` (which continues the flow);
 *  - `/topic`'s pending name prompts (the topic's, the new folder's) — but `/esc`, which cancels them with a notice of its own;
 *  - an in-flight `/reminders` wizard, at whatever step. Unconditional rather
 *    than only during the step-4 text wait: that is what makes a repeat
 *    `/reminders` retire the previous wizard (relabelling its message) instead
 *    of leaving a second live-looking keyboard in the topic. Cheap — it returns
 *    at once when no wizard exists, and only then spends a send on the relabel.
 */
async function exitPendingInputModes(key: SessionKey, messageText: string): Promise<void> {
  const keyString = keyToString(key);
  awaitingFolderName.delete(keyString);
  // `/topic`'s name prompts end silently, except for `/esc`, which cancels them out loud in its own handler.
  if (!checkIsEscapeCommandText(messageText)) cancelTopicInput(key);
  const hadPendingProviderConnect = pendingProviderConnects.delete(keyString);
  if (hadPendingProviderConnect && !checkIsConnectCommandText(messageText)) {
    await replyToThread(key, t('connect.cancelled'));
  }
  // A named login's key prompt that ends here ends its sign-in: one a ➕ Add just created is freed.
  if (hadPendingProviderConnect) void newOpenCodeLogins.releaseAbandoned();
  await cancelSttInput(key);
  await cancelReminderWizard(key);
}

/**
 * @description Collaborators of {@link handleRoutedCommandMessage}, injected so
 * the trigger's guard ORDER is provable without a live Telegraf instance, a
 * paired group or an admin-cache round trip.
 */
export interface RoutedCommandTriggerDeps<TContext> {
  /** Telegraf's own command recognition, re-implemented in `getTelegramCommand`. */
  getCommand: (message: Message.TextMessage) => InboundCommand | null;
  /** Is the name on the neutral router's table? `false` ⇒ fall through. */
  checkIsRegistered: (name: string) => boolean;
  /** Resolve + gate the sender: an admin, or a talker of this topic. `null` ⇒ not allowed here: drop, no fall-through. */
  authorise: (ctx: TContext) => Promise<TopicSpeaker | null>;
  /** May a talker run this routed command? Default-deny: only the commands flagged for talkers. */
  checkIsTalkerAllowed: (name: string) => boolean;
  /** One line to a talker who sent a command only admins may run. */
  refuseTalkerCommand: (key: SessionKey) => Promise<void>;
  /** Clear the single-purpose input modes an earlier command armed. */
  exitPendingInputModes: (key: SessionKey, messageText: string) => Promise<void>;
  /** Reset the compact-on-idle watchdog (F2) — any command is thread activity. */
  noteActivity: (key: SessionKey) => void;
  /** Normalize through the connector and hand the event to the core's router. */
  deliverInbound: (ctx: TContext, key: SessionKey) => Promise<void>;
}

/**
 * @description The single Telegram trigger for every routed command, replacing
 * the per-command `bot.command(...)` registrations.
 *
 * Recognition is telegraf's own rule, re-implemented in
 * {@link getTelegramCommand}, so WHICH messages count as commands is unchanged
 * — including `/name@otherbot` falling through.
 *
 * The guard ORDER is load-bearing in both directions and is what this function
 * exists (separately from its `bot.on` registration) to make testable:
 *  - an unrouted name calls `next()` BEFORE authorisation, so a raw
 *    `bot.command` further down the middleware chain — `/pair`, which must work
 *    in a group the bot is not paired with yet — still receives it;
 *  - a rejected sender returns WITHOUT `next()`, so the update stops at the
 *    first gate that refused it. The generic text handler below re-authorises,
 *    so a stray `next()` would not actually leak the command; it would spend a
 *    second admin-cache round trip and log the same refusal twice, which is how
 *    a real leak would be missed in the noise.
 */
export async function handleRoutedCommandMessage<TContext extends { message: Message.TextMessage }>(
  ctx: TContext,
  next: () => Promise<void>,
  deps: RoutedCommandTriggerDeps<TContext>,
): Promise<void> {
  const parsed = deps.getCommand(ctx.message);
  if (!parsed || !deps.checkIsRegistered(parsed.name)) return next();
  const speaker = await deps.authorise(ctx);
  if (!speaker) return;
  const { key } = speaker;
  if (speaker.role === 'talker') {
    if (!deps.checkIsTalkerAllowed(parsed.name)) {
      await deps.refuseTalkerCommand(key);
      return;
    }
    // A talker's command never ends an input step an admin armed: it is not the admin's own next word.
  } else {
    await deps.exitPendingInputModes(key, ctx.message.text);
  }
  deps.noteActivity(key);
  await deps.deliverInbound(ctx, key);
}

/**
 * @description Hand a routed command to the connector for normalization.
 *
 * Normalization goes through the connector rather than a second inline
 * `getInboundEvent` call so exactly one place decides what lands on the event.
 *
 * The event's `raw` is the telegraf CONTEXT, not `ctx.message` — load-bearing,
 * and it shipped wrong once (fixed in `c9b1da4`): the not-yet-relocated command
 * handlers read Telegram fields off the context, so one reading
 * `ctx.message.message_id` finds `undefined` when `raw` is the bare message.
 * `ConnectorInbound.deliver` types `raw` as `unknown`, so only a test can hold
 * this line honest.
 */
export function deliverRoutedCommand<TContext extends { message: Message.TextMessage }>(
  ctx: TContext,
  key: SessionKey,
): Promise<void> {
  return telegramInbound.deliver(ctx.message, key, ctx);
}

/**
 * Registered at the position the first command used to occupy, so middleware
 * order relative to `bot.command('pair')` and the text handler is preserved.
 */
export const routedCommandTriggerDeps: RoutedCommandTriggerDeps<CommandContext> = {
  getCommand: (message) => getTelegramCommand(message, { username: bot.botInfo?.username }),
  checkIsRegistered: checkIsRoutedCommand,
  authorise: authoriseTopicSpeaker,
  checkIsTalkerAllowed: (name) => commandRouter.checkIsTalkerAllowed(name),
  refuseTalkerCommand: async (key) => {
    await replyToThread(key, t('access.adminOnlyCommandRefusal'));
  },
  exitPendingInputModes,
  noteActivity: noteThreadActivity,
  deliverInbound: deliverRoutedCommand,
};

bot.on(message('text'), (ctx, next) =>
  handleRoutedCommandMessage(ctx, next, routedCommandTriggerDeps),
);

/** The connector the routed-command trigger and the core's dispatcher share. */
export { telegramInbound };

command('start', async (_ctx, key) => {
  const adapters = getAvailableAdapters();
  const list = adapters.map(a => `• ${a.label} (/${a.name})`).join('\n');
  await replyToThread(
    key,
    'AI Agent Bot (multi-thread)\n\n' +
      `WORK_ROOT: ${ENV.workRoot}\n\n` +
      `Available agents:\n${list}\n\n` +
      '/claude /opencode — start an agent in this thread\n' +
      '/sessions — previous sessions\n' +
      '/quit — quit current agent\n' +
      '/status — show status',
  );
});

/** The `/status` agent line (`Claude Code (claude)`), flagged when the backend is the deprecated tmux one. */
function formatStatusAgentLine(label: string, adapterName: string): string {
  const agentLine = `${label} (${adapterName})`;
  return adapterName === claudeTmuxAdapterName ? t('status.thread_agentTmuxDeprecated', { agent: agentLine }) : agentLine;
}

command('status', async (_ctx, key) => {
  // In General the per-thread status is meaningless (no binding ever) — so
  // we promote /status to a workspace-wide overview there. Topical threads
  // keep the per-thread report.
  if (checkIsGeneral(key)) {
    const rows = collectBindingRows();
    if (rows.length === 0) {
      await replyToThread(key, t('status.global_empty'));
      return;
    }
    const body = rows.map(r => t('status.global_row', {
      key: keyToString(r.key),
      subdir: r.subdir,
      agent: r.agentLabel,
      status: formatBindingStatus(r),
    })).join('\n');
    await replyToThread(
      key,
      `${t('status.global_header', { total: rows.length })}\n${body}`,
      { parse_mode: 'Markdown' },
    );
    return;
  }
  const adapter = getThreadAdapter(key);
  const isActive = adapter.checkIsActive(key);
  const adapterName = getThreadAdapterNameRaw(key);
  const agentLine = adapterName ? formatStatusAgentLine(adapter.label, adapterName) : t('status.thread_no_agent');
  const binding = state.getBinding(key);
  const subdir = binding?.subdir ?? t('status.thread_no_binding');
  let workDir: string | null = null;
  if (binding) {
    workDir = t('version.unknown');
    try {
      const resolved = resolveBoundWorkDir(ENV.workRoot, binding);
      if (resolved.kind === 'proceed') workDir = resolved.workDir;
    } catch (error) {
      console.warn(`[Status] failed to resolve work directory for ${keyToString(key)}:`, error instanceof Error ? error.message : error);
    }
  }
  // Model / effort / start date are session properties — only meaningful while
  // a session is live. Effort resolves exactly like the pinned banner
  // (`computePinnedStatusText`) and the ready notice: the level the running session
  // uses, with the next start's level when it differs (`getThreadEffortView`). Model resolution is DELIBERATELY wider
  // than the banner's: it adds the runtime's self-reported model, which the
  // banner cannot share because `computePinnedStatusText` is synchronous while
  // reading runtime info is an async transcript/HTTP read. So on the Claude tmux
  // backend `/status` can name a model the banner still leaves blank.
  let model: string | null = null;
  let effortView: ThreadEffortView | null = null;
  let startedAt: string | null = null;
  let runtime: AgentRuntimeInfo | null = null;
  if (isActive) {
    const agent = state.getAgent(key);
    effortView = getThreadEffortView(adapter, key);
    startedAt = agent?.startedAt ?? null;

    if (adapter.getRuntimeInfo) {
      runtime = await adapter.getRuntimeInfo(key).catch((error) => {
        console.warn(`[Status] failed to read runtime info for ${keyToString(key)}:`, error instanceof Error ? error.message : error);
        return null;
      });
    }
    // The runtime is read BEFORE the label is resolved so its self-reported
    // model can serve as the middle fallback (see `getThreadStatusModel`).
    model = getThreadStatusModel({
      adapterModel: adapter.getCurrentModel?.(key) ?? null,
      runtimeModel: runtime?.model ?? null,
      persistedModel: agent?.model ?? null,
    });
  }
  const timezone = getCurrentTimezone();
  const nowMs = Date.now();
  // A Claude topic runs on an account PROFILE: the live process's, which a deferred switch keeps apart from the
  // topic's pick. An OpenCode topic gets no row — its `provider/model` label already names the provider.
  let account: ThreadStatusAccount | null = null;
  if (adapterName && checkIsClaudeProfileBackend(key)) {
    const live = resolveLiveClaudeProfileName(key);
    const picked = state.resolveClaudeProfileName(key);
    account = { current: readStatusAccountSource(live), pending: picked === live ? null : readStatusAccountSource(picked), nowMs };
  }
  await replyToThread(key, getThreadStatusReport({
    agentLine, subdir, isActive, isSleeping: !isActive && getResumableSessionId(key) !== null, workDir, model, effort: effortView?.level ?? null, effortNextStart: effortView?.nextStartLevel ?? null, startedAt, runtime, account,
    workers: getTopicWorkers(key),
    nowMs,
    view: formatTopicView(state.getDisplayPrefs(key).view),
    timezone,
    timezoneNow: formatZoneNow(timezone, nowMs),
  }));
}, { isTalkerAllowed: true });

/** The `/language` argument: the first token, lower-cased (locale codes are case-insensitive). */
function getLanguageCommandArg(parsed: InboundCommand): string {
  return (parsed.args[0] ?? '').toLowerCase();
}

command(['language', 'lang'], async (ctx, key, parsed) => {
  const chatId = getTelegramChatId(key);
  const locales = localeCodes.join(', ');
  const arg = getLanguageCommandArg(parsed);

  if (arg === 'auto' || arg === 'reset') {
    await state.setChatLocaleOverride(chatId, null);
    const resolved = getResolvedChatLocale(chatId, getTelegramLocale(ctx));
    await replyToThread(key, runWithLocale(resolved.locale, () => t('language.auto_success', { display: formatLanguageDisplay(resolved) })));
    return;
  }

  if (arg) {
    const locale = normalizeLocale(arg);
    if (!locale) {
      await replyToThread(key, t('language.invalid', { locale: arg, locales }));
      return;
    }
    await state.setChatLocaleOverride(chatId, locale);
    await replyToThread(key, runWithLocale(locale, () => t('language.set_success', { locale })));
    return;
  }

  const resolved = getResolvedChatLocale(chatId, getTelegramLocale(ctx));
  const override = state.getChatLocaleOverride(chatId);
  await replyToThread(
    key,
    t('language.status', { display: formatLanguageDisplay(resolved) }),
    buildLanguagePicker(override),
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
//  /timezone — the instance-wide operator timezone
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description The zone in effect right now: the stored `/timezone` pick, else
 * the host zone. Single read point so no call site re-derives the fallback.
 */
function getCurrentTimezone(): string {
  return getEffectiveTimezone(state.getTimezone());
}

/**
 * @description Apply a zone change end to end and render its confirmation.
 *
 * Order is load-bearing: persist → apply to the process → THEN recompute the
 * schedules. The recompute derives each job's next occurrence from the current
 * clock, so it must run after `process.env.TZ` has been re-based, or every job
 * would be re-based against the OLD zone.
 *
 * `null` resets to the host zone. The recompute deliberately goes through
 * {@link recomputeSchedulesForTimezoneChange} rather than the engine's
 * `rearmAll()`, which would read the now-stale stored `nextRunAt` values as
 * missed runs and fire catch-up announcements into every topic.
 */
async function applyTimezoneSelection(timezone: string | null): Promise<string> {
  await state.setTimezone(timezone);
  applyProcessTimezone(timezone);

  const recompute = schedulerEngine
    ? await recomputeSchedulesForTimezoneChange({
        store: state,
        engine: schedulerEngine,
        now: () => Date.now(),
      })
    : { recomputed: 0, removed: 0 };

  const zone = getEffectiveTimezone(timezone);
  const vars = { zone, now: formatZoneNow(zone, Date.now()), count: recompute.recomputed };
  const lines = [
    timezone === null ? t('timezone.auto_success', vars) : t('timezone.set_success', vars),
  ];
  // A fixed offset is a legitimate pick (Intl accepts it) but silently goes an
  // hour wrong across a DST boundary, so say so instead of rejecting it.
  if (timezone !== null && checkIsFixedOffsetZone(timezone)) {
    lines.push(t('timezone.fixed_offset_warning'));
  }
  return lines.join('\n');
}

/** The inline keyboard shape both `/timezone` picker levels produce. */
type TimezonePickerKeyboard = ReturnType<typeof buildTimezoneRegionPicker>;

/** Header + keyboard for the level-1 (regions) picker view. */
function buildTimezoneRegionView(): { text: string; keyboard: TimezonePickerKeyboard } {
  const zone = getCurrentTimezone();
  return {
    text: t('timezone.picker_regions', { zone, now: formatZoneNowWithDate(zone, Date.now()) }),
    keyboard: buildTimezoneRegionPicker(state.getTimezone()),
  };
}

/**
 * @description The `/timezone` argument, preserved VERBATIM (not lowercased,
 * unlike `/language`'s locale codes): zone names are canonicalized by `Intl`
 * downstream, and a fixed offset like `+04:00` has no case to normalize.
 */
function getTimezoneCommandArg(parsed: InboundCommand): string {
  return parsed.args[0] ?? '';
}

command('timezone', async (_ctx, key, parsed) => {
  const arg = getTimezoneCommandArg(parsed);

  if (arg.toLowerCase() === 'auto' || arg.toLowerCase() === 'reset') {
    await replyToThread(key, await applyTimezoneSelection(null));
    return;
  }

  if (arg) {
    const canonical = getCanonicalTimezone(arg);
    if (canonical === null) {
      await replyToThread(key, `${t('timezone.invalid', { zone: arg })}\n${t('timezone.usage')}`);
      return;
    }
    // `Intl` accepts an offset like `+05:30`, but `process.env.TZ` has no
    // spelling for it — applying it would leave the process on UTC while the
    // confirmation reported `+05:30`. Refuse rather than accept a no-op.
    if (!checkIsApplicableTimezone(canonical)) {
      await replyToThread(key, `${t('timezone.offset_unsupported', { zone: canonical })}\n${t('timezone.usage')}`);
      return;
    }
    await replyToThread(key, await applyTimezoneSelection(canonical));
    return;
  }

  const view = buildTimezoneRegionView();
  await replyToThread(key, view.text, view.keyboard);
});

// ═══════════════════════════════════════════════════════════════════════════════
//  /bind /unbind /where — thread ↔ subfolder binding (plan §11 Этап 4)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Persist a `key → subdir` binding and report the outcome.
 *
 * Shared by every way of binding a topic to a folder: the `/bind <subdir>` command, the `bind_<subdir>`
 * inline-callback, the picker's «create new folder» ({@link createAndBindFolder}), a topic `/topic` made
 * ({@link bindNewTopic}) and a topic the bot binds by its name ({@link autoBindTopicByName}), so all apply identical
 * validation, the same collision lookup (plan §11 Этап 4 — tell when other threads already use the same folder,
 * decision D7) and the same rebind side effects (the project warm-up, the schedules a rebind resumes).
 *
 * The topic's name rides on the binding for the thread-context preamble: the caller's `options.topicName`, else the one an
 * authorised user gave the topic while it was unbound ({@link getTrustedPendingTopicName}) — never a name only another
 * member gave, which would reach the agent unchecked.
 *
 * Returns `{ ok: true, subdir, sharedWith, sharedMore }` on success: `sharedWith` names every OTHER topic of THIS chat
 * bound to the folder — by its stored topic name, else by the link that opens it ({@link describeSharedTopic}); the topics of
 * other chats, and any of this chat that has neither a name nor a link to show, are only counted, `sharedMore`. There
 * is no acknowledgement text — the rich welcome ({@link sendBindingWelcome}) is the one message announcing the binding, and
 * it carries the shared-folder warning as a row when its caller passes `sharedWith` on (`/topic` does not: the person
 * asked for that folder). On failure `message` is the localised refusal. Callers post the outcome with
 * {@link replyToBindResult} or {@link sendBindingWelcome}.
 */
type ApplyBindingResult =
  | { ok: true;  subdir: string; sharedWith: SharedTopic[]; sharedMore: number }
  | { ok: false; message: string };

/**
 * @description How the welcome's shared-folder row writes `peerKey`, a topic of the SAME chat as the one being bound: by the
 * name stored on its binding, else by the link that opens it (a person can follow it; a session key means nothing to them).
 * The link is the numeric `t.me/c/…` form, which opens a topic for any member of the group. `null` for a topic that can be
 * neither named nor linked (a thread of a private chat, say) — it is only counted, never shown as an id.
 */
function describeSharedTopic(peerKey: SessionKey): SharedTopic | null {
  const name = state.getBinding(peerKey)?.topicName;
  const link = buildTopicLink({ chatId: getTelegramChatId(peerKey), username: null }, getTelegramThreadId(peerKey));
  if (name === undefined && link === null) return null;
  return { name, link: link ?? '' };
}

async function applyBinding(
  key: SessionKey,
  rawSubdir: string,
  options: { topicName?: string } = {},
): Promise<ApplyBindingResult> {
  let subdir: string;
  try {
    subdir = validateSubdir(ENV.workRoot, rawSubdir);
  } catch (e) {
    let msg: string;
    if (e instanceof BindError) {
      msg = formatBindErrorMessage(e, rawSubdir);
    } else {
      msg = `❌ ${e instanceof Error ? e.message : String(e)}`;
    }
    return { ok: false, message: msg };
  }

  // Collision warning: one folder may host several threads (D7), but the
  // user should know they're about to join an existing workspace rather
  // than start a fresh one.
  const peers = state.listKeysForSubdir(subdir).filter(k => checkIsTelegramKey(k) && keyToString(k) !== keyToString(key));
  const topicName = options.topicName ?? getTrustedPendingTopicName(pendingTopicNames.get(keyToString(key)), Date.now(), PENDING_TOPIC_NAME_TTL_MS);
  await state.setBinding(key, subdir, topicName !== undefined ? { topicName } : {});
  // Bound: the set-aside name has done its part (an unbound topic is the only reader of it), and a «create new folder» wait
  // armed on a picker is over — the next plain message is nobody's folder name any more.
  const boundKey = keyToString(key);
  pendingTopicNames.delete(boundKey);
  awaitingFolderName.delete(boundKey);
  bindPickerMessageIds.delete(boundKey);
  warmTodoProjects();

  // Only topics of THIS chat are named: a member of one group is not told what another group (or a private chat) calls its
  // topics. The rest — and a topic of this chat that can be neither named nor linked — are counted.
  const sharedWith: SharedTopic[] = [];
  let sharedMore = 0;
  for (const peerKey of peers) {
    const described = peerKey.space === key.space ? describeSharedTopic(peerKey) : null;
    if (described === null) sharedMore += 1;
    else sharedWith.push(described);
  }

  // Rebind resume (S8): a thread that was unbound paused its schedules; binding
  // it again (this thread, possibly a different folder) resumes them. Best
  // effort — a folder pick must succeed even if the resume bookkeeping hiccups.
  await resumeThreadSchedulesOnRebind(key).catch((e) =>
    console.warn(`[scheduler] resume-on-rebind failed for ${keyToString(key)}:`, e),
  );

  return { ok: true, subdir, sharedWith, sharedMore };
}

/**
 * @description Answer a bind attempt in the topic: the refusal's message, or — once bound — the rich welcome, the one
 * message announcing the binding (with the shared-folder row when other topics use the folder, and whatever else the
 * caller knows of this bind: `notes`). Shared by `/bind <subdir>`, the `bind_<subdir>` picker button and the picker's
 * «create new folder».
 */
async function replyToBindResult(key: SessionKey, result: ApplyBindingResult, notes: BindingWelcomeNotes = {}): Promise<void> {
  if (!result.ok) {
    await replyToThread(key, result.message);
    return;
  }
  await sendBindingWelcome(key, result.subdir, { ...notes, sharedWith: result.sharedWith, sharedMore: result.sharedMore });
}

/**
 * @description The `/bind` picker is one-shot (§ Inline keyboards): once a folder is bound through it — or the topic left its
 * folder from it — the message is deleted, since its text («not bound, pick from the list», «currently bound: …») is no
 * longer true and the welcome replaces it; a stale tap cannot rebind the topic either. A pick that bound nothing never gets
 * here, and paging or the create-folder prompt leave the picker alone. A message that stayed ({@link deleteThreadMessage}
 * resolved `false`: older than 48 hours, say) loses at least its buttons.
 */
async function removeBindPicker(key: SessionKey, pickerMessageId: number): Promise<void> {
  openBindMessages.forget(keyToString(key), pickerMessageId);
  // A message that is gone has no buttons to strip (and Telegram would only answer «not found»).
  if (await deleteThreadMessageDetailed(key, pickerMessageId) === 'stayed') await editThreadKeyboard(key, pickerMessageId, null, 'bind');
}

/**
 * @description Delete every message still open in the topic that offers a bind or asks for a folder's name — each `/bind`
 * picker (every plain message in an unbound topic posted another), the «not bound» replies, the «send the folder name»
 * prompt — once the topic is bound or has left its folder, whichever way that happened (a tap, a typed `/bind <folder>`, the
 * bot's own auto-bind, a leave): their text is no longer true, and a tap on a stale one would rebind the topic. A message
 * the bot has no record of (sent before a restart) is not touched.
 *
 * Every one of them is held first ({@link BindPickerClaims.retire}, outside the limited claim list), so a tap is refused
 * whatever becomes of its message; the hold is let go of only for the ones with nothing left to tap. ONE bulk call deletes them
 * (each single delete is a paced send, and there can be dozens). A message too old for Telegram to delete loses its buttons
 * instead, and so does every one of a bulk call Telegram refused — no delete per picker — but only the newest `keyboardStripsPerSweepLimit` of them; the
 * older rest keeps its buttons, refused by the hold (`sweepOpenBindMessages`). The hold lives in memory: after a restart such a
 * picker works again. Never rejects: the callers that do not wait for it ({@link sendBindingWelcome}) have nothing to catch.
 */
async function closeOpenBindMessages(key: SessionKey): Promise<void> {
  try {
    await sweepOpenBindMessages(openBindMessages.take(keyToString(key)), Date.now(), {
      retire: (messageId) => bindPickerClaims.retire(key, messageId),
      unretire: (messageId) => bindPickerClaims.unretire(key, messageId),
      deleteMessages: (messageIds) => deleteThreadMessages(key, messageIds),
      removeKeyboard: (messageId) => editThreadKeyboard(key, messageId, null, 'bind'),
    });
  } catch (e) {
    console.warn(`[bind] closing the open pickers of ${keyToString(key)} failed:`, e);
  }
}

/** Remove the buttons of the topic's earlier welcomes (the newest few; see `stripStaleKeyboards`). Never rejects. */
async function stripWelcomeKeyboards(key: SessionKey, messageIds: readonly number[]): Promise<void> {
  await stripStaleKeyboards(messageIds, (messageId) => editThreadKeyboard(key, messageId, null, 'welcome'));
}

/**
 * @description The ports the status line's CLEARING runs over — shared by the scheduler's delivery (a failed run, a topic that
 * stopped showing the stream, the final run) and by the unbind pause, so the one `clearCheckStatusLine` works the same from both.
 * The delete is best effort (`deleteThreadMessage` never rejects: a message that is gone or too old to delete stays).
 */
const checkStatusLinePorts: Pick<ScheduleDeliveryDeps, 'recordStatusLine' | 'deleteMessage'> = {
  recordStatusLine: (jobId, line) => recordCheckStatusLine(state, jobId, line),
  deleteMessage: async (threadKeyStr, messageId) => {
    await deleteThreadMessage(keyFromString(threadKeyStr), messageId);
  },
};

/** @description The `/unbind` wiring of `pauseSchedulesOnUnbind` (`scheduler/unbindPause.ts`, which holds the policy) over the shared status-line ports. */
async function pauseThreadSchedulesOnUnbind(key: SessionKey): Promise<number> {
  return pauseSchedulesOnUnbind(
    {
      store: state,
      disarmJob: (jobId) => schedulerEngine?.disarmJob(jobId),
      statusLinePorts: checkStatusLinePorts,
      announcePaused: (count) => replyToThread(key, t('schedule.pausedUnbound', { count })),
    },
    key,
  );
}

/**
 * @description The scheduler's ports for resuming a conversation's unbound-paused jobs (`scheduler/rebindResume.ts`);
 * `announceResumed` is the platform's way of saying so.
 */
function createRebindResumePorts(announceResumed: (count: number) => Promise<void>): RebindResumePorts {
  return {
    listThreadSchedules: (key) => state.getThreadSchedules(key),
    removeSchedule: (jobId) => state.removeSchedule(jobId),
    upsertSchedule: (record) => state.upsertSchedule(record),
    armJob: (record) => schedulerEngine?.armJob(record),
    disarmJob: (jobId) => schedulerEngine?.disarmJob(jobId),
    announceResumed,
    now: () => Date.now(),
  };
}

/**
 * @description Resume the schedules paused for `'unbound'` on `key` when its topic is rebound (S8), with ONE notice in the
 * topic carrying the resumed count (`scheduler/rebindResume.ts`).
 */
async function resumeThreadSchedulesOnRebind(key: SessionKey): Promise<void> {
  await resumeSchedulesPausedForUnbound(
    createRebindResumePorts((count) => replyToThread(key, t('schedule.resumedRebind', { count })).then(() => undefined)),
    key,
  );
}

/**
 * @description Resume the jobs a tracker conversation's fire paused for a folder it could not use, once a request of the issue
 * finds the folder usable again — what `/bind` does in a topic. The bot posts nothing on an issue: the resume is one log line.
 */
async function resumeTrackerSchedulesOnRebind(key: SessionKey): Promise<void> {
  await resumeSchedulesPausedForUnbound(
    createRebindResumePorts(async (count) => {
      console.log(`[scheduler] ${count} job(s) of ${keyToString(key)} resumed: its folder is usable again`);
    }),
    key,
  );
}

/**
 * @description Arm a thread's await-folder-name mode for the `/bind`
 * create-folder flow. Clears any other in-flight pick mode first so the
 * armed-mode branches in the text handler never overlap (only one armed
 * mode is active per thread at a time).
 */
function armFolderCreation(key: SessionKey, pickerMessageId: number | null): void {
  const kStr = keyToString(key);
  awaitingModelSelection.delete(kStr);
  awaitingSessionSelection.delete(kStr);
  // The `/topic` prompts are other readers of the next plain message.
  cancelTopicInput(key);
  // A stale pending question would otherwise consume the message AFTER the
  // folder name as an answer to the old (pre-rebind) agent question. Its message stays, closed as unanswered.
  retirePendingQuestionInBackground(key);
  awaitingFolderName.add(kStr);
  if (pickerMessageId !== null) bindPickerMessageIds.set(kStr, pickerMessageId);
}

/** Map a `validateNewFolderName` rejection to its localised reply. */
function mapNewFolderError(reason: NewFolderNameError): string {
  switch (reason) {
    case 'empty':         return t('bind.create_empty');
    case 'separator':     return t('bind.create_separator');
    case 'dot_segment':   return t('bind.create_dot_segment');
    case 'hidden':        return t('bind.create_hidden');
    case 'invalid_chars': return t('bind.create_invalid_chars');
    default:              return t('bind.create_empty');
  }
}

/**
 * @description Create a new folder under WORK_ROOT from a user-typed name:
 * validate the name first (no traversal/slashes/dots), then `mkdir` (recursive:
 * an already-existing folder is fine — the caller just uses it, and says so in its
 * own way: `alreadyExisted`). A refusal or a filesystem failure is reported to
 * `key`'s topic here; the outcome says which, so the caller knows whether a retry
 * is still wanted (`invalid`) or not (`failed`).
 */
async function createWorkFolder(key: SessionKey, rawName: string): Promise<WorkFolderResult> {
  const validated = validateNewFolderName(rawName);
  if (!validated.ok) {
    await replyToThread(key, mapNewFolderError(validated.reason));
    return { outcome: 'invalid' };
  }

  const targetPath = path.join(ENV.workRoot, validated.name);
  const alreadyExisted = fs.existsSync(targetPath);
  try {
    dataDirFs.mkdirSync(targetPath, { recursive: true });
  } catch (e) {
    await replyToThread(key, t('bind.create_failed', {
      error: e instanceof Error ? e.message : String(e),
    }));
    return { outcome: 'failed' };
  }

  // Folder freshly on disk → the cached subdir list is stale; drop it so the
  // next picker render includes the new folder.
  subdirCache.clear();

  return { outcome: 'ready', subdir: validated.name, alreadyExisted };
}

/**
 * @description Create a new folder under WORK_ROOT from a user-typed name and
 * bind the thread to it ({@link createWorkFolder}), routing through
 * `applyBinding` for the same containment/symlink defence + welcome stack the
 * picker uses.
 *
 * Returns `{ ok }` so the caller knows whether to disarm the await-name mode:
 * an invalid name keeps the thread armed for a retry; success or a real
 * filesystem failure disarms it.
 */
async function createAndBindFolder(key: SessionKey, rawName: string): Promise<{ ok: boolean }> {
  const kStr = keyToString(key);
  // Read before the bind: a bind drops it (and the wait) itself; deleted below for a refused one, which does not.
  const pickerMessageId = bindPickerMessageIds.get(kStr) ?? null;
  let isNameRefused = false;
  // The picker this name was asked on is held from BEFORE the folder is made, for the whole bind, like a tap on a folder holds
  // it: a tap on it that lands behind the typed name is told the picker was used instead of binding the topic a second time, and
  // a name that arrives when a tap already holds the picker makes no (empty) folder — it is told so, not dropped in silence.
  const run = await bindPickerClaims.runClaimed(key, pickerMessageId, async () => {
    const folder = await createWorkFolder(key, rawName);
    if (folder.outcome === 'invalid') {
      isNameRefused = true;
      return false;
    }
    if (folder.outcome === 'failed') return false;

    const result = await applyBinding(key, folder.subdir);
    bindPickerMessageIds.delete(kStr);
    if (result.ok && pickerMessageId !== null) await removeBindPicker(key, pickerMessageId);
    await replyToBindResult(key, result, { isExistingFolder: folder.alreadyExisted });
    return result.ok;
  });
  if (run === 'busy') await replyToThread(key, t('cb.bind_picker_used'));
  return { ok: !isNameRefused };
}

/**
 * @description Bind a topic the bot has just created (`/topic`) to `subdir` and greet it with the usual binding welcome:
 * the folder's stats and the start buttons. No agent starts by itself: it is started there as in any bound topic. The welcome's
 * shared-folder row is left out (`sharedWith` is not passed on): it would warn of what the person just asked for. The topic's name
 * rides on the binding for the thread-context preamble. Resolves why it could not bind, `null` once it is bound.
 */
async function bindNewTopic(key: SessionKey, subdir: string, topicName: string): Promise<string | null> {
  const result = await applyBinding(key, subdir, { topicName });
  if (!result.ok) return result.message;
  await sendBindingWelcome(key, result.subdir);
  return null;
}

/**
 * @description Bind a topic the bot matched to the folder `subdirName` by the topic's own name, and welcome it. It goes
 * through {@link applyBinding} like every other bind (validation, the schedules a rebind resumes, the collision lookup), so
 * the welcome says why the bot did it AND names the topics already on the folder. The topic's name rides on the binding for
 * the thread-context preamble. Resolves whether the topic is bound: a refused folder is only logged, and the caller falls
 * back to the folder picker.
 */
async function autoBindTopicByName(key: SessionKey, subdirName: string, topicName: string): Promise<boolean> {
  const result = await applyBinding(key, subdirName, topicName ? { topicName } : {});
  if (!result.ok) {
    console.warn(`[auto-bind] "${subdirName}" refused for ${keyToString(key)}: ${result.message}`);
    return false;
  }
  await sendBindingWelcome(key, result.subdir, { isAutoBound: true, sharedWith: result.sharedWith, sharedMore: result.sharedMore });
  return true;
}

command('bind', async (_ctx, key, parsed) => {
  if (checkIsGeneral(key)) {
    await replyToThread(key, t('bind.in_general'));
    return;
  }
  // Collapse internal whitespace runs so `/bind   foo` works the same as
  // `/bind foo` and we don't end up looking for a literal "foo  bar"
  // directory because the user double-tapped space.
  const parts = parsed.args;
  const arg = parts.join(' ');
  if (!arg) {
    // Show where the topic points now, so the picker message itself answers
    // "what am I bound to?" without a separate /where.
    const binding = state.getBinding(key);
    const currentLine = binding
      ? t('bind.current', { subdir: binding.subdir })
      : t('bind.current_none');
    const usage = `${currentLine}\n\n${t('bind.usage')}`;
    const subdirs = listAvailableSubdirs(ENV.workRoot);
    // Always show the keyboard — even with zero subdirs it carries the
    // «create new folder» button, which is the only way to bootstrap a folder
    // from an empty WORK_ROOT without the slash form. When already bound it
    // also carries the «leave current dir» button (the folded-in /unbind).
    await replyToThread(key, usage, buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!binding));
    return;
  }
  await replyToBindResult(key, await applyBinding(key, arg));
});

/**
 * @description Unbind a thread from its folder: stop any live session, drop the
 * pinned banner, release persisted session ids, pause the thread's schedules,
 * then wipe the binding. Shared by the `/bind` picker's «leave current dir»
 * button (the old `/unbind` command was folded into it). Safe to call only on a
 * BOUND, non-General topic — the leave button only renders there. `ending` is the
 * tap's hold on the conversation, taken ahead of its toast (review 24 #1).
 */
async function unbindThread(key: SessionKey, ending: ConversationEnding): Promise<void> {
  // Mark this thread as in-flight unbinding so the adapter's synchronous
  // `stopped` event doesn't race us and re-pin a stale "idle" banner over
  // the message we're about to delete.
  const kStr = keyToString(key);
  unbindingKeys.add(kStr);
  // Leaving the folder ends the conversation's work: its open requests close, a person whose words the agent never read told (review 26
  // #2) — read now, ahead of the stop.
  cancelEndingConversationRequests(key);
  // Refused until the binding is gone, past the hold's transition: a post that waited (`waitForConversationChange`) then meets an unbound
  // topic and pauses its job, instead of starting a fresh agent in the folder being left (review 27 nit 4).
  const stopRefusingMessages = conversationEndings.refuseMessages(key);
  try {
    // Order matters: drop the pin FIRST (while binding.pinnedStatusMessageId
    // is still readable), then stop the session, then wipe the binding.
    await clearPinnedStatus(key);

    // A question still on screen ends here with its «not answered» note: the stop below is reported only after the process
    // is gone (json-stream stops in the background), by which time the teardown has cleared the question's state and the
    // report finds nothing to close — the buttons would stay, dead, with no note.
    if (pendingQuestions.has(kStr)) await retirePendingQuestion(key);

    // Stop any running session before discarding the binding so we don't leave
    // an orphan tmux/SSE stream pointing at a directory we no longer track. As the
    // conversation's one transition, after a re-spawn: a start, a resume or a
    // re-spawn in flight is over first, so none brings a process back for the
    // conversation released here (review 22, own pass). Held as ending it since the
    // tap, ahead of the toast, the unpin and the question's retirement above: a stop
    // queued ahead drops what it held (review 23 #1, review 24 #1). The stop is waited
    // for, so nothing queued behind writes into a process still exiting (review 23 nit 4).
    await ending.run(async () => {
      const adapter = getThreadAdapter(key);
      if (adapter.checkIsActive(key)) {
        // Close any still-pending OpenCode question on the server BEFORE stopping
        // the session — a stopped session can't accept the reject, and an
        // unrejected question re-surfaces on the next reattach. No-op for Claude /
        // no pending question.
        adapter.rejectQuestion?.(key);
        try {
          if (adapter.stopSessionAndWait) await adapter.stopSessionAndWait(key);
          else adapter.stopSession(key);
        } catch (e) {
          console.warn(`[unbind] stopSession failed for ${kStr}:`, e);
        }
      }
      // Release persisted session ids too — otherwise re-binding this thread
      // later + a bot restart would resurrect the old session the user unbound.
      await releaseConversationIds(key);
    });
    // Pause this thread's schedules BEFORE dropping the binding: a fire against
    // an unbound topic can't deliver, so the jobs park (paused + disarmed) and
    // the next /bind resumes them. `removeBinding` only touches bindings/agents/
    // messages — schedules are their own collection and survive (S8).
    await pauseThreadSchedulesOnUnbind(key).catch((e) =>
      console.warn(`[scheduler] pause-on-unbind failed for ${kStr}:`, e),
    );
    // The topic leaves the status marks: the owner's own name goes back while the binding still knows it.
    await topicIndicator.restoreBaseName(key);
    topicIndicator.forgetTopic(key);
    await state.removeBinding(key);
    clearInMemoryThreadState(key);
    await replyToThread(key, t('thread.unbound'));
  } finally {
    stopRefusingMessages();
    unbindingKeys.delete(kStr);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  /ls /list — General-scoped info (plan §11 Этап 4)
// ═══════════════════════════════════════════════════════════════════════════════

// `/ls` is intentionally available in topical threads too — there's no
// security reason to refuse, and it's handy when the user wants to see
// siblings before running /bind.
command('ls', async (_ctx, key) => {
  const subdirs = listAvailableSubdirs(ENV.workRoot);
  if (subdirs.length === 0) {
    await replyToThread(key, t('ls.empty'));
    return;
  }
  const body = subdirs.map(s => `• \`${s}\``).join('\n');
  await replyToThread(
    key,
    `${t('ls.header', { workRoot: ENV.workRoot })}\n${body}`,
    { parse_mode: 'Markdown' },
  );
});

/**
 * @description Iterate the bindings, sort them deterministically and resolve
 * each thread's display label + activity. Shared between `/list` and the
 * General-scoped branch of `/status` so adapter-resolution safety and
 * sort/render rules stay aligned.
 *
 * `getAdapter(agent.name)` *throws* on unknown adapter names — the same
 * binding may have been persisted with an adapter that has since been
 * renamed or removed, so we wrap the lookup defensively and fall back to
 * the stored name. Without this, the very first stale binding crashes the
 * whole report (review CRITICAL #1).
 */
interface BindingRow {
  key: SessionKey;
  subdir: string;
  closed: boolean;
  agentLabel: string;
  isActive: boolean;
  /** The workers the topic's agent watches that still run (`getTopicWorkers`). */
  workerCount: number;
}

function collectBindingRows(): BindingRow[] {
  // `/list` names Telegram topics; another platform's binding has no topic id.
  const bindings = getTelegramConversations(state.listBindings());
  bindings.sort((a, b) => getTelegramThreadId(a.key) - getTelegramThreadId(b.key));
  return bindings.map(({ key: k, data }) => {
    const agent = state.getAgent(k);
    let agentLabel = '—';
    if (agent?.name) {
      try { agentLabel = getAdapter(agent.name).label; }
      catch { agentLabel = agent.name; }
    }
    let isActive = false;
    if (agent) {
      try { isActive = getThreadAdapter(k).checkIsActive(k); }
      catch { /* keep false */ }
    }
    return {
      key: k,
      subdir: data.subdir,
      closed: data.closed === true,
      agentLabel,
      isActive,
      workerCount: getTopicWorkers(k).count,
    };
  });
}

function formatBindingStatus(row: BindingRow): string {
  return formatBindingRowState({ isClosed: row.closed, isActive: row.isActive, workerCount: row.workerCount });
}

command('list', async (_ctx, key) => {
  const rows = collectBindingRows();
  if (rows.length === 0) {
    await replyToThread(key, t('list.empty'));
    return;
  }
  const body = rows.map(r => {
    if (r.closed) {
      return t('list.row_closed', {
        threadId: getTelegramThreadId(r.key), subdir: r.subdir, agent: r.agentLabel,
      });
    }
    return t('list.row', {
      threadId: getTelegramThreadId(r.key),
      subdir: r.subdir,
      agent: r.agentLabel,
      status: formatBindingStatus(r),
    });
  }).join('\n');
  await replyToThread(
    key,
    `${t('list.header', { count: rows.length })}\n${body}`,
    { parse_mode: 'Markdown' },
  );
});

/**
 * @description `/new` — stop the thread's current agent
 * session and immediately start a fresh one in the SAME topic with the SAME
 * adapter. The old session is RELEASED (not deleted): its transcript stays on
 * disk so it's still resumable via `/sessions`, but a bot restart won't
 * auto-reattach it. Unlike `/quit` + `/claude`, this is one tap and keeps the
 * thread's chosen backend.
 *
 * Guards mirror `handleStartCommand`: General has no binding/agent, so it just
 * hints; an unbound topic gets the standard bind-required reply.
 */
command('new', async (_ctx, key) => {
  if (checkIsGeneral(key)) {
    await replyToThread(key, t('new.general_hint'));
    return;
  }
  if (!state.getBinding(key)) {
    await replyToThread(key, t('thread.bind_required'));
    return;
  }
  // A fresh session does not know the old one's requests: they close, a person whose words the agent never read told (review 26 #2).
  cancelEndingConversationRequests(key);
  // Release the current session (sweep + clear ids) via `releaseThreadSession`.
  // The fresh start below uses the thread's current adapter, so we keep the
  // adapter selection untouched. Both as the conversation's one transition: an idle stop under way ends first — dropping what it held,
  // the person told, since this command holds the conversation as ending (review 25 nit 6) —, and no ensure starts a second session beside
  // this one.
  // `startAgentSession` handles startup buffering, the typing-loader boot, and
  // the preamble-marker reset. It returns `''` for a self-greeting agent (Claude
  // prints its own banner) — show a notice only for a non-empty ready text.
  // Held as ending the conversation while it waits: a stop under way drops what it held instead of resuming the old conversation (review
  // 21 nit 4); a person's message is refused until the fresh start is over (review 25 #1).
  const msg = await startFreshSessionForNew(key);
  if (msg) await replyToThread(key, msg);
});

/** `/new`'s release and fresh start, as the conversation's one transition, the conversation held as ending until that transition begins. */
function startFreshSessionForNew(key: SessionKey): Promise<string> {
  return conversationEndings.hold(key).run(async () => {
    await releaseThreadSession(key);
    return startAgentSession(key);
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  /whoami /version /help /status (global) — debug & onboarding
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Best-effort version probe for an external CLI.
 *
 * `execFile` is used (not `exec`) to avoid shell expansion of the argument
 * list — the binary name comes from configuration but the arg is constant.
 * 1500ms is enough for any reasonable `--version` call and short enough to
 * keep `/version` responsive when a binary hangs (e.g. opencode autostart
 * during a transient netfail).
 */
async function getCliVersion(cmd: string, args: string[] = ['--version']): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 1500 });
    const out = (stdout || stderr || '').split('\n')[0].trim();
    return out || t('version.unknown');
  } catch {
    return t('version.unknown');
  }
}

command('version', async (_ctx, key) => {
  // The version this process STARTED as, read once at boot by the updater's runtime: an in-place install rewrites package.json
  // under a running bot, and the new number must not show before the restart that makes it true.
  const updateStatus = updateEngine?.getStatus();
  const botVersion = updateStatus?.running.version ?? t('version.unknown');
  const offer = updateStatus?.offer;
  const availableUpdate = offer && offer.action !== 'skipped' && offer.action !== 'needsNode' ? offer.target : null;

  const [tmuxV, claudeV, opencodeV] = await Promise.all([
    getCliVersion('tmux', ['-V']),
    getCliVersion('claude'),
    getCliVersion('opencode'),
  ]);

  const report = t('version.report', {
    bot: botVersion,
    node: process.version,
    tmux: tmuxV,
    claude: claudeV,
    opencode: opencodeV,
  });
  await replyToThread(key, availableUpdate === null ? report : `${report}\n${t('version.updateAvailable', { version: availableUpdate })}`, {
    parse_mode: 'Markdown',
  });
});

command('whoami', async (ctx, key) => {
  const userId = ctx.from?.id ?? 0;
  // Per-chat authority is the single source of truth now (owner for a DM chat,
  // the served group's admins for the group chat); the speaker gate already
  // encodes the surface gate, so no extra group-id clause is needed. A talker is
  // told what they are here: allowed to talk in THIS topic, nothing more.
  const speaker = await authoriseTopicSpeaker(ctx);
  const allowed = speaker?.role === 'talker' ? t('access.whoamiTalkerRole') : speaker ? 'yes' : 'no';
  const binding = state.getBinding(key);
  await replyToThread(
    key,
    t('whoami.report', {
      userId,
      chatId: getTelegramChatId(key),
      threadId: getTelegramThreadId(key),
      allowed,
      binding: binding ? `\`${binding.subdir}\`` : t('whoami.binding_unbound'),
    }),
    { parse_mode: 'Markdown' },
  );
}, { isTalkerAllowed: true });

/**
 * @description Re-point the bot to the forum supergroup this command was
 * sent in. Registered raw (not via the group-gated `command()` wrapper) so
 * it can switch the bot from one group to another. Refused when the id is
 * locked by `ALLOWED_GROUP_ID` env. Who may pair is `getPairingRefusal`'s rule:
 * with an owner set, only the owner; without one, once a group is served,
 * only that group's creator — never merely an administrator of the new group,
 * which whoever made it is.
 */
bot.command('pair', async (ctx, next) => {
  // A forwarded `/pair` is somebody else's words: it re-points the bot to no group, and it is not swallowed either —
  // it goes on to the text handler, which hands it to the agent under its mark like any other forwarded text.
  if (checkIsTelegramForward(ctx.message)) return next();
  const userId = ctx.from?.id;
  if (!userId) return;

  // A private chat has no group to pair. Reply with the DM hint only to the
  // owner (a resolvable DM key); any other private chat stays silent so foreign
  // DMs get nothing. Group chats fall through to the real pairing logic — so in
  // `both` the group can still be (re)paired via /pair from inside it.
  if (ctx.chat?.type === 'private') {
    const dmKey = getThreadKey(ctx);
    if (dmKey) await replyToThread(dmKey, t('pair.dm')).catch(() => {});
    return;
  }

  const routeChat = getRouteChat(ctx);
  const fallbackThreadId =
    ctx.message && 'message_thread_id' in ctx.message ? ctx.message.message_thread_id : undefined;
  const replyKey: SessionKey =
    getThreadKey(ctx) ??
    makeTelegramKey(ctx.chat?.id ?? routeChat?.id ?? 0, fallbackThreadId ?? GENERAL_THREAD_ID);

  if (isGroupLockedByEnv) {
    await replyToThread(replyKey, t('pair.locked')).catch(() => {});
    return;
  }
  if (!routeChat || routeChat.type !== 'supergroup' || !routeChat.is_forum) {
    await replyToThread(replyKey, t('pair.only_forum')).catch(() => {});
    return;
  }
  const refusal = await getPairingRefusalFor(userId, routeChat.id);
  if (refusal !== null) {
    console.warn(`[pair] refused /pair from chat ${routeChat.id} user ${userId} (${refusal})`);
    await replyToThread(replyKey, t(pairingRefusalTextKeys[refusal])).catch(() => {});
    return;
  }

  effectiveGroupId = routeChat.id;
  await state.setPairedGroupId(routeChat.id);
  await state.dropTopicTalkersOfOtherChats(routeChat.id);
  adminCache.invalidate();
  console.log(`[pair] re-paired to forum supergroup ${routeChat.id} via /pair`);
  const key = getThreadKey(ctx) ?? makeTelegramKey(routeChat.id, GENERAL_THREAD_ID);
  await replyToThread(key, t('pair.success', { groupId: routeChat.id }));
});

command('help', async (ctx, key) => {
  // A talker is shown what they may do — talk to the agent and four commands — never the admin command list.
  if ((await authoriseTopicSpeaker(ctx))?.role === 'talker') {
    await replyToThread(key, t('access.helpTalker'));
    return;
  }
  if (checkIsGeneral(key)) {
    await replyToThread(key, t('help.general'), { parse_mode: 'Markdown' });
    return;
  }
  const binding = state.getBinding(key);
  if (!binding) {
    const subdirs = listAvailableSubdirs(ENV.workRoot);
    const extra = buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!state.getBinding(key));
    await replyToThread(key, t('help.thread_unbound'), {
      parse_mode: 'Markdown',
      ...(extra ?? {}),
    });
    return;
  }
  await replyToThread(
    key,
    t('help.thread_bound', { subdir: binding.subdir }),
    { parse_mode: 'Markdown' },
  );
}, { isTalkerAllowed: true });

// ═══════════════════════════════════════════════════════════════════════════════
//  Rich binding welcome (plan §20.5) — folder stats + start-agent keyboard
// ═══════════════════════════════════════════════════════════════════════════════

interface BindingStats {
  claudeMdSize: string | null;
  mcpServerCount: number | null;
  gitBranch: string | null;
  gitClean: boolean | null;   // null = no git repo
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** How long one git read of the bind's welcome may take: a slow repository only loses its row. */
const bindingGitTimeoutMs = 1500;

/**
 * @description Collect a short factual summary of a bound project folder for
 * the welcome message — what onboarding context Claude would actually pick
 * up (CLAUDE.md), what MCP servers are configured at the project level, and
 * what git state the folder is in. Every probe is best-effort: a missing
 * file or non-git folder just means the corresponding row is dropped from
 * the welcome.
 */
async function getBindingStats(workDir: string): Promise<BindingStats> {
  const out: BindingStats = {
    claudeMdSize: null,
    mcpServerCount: null,
    gitBranch: null,
    gitClean: null,
  };

  try {
    const stat = fs.statSync(path.join(workDir, 'CLAUDE.md'));
    if (stat.isFile()) out.claudeMdSize = formatBytes(stat.size);
  } catch { /* no CLAUDE.md */ }

  try {
    const raw = fs.readFileSync(path.join(workDir, '.mcp.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers) {
      out.mcpServerCount = Object.keys(parsed.mcpServers).length;
    }
  } catch { /* no .mcp.json or invalid */ }

  // `git` is only inspected if `.git` is present — avoids spawning the
  // binary on every /bind, and dodges sub-second `git status` runs for big
  // monorepos.
  try {
    fs.accessSync(path.join(workDir, '.git'));
  } catch { return out; }

  // The folder's git configuration is the agent's to write: `runGitInAgentFolder` runs git without the bot's secrets.
  out.gitBranch = (await runGitInAgentFolder(workDir, ['symbolic-ref', '--short', 'HEAD'], bindingGitTimeoutMs)) || 'HEAD';
  const status = await runGitInAgentFolder(workDir, ['status', '--porcelain'], bindingGitTimeoutMs);
  if (status !== null) out.gitClean = status.length === 0;

  return out;
}

/**
 * @description Inline keyboard offering one-tap entry into the freshly bound
 * thread. The buttons reuse existing callback handlers (`agent_*` and
 * `resume_*`) so the routes stay single-sourced; resume is included as a
 * shortcut to the picker view.
 */
function buildStartAgentKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('▶️ Claude', 'agent_claude'),
      Markup.button.callback('▶️ OpenCode', 'agent_opencode'),
    ],
    [Markup.button.callback('📋 Resume…', 'open_sessions')],
  ]);
}

/**
 * @description What a binding's welcome says besides the folder's facts. `isAutoBound`: the bot bound the topic by
 * itself because its name matches the folder. `isExistingFolder`: the folder was there when «create new folder» asked for it.
 * `sharedWith`: the other topics of this chat bound to the same folder ({@link describeSharedTopic}); `sharedMore`: how many more are only counted.
 */
interface BindingWelcomeNotes {
  isAutoBound?: boolean;
  /** «Create new folder» was given the name of a folder that already existed. */
  isExistingFolder?: boolean;
  sharedWith?: readonly SharedTopic[];
  /** How many more topics are on the folder too and are only counted: those of OTHER chats, and any here with nothing to show. */
  sharedMore?: number;
}

/**
 * @description Compose and send the rich post-bind welcome described in
 * plan §20.5: header with the bound subdir, the optional rows (why it was bound
 * when the bot did it by itself, that the folder was there already, CLAUDE.md /
 * .mcp.json / git, which other topics use the folder), and an inline keyboard to start an agent. It is the ONE
 * message every way of binding leaves in the topic. Falls back gracefully when
 * stats can't be probed.
 */
async function sendBindingWelcome(key: SessionKey, subdir: string, notes: BindingWelcomeNotes = {}): Promise<void> {
  // The welcomes this topic got before are outdated the moment this one goes out: their buttons would act on the CURRENT folder.
  const outdatedWelcomeIds = openWelcomeMessages.take(keyToString(key)).map((entry) => entry.messageId);

  // Pin the status banner first so the user sees it land near the top of
  // the thread before the slower stats probe finishes. Fire-and-forget —
  // a failed pin (missing permissions, closed topic) just logs a warning
  // and never blocks the welcome flow.
  updatePinnedStatus(key).catch(err =>
    console.warn(`[pinned] initial pin for ${keyToString(key)} failed:`, err),
  );

  const workDir = path.join(ENV.workRoot, subdir);
  let stats: BindingStats;
  try {
    stats = await getBindingStats(workDir);
  } catch {
    stats = { claudeMdSize: null, mcpServerCount: null, gitBranch: null, gitClean: null };
  }

  const lines: string[] = [t('binding.welcome.header', { subdir })];
  if (notes.isAutoBound) lines.push(t('binding.welcome.auto_bound'));
  if (notes.isExistingFolder) lines.push(t('binding.welcome.existed'));
  if (stats.claudeMdSize) lines.push(t('binding.welcome.claude_md', { size: stats.claudeMdSize }));
  if (stats.mcpServerCount !== null) {
    lines.push(t('binding.welcome.mcp_json', { count: stats.mcpServerCount }));
  }
  if (stats.gitBranch) {
    const detail = stats.gitClean === null
      ? ''
      : stats.gitClean ? t('binding.welcome.git_clean') : t('binding.welcome.git_dirty');
    lines.push(t('binding.welcome.git', { branch: stats.gitBranch, detail }));
  } else if (fs.existsSync(path.join(workDir, '.git')) === false) {
    lines.push(t('binding.welcome.git_none'));
  }
  const sharedMore = notes.sharedMore ?? 0;
  if ((notes.sharedWith && notes.sharedWith.length > 0) || sharedMore > 0) {
    const moreLabel = sharedMore > 0 ? t('binding.welcome.sharedMore', { count: sharedMore }) : null;
    lines.push(t('binding.welcome.shared', { threads: formatSharedTopicList(notes.sharedWith ?? [], moreLabel) }));
  }
  // The list of people who may talk to the agent belongs to the TOPIC, not the folder: after a bind they reach the agent of the
  // folder it is bound to now — those on the topic's own list, on General's (group-wide) and the invited who have not written yet.
  const reachCount = state.getTopicReachCount(key, getGroupGeneralKey(key));
  if (reachCount > 0) lines.push(t('access.bindNote', { count: reachCount, subdir }));
  lines.push('');
  lines.push(t('binding.welcome.start_prompt'));

  const welcomeMessageId = await replyToThread(key, lines.join('\n'), {
    parse_mode: 'Markdown',
    ...buildStartAgentKeyboard(),
  });
  if (welcomeMessageId !== null) openWelcomeMessages.remember(keyToString(key), welcomeMessageId, Date.now());
  // Every bind ends in this welcome, so every bind sweeps here — after the welcome, and NOT waited for: what follows a bind
  // (an agent start) must not hang on the deletions and edits, which are paced sends.
  void stripWelcomeKeyboards(key, outdatedWelcomeIds);
  void closeOpenBindMessages(key);
}

// `open_sessions` callback wires the [📋 Resume…] button to the `/sessions`
// flow — same `handleSessionsList` helper the slash command calls into, so
// the picker source (list rendering + pick-mode arming) stays single-sourced.
bot.action('open_sessions', async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  await ctx.answerCbQuery();
  await handleSessionsList(key);
});

// ═══════════════════════════════════════════════════════════════════════════════
//  /doctor — self-diagnostics (plan §20.1)
// ═══════════════════════════════════════════════════════════════════════════════

async function checkCliPresent(cmd: string): Promise<boolean> {
  try {
    await execFileAsync(cmd, ['--version'], { timeout: 1500 });
    return true;
  } catch { return false; }
}

async function runDoctor(): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];

  // 0. Native Windows runs with limits (no tmux, no self-update restart, no hot mode, no local speech install).
  const nativeWindowsLine = getNativeWindowsDoctorLine(process.platform, t);
  if (nativeWindowsLine) lines.push(nativeWindowsLine);

  // 1. Bot admin permissions in the configured group.
  const groupId = getAllowedGroupId();
  let isBotAdmin = false;
  if (groupId === null) {
    lines.push({ status: 'warn', label: t('doctor.bot_admin'), hint: t('pair.not_paired') });
  } else try {
    const botId = bot.botInfo?.id ?? (await bot.telegram.getMe()).id;
    const member = await bot.telegram.getChatMember(groupId, botId);
    if (member.status === 'administrator') {
      isBotAdmin = true;
      lines.push({ status: 'ok', label: t('doctor.bot_admin') });
      lines.push({
        status: member.can_manage_topics ? 'ok' : 'fail',
        label: t('doctor.can_manage_topics'),
        hint: t('error.tg.perm.manage_topics'),
      });
      lines.push({
        status: member.can_delete_messages ? 'ok' : 'fail',
        label: t('doctor.can_delete_messages'),
        hint: t('error.tg.perm.delete'),
      });
      lines.push({
        status: member.can_pin_messages ? 'ok' : 'warn',
        label: t('doctor.can_pin_messages'),
        hint: t('doctor.pin_hint'),
      });
    } else {
      lines.push({
        status: 'fail',
        label: t('doctor.bot_admin'),
        hint: `current status: ${member.status}`,
      });
    }
  } catch (e) {
    lines.push({
      status: 'warn',
      label: t('doctor.bot_admin'),
      hint: t('doctor.no_admin_info'),
    });
  }

  // 2. Privacy mode — only a non-admin bot depends on it (`getPrivacyDoctorLine`). The Bot API doesn't expose the mode itself,
  //    but `getMe().can_read_all_group_messages === false` indicates it's on.
  try {
    const me = await bot.telegram.getMe();
    const privacyLine = getPrivacyDoctorLine({ isBotAdmin, canReadAllGroupMessages: me.can_read_all_group_messages }, t);
    if (privacyLine) lines.push(privacyLine);
  } catch { /* skip silently — covered by admin check above */ }

  // 3. WORK_ROOT.
  const subdirCount = listAvailableSubdirs(ENV.workRoot, 9999).length;
  lines.push({
    status: 'ok',
    label: t('doctor.workroot_subdirs', { workRoot: ENV.workRoot, count: subdirCount }),
  });

  // 4. DATA_DIR.
  lines.push({
    status: 'ok',
    label: t('doctor.datadir_path', { dataDir: path.dirname(state.stateFilePath) }),
  });

  // 5. CLI presence — informational, auto-install kicks in on first /claude
  //    or /opencode anyway.
  const [hasClaude, hasOpencode] = await Promise.all([
    checkCliPresent('claude'),
    checkCliPresent('opencode'),
  ]);
  lines.push({
    status: hasClaude ? 'ok' : 'warn',
    label: t('doctor.claude_installed'),
    hint: t('doctor.cli_missing'),
  });
  lines.push({
    status: hasOpencode ? 'ok' : 'warn',
    label: t('doctor.opencode_installed'),
    hint: t('doctor.cli_missing'),
  });

  // 6. State validity (and archive notice).
  const bindings = state.listBindings();
  const activeCount = bindings.filter(({ key: k }) => {
    try { return getThreadAdapter(k).checkIsActive(k); } catch { return false; }
  }).length;
  lines.push({
    status: 'ok',
    label: t('doctor.state_valid', { bindings: bindings.length, active: activeCount }),
  });
  if (state.wasCorruptedOnLoad()) {
    lines.push({
      status: 'warn',
      label: t('doctor.state_archived', { path: state.getCorruptedArchivePath() ?? '?' }),
    });
  }

  return lines;
}

command('doctor', async (_ctx, key) => {
  // Single big edit-in-place would be nicer, but doctor is rarely run and
  // gathering the report in series keeps it dead simple.
  const lines = await runDoctor();
  const body = lines.map((line) => formatDoctorLine(line, t)).join('\n');
  await replyToThread(
    key,
    `${t('doctor.header')}\n\n${body}`,
    { parse_mode: 'Markdown' },
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
//  /mcp — read-only listing of MCP servers across all four levels (§19.3)
// ═══════════════════════════════════════════════════════════════════════════════

interface McpEntry {
  name: string;
  source: string;
}

function loadMcpFile(filePath: string): string[] {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers) {
      return Object.keys(parsed.mcpServers);
    }
    // Claude CLI also accepts a `mcpServers` key inside `~/.claude/settings.json`
    // alongside other settings; same shape.
  } catch { /* missing / unreadable / invalid JSON — skip */ }
  return [];
}

function collectMcpEntries(workDir: string | null, key: SessionKey | null): McpEntry[] {
  const entries: McpEntry[] = [];
  const dataDir = path.dirname(state.stateFilePath);

  // user-level
  const userPath = path.join(os.homedir(), '.claude', 'settings.json');
  for (const name of loadMcpFile(userPath)) {
    entries.push({ name, source: t('mcp.source_user') });
  }
  // group-level
  for (const name of loadMcpFile(path.join(dataDir, 'mcp.json'))) {
    entries.push({ name, source: t('mcp.source_group') });
  }
  // project-level
  if (workDir) {
    for (const name of loadMcpFile(path.join(workDir, '.mcp.json'))) {
      entries.push({ name, source: t('mcp.source_project', { workDir }) });
    }
  }
  // thread-level
  if (key) {
    const threadFile = path.join(dataDir, 'threads', `${keyToString(key)}.json`);
    for (const name of loadMcpFile(threadFile)) {
      entries.push({ name, source: t('mcp.source_thread') });
    }
  }
  return entries;
}

command('mcp', async (_ctx, key) => {
  const binding = state.getBinding(key);
  const workDir = binding ? path.join(ENV.workRoot, binding.subdir) : null;
  // General can still benefit from user+group entries even without a workDir.
  const entries = collectMcpEntries(workDir, checkIsGeneral(key) ? null : key);
  if (entries.length === 0) {
    await replyToThread(key, t('mcp.empty'));
    return;
  }
  const body = entries.map(e => t('mcp.row', { name: e.name, source: e.source })).join('\n');
  await replyToThread(
    key,
    `${t('mcp.header')}\n${body}`,
    { parse_mode: 'Markdown' },
  );
});

/**
 * @description Switch a thread to `adapterName` and START a session in one step —
 * the shared core behind the `/claude` `/opencode` `/terminal` commands AND the
 * post-bind welcome buttons (one tap: select + start). Returns nothing user-facing
 * itself beyond the replies it sends, so callers can layer their own follow-up
 * (the button re-renders its keyboard ✓ + refreshes the pinned banner).
 *
 * Guards (in order): General topic → refuse; no binding → bind-required reply +
 * folder picker; already-active session → "already running". A self-greeting
 * agent's `startAgentSession` returns `''` (Claude prints its own banner), so the
 * ready notice is shown only when there is text.
 *
 * `adapterName` is typed `string` because the button passes a raw callback match;
 * an unknown name makes `getThreadAdapter` throw, which the caller wrapping this
 * (the `agent_*` action) turns into a "unknown agent" answer. `ending` is the
 * caller's hold on the conversation when it already knows the start leaves it
 * (an agent button onto a shell, held ahead of its toast); without one the start
 * holds it itself once it knows.
 */
async function handleAgentStart(
  key: SessionKey,
  adapterName: string,
  args?: string,
  ending?: ConversationEnding,
): Promise<void> {
  if (checkIsGeneral(key)) {
    await replyToThread(key, t('error.start_in_general'));
    return;
  }
  // Refuse to start an agent without a binding: starting without one would silently launch against WORK_ROOT,
  // which is almost never wanted (plan §11 Этап 4).
  if (!state.getBinding(key)) {
    const subdirs = listAvailableSubdirs(ENV.workRoot);
    const extra = buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!state.getBinding(key));
    await replyToThread(key, t('thread.no_binding'), extra);
    return;
  }
  // "Claude Code" is one user-facing choice with several backends (json-stream,
  // per-turn, the deprecated tmux-scrape); open the thread's picked backend, else the default.
  adapterName = resolveStartAdapterName(key, adapterName);
  // The agent the topic runs is already up: say so before anything rebuilds the topic's record (its OpenCode login included).
  if (getThreadAdapterNameRaw(key) === adapterName && getThreadAdapter(key).checkIsActive(key)) {
    ending?.release();
    await replyToThread(key, t('agent.already_active', { label: getThreadAdapter(key).label }));
    return;
  }
  // The other backend, with a conversation to hand over: ask first; the answer makes the switch.
  const targetFamily = getBackendFamily(adapterName);
  if (targetFamily !== null && await askBeforeCrossBackendSwitch(key, targetFamily, args)) return;
  // The switch runs as the conversation's one transition, after a re-spawn — a start or resume of the old backend in flight is over first
  // and none comes back beside the new one — and, when it leaves the conversation (another agent or a shell), held as ending it from here,
  // as a move is (review 23 nit 2), unless the caller held it already.
  const switchAdapter = (): Promise<LostWork | null> => switchThreadAdapter(key, adapterName);
  const isLeavingConversation = checkIsStartLeavingConversation(key, adapterName);
  // A start that leaves the conversation refuses a person's message until the new agent's start is over, as a move does until its first
  // prompt reached the other backend: between the switch and that start no agent takes it, and the start's window belongs to an agent that
  // does not know the conversation (review 25 #1, own pass).
  const stopRefusingMessages = isLeavingConversation ? conversationEndings.refuseMessages(key) : null;
  let msg: string;
  try {
    if (isLeavingConversation) {
      await (ending ?? conversationEndings.hold(key)).run(switchAdapter);
    } else {
      ending?.release();
      await runCommandSessionTransition(key, switchAdapter);
    }
    const adapter = getThreadAdapter(key);
    if (adapter.checkIsActive(key)) {
      await replyToThread(key, t('agent.already_active', { label: adapter.label }));
      return;
    }
    // A sleeping conversation is woken, not replaced (L-D4): `/new` is the fresh start. A first start is the conversation's one
    // transition too, and finds a session another trigger started meanwhile instead of starting a second one beside it.
    msg = getResumableSessionId(key) !== null
      ? (await ensureAgentSession(key, { args })).message
      : await runCommandSessionTransition(key, async () => (getThreadAdapter(key).checkIsActive(key)
        ? t('agent.already_active', { label: getThreadAdapter(key).label })
        : startAgentSession(key, args)));
  } finally {
    stopRefusingMessages?.();
  }
  if (msg) await replyToThread(key, msg);
}

/**
 * @description Whether starting `startAdapterName` (already resolved, `resolveStartAdapterName`) leaves the conversation the topic holds:
 * onto another agent or a shell. A switch within the Claude family keeps it (`checkIsSameConversationSwitch`).
 */
function checkIsStartLeavingConversation(key: SessionKey, startAdapterName: string): boolean {
  const previousName = getThreadAdapterNameRaw(key);
  return previousName !== undefined && !checkIsSameConversationSwitch(previousName, startAdapterName);
}

/**
 * @description Thin wrapper extracting the trailing args from the command text
 * for {@link handleAgentStart}. The args are everything after the command word
 * (e.g. `/claude refactor src/bot.ts` → `refactor src/bot.ts`).
 */
function handleStartCommand(
  parsed: InboundCommand,
  key: SessionKey,
  adapterName: 'claude' | 'opencode' | 'terminal',
): Promise<void> {
  return handleAgentStart(key, adapterName, parsed.argsText || undefined);
}

const {
  showConnectMethodPicker,
  applyProviderDisconnect,
  handleProviderConnectKey,
  applyNumberedModelPick,
  applyModelSelection,
  registerProviderCommands,
  registerModelCommands,
  registerModelCallbacks,
} = createModelProviders({
  ...botCore,
  checkIsNewOpenCodeLogin: (profileId) => newOpenCodeLogins.checkIsNew(profileId),
  awaitingModelSelection,
  awaitingSessionSelection,
  awaitingFolderName,
  threadModelLists,
  pendingProviderConnects,
  connectMethodLists,
  disconnectProviderLists,
  startOpenCodeOAuthLogin,
  getOpenCodeAccountTitle,
  checkIsOpenCodeAccountMissingFromLimitsList: (providerId, accountId) => checkIsOpenCodeAccountMissingFromChain(state.getFallbackChain(), providerId, accountId),
  getInstanceSettingsPath: () => getInstanceSettingsPath(),
});

command('claude', (_ctx, key, parsed) => handleStartCommand(parsed, key, 'claude'));
command(['opencode', 'oc'], (_ctx, key, parsed) => handleStartCommand(parsed, key, 'opencode'));
command('terminal', (_ctx, key, parsed) => handleStartCommand(parsed, key, 'terminal'));

registerProviderCommands();

/** Human label for a Claude backend name (the adapters share `label`
 *  "Claude Code", so the picker/notices need a distinguishing name). */
function getClaudeBackendLabel(name: string): string {
  if (name === claudeJsonStreamAdapterName) return '⚡ JSON-stream';
  if (name === claudePerTurnAdapterName) return '🔁 Per-turn';
  return '🖥 tmux';
}

/** The `/claude_mode` button text of a backend: its label, the deprecated tmux backend marked as such. A notice
 *  keeps the plain label instead — the deprecation hint under it already says it. */
function getClaudeBackendButtonLabel(name: string): string {
  return name === claudeTmuxAdapterName ? t('claudeMode.tmuxButtonLabel') : getClaudeBackendLabel(name);
}

/** The one-line hint that the tmux backend is deprecated and which backend to use instead. */
function getTmuxDeprecatedHint(): string {
  return t('claudeMode.tmuxDeprecatedHint', { recommended: getClaudeBackendLabel(getDefaultClaudeBackendName()) });
}

/** `text` with the tmux deprecation hint under it when `backendName` is the tmux backend; unchanged otherwise. */
function appendTmuxDeprecatedHint(backendName: string, text: string): string {
  return backendName === claudeTmuxAdapterName ? `${text}\n${getTmuxDeprecatedHint()}` : text;
}

/** Build the `/claude_mode` picker: one button per Claude backend, `✓` on the
 *  current one. Callback data `ccmode_<adapterName>`. */
function buildClaudeModeKeyboard(current: string) {
  const buttons = [claudeJsonStreamAdapterName, claudePerTurnAdapterName, claudeTmuxAdapterName].map((name) =>
    Markup.button.callback(
      name === current ? `${getClaudeBackendButtonLabel(name)} ✓` : getClaudeBackendButtonLabel(name),
      `ccmode_${name}`,
    ),
  );
  return Markup.inlineKeyboard(buttons, { columns: 1 });
}

/**
 * @description Switch a thread's Claude Code backend (tmux-scrape ↔ json-stream)
 * live. Both drive the same CLI against the same on-disk transcript, so an
 * ACTIVE session is RESUMED seamlessly on the new backend (same conversation);
 * an idle thread just records the pick for its next start. Returns the localized
 * notice to show. Assumes the thread is already on a Claude backend (callers gate).
 */
async function applyClaudeBackendSwitch(key: SessionKey, target: string): Promise<string> {
  const label = getClaudeBackendLabel(target);
  if (target === claudePerTurnAdapterName) {
    const refusal = getPerTurnRefusal(key);
    if (refusal) return t('claudeMode.perTurn_refused', { version: refusal.version, min: minAutoStopClaudeCodeVersion });
  }
  // As the conversation's one transition: the stop of the old backend and the resume on the new one never overlap an ensure or an idle
  // stop (review 20 nit 3).
  return runCommandSessionTransition(key, () => switchClaudeBackendNow(key, target, label));
}

/** {@link applyClaudeBackendSwitch}'s switch itself, inside the conversation's transition. */
async function switchClaudeBackendNow(key: SessionKey, target: string, label: string): Promise<string> {
  const wasActive = getThreadAdapter(key).checkIsActive(key);
  const sessionId = state.getAgent(key)?.claudeSessionId;

  // Stops the previous backend, records the pick, keeps `claudeSessionId`.
  const cutOffWork = await switchThreadAdapter(key, target);
  // The operator hears that the background work died with the stopped process; the agent hears it in its next prompt.
  const backgroundStoppedSuffix = checkHasLostBackgroundWork(cutOffWork) ? `\n${t('fallback.backgroundStopped')}` : '';

  if (!wasActive) return t('claudeMode.set_idle', { label });

  const decision = getWorkDirStartDecision(key);
  if (!decision.ok) return `${decision.message}${backgroundStoppedSuffix}`;
  sendThreadTypingIndicator(key).catch(() => {});
  if (sessionId) {
    clearThreadContextMarker(key);
    // The resume opens its startup window as a wake's does: a prompt that comes meanwhile waits and is replayed (review 20 nit 3).
    if ((await resumeSleepingSession(key, sessionId, { isWithRecentContext: true })) === null) {
      return `${t('claudeMode.switched_resumed', { label })}${backgroundStoppedSuffix}`;
    }
    console.error(`[claude_mode] ${keyToString(key)}: the resume on the new backend failed; starting fresh`);
    // The fresh start takes the failed resume's window over, as after a failed wake: the people's prompts go to the fresh session.
    startupPromptBuffer.discardBotPrompts(keyToString(key));
  }
  const msg = await startAgentSession(key);
  return `${msg || t('claudeMode.switched_fresh', { label })}${backgroundStoppedSuffix}`;
}

command('claude_mode', async (_ctx, key, parsed) => {
  if (checkIsGeneral(key)) { await replyToThread(key, t('error.start_in_general')); return; }

  // Gate on the thread adapter name — the raw pick, else the Claude default via
  // `resolveClaudeBackendName` so a fresh no-pick topic still reads as a Claude
  // topic — but compare/✓ against the EFFECTIVE Claude backend, the same
  // resolution the start path uses. See `getClaudeModeAction` for the live bug
  // this split resolution fixes (a fresh thread under a legacy env-forced
  // 'claude' default no-oped the first `/claude_mode tmux`).
  const arg = parsed.argsText.toLowerCase();
  const action = getClaudeModeAction({
    threadAdapterName: getThreadAdapterNameRaw(key) ?? resolveClaudeBackendName(key),
    effectiveBackendName: resolveClaudeBackendName(key),
    requestedBackendName: parseClaudeBackendArg(arg),
  });
  if (action.kind === 'notClaude') { await replyToThread(key, t('claudeMode.not_claude')); return; }
  if (action.kind === 'already') {
    await replyToThread(key, appendTmuxDeprecatedHint(action.backendName, t('claudeMode.already', { label: getClaudeBackendLabel(action.backendName) })));
    return;
  }
  if (action.kind === 'switch') {
    await replyToThread(key, appendTmuxDeprecatedHint(action.backendName, await applyClaudeBackendSwitch(key, action.backendName)));
    return;
  }
  await replyToThread(
    key,
    t('claudeMode.pick', { label: getClaudeBackendLabel(action.currentBackendName), hint: getTmuxDeprecatedHint() }),
    buildClaudeModeKeyboard(action.currentBackendName),
  );
});

registerModelCommands();

const {
  registerDisplayModeCommands,
  registerDisplayModeCallbacks,
} = createDisplayModes(botCore);

registerDisplayModeCommands();

// Manually rename the CURRENT thread's session. Adapter-owned capability
// (optional method, like /model): OpenCode renames via `PATCH /session/:id`;
// Claude has no title concept and is told "not supported". Requires a live
// session — without one the user is told to start an agent first.
command('rename_session', async (_ctx, key, parsed) => {
  const adapter = getThreadAdapter(key);

  if (!adapter.renameSession) {
    await replyToThread(key, t('rename_session.unsupported_backend', { label: adapter.label }));
    return;
  }

  // Title is the whole text after the command, trimmed and capped to the same
  // length the auto-name snippet uses (single source of truth).
  const title = parsed.argsText.slice(0, sessionTitleSnippetMaxLength);
  if (!title) {
    await replyToThread(key, t('rename_session.usage'));
    return;
  }

  const err = await adapter.renameSession(key, title);
  if (err) {
    await replyToThread(key, err);
    return;
  }
  await replyToThread(key, t('rename_session.success', { title }));
  await updatePinnedStatus(key).catch(() => {});
});

const {
  applyAutoContinueLimits,
  consumeAutoContinueLimitsPicker,
  registerAutoContinueLimitsCommands,
  registerAutoContinueLimitsCallbacks,
} = createAutoContinueLimits({
  ...botCore,
  openAutoSwitchView: (key) => openAutoSwitchView(key),
  getArmedLimitRetryFireAt,
  cancelApiRetry,
  getRequestWakeUpEngine: () => requestWakeUpEngine,
});

registerAutoContinueLimitsCommands();

// ── The worker roles (`/workers`): `connectors/telegram/commands/workerRoles.ts`, `utils/workerRolesScreenPlan.ts`, `utils/workerRoles.ts` ──
const { registerWorkerRolesCommands, registerWorkerRolesCallbacks, openScreen: openWorkerRolesScreen } = createWorkerRoles({
  ...botCore,
  readWorkerRoles: readWorkerRolesSettings,
  saveWorkerRoles: (workerRoles) => saveInstanceSettingsChange(getInstanceSettingsPath(), { workerRoles }),
  getSettingsPath: () => getInstanceSettingsPath(),
  listOpenCodeModels: async () => (await readOpenCodeCatalogForWorker()) ?? [],
  getOpenCodeModelVariants: async (model) => {
    try {
      return (await getAdapter(openCodeAdapterName).getCatalogModelVariants?.(model)) ?? [];
    } catch (e) {
      console.warn('[workers] reading the variants of an OpenCode model failed:', e instanceof Error ? e.message : e);
      return [];
    }
  },
  readIsBotSkillsEnabled: () => readBotSkillsInstanceValue(botSkillsSources).isEnabled,
});

registerWorkerRolesCommands();

// ── «Bot skills» switch (`/bot_skills`): `connectors/telegram/commands/botSkills.ts`, `utils/botSkills.ts` ──
const { registerBotSkillsCommands, registerBotSkillsCallbacks } = createBotSkills({
  ...botCore,
  openWorkerRolesScreen,
  readBotSkills: botSkillsReader,
  readBotSkillsInstanceValue: () => readBotSkillsInstanceValue(botSkillsSources),
  checkIsOpenCodeTopic: (key) => (getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name) === openCodeAdapterName,
});

registerBotSkillsCommands();

// ── The question wait (`/question_wait`): `connectors/telegram/commands/questionWait.ts`, `utils/questionWaitPlan.ts` ──
const { registerQuestionWaitCommands, registerQuestionWaitCallbacks } = createQuestionWait({
  ...botCore,
  readInstanceQuestionWait,
  getSettingsPath: () => getInstanceSettingsPath(),
  // A changed wait applies to the questions that wait now too: their timers are set again, counted from the moment each was asked.
  noteQuestionWaitChanged: (key) => rearmQuestionSetAsideTimers(key),
});

registerQuestionWaitCommands();

// ── The status mark at the end of a topic's name: `connectors/telegram/topicIndicator.ts`, `utils/topicIndicatorPlan.ts` ──
const readInstanceTopicStatus = createTopicStatusSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line));
const topicIndicator = createTopicIndicator({
  getState: () => state,
  checkIsMarkableTopic: (key) => checkIsTelegramKey(key) && !checkIsGeneral(key),
  checkIsUnbinding: (key) => unbindingKeys.has(keyToString(key)),
  getPrefs: (key) => resolveTopicStatusPrefs(readInstanceTopicStatus(), state.getTopicStatusOverride(key)),
  getStatusInputs: getTopicIndicatorInputs,
  getAgentsCount: getTopicIndicatorAgentsCount,
  getQueuedCount: getTopicIndicatorQueuedCount,
  // The NAME alone: the topic's icon is the owner's and never travels with a rename.
  sendTopicName: async (key, name) => {
    await enqueueSend(key, () => bot.telegram.editForumTopic(getTelegramChatId(key), getTelegramThreadId(key), { name }));
  },
  deleteMessage: async (key, messageId) => {
    await enqueueSend(key, () => bot.telegram.deleteMessage(getTelegramChatId(key), messageId));
  },
  checkIsBacklogHandled: () => firstUpdateBatch.checkIsBacklogHandled(updateDispatcher.size()),
  windows: {
    settleMs: ENV.testTimings.topicIndicatorSettleMs ?? indicatorSettleMs,
    minGapMs: ENV.testTimings.topicIndicatorMinRenameGapMs ?? indicatorMinRenameGapMs,
    sweepIntervalMs: ENV.testTimings.topicIndicatorSweepMs ?? indicatorSweepIntervalMs,
    bootWaveDelayMs: ENV.testTimings.topicIndicatorBootWaveDelayMs ?? indicatorBootWaveDelayMs,
  },
  getNowMs: Date.now,
  setTimer: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return { cancel: () => clearTimeout(timer) };
  },
  log: (line) => console.warn(line),
});

// ── `/topic_status`: `connectors/telegram/commands/topicStatus.ts`, `utils/topicStatusPlan.ts` — the switches of those marks ──
const { registerTopicStatusCommands, registerTopicStatusCallbacks } = createTopicStatus({
  ...botCore,
  readInstanceTopicStatus,
  getSettingsPath: () => getInstanceSettingsPath(),
  getHealth: (key) => topicIndicator.getHealth(key),
  // The change is the owner's own: it skips the settle time and the gap, like the edges of ❓.
  noteTopicStatusChanged: (key) => (key === null ? topicIndicator.refreshAll({ isOwnerChange: true }) : topicIndicator.requestRefresh(key, { isOwnerChange: true })),
});

registerTopicStatusCommands();

// ── Who may talk to the agent in a topic (`/access`): `connectors/telegram/commands/topicAccess.ts`, `topicTalkers.ts` ──
const { registerTopicAccessCommands, registerTopicAccessCallbacks } = createTopicAccess({
  ...botCore,
  getAdminIds: () => adminCache.getAdminIds(),
  getAdminUsernames: () => adminCache.getAdminHandles(),
  getBotUserId: () => bot.botInfo?.id,
  getBotUsername: () => bot.botInfo?.username,
  getGroupGeneralKey,
  checkIsDmKey,
  recentWriters: recentTopicWriters,
  seenSenders: seenGroupSenders,
});

registerTopicAccessCommands();

// ── The cap on tracker task agents (`/task_agents`): `connectors/telegram/commands/taskAgents.ts`, `trackers/` ──
const { registerTaskAgentsCommands, registerTaskAgentsCallbacks } = createTaskAgents({
  ...botCore,
  readTaskAgentLimit: () => readTaskAgentLimit(taskAgentLimitSources),
  // A General value just written may raise the cap: the waiting issues start at once.
  noteTaskAgentLimitChanged: () => taskAgentSlots?.noteLimitMayHaveChanged(),
  // The slots decide nothing on an instance that serves no tracker: its screen says nothing of them.
  readTaskAgentStatus: () => ([...ENV.servedPlatforms].some((platform) => platform !== 'telegram') ? taskAgentSlots?.getStatus() ?? null : null),
});

registerTaskAgentsCommands();

// ── Paired runners (`/runners`): `connectors/telegram/commands/runners.ts`, the hub in `runners/` ──
const runnersHub = createHubContext();
const { registerRunnersCommands, registerRunnersCallbacks, handleRunnersAddressText, cancelRunnersAddressWait, startRunnersWatcher } = createRunners({
  ...botCore,
  hub: runnersHub,
  // The pairing messages this instance sent: its own record (the hub registry is shared by every instance of the OS user).
  pairingMessagesPath: path.join(resolveDataDir(), 'runner-pairing-messages.json'),
  // What this instance has told about where the runners' links come from: once per new concern, pinned in General.
  linkNoticesPath: path.join(resolveDataDir(), 'runner-link-notices.json'),
  authorisePairingTap,
  getGeneralKey: () => getOperatorGeneralKey(),
  pinMessage: (key, messageId) => pinMessageQuiet(key, messageId, { disableNotification: false }),
  sweepExpiredCodes: async (nowMs) => { await sweepExpiredPairings(runnersHub, nowMs); },
  applyGroups: (runner) => applyRunnerGroups(runnersHub, runner, runnersHub.cacheDir),
  readRunnerHost: createRunnerHostReader(() => getInstanceSettingsPath(), (line) => console.error(line)),
  saveRunnerHost: (address) => saveInstanceSettingsChange(getInstanceSettingsPath(), { runnerHost: address }),
  getBotLabel,
  readOverview: (nowMs) => readRunnersOverview(runnersHub, runnersHub.cacheDir, nowMs),
  // The 20 s deadline of the live probe, which the test seam may shorten (a flow that must see a BUSY machine cannot wait it out).
  probeOverview: (overview, nowMs) => probeRunnersOverview(runnersHub, overview, runnersHub.cacheDir, nowMs, ENV.testTimings.remoteRunProbeDeadlineMs),
  listAddressCandidates: () => listPublicAddressCandidates(),
  scanHostKey,
  ensureGateWrapper: () => { ensureGateWrapper(runnersHub); },
  now: Date.now,
});

registerRunnersCommands();

// ── Claude account profiles (`/account`): `utils/claudeProfiles.ts`, `commands/claudeAccounts.ts` ──

/**
 * @description Put a profile folder's layout right before a process starts under it (`repairClaudeProfileFolderForLaunch`): the entries
 * Claude Code loads as user-level configuration are links into `~/.claude` again, and whatever an agent on the account planted in their
 * place is moved aside. Every launch site calls it — the conversation spawns (`resolveThreadClaudeConfigDir`: json-stream, per-turn and
 * tmux, start, resume and account switch), the `claude auth` probes (`readClaudeAuthStatusUnder`), the sign-in (the layout call of
 * `/accounts`) and the account a worker is pointed at (`listClaudeProfilesForAgent`, `charness claude-profiles`). Never throws.
 */
function repairClaudeProfileFolder(configDir: string | null): void {
  repairClaudeProfileFolderForLaunch({ dataDir: resolveDataDir(), configDir });
}

/**
 * @description The Claude config directory a conversation's NEXT process starts with: its account profile's directory
 * ({@link resolveThreadClaudeProfileForLaunch}: never one known not to work), `null` for the default profile. Registered as the
 * adapters' reader at boot, and read by every spawn, so the folder is repaired here ({@link repairClaudeProfileFolder}). A profile
 * whose directory vanished (a hand-cleaned `DATA_DIR`) runs on the default rather than failing the spawn.
 */
function resolveThreadClaudeConfigDir(key: SessionKey): string | null {
  const name = resolveThreadClaudeProfileForLaunch(key);
  const dir = resolveClaudeProfileDir(resolveDataDir(), name);
  if (dir !== null && !fs.existsSync(dir)) {
    console.warn(`[account] ${keyToString(key)}: the directory of profile ${name} is missing; its process runs on the default profile`);
    return null;
  }
  repairClaudeProfileFolder(dir);
  return dir;
}

/**
 * @description The account profile a conversation's next Claude process starts on — start, resume and account switch alike (the
 * reader every spawn goes through, {@link resolveThreadClaudeConfigDir}): the profile it resolves to, unless that account is known
 * not to work — not signed in by its last probe, or refused by the CLI since (`utils/claudeAuthRefusal.ts`). Then the conversation
 * goes where `claude_profiles` sends a session leaving that account (`resolveClaudeProfileForLaunch`), recorded as its own
 * pick the way the limit move records it: a resume carries the same conversation onto the other account, and it stays there when
 * the first one is signed in again. With no other account usable it stays (and the refusal is surfaced as before).
 */
function resolveThreadClaudeProfileForLaunch(key: SessionKey): string {
  const resolved = state.resolveClaudeProfileName(key);
  settleClaudeAuthRefusal(resolved);
  const record = state.getClaudeProfileInfo(resolved);
  // The common case reads nothing more: the views and the `/limits` list only matter for an account that cannot run.
  if (!checkIsClaudeProfileKnownUnusable(record)) return resolved;
  const launch = resolveClaudeProfileForLaunch({ ...getClaudeConversationPickContext(key), resolved, record });
  if (!launch.isMoved) return resolved;
  const reason = describeClaudeProfileUsability(getClaudeProfileUsability(record));
  console.log(`[accounts] ${keyToString(key)}: profile ${resolved} cannot run it (${reason}) — the session starts on ${launch.name}`);
  void state.setClaudeProfileOverride(key, launch.name).catch((e) => console.warn(`[accounts] ${keyToString(key)}: recording the move to ${launch.name} failed:`, e instanceof Error ? e.message : e));
  return launch.name;
}

/**
 * @description What picking the account a Claude conversation goes to reads (`utils/claudeProfileUsageViews.ts`: the account
 * `claude_profiles` names for a session leaving one it cannot run on): every profile's view as of now, the conversation's model
 * (`null` = none named: a new conversation), the `/limits` list's word on the accounts.
 */
function getClaudeConversationPickContext(key: SessionKey | null): { views: ClaudeProfileUsageView[]; model: string | null; nowMs: number; chainScope: ClaudeLaunchChainScope | null } {
  return {
    views: getClaudeProfileUsageViews(),
    model: key === null ? null : getThreadClaudeModel(key),
    nowMs: Date.now(),
    chainScope: getClaudeLaunchChainScope(state.getFallbackChain()),
  };
}

/**
 * @description End the CLI's refusal of the account `name` once it is over (`getClaudeAuthRefusalEnd`): a new login in its folder, or —
 * a bare 401 / 403 not held until a new login — a probe after it that found the account signed in, which is kept as such (no sign-in
 * happened: a repeat is held, and nobody is told «signed in again»). Cheap — one small file read, only for a refused account — so every
 * launch on the account and every profile scan run it.
 */
function settleClaudeAuthRefusal(name: string): void {
  const record = state.getClaudeProfileInfo(name);
  const refusal = record?.authRefusal;
  if (!record || !refusal) return;
  const loginStamp = readClaudeLoginStamp(resolveClaudeProfileDir(resolveDataDir(), name));
  const end = getClaudeAuthRefusalEnd({ refusal, loginStamp, loggedIn: record.loggedIn, statusCheckedAt: record.statusCheckedAt });
  if (end === null) return;
  const ending = end === 'statusCheck'
    ? state.endClaudeProfileAuthRefusalByStatusCheck(name, new Date().toISOString())
    : state.setClaudeProfileAuthRefusal(name, null);
  void ending.catch((e) => console.warn(`[accounts] profile ${name}: ending its refusal failed:`, e instanceof Error ? e.message : e));
  noteClaudeProfileUsability();
}

/**
 * The CLI's refusal of the account `name` now (`buildClaudeAuthRefusalMark`): the stamp of the login it refused, the CLI's words, and
 * held until a new login when it repeats a bare 401 / 403 a status check ended lately.
 */
function buildClaudeAuthRefusal(name: string, reason: AgentAuthErrorReason, cliText: string | undefined): ClaudeAuthRefusal {
  return buildClaudeAuthRefusalMark({
    reason,
    login: readClaudeLoginStamp(resolveClaudeProfileDir(resolveDataDir(), name)),
    detail: cliText === undefined ? null : getClaudeAccountAlertDetail(cliText),
    nowMs: Date.now(),
    endedByStatusCheck: state.getClaudeProfileInfo(name)?.authRefusalEndedByStatusCheck,
  });
}

/** The last state of each account the log said ({@link noteClaudeProfileUsability}); in memory — a restart says the unusable ones again. */
const loggedClaudeProfileUsability = new Map<string, ClaudeProfileUsability>();

/**
 * @description Say in the log, once per change, that an account stopped or started being usable for a conversation
 * (`[accounts] profile default: not signed in — new sessions go to second`). Run after every profile scan and every refusal
 * mark or end, so a sign-out the poll finds, a refusal on a turn and a sign-in again each leave one line.
 */
function noteClaudeProfileUsability(): void {
  const current = new Map<string, ClaudeProfileUsability>();
  const backByStatusCheck = new Set<string>();
  const nowMs = Date.now();
  for (const view of getClaudeProfileUsageViews()) {
    const record = state.getClaudeProfileInfo(view.name);
    current.set(view.name, getClaudeProfileUsability(record));
    if (checkIsClaudeProfileBackByStatusCheck(record, nowMs)) backByStatusCheck.add(view.name);
  }
  const lines = listClaudeProfileUsabilityLines({
    previous: loggedClaudeProfileUsability,
    current,
    getInstead: (name) => pickClaudeProfileInstead({ ...getClaudeConversationPickContext(null), currentProfile: name }),
    backByStatusCheck,
  });
  for (const line of lines) console.log(line);
  loggedClaudeProfileUsability.clear();
  for (const [name, usability] of current) loggedClaudeProfileUsability.set(name, usability);
  if (!isOperatorAlertOpen) return;
  tellOperatorAboutClaudeAccounts(current, backByStatusCheck);
  void resumeConversationsWaitingForAccount();
}

/** The channels besides General that operator alerts go to (a connector's own: Jira's operator issue); set at boot. */
let operatorAlertChannels: readonly OperatorAlertChannel[] = [];

/**
 * Until the boot has restored the sessions and knows its channels, a change of the accounts is only logged: nobody is told yet (the
 * persisted record keeps the change for the first round after) and no waiting conversation is resumed.
 */
let isOperatorAlertOpen = false;

/** At boot, once the sessions are restored and the connectors' channels are known: the first round tells and resumes. */
function openOperatorAlerts(): void {
  isOperatorAlertOpen = true;
  noteClaudeProfileUsability();
}

/**
 * @description Tell the operator, once per change, about the accounts that cannot work because of their sign-in and those usable again
 * (`utils/claudeAccountAlert.ts`): the record of what was told is kept in the same tick, so two rounds close together never tell it
 * twice, and a round that changes nothing writes nothing.
 */
function tellOperatorAboutClaudeAccounts(current: ReadonlyMap<string, ClaudeProfileUsability>, backByStatusCheck: ReadonlySet<string>): void {
  const details = new Map<string, string>();
  for (const name of current.keys()) {
    const detail = state.getClaudeProfileInfo(name)?.authRefusal?.detail;
    if (detail) details.set(name, detail);
  }
  const previous = state.getClaudeAccountAlertState();
  const { alert, next } = planClaudeAccountAlert({
    previous,
    current,
    details,
    defaultProfile: state.getClaudeProfileGlobalDefault(),
    instead: pickClaudeProfileInstead({ ...getClaudeConversationPickContext(null), currentProfile: null }),
    backByStatusCheck,
  });
  if (alert === null && JSON.stringify(previous) === JSON.stringify(next)) return;
  void state.setClaudeAccountAlertState(next).catch((e) => console.warn('[accounts] keeping what the operator was told failed:', e instanceof Error ? e.message : e));
  if (alert !== null) void deliverClaudeAccountAlert(alert);
  // An account back by a status check alone leaves quietly: with no told account left, the pin goes all the same.
  else void releaseClaudeAccountAlertPin();
}

/**
 * @description Unpin the account alert in General once no told account is left unusable; nothing while one is, or when none is
 * pinned. Changes only the pin of the record as it is now.
 */
async function releaseClaudeAccountAlertPin(): Promise<void> {
  const current = state.getClaudeAccountAlertState();
  const pinnedMessageId = current?.pinnedMessageId;
  if (!current || current.alerted.length > 0 || pinnedMessageId === undefined) return;
  await state.setClaudeAccountAlertPinnedMessageId(null);
  const generalKey = ENV.isTelegramServed ? getOperatorGeneralKey() : null;
  if (generalKey !== null) void unpinMessageQuiet(generalKey, pinnedMessageId);
}

/**
 * @description How to sign an account in again on the bot's host, for a channel read outside Telegram (the Jira operator issue): the
 * CLI's own sign-in under the account's folder, as the bot's OS user.
 */
function getHostClaudeSignInHow(name: string): string {
  const dir = resolveClaudeProfileDir(resolveDataDir(), name);
  const command = dir === null ? 'claude auth login' : `CLAUDE_CONFIG_DIR=${dir} claude auth login`;
  return `\`${command}\` on the bot's host, as its OS user`;
}

/**
 * @description Post an account alert to the operator: in General (Telegram, the chat's language, pinned while it asks to act) and on
 * every connector's channel (English). A failed post is logged, never retried — an alert told twice is worse.
 */
async function deliverClaudeAccountAlert(alert: ClaudeAccountAlert): Promise<void> {
  const lost = alert.lost.map((loss) => `${loss.name} (${loss.usability})`).join(', ');
  console.log(`[accounts] operator alert: ${lost ? `cannot work: ${lost}; conversations go to ${alert.instead ?? 'no account — they wait'}` : ''}${alert.back.length > 0 ? `${lost ? '; ' : ''}usable again: ${alert.back.join(', ')}` : ''}`);
  const posts: Array<Promise<void>> = [];
  if (ENV.isTelegramServed) posts.push(postClaudeAccountAlertToTelegram(alert));
  const isActionRequired = alert.lost.length > 0;
  for (const channel of operatorAlertChannels) {
    // The connectors' channels render Markdown (a Jira comment): the operator's free-text names are escaped there.
    const text = runWithLocale('en', () => renderClaudeAccountAlert(alert, getHostClaudeSignInHow, { formatLabel: escapeClaudeProfileLabelForMarkdown }));
    posts.push(channel.post(text, { isActionRequired }).then((result) => {
      if (!result.ok) console.warn(`[accounts] the operator alert did not reach ${channel.label}: ${result.error}`);
    }));
  }
  await Promise.all(posts);
}

/**
 * @description The account alert in General, like the updater's: worded in that chat's language, the sign-in named as
 * `/accounts login <display name>` (its id when that name would find another account); an alert that asks to act is pinned (the pin is what reaches a muted operator) in place of the previous
 * one, and once no told account is left unusable the pin goes. `isPrivateChatClosed`: Telegram refused the private message about a
 * signed-out account (403) — the alert then also asks the operator to open a private chat with the bot.
 */
async function postClaudeAccountAlertToGeneral(alert: ClaudeAccountAlert, options: { isPrivateChatClosed: boolean }): Promise<void> {
  const generalKey = getOperatorGeneralKey();
  if (generalKey === null) {
    console.log('[accounts] no General topic to post the account alert in');
    return;
  }
  const renderOptions = options.isPrivateChatClosed ? { closedPrivateChatBot: getBotLabel() } : {};
  const text = withThreadLocale(generalKey, () => renderClaudeAccountAlert(alert, (name) => `/accounts login ${getClaudeProfileCommandName(name)}`, renderOptions));
  const messageId = await replyToThread(generalKey, text);
  if (alert.lost.length === 0 || messageId === null) {
    await releaseClaudeAccountAlertPin();
    return;
  }
  await pinMessageQuiet(generalKey, messageId, { disableNotification: false });
  // Read AFTER the waits, and only the pin is written: a round in between may have told another account, and that must stay told.
  const previousPinnedId = state.getClaudeAccountAlertState()?.pinnedMessageId;
  await state.setClaudeAccountAlertPinnedMessageId(messageId);
  if (previousPinnedId !== undefined && previousPinnedId !== messageId) void unpinMessageQuiet(generalKey, previousPinnedId);
}

/**
 * @description The account alert on Telegram. The private messages go FIRST — General's notice has to know whether Telegram refused them
 * (a person who never opened the bot's private chat), because then it also asks the operator to open one — and the accounts signed in
 * again get their earlier private message turned into «signed in again» beside General's post.
 */
async function postClaudeAccountAlertToTelegram(alert: ClaudeAccountAlert): Promise<void> {
  const isPrivateChatClosed = await sendClaudeAccountSignOutDms(alert);
  await Promise.all([postClaudeAccountAlertToGeneral(alert, { isPrivateChatClosed }), settleClaudeAccountSignOutDms(alert)]);
}

/**
 * @description Tell the operator, in a PRIVATE message from the bot, about each account that is signed out in this alert: one short
 * line naming it and a button that starts its sign-in (`acct_signin_<name>`, the 🔑 of `/accounts`) — General is muted for the operator,
 * a private message is not. It rides the alert, so it is sent once per sign-out (not per refusal), and again only after the account was
 * signed in again and signed out again; the General notice is posted as before. The message's id is kept (`signOutMessageIds`) so it can
 * be turned into «signed in again» later. Nothing is sent when the operator's private chat is not a surface the bot serves (no
 * `OWNER_USER_ID`, `CHAT_MODE=group`) or already IS where General's notice went (`CHAT_MODE=dm`); a person who never opened the bot's
 * private chat cannot be written to (Telegram's 403): that is said in the log and returned (`true`), and General's notice says so.
 * Never retried — a second send could tell it twice.
 */
async function sendClaudeAccountSignOutDms(alert: ClaudeAccountAlert): Promise<boolean> {
  const names = listClaudeAccountSignOutNames(alert);
  if (names.length === 0) return false;
  const privateKey = getOperatorPrivateChatKey();
  if (privateKey === null) {
    console.log(`[accounts] no private chat with the operator to tell them ${names.join(', ')} is signed out (General has it)`);
    return false;
  }
  let isPrivateChatClosed = false;
  for (const name of names) {
    const dm = withThreadLocale(privateKey, () => renderClaudeAccountSignOutDm(name));
    const outcome = await replyToThreadDetailed(privateKey, dm.text, Markup.inlineKeyboard([[Markup.button.callback(dm.buttonLabel, dm.callbackData)]]));
    if (outcome.kind === 'sent') {
      console.log(`[accounts] told the operator in a private message that ${name} is signed out`);
      await state.setClaudeAccountAlertSignOutMessageId(name, outcome.messageId);
      // The account may have been signed in again while the message was on its way: it is out of date already.
      if (getClaudeProfileUsability(state.getClaudeProfileInfo(name)) === 'usable') await markClaudeAccountSignOutDmSignedIn(privateKey, name, outcome.messageId);
    } else if (outcome.kind === 'failed' && outcome.isForbidden === true) {
      isPrivateChatClosed = true;
      console.log(`[accounts] the operator's private chat is closed to the bot (they never opened it, or blocked it): ${name} is signed out, General has it`);
    } else {
      console.warn(`[accounts] the private message to the operator about ${name} did not go out (${outcome.kind})`);
    }
  }
  return isPrivateChatClosed;
}

/** The earlier private sign-out messages of the accounts this alert says are signed in again become «signed in again» (`alert.backMessageIds`). */
async function settleClaudeAccountSignOutDms(alert: ClaudeAccountAlert): Promise<void> {
  const messageIds = Object.entries(alert.backMessageIds ?? {});
  const privateKey = messageIds.length === 0 ? null : getOperatorPrivateChatKey();
  if (privateKey === null) return;
  for (const [name, messageId] of messageIds) await markClaudeAccountSignOutDmSignedIn(privateKey, name, messageId);
}

/**
 * @description Turn the private sign-out message of `name` into «signed in again»: its text is the one of General's «signed in again» line
 * and the edit leaves it no button (the Bot API drops the keyboard of a message edited without one), so a tap on a message that is no
 * longer true is impossible. Best-effort, never retried: a message that stays as it was is harmless — its button only starts a sign-in.
 */
async function markClaudeAccountSignOutDmSignedIn(privateKey: SessionKey, name: string, messageId: number): Promise<void> {
  await state.setClaudeAccountAlertSignOutMessageId(name, null);
  const text = withThreadLocale(privateKey, () => t('accounts.alert.back', { name: getClaudeProfileLabel(name) }));
  if (await editThreadMessage(privateKey, messageId, text)) console.log(`[accounts] the private message about ${name} now says it is signed in again`);
  else console.warn(`[accounts] the private message about ${name} could not be turned into «signed in again»`);
}

/** A resume of the conversations waiting for an account runs one at a time. */
let isResumingAccountWaits = false;

/**
 * @description The conversations a refused turn left with no account to move to (`claudeAccountWaits`) go on once one can work:
 * each is moved onto the account it resolves to now (the launch pick leaves the refused one) and gets the continue prompt — or its
 * open requests' prompts not taken in — with its requests woken again, as after a usage-limit wait. Run after every round of the
 * accounts' states; nothing happens while no account is usable.
 */
async function resumeConversationsWaitingForAccount(): Promise<void> {
  if (isResumingAccountWaits) return;
  const waiting = state.listClaudeAccountWaits();
  if (waiting.length === 0) return;
  if (pickClaudeProfileInstead({ ...getClaudeConversationPickContext(null), currentProfile: null }) === null) return;
  isResumingAccountWaits = true;
  try {
    for (const key of waiting) {
      await state.setWaitingForClaudeAccount(key, false);
      if (!checkIsServedConversation(key, ENV.servedPlatforms) || !checkIsClaudeProfileBackend(key)) continue;
      try {
        await applyClaudeProfileToThread(key, { isAfterLimit: true });
        console.log(`[accounts] ${keyToString(key)}: a Claude account can work again — the conversation goes on (${state.resolveClaudeProfileName(key)})`);
        await resumeTopicOnNewSession(key, {
          modelToPin: null,
          getFirstPrompt: () => getLimitResumeMessage({
            continueNudge: t('apiRetry.continueNudge'),
            untakenRequestPrompts: getPromptsNotTakenIn(requestLimitWaitAnswerDeps?.ledger.listOpenRequestsOf(key) ?? []),
          }),
        });
      } catch (e) {
        console.warn(`[accounts] ${keyToString(key)}: resuming the conversation failed:`, e instanceof Error ? e.message : e);
      }
    }
  } finally {
    isResumingAccountWaits = false;
  }
}

/**
 * @description The profile scan (`utils/claudeProfileSync.ts`) the usage poll and `/accounts` run, followed by the refusals it may
 * end: an account signed in again since the CLI refused it is usable again from here.
 */
async function syncClaudeProfilesAndRefusals(options: { isForced?: boolean } = {}): Promise<ClaudeProfileSyncResult> {
  const result = await claudeProfileSync.sync(options);
  for (const name of Object.keys(state.getAllClaudeProfileInfos())) settleClaudeAuthRefusal(name);
  noteClaudeProfileUsability();
  return result;
}

/**
 * @description The CLI refused the account a json-stream Claude conversation runs on (an `auth` error: signed out, a login expired
 * or revoked, its organization turned Claude subscription use off, a bare 401 / 403). The account is marked refused
 * (`utils/claudeAuthRefusal.ts`) until it is signed in again, and the conversation makes the limit move
 * ({@link switchTopicToFallbackEntry}, same conversation) to the account `claude_profiles` names for it
 * (`planClaudeAuthRefusalMove`); the dead turn goes on there — the continue prompt, or the open requests' prompts not
 * taken in. Not tied to the auto-switch setting: a refused account comes back by no wait. With no other account usable, a move
 * that fails, or an error replayed from before this boot (the login may have been fixed since; it is not marked), the pinned
 * logged-out notice as before.
 */
async function handleClaudeAuthRefusal(key: SessionKey, cls: AgentApiErrorClass): Promise<void> {
  const k = keyToString(key);
  const from = getTopicFallbackPosition(key);
  if (from?.backend !== 'claude') {
    await surfaceLoggedOutNotice(key);
    return;
  }
  const reason = cls.authReason ?? 'signedOut';
  const refusal = buildClaudeAuthRefusal(from.profile, reason, cls.authDetail);
  const plan = planClaudeAuthRefusalMove({ ...getClaudeConversationPickContext(key), refused: from.profile, refusal, isReplayed: cls.isReplayed === true });
  if (!plan.isMarked) {
    await surfaceLoggedOutNotice(key);
    return;
  }
  await state.setClaudeProfileAuthRefusal(from.profile, refusal);
  noteClaudeProfileUsability();
  const instead = plan.to;
  if (instead === null) {
    console.log(`[accounts] ${k}: profile ${from.profile} was refused (${claudeAuthRefusalWords[reason]}) and no other account can take the conversation over — it waits for one`);
    await waitForClaudeAccount(key);
    return;
  }
  console.log(`[accounts] ${k}: profile ${from.profile} was refused (${claudeAuthRefusalWords[reason]}) — moving the conversation to ${instead}`);
  const to: FallbackChainEntry = { backend: 'claude', profile: instead, model: null };
  // A topic hears it from the move's own notice; a tracker issue from the bot's answer to its open requests, in plain words.
  if (!checkIsTelegramKey(key) && requestLimitWaitAnswerDeps) {
    await answerOpenRequestsWithBotNotice(requestLimitWaitAnswerDeps, key, {
      identity: `claudeAccountMove:${instead}`,
      // A tracker's comment renders Markdown: the operator's free-text names are escaped.
      body: t('requests.account.movedAnswer', { from: escapeClaudeProfileLabelForMarkdown(getClaudeProfileLabel(from.profile)), reason: formatClaudeAccountRefusal(reason), to: escapeClaudeProfileLabelForMarkdown(getClaudeProfileLabel(instead)) }),
      isWakeStopped: false,
    }).catch((e) => console.warn(`[accounts] ${k}: telling the requests about the move failed:`, e instanceof Error ? e.message : e));
  }
  try {
    await switchTopicToFallbackEntry(key, from, to, { isAnnounced: true, isAutomatic: true, reason: 'signIn' });
  } catch (e) {
    console.warn(`[accounts] ${k}: moving the conversation to ${instead} failed:`, e instanceof Error ? e.message : e);
    await surfaceLoggedOutNotice(key);
  }
}

/**
 * @description A refused turn with no other Claude account to move to: the conversation WAITS for one (`claudeAccountWaits`) — its
 * requests are no longer woken (a reminder would only meet the same refusal, and its give-up would read as the agent's silence), a
 * topic gets the pinned logged-out notice, a tracker issue the bot's own answer saying in plain words that no account of the AI can
 * work, why, that the operator was told, and that the work goes on once one is signed in again
 * ({@link resumeConversationsWaitingForAccount}).
 */
async function waitForClaudeAccount(key: SessionKey): Promise<void> {
  await state.setWaitingForClaudeAccount(key, true);
  await requestWakeUpEngine?.stopWakingForLimitWait(key);
  if (checkIsTelegramKey(key) || !requestLimitWaitAnswerDeps) {
    await surfaceLoggedOutNotice(key);
    return;
  }
  const reasons = getClaudeProfileUsageViews()
    .map((view) => ({ name: view.name, usability: getClaudeProfileUsability(state.getClaudeProfileInfo(view.name)) }))
    .flatMap(({ name, usability }) => (usability === 'usable' ? [] : [`«${escapeClaudeProfileLabelForMarkdown(getClaudeProfileLabel(name))}» ${formatClaudeAccountRefusal(usability)}`]))
    .join('; ');
  await answerOpenRequestsWithBotNotice(requestLimitWaitAnswerDeps, key, {
    // One wait, one answer per request: a later refused turn of the same wait (a new request's prompt) answers only the new request.
    identity: 'claudeAccountWait',
    body: t('requests.account.noneUsableAnswer', { reasons }),
    isWakeStopped: true,
  }).catch((e) => console.warn(`[accounts] ${keyToString(key)}: telling the requests about the wait failed:`, e instanceof Error ? e.message : e));
}

/**
 * `claude auth status --json` under `configDir` (`null` = `~/.claude`) as its sessions see it: never through an
 * `ANTHROPIC_API_KEY` of the bot's own, with the `apiKeyHelper` of a profile that holds a pasted API key; `null` when
 * the probe fails.
 */
async function readClaudeAuthStatusUnder(configDir: string | null): Promise<ClaudeAuthStatus | null> {
  // The probe loads the folder's settings (an `apiKeyHelper` there is a command): the layout is put right first.
  repairClaudeProfileFolder(configDir);
  const env = getClaudeAuthCommandEnvironment(configDir);
  try {
    const args = [...buildClaudeAuthProbeSettingsArgs(configDir), 'auth', 'status', '--json'];
    const { stdout } = await execFileAsync(resolveClaudeBinary(), args, { timeout: claudeAuthStatusProbeTimeoutMs, env });
    return parseClaudeAuthStatus(stdout);
  } catch (e) {
    // A logged-out directory makes the CLI exit non-zero WITH its JSON on stdout: that is the answer.
    const status = parseClaudeAuthStatus(readProcessErrorStdout(e));
    // No answer at all (a probe killed by its timeout on a loaded host, a CLI that did not start): one line, so a
    // missing status can be told from a signed-out one.
    if (status === null) {
      console.log(`[accounts] the auth status probe under ${configDir ?? 'the default directory'} gave no status: ${getProcessFailureReason(e, claudeAuthStatusProbeTimeoutMs)}`);
    }
    return status;
  }
}


/**
 * @description Bring ONE conversation's live Claude session onto the profile it resolves to now. json-stream
 * re-spawns the process with `--resume` when idle and defers to turn end when it works (the adapter owns
 * that); the tmux TUI is reopened under the new environment when idle (`resumeSession` kills and recreates the
 * pane, same conversation) and left alone when busy — its next start or resume applies the pick. Any other
 * backend has no Claude process to move.
 */
async function applyClaudeProfileToThread(key: SessionKey, options: { isAfterLimit?: boolean } = {}): Promise<ClaudeProfileApplyOutcome> {
  const adapter = getThreadAdapter(key);
  if (adapter instanceof ClaudeJsonStreamAdapter) return adapter.applyClaudeConfigDir(key, options);
  if (!(adapter instanceof ClaudeCliAdapter)) return 'inactive';
  const current = adapter.getSessionClaudeConfigDir(key);
  if (current === undefined) return 'inactive';
  if (checkIsSameClaudeConfigDir(current, resolveThreadClaudeConfigDir(key))) return 'unchanged';
  // After a usage limit the turn is dead: the pane is reopened even though it looks busy.
  if (!options.isAfterLimit && adapter.checkIsBusy(key)) return 'restartRequired';
  const sessionId = state.getAgent(key)?.claudeSessionId;
  const decision = getWorkDirStartDecision(key);
  if (!sessionId || !decision.ok) return 'restartRequired';
  markNeedsNewMessage(key);
  await adapter.resumeSession(key, decision.workDir, sessionId);
  await persistSessionStart(key, adapter);
  return 'respawned';
}

/** After a General pick, a removal or a sign-in: every served conversation follows its resolved profile. */
async function applyClaudeProfileEverywhere(): Promise<void> {
  for (const { key } of getServedBindings()) {
    try {
      await applyClaudeProfileToThread(key);
    } catch (e) {
      console.warn(`[account] ${keyToString(key)}: moving the session onto its profile failed:`, e instanceof Error ? e.message : e);
    }
  }
}

/** The OpenCode providers' usage (`utils/openCodeUsage.ts`): polled with the Claude profiles below, cached in `state.json`. */
const openCodeUsagePoller = createOpenCodeUsagePoller({
  readCredentials: () => readOpenCodeCredentials(getOpenCodeAuthFilePath({ XDG_DATA_HOME: getOpenCodeStoreDataHome() })),
  getRecord: (providerId) => state.getOpenCodeProviderUsage(providerId),
  saveRecord: (providerId, record) => state.setOpenCodeProviderUsage(providerId, record),
});
const openCodeWorkerAccounts = createOpenCodeWorkerAccounts({
  getDataDir: resolveDataDir,
  getDefaultEnv: () => ({ XDG_DATA_HOME: getOpenCodeStoreDataHome() }),
  getStoreUsage: (provider) => state.getOpenCodeProviderUsage(provider),
  getStoreLabels: () => state.getOpenCodeDefaultLabels(),
  getEnv: () => process.env,
  usageStore: {
    getAll: () => state.getOpenCodeAccountUsages(),
    save: (id, record) => state.setOpenCodeAccountUsage(id, record),
    remove: (id) => state.deleteOpenCodeAccountUsage(id),
  },
});

/**
 * The registry of Claude profiles kept in step with the disk and the CLI, with no Telegram in the way (`utils/claudeProfileSync.ts`):
 * a profile folder under `DATA_DIR/claude-profiles/` signed in by hand is adopted, every profile's sign-in status is probed when it
 * is due. The usage poll below runs it first, so an instance that serves only a tracker sees every account; `/accounts` forces it.
 * `state` is assigned at boot, so the store reads it at each call.
 */
const claudeProfileSync = createClaudeProfileSync({
  store: {
    getClaudeProfileRecords: () => state.getClaudeProfileRecords(),
    getClaudeProfileRecord: (name) => state.getClaudeProfileRecord(name),
    getClaudeProfileInfo: (name) => state.getClaudeProfileInfo(name),
    upsertClaudeProfileRecord: (name, patch) => state.upsertClaudeProfileRecord(name, patch),
  },
  getDataDir: () => resolveDataDir(),
  readStatus: readClaudeAuthStatusUnder,
  // A folder made by hand may lack the links into `~/.claude` (the transcripts above all): the one idempotent layout call adds them.
  ensureLayout: (name) => { createClaudeProfileLayout({ dataDir: resolveDataDir(), name }); },
});

/**
 * The per-profile usage cache (`utils/claudeUsageRefresher.ts`): every signed-in profile's windows off the
 * OAuth usage endpoint on a 10-minute timer, on `/account` open and on a `claude_profiles` call, plus the
 * `rate_limit_event` frames the json-stream sessions report. Snapshots live on the profile records.
 */
const claudeUsageRefresher = createClaudeUsageRefresher({
  syncProfiles: () => syncClaudeProfilesAndRefusals(),
  listProfiles: () => [
    {
      name: defaultClaudeProfileName, configDir: null,
      loggedIn: state.getClaudeProfileInfo(defaultClaudeProfileName)?.loggedIn, billing: state.getClaudeProfileInfo(defaultClaudeProfileName)?.billing,
    },
    ...Object.entries(state.getClaudeProfileRecords()).map(([name, record]) => ({
      name, configDir: resolveClaudeProfileDir(resolveDataDir(), name), loggedIn: record.loggedIn, billing: record.billing,
    })),
  ],
  getSnapshot: (name) => state.getClaudeProfileInfo(name)?.usage,
  saveSnapshot: (name, snapshot) => state.setClaudeProfileUsage(name, snapshot),
  readToken: (configDir) => readClaudeOAuthToken(configDir),
  fetchUsage: (accessToken, signal) => fetchClaudeUsage(accessToken, { signal }),
  refreshOpenCode: async (options) => {
    await Promise.all([openCodeUsagePoller.refreshAll(options), openCodeWorkerAccounts.refreshAll(options)]);
  },
  markOpenCodeStale: (reason) => {
    openCodeUsagePoller.markAllStale(reason);
    openCodeWorkerAccounts.markAllStale(reason);
  },
});

/**
 * What the daily recheck of a used-up API credit (`utils/claudeApiCreditRecheck.ts`) reads and does in the bot: the profiles
 * with their marks (after the operator's newer figures have ended the marks they supersede), their own keys, and the state it
 * writes — the attempt BEFORE the request, the renewal after an answer.
 */
const claudeApiCreditRecheckPorts: ClaudeApiCreditRecheckPorts = {
  nowMs: () => Date.now(),
  intervalMs: ENV.testTimings.creditRecheckIntervalMs ?? claudeApiCreditRecheckIntervalMs,
  listProfiles: () => {
    syncClaudeApiCreditAnchors();
    return Object.entries(state.getAllClaudeProfileInfos()).map(([name, record]) => ({
      name,
      billing: record.billing ?? null,
      // The refusal the operator acted on awaits its answer too: the account is in use again, but nothing has confirmed the credit.
      creditExhaustedAt: record.creditExhaustedAt ?? record.creditUnconfirmedSince ?? null,
      creditRecheckedAt: record.creditRecheckedAt ?? null,
    }));
  },
  readApiKey: (name) => {
    if (name === defaultClaudeProfileName) return readDefaultClaudeProfileApiKey(state.getClaudeProfileInfo(name)?.isConsoleLoginKey === true);
    const configDir = resolveClaudeProfileDir(resolveDataDir(), name);
    return configDir === null ? null : readClaudeProfileApiKey(configDir);
  },
  probe: (apiKey) => probeClaudeApiCredit(apiKey),
  markRechecked: (name, atIso) => state.setClaudeProfileCreditRechecked(name, atIso),
  onRenewed: (name, atIso) => {
    if (!state.setClaudeProfileCreditRenewed(name, atIso)) console.log(`[credit] ${name}: a refusal came in while the recheck was running, so the credit is not marked renewed`);
  },
  log: (line) => console.log(line),
  warn: (line) => console.warn(line),
};

/**
 * What the check of an agent's stop report on an API account (`utils/claudeApiAgentStop.ts`) reads and does in the bot: the same
 * key, attempt record and probe as the daily recheck above, a probe with a timeout of its own, and — instead of an unverified
 * used-up mark — a mark only on a refusal for the balance, an hour off AGENTS (their own field, never the topics' limit mark) otherwise.
 */
const claudeApiAgentStopPorts: ClaudeApiAgentStopPorts = {
  nowMs: () => Date.now(),
  readApiKey: (name) => claudeApiCreditRecheckPorts.readApiKey(name),
  probe: (apiKey, timeoutMs) => probeClaudeApiCredit(apiKey, { timeoutMs }),
  markRechecked: (name, atIso) => state.setClaudeProfileCreditRechecked(name, atIso),
  markUsedUp: (name, atIso) => state.setClaudeProfileCreditExhausted(name, atIso),
  holdOff: (name, untilIso) => state.setClaudeProfileAgentHoldUntil(name, untilIso),
  checkIsRenewalAwaited: (name) => state.getClaudeProfileInfo(name)?.creditUnconfirmedSince !== undefined,
  onRenewed: (name, atIso) => claudeApiCreditRecheckPorts.onRenewed(name, atIso),
  log: (line) => console.log(line),
  warn: (line) => console.warn(line),
};

/** The profile that owns a config directory (`null` = default); `null` for a directory outside the profiles root. */
function resolveClaudeProfileNameForDir(configDir: string | null): string | null {
  if (configDir === null) return defaultClaudeProfileName;
  const root = resolveClaudeProfilesRoot(resolveDataDir());
  if (!checkIsSameClaudeConfigDir(path.dirname(configDir), root)) return null;
  const name = path.basename(configDir);
  return state.getClaudeProfileRecord(name) ? name : null;
}

/**
 * A json-stream session's `rate_limit_event`: its windows refresh the owning profile's snapshot; a REJECTED
 * request marks the profile limited until the window resets (the `claude_profiles` ranking skips it; the
 * auto-switch phase will act on the same mark), an allowed one clears a stale mark.
 */
function onClaudeRateLimitEvent(configDir: string | null, event: ClaudeRateLimitEvent): void {
  const name = resolveClaudeProfileNameForDir(configDir);
  if (name === null) return;
  claudeUsageRefresher.noteStreamWindows(name, event.windows);
  if (event.status === 'rejected' && event.resetsAtMs !== null) {
    state.setClaudeProfileLimitedUntil(name, new Date(event.resetsAtMs).toISOString());
  } else if (event.status === 'allowed' && state.getClaudeProfileInfo(name)?.limitedUntil) {
    state.setClaudeProfileLimitedUntil(name, null);
  }
}

/**
 * A json-stream turn's cost (`utils/claudeApiSpend.ts`): the topic's conversation baseline moves on for EVERY account
 * (a later API turn of the same conversation must count only itself), and the turn's spend adds to the account's only
 * when it is billed to API credits. A billed turn that went through ends a used-up-credits mark on whatever account it
 * ran on: the balance is back.
 */
function onClaudeTurnCost(key: SessionKey, configDir: string | null, report: ClaudeTurnCostReport): void {
  const turnCostUsd = computeClaudeTurnCostUsd({ previous: state.getClaudeCostBaseline(key), ...report });
  state.setClaudeCostBaseline(key, { sessionId: report.sessionId, totalCostUsd: report.totalCostUsd });
  const name = resolveClaudeProfileNameForDir(configDir);
  if (name === null) return;
  // Read first: a figure newer than the account's used-up evidence ends it before this turn is judged against it.
  const creditAnchors = syncClaudeApiCreditAnchors();
  const info = state.getClaudeProfileInfo(name);
  // The refusal the operator acted on (picked the account again) is still evidence: the turn that now goes through renews.
  const outcome = getClaudeTurnCostOutcome({
    billing: info?.billing ?? null,
    isCreditExhausted: info?.creditExhaustedAt !== undefined || info?.creditUnconfirmedSince !== undefined,
    isError: report.isError,
    turnCostUsd,
  });
  const nowIso = new Date().toISOString();
  // A billed turn that goes through on an API account marked used up — or one the operator picked again after the refusal — is
  // the proof the daily recheck looks for: the credit is back, and the account's spend counter starts over from this turn.
  if (outcome.isCreditMarkCleared && info?.billing === 'api') state.setClaudeProfileCreditRenewed(name, nowIso);
  else if (outcome.isCreditMarkCleared) state.liftClaudeProfileCreditExhaustion(name);
  if (outcome.spendUsd === null) return;
  const apiSpend = addClaudeApiSpend(info?.apiSpend, outcome.spendUsd, nowIso);
  state.setClaudeProfileApiSpend(name, apiSpend);
  // The same spend also counts in the account's credit period (`utils/claudeApiCredit.ts`), read AFTER a renewal above.
  const period = getClaudeApiCreditPeriod({ anchor: creditAnchors[name], renewedAt: state.getClaudeProfileInfo(name)?.creditRenewedAt, apiSpend });
  const creditSpend = addClaudeApiCreditSpend(state.getClaudeProfileInfo(name)?.creditSpend, period, outcome.spendUsd);
  if (creditSpend) state.setClaudeProfileCreditSpend(name, creditSpend);
}

/**
 * Read the operator's credit figures (`utils/claudeApiCredit.ts`) AND settle what they supersede: a figure newer than an
 * account's used-up evidence (the mark, or the refusal the operator acted on) ends that evidence — the operator saying there is
 * money is the signal a billed turn going through is — so the stored mark, the fallback chain and the screens never contradict
 * the figure. It writes state: a call whose result is dropped is meant (a read path that must see the settled marks).
 */
function syncClaudeApiCreditAnchors(): ClaudeApiCreditAnchors {
  const anchors = readClaudeApiCreditAnchors(resolveDataDir());
  for (const name of listProfilesWithSupersededCreditEvidence(state.getAllClaudeProfileInfos(), anchors)) state.clearClaudeProfileCreditEvidence(name);
  return anchors;
}

/** Every Claude profile's usage view as the bot knows it now: its record plus the operator's credit figures. */
function getClaudeProfileUsageViews(): ClaudeProfileUsageView[] {
  return buildClaudeProfileUsageViews({ dataDir: resolveDataDir(), records: state.getAllClaudeProfileInfos(), creditAnchors: syncClaudeApiCreditAnchors() });
}

/** One profile's usage view — the very one `/limits` renders, for the rows of `/accounts`. */
function getClaudeProfileUsageView(name: string): ClaudeProfileUsageView {
  return buildClaudeProfileUsageView({ dataDir: resolveDataDir(), name, record: state.getClaudeProfileInfo(name), creditAnchor: syncClaudeApiCreditAnchors()[name], records: state.getAllClaudeProfileInfos() });
}

/** The model a topic's Claude session runs (or last ran), for the usage ranking's choice of windows. */
function getThreadClaudeModel(key: SessionKey): string | null {
  return getThreadAdapter(key).getCurrentModel?.(key) ?? state.getAgent(key)?.model ?? null;
}

/** What `/status` names of a Claude profile: its last probed sign-in and email, and its limit mark (none until probed). */
function readStatusAccountSource(name: string): ThreadStatusAccountSource {
  syncClaudeApiCreditAnchors();
  const info = state.getClaudeProfileInfo(name);
  return {
    name, label: getClaudeProfileLabel(name), email: info?.email ?? null, loggedIn: getClaudeProfileSignedIn(info), limitedUntil: info?.limitedUntil ?? null,
    billing: info?.billing ?? null, creditExhaustedAt: info?.creditExhaustedAt ?? null, ...(info?.apiSpend ? { apiSpend: info.apiSpend } : {}),
  };
}

/** Whether the topic's agent is a Claude backend (a usage limit there is a limit of its account profile). */
function checkIsClaudeProfileBackend(key: SessionKey): boolean {
  const adapter = getThreadAdapter(key);
  return adapter instanceof ClaudeJsonStreamAdapter || adapter instanceof ClaudeCliAdapter;
}

// ── the fallback chain (`/fallback`): `utils/fallbackChain.ts`, `utils/fallbackBridge.ts`, `commands/fallbackChain.ts` ──

/** A chain rung for the topic's own language (the picker and the notices name it the same way: an account by its display name). */
function formatFallbackEntry(entry: FallbackChainEntry): string {
  return formatFallbackEntryLabel(entry, { claude: t('fallback.backendClaude'), openCode: t('fallback.backendOpenCode'), topicModel: t('fallback.topicModel'), profileLabel: getClaudeProfileLabel, openCodeAccountName: (target) => getOpenCodeAccountName(state.getOpenCodeDefaultLabels(), target) });
}

/**
 * A chain rung for the log and for the agent's context bridge: the same words, an account by its fixed id — what agents record and pass
 * to `claude_profiles` (a display name may change, and may hold an email).
 */
function formatFallbackEntryById(entry: FallbackChainEntry): string {
  return formatFallbackEntryLabel(entry, { claude: t('fallback.backendClaude'), openCode: t('fallback.backendOpenCode'), topicModel: t('fallback.topicModel') });
}

/**
 * @description What is connected NOW — the input of the chain draft, the picker rows and the ranking: every
 * Claude profile with its usage view, the OpenCode models the server is authenticated for (its live catalog —
 * `opencode models` lists only providers with credentials; an absent or failing CLI yields none), every named OpenCode
 * login with its own catalog (read only for a signed-in one, cached like the store's), the models topics recently picked
 * (newest first; a pick on a named login with its login) and the OpenCode limit marks.
 */
async function detectFallbackOptions(): Promise<FallbackDetection> {
  let openCodeModels: string[] = [];
  try {
    openCodeModels = (await getAdapter(openCodeAdapterName).getAvailableModels?.()) ?? [];
  } catch (e) {
    console.warn('[fallback] the OpenCode catalog is unavailable:', e instanceof Error ? e.message : e);
  }
  const recentOpenCodeModels: string[] = [];
  const recentOpenCodeAccountModels: Array<{ account: string; label: string }> = [];
  for (const { keyString, label } of listSavedOpenCodeModelPicks().reverse()) {
    const pickKey = tryKeyFromString(keyString);
    const account = pickKey ? state.getAgent(pickKey)?.openCodeProfileId : undefined;
    if (account === undefined) recentOpenCodeModels.push(label);
    else recentOpenCodeAccountModels.push({ account, label });
  }
  const metered = await detectMeteredOpenCodeAccounts();
  const openCodeAccounts = (await detectOpenCodeAccounts()).map((account) => (metered.namedLogins.has(account.id) ? { ...account, isMetered: true } : account));
  return {
    claudeProfiles: getClaudeProfileUsageViews(),
    openCodeModels,
    recentOpenCodeModels,
    openCodeLimits: state.getOpenCodeModelLimits(),
    openCodeAccounts,
    recentOpenCodeAccountModels,
    meteredOpenCodeProviders: metered.storeProviders,
  };
}

/** Every OpenCode account of this instance (`readOpenCodeAccounts`), with the provider catalog read (or peeked) by the caller. */
function readOpenCodeAccountsOfCatalog(catalog: OpenCodeProviderCatalog | null): ReturnType<typeof readOpenCodeAccounts> {
  return readOpenCodeAccounts({ dataDir: resolveDataDir(), storeDataHome: getOpenCodeStoreDataHome(), catalog, env: process.env, storeLabels: state.getOpenCodeDefaultLabels() });
}

/**
 * The OpenCode accounts billed per use (`checkIsOpenCodeAccountMetered`), for the draft to put them last and off: the store providers and
 * the named logins. Read without starting the shared server (a key from the environment is known only while its catalog is); nothing
 * when the accounts cannot be read.
 */
async function detectMeteredOpenCodeAccounts(): Promise<{ storeProviders: string[]; namedLogins: ReadonlySet<string> }> {
  try {
    const catalog = await readOpenCodeProviderCatalog({ isServerStartAllowed: false });
    const { accounts } = readOpenCodeAccountsOfCatalog(catalog);
    const metered = accounts.filter(checkIsOpenCodeAccountMetered);
    return {
      storeProviders: metered.filter((account) => account.source !== 'named').map((account) => account.provider),
      namedLogins: new Set(metered.filter((account) => account.source === 'named').map((account) => account.id)),
    };
  } catch (e) {
    console.warn('[fallback] the OpenCode accounts\' billing cannot be read:', e instanceof Error ? e.message : e);
    return { storeProviders: [], namedLogins: new Set() };
  }
}

/** The named OpenCode logins for {@link detectFallbackOptions}: a login whose folder or catalog cannot be read is left out or offers no model. */
async function detectOpenCodeAccounts(): Promise<NonNullable<FallbackDetection['openCodeAccounts']>> {
  let profiles: OpenCodeProfile[];
  try {
    profiles = listOpenCodeProfiles(resolveDataDir());
  } catch (e) {
    console.warn('[fallback] the named OpenCode logins cannot be listed:', e instanceof Error ? e.message : e);
    return [];
  }
  return Promise.all(profiles.map(async (profile) => {
    const isSignedIn = checkIsOpenCodeProfileSignedIn(profile);
    let models: string[] = [];
    if (isSignedIn) {
      try {
        models = (await getOpenCodeProfileAdapter(profile).getAvailableModels?.()) ?? [];
      } catch (e) {
        console.warn(`[fallback] the catalog of the OpenCode login ${profile.id} is unavailable:`, e instanceof Error ? e.message : e);
      }
    }
    return { id: profile.id, provider: profile.provider, isSignedIn, models };
  }));
}

/**
 * @description The profile the topic's LIVE Claude process runs on (the config directory it was spawned with),
 * which differs from the topic's pick while a switch is deferred or the pick was never applied. The pick when
 * there is no live process or its directory maps to no known profile.
 */
function resolveLiveClaudeProfileName(key: SessionKey): string {
  const adapter = getThreadAdapter(key);
  if (adapter instanceof ClaudeJsonStreamAdapter || adapter instanceof ClaudeCliAdapter) {
    const dir = adapter.getSessionClaudeConfigDir(key);
    if (dir !== undefined) {
      const live = resolveClaudeProfileNameForDir(dir);
      if (live !== null) return live;
    }
  }
  return state.resolveClaudeProfileName(key);
}

/**
 * @description Apply the account a Claude topic now resolves to (the follow-the-default tap): the plain apply, except
 * while a usage-limit wait is armed and the account differs from the one the process runs — then it is the same limit
 * move an operator's pick makes ({@link switchTopicByOperator}): applied NOW, the topic resumes like after a limit switch.
 */
async function applyClaudePickToThread(key: SessionKey): Promise<ClaudeProfileApplyOutcome> {
  if (checkIsClaudeProfileBackend(key)) {
    const from = getTopicFallbackPosition(key);
    const to: FallbackChainEntry = { backend: 'claude', profile: state.resolveClaudeProfileName(key), model: null };
    const route = decideOperatorSwitch({ isUsageLimitWaitArmed: getArmedApiRetry(key)?.kind === 'usageLimit', from, to, currentFamily: 'claude', hasConversation: false });
    if (route === 'limitMove') {
      const { isSwitched } = await switchTopicToFallbackEntry(key, from, to, { isAnnounced: true });
      return isSwitched ? 'respawned' : 'deferred';
    }
  }
  return applyClaudeProfileToThread(key);
}

/**
 * @description The rung a topic runs on now: its Claude profile and model on a Claude backend, its
 * `provider/model` on OpenCode with the named login it runs on, if any (`null` while OpenCode runs the server default —
 * nothing to mark or compare), `null` for a terminal or no agent.
 */
function getTopicFallbackPosition(key: SessionKey): FallbackChainEntry | null {
  if (checkIsClaudeProfileBackend(key)) return { backend: 'claude', profile: resolveLiveClaudeProfileName(key), model: getThreadClaudeModel(key) };
  const adapter = getThreadAdapter(key);
  if (adapter.name !== openCodeAdapterName) return null;
  const label = adapter.getCurrentModel?.(key);
  const parsed = label ? parseOpenCodeModelLabel(label) : null;
  if (!parsed) return null;
  const account = state.getAgent(key)?.openCodeProfileId;
  return account === undefined ? { backend: 'opencode', ...parsed } : { backend: 'opencode', ...parsed, account };
}

/**
 * @description Whether the account or model `key` runs on is marked limited now, and whether it is billed to API
 * credits — what the todo list's standalone reminder never fires into (D12).
 */
function getConversationAccountState(key: SessionKey): { isLimited: boolean; isApiBilled: boolean } {
  const position = getTopicFallbackPosition(key);
  if (position === null) return { isLimited: false, isApiBilled: false };
  const nowMs = Date.now();
  const checkIsFuture = (instant: string | undefined): boolean => instant !== undefined && Date.parse(instant) > nowMs;
  if (position.backend === 'opencode') return { isLimited: checkIsFuture(state.getOpenCodeModelLimitedUntil(buildOpenCodeLimitKey(position))), isApiBilled: false };
  syncClaudeApiCreditAnchors();
  const info = state.getClaudeProfileInfo(position.profile);
  return { isLimited: checkIsFuture(info?.limitedUntil) || info?.creditExhaustedAt !== undefined, isApiBilled: info?.billing === 'api' };
}

/**
 * @description A person wrote in the conversation (a message, voice, file, album; an issue's request): the idle countdown
 * restarts, the todo reminder's silence after ignored reminders ends (D13), and a question the
 * idle compaction re-asked is closed as unanswered — they wrote something else instead of tapping it, like a live
 * question a message cancels, and its buttons must not be tapped later onto whatever the agent asks next. A tap on the
 * re-asked question takes its record before it gets here, so it is not closed by its own answer.
 */
function notePersonActivity(key: SessionKey): void {
  noteThreadActivity(key);
  getTodoRegistry().notePersonActivity(key);
  closeReAskedQuestion(key);
  // Their words go to the agent now — on an account that works, or back into the wait if none does — so no later resume adds a nudge.
  if (state.checkIsWaitingForClaudeAccount(key)) {
    void state.setWaitingForClaudeAccount(key, false).catch((e) => console.warn(`[accounts] ${keyToString(key)}: ending the wait for an account failed:`, e instanceof Error ? e.message : e));
  }
}

/**
 * @description What a usage limit on `key` leads to (`utils/fallbackChain.ts`): the rung the topic is on is
 * marked limited until the reset the error named (a Claude profile: else its session window, else the retry's
 * blind delay; an OpenCode model: else the blind delay), the usage snapshots are brought up to date, and the
 * chain's AVAILABLE rungs are listed in priority order. Without a configured chain a Claude topic falls back to
 * the within-Claude ranking by the soonest weekly reset (`utils/claudeLimitSwitch.ts`) — the behaviour before the chain existed. An
 * offer is remembered per thread under its episode so only ITS buttons can act on it. `none` for a topic with no account to
 * switch from, or when no rung can take over.
 *
 * A conversation of another platform (a Jira issue) takes the AUTOMATIC moves only, and only between Claude accounts: the chain's
 * Claude rungs when it has any (else the ranking), never an OpenCode rung (a cross-backend hand-over has no surface there). With no
 * account free its wait, like a topic's, ends at the EARLIEST reset of those accounts (`earliest`) and the retry kick moves it there;
 * the offer's buttons are Telegram's. With auto-switch OFF, or on OpenCode, such a conversation waits for its own reset.
 */
async function planFallbackSwitch(key: SessionKey, cls: AgentApiErrorClass, episodeId: number): Promise<FallbackSwitchPlan & { from: FallbackChainEntry | null; earliest: LimitWaitTarget | null }> {
  const from = getTopicFallbackPosition(key);
  const isTelegram = checkIsTelegramKey(key);
  if (from === null || !checkIsLimitSwitchPossible(isTelegram, from)) return { action: 'none', from, earliest: null };
  // The operator's waiting login pick is claimed before the first await: the waiting move's poll can never make it beside this plan.
  // It wins over the list and over auto-switch OFF when it can take the work over (`decideLimitSwitch`); otherwise it is off, said so.
  const waitingPick = pendingOpenCodeMoves.take(key);
  let isWaitingPickChosen = false;
  try {
    const plan = await planFallbackSwitchFrom(key, cls, episodeId, from, isTelegram, waitingPick);
    isWaitingPickChosen = waitingPick !== undefined && plan.action === 'auto' && checkIsSameFallbackEntry(plan.to, waitingPick);
    return plan;
  } finally {
    if (waitingPick !== undefined && !isWaitingPickChosen) await announceOpenCodeMoveCancelled(key, waitingPick);
  }
}

/** {@link planFallbackSwitch} past its claim of the waiting pick: mark the limited rung, read fresh figures, decide. */
async function planFallbackSwitchFrom(
  key: SessionKey,
  cls: AgentApiErrorClass,
  episodeId: number,
  from: FallbackChainEntry,
  isTelegram: boolean,
  waitingPick: OpenCodeMoveTarget | undefined,
): Promise<FallbackSwitchPlan & { from: FallbackChainEntry; earliest: LimitWaitTarget | null }> {
  const k = keyToString(key);
  const nowMs = Date.now();
  const resetAtMs = cls.kind === 'usageLimit' ? cls.resetAt : undefined;
  if (from.backend === 'claude') {
    // A used-up balance has no reset: its own flow marks the account (`creditExhaustedAt`) instead.
    if (cls.isBalanceExhausted !== true) state.setClaudeProfileLimitedUntil(from.profile, resolveClaudeLimitedUntil({
      resetAtMs,
      usage: state.getClaudeProfileInfo(from.profile)?.usage,
      existingLimitedUntil: state.getClaudeProfileInfo(from.profile)?.limitedUntil ?? null,
      nowMs,
      fallbackMs: usageLimitDefaultMs,
    }));
  } else {
    const limitKey = buildOpenCodeLimitKey(from);
    state.setOpenCodeModelLimitedUntil(limitKey, resolveOpenCodeLimitedUntil({
      resetAtMs,
      existingLimitedUntil: state.getOpenCodeModelLimitedUntil(limitKey),
      nowMs,
      fallbackMs: usageLimitDefaultMs,
    }));
  }
  // The Claude rungs are judged on fresh figures whatever backend hit the limit (a minute's cache) — waited for only briefly:
  // a stuck usage endpoint must never hold the switch or the wait notice of a topic that just hit its limit.
  await refreshUsageWithinBudget((options) => claudeUsageRefresher.refreshAll(options));
  const detection = await detectFallbackOptions();
  const { plan, waitTarget } = decideLimitSwitch({
    isTelegram,
    from,
    chain: state.getFallbackChain(),
    detection,
    isAutoSwitchEnabled: state.checkIsClaudeAutoSwitchOnLimitEnabled(key),
    nowMs: Date.now(),
    waitingPick,
  });
  if (plan.action === 'offer') fallbackSwitchOffers.set(k, { episodeId, from, candidates: plan.candidates });
  else fallbackSwitchOffers.delete(k);
  const detail = plan.action === 'auto' ? ` → ${formatFallbackEntryById(plan.to)}` : plan.action === 'offer' ? ` [${plan.candidates.map(formatFallbackEntryById).join(', ')}]` : '';
  // Nothing has room: the wait should end on the rung whose limit resets EARLIEST, not necessarily this one.
  console.log(`[fallback] ${k}: usage limit on ${formatFallbackEntryById(from)}; switch plan: ${plan.action}${detail}${waitTarget ? `; earliest reset: ${formatFallbackEntryById(waitTarget.entry)} at ${new Date(waitTarget.untilMs).toISOString()}` : ''}`);
  return { ...plan, from, earliest: waitTarget };
}

/** When the rung that hit the limit comes back, as a clock in the topic's zone; `null` when unknown or past. */
function getFallbackResetTime(from: FallbackChainEntry | null): string | null {
  if (from === null) return null;
  const until = from.backend === 'claude'
    ? state.getClaudeProfileInfo(from.profile)?.limitedUntil ?? null
    : state.getOpenCodeModelLimitedUntil(buildOpenCodeLimitKey(from)) ?? null;
  const untilMs = until === null ? Number.NaN : Date.parse(until);
  if (!Number.isFinite(untilMs) || untilMs <= Date.now()) return null;
  return formatLocalClockWithDateIfNotToday(untilMs, Date.now());
}

/**
 * The «switched» notice (`utils/fallbackSwitchNotice.ts`), with the reset of the exhausted rung when known — and, onto
 * an account billed to API credits, the line that it costs money per request and what it has spent so far.
 */
function getFallbackSwitchedNotice(from: FallbackChainEntry | null, to: FallbackChainEntry, runningModel: string | null, reason: FallbackSwitchReason = 'limit'): string {
  const notice = buildFallbackSwitchedNotice({ from, to, resetTime: getFallbackResetTime(from), runningModel, reason });
  const info = to.backend === 'claude' ? state.getClaudeProfileInfo(to.profile) : undefined;
  if (to.backend !== 'claude' || info?.billing !== 'api') return notice;
  return `${notice}\n${t('fallback.switchedToApi', { name: getClaudeProfileLabel(to.profile), spent: formatUsd(info.apiSpend?.totalUsd ?? 0) })}`;
}

/** The spend line a «credits used up» notice ends with (what the account spent through the bot); `''` before any spend. */
function getBalanceSpentLine(from: FallbackChainEntry | null): string {
  const spend = from?.backend === 'claude' ? state.getClaudeProfileInfo(from.profile)?.apiSpend : undefined;
  if (!spend) return '';
  return `\n${t('apiRetry.balanceSpent', formatClaudeApiSpendWords(spend, getCurrentTimezone(), Date.now()))}`;
}

/**
 * @description The model the topic's Claude session runs ACROSS a move onto `to`, for deciding whether the move
 * pins one (`getFallbackModelToPin`). A re-spawn onto another account keeps the model, but the new process reports
 * it only with its first frame — so it is read BEFORE the move, or the rung's alias would look "not running" and be
 * named and pinned (an extra re-spawn) for a session that already runs it. A move from another backend starts a
 * Claude session that runs no model yet (`null`: the rung's pin applies).
 */
function readRunningModelBeforeMove(key: SessionKey, from: FallbackChainEntry | null, to: FallbackChainEntry): string | null {
  return from?.backend === 'claude' && to.backend === 'claude' ? getThreadClaudeModel(key) : null;
}

/** Where the topic's agent keeps its conversation: its adapter, the bound folder (`null` when unbound) and the persisted session id (`null` when it holds none yet). */
function getConversationSource(key: SessionKey): { adapter: AgentAdapter; workDir: string | null; sessionId: string | null } {
  const adapter = getThreadAdapter(key);
  const decision = getWorkDirStartDecision(key);
  const sessionId = getPersistedSessionIdForAdapter(state.getAgent(key) ?? null, adapter.name, checkIsClaudeBackend(adapter.name));
  return { adapter, workDir: decision.ok ? decision.workDir : null, sessionId };
}

/**
 * @description The last `limit` turns (oldest first) of the conversation the topic's agent holds, off its own
 * transcript. `[]` when it has none yet (no session id persisted); `null` when they cannot be read (no bound
 * folder, an adapter without a transcript reader, a read that failed).
 */
async function readConversationTurns(key: SessionKey, limit: number): Promise<RecentTurn[] | null> {
  const { adapter, workDir, sessionId } = getConversationSource(key);
  if (!sessionId) return [];
  if (workDir === null || !adapter.getRecentTurns) return null;
  try {
    return await adapter.getRecentTurns(key, workDir, sessionId, limit);
  } catch (e) {
    console.warn(`[fallback] ${keyToString(key)}: the previous agent's turns are unreadable:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * @description The summary the topic's agent's own compaction left in its conversation (`AgentAdapter.getSessionCompactionSummary`),
 * for the context bridge to hand on beside the turns; `null` when it has none, the backend keeps none, or it cannot be read.
 */
async function readConversationCompactionSummary(key: SessionKey): Promise<string | null> {
  const { adapter, workDir, sessionId } = getConversationSource(key);
  if (!sessionId || workDir === null || !adapter.getSessionCompactionSummary) return null;
  try {
    return await adapter.getSessionCompactionSummary(key, workDir, sessionId);
  } catch (e) {
    console.warn(`[fallback] ${keyToString(key)}: the previous agent's compaction summary is unreadable:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * @description The context bridge for a cross-backend switch (`utils/fallbackBridge.ts`), built BEFORE the old
 * adapter is stopped: its last turns off its own transcript (an unreadable one yields a bridge without turns) and the
 * summary of its own earlier compaction, if any.
 * `reason` is why the agent changes — a usage limit or the operator's own switch.
 */
async function buildFallbackBridge(
  key: SessionKey,
  input: { fromLabel: string; toLabel: string; reason: 'limit' | 'manual'; resetsAtText: string | null; userMessage?: string },
): Promise<string> {
  const turns = await readConversationTurns(key, fallbackBridgeTurnLimit) ?? [];
  const compactionSummary = await readConversationCompactionSummary(key);
  return buildFallbackBridgePrompt({ ...input, turns, compactionSummary, replyLanguage: getLocaleEndonym(getActiveLang()) });
}

/** The backend the topic's agent runs on, by name (`Claude` / `OpenCode`), for a label whose rung is unknown. */
function formatThreadBackend(key: SessionKey): string {
  const family = getBackendFamily(getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name);
  return family === null ? t('fallback.backendClaude') : formatBackendFamily(family);
}

/**
 * @description Move a limited topic onto rung `to` and continue the work there. WITHIN a backend the
 * conversation is kept: a Claude rung sets the topic's profile (the `/account` apply path re-spawns the live
 * session under the new directory, same transcript) and pins the rung's model when it names one the session is not
 * already running; an OpenCode rung changes the session's per-prompt model. ACROSS backends the topic's adapter
 * changes (the `/claude` / `/opencode` path: the old session is stopped and its id parked for a switch back), the
 * new session is started or resumed, and its first prompt is the context bridge instead of the plain "continue"
 * nudge. Either way the armed limit wait is disarmed and the prompt goes the way the wait's own resume would
 * deliver it. After a limit the turn is dead, so a working Claude session is moved at once; only one that cannot
 * be re-spawned yet (a tmux session with nothing to resume) keeps its wait and moves at turn end. Returns whether
 * the work continues now and the notice that says so (posted here only when `isAnnounced` — the auto-switch has no
 * other voice, while a tapped button's notice is edited into the same line by its handler). `reason: 'signIn'` is the same
 * move off a Claude account the CLI refused ({@link handleClaudeAuthRefusal}): only its notices and log line differ.
 *
 * A move onto the other backend refuses a person's message from here — nothing is awaited before — until it ends: its first prompt has
 * reached the new backend, or it failed (`ConversationEndings.refuseMessages`, review 25 #1). Written into the backend being left, the
 * message would be lost with it; written into the new one ahead of the bridge, it would reach an agent that does not know the
 * conversation yet; and between the two there is no agent to take it.
 */
async function switchTopicToFallbackEntry(
  key: SessionKey,
  from: FallbackChainEntry | null,
  to: FallbackChainEntry,
  options: { isAnnounced: boolean; isAutomatic?: boolean; reason?: FallbackSwitchReason; ending?: ConversationEnding },
): Promise<{ isSwitched: boolean; notice: string; isFailed?: boolean }> {
  // The limit decides where the work continues: an OpenCode login move still waiting for the turn's end would race it. It is the
  // target when it could take the work over (`decideLimitSwitch`); a move elsewhere tells the operator their pick is off.
  // Messages are refused first, ahead of anything the move waits on (review 25 #1).
  const stopRefusingMessages = checkIsFallbackMoveAcrossBackends(key, from, to) ? conversationEndings.refuseMessages(key) : null;
  try {
    const waitingPick = pendingOpenCodeMoves.peek(key);
    await pendingOpenCodeMoves.drop(key, { isAnnounced: waitingPick !== undefined && !checkIsSameFallbackEntry(waitingPick, to) });
    return await switchTopicToFallbackEntryNow(key, from, to, options);
  } finally {
    stopRefusingMessages?.();
  }
}

/** @description {@link switchTopicToFallbackEntry} itself, under the refusal its caller took for a move onto the other backend. */
async function switchTopicToFallbackEntryNow(
  key: SessionKey,
  from: FallbackChainEntry | null,
  to: FallbackChainEntry,
  options: { isAnnounced: boolean; isAutomatic?: boolean; reason?: FallbackSwitchReason; ending?: ConversationEnding },
): Promise<{ isSwitched: boolean; notice: string; isFailed?: boolean }> {
  const reason = options.reason ?? 'limit';
  const k = keyToString(key);
  const toLabel = formatFallbackEntry(to);
  const runningModel = readRunningModelBeforeMove(key, from, to);
  // The notice is a topic message: a conversation of another platform (a Jira issue) hears nothing — the log line below says it — and
  // its work simply continues.
  const say = async (notice: string): Promise<void> => {
    if (options.isAnnounced && checkIsTelegramKey(key)) await replyToThread(key, notice);
  };
  const fail = async (error: string): Promise<{ isSwitched: boolean; notice: string; isFailed: boolean }> => {
    const notice = t('fallback.switchFailed', { to: toLabel, error });
    await say(notice);
    return { isSwitched: false, notice, isFailed: true };
  };
  let firstPrompt: LimitResumeMessage | null = null;
  let isStoppingBackground = false;
  if (from?.backend === 'claude' && to.backend === 'claude') {
    // The same account on another model (a pick beyond the limit's scope) is no account pick: the topic keeps following General.
    if (from.profile !== to.profile) await state.setClaudeProfileOverride(key, to.profile);
    // The turn is dead after a limit: re-spawn now, even over background work (it is stopped; the notice says so).
    lostWorkFoldingKeys.add(k);
    let outcome: ClaudeProfileApplyOutcome;
    try {
      outcome = await applyClaudeProfileToThread(key, { isAfterLimit: true });
    } finally {
      lostWorkFoldingKeys.delete(k);
    }
    if (outcome === 'deferred' || outcome === 'restartRequired') {
      fallbackSwitchOffers.delete(k);
      const notice = buildFallbackDeferredNotice(from, to, reason);
      await say(notice);
      return { isSwitched: false, notice };
    }
    // The re-spawn took the old process's background work: the notice below says so, the continue nudge tells the agent.
    const cutOffWork = takeLostWorkOf(key);
    isStoppingBackground = checkHasLostBackgroundWork(cutOffWork);
    if (cutOffWork) await foldLostWorkIntoNextPrompt(key, { ...cutOffWork, reason: 'restarted', lostAt: Date.now() });
  } else if (to.backend === 'opencode' && !checkIsFallbackMoveAcrossBackends(key, from, to)) {
    if (to.account !== state.getAgent(key)?.openCodeProfileId) {
      // Another login of the conversation: the same session moves onto it now — the turn ended with the limit.
      const moved = await moveOpenCodeAccount(key, to.account, buildOpenCodeModelLabel(to), { isAfterLimit: true });
      if (moved.status !== 'moved') return fail(moved.text);
    } else {
      const error = await getThreadAdapter(key).setModel?.(key, buildOpenCodeModelLabel(to));
      if (error) return fail(error);
    }
  } else {
    // Onto the other backend, which ends the conversation the move leaves: held from here — nothing above awaits —, ahead of the bridge,
    // unless the caller held it already, so a stop under way drops what it held instead of resuming the backend being left (review 24 #1).
    const ending = options.ending ?? conversationEndings.hold(key);
    // What the agent took in, read at the moment the bridge reads its transcript: a message it takes in later is in neither (review 27
    // nit 5).
    const promptsReachedOrHeld = requestWakeUpEngine?.readPromptsReachedOrHeld(key);
    let bridge: string;
    try {
      bridge = await buildFallbackBridge(key, {
        fromLabel: from ? formatFallbackEntryById(from) : formatThreadBackend(key),
        toLabel: formatFallbackEntryById(to),
        reason: 'limit',
        resetsAtText: getFallbackResetTime(from),
      });
      // An automatic fallback keeps the conversation (parked, bridged): the questions it had set aside stay open for a late answer.
      isStoppingBackground = await moveTopicToOtherBackend(key, ending, to.backend, to.backend === 'claude' ? to.profile : null, {
        isConversationKept: options.isAutomatic === true,
        promptsReachedOrHeld,
        openCodeAccount: to.backend === 'opencode' ? to.account ?? null : undefined,
      });
    } finally {
      ending.release();
    }
    if (to.backend === 'opencode') {
      const error = await getThreadAdapter(key).setModel?.(key, buildOpenCodeModelLabel(to));
      if (error) return fail(error);
    }
    firstPrompt = { text: bridge, carriedRequestIds: [] };
  }
  // From the end of the wait until the continue prompt is forwarded, the idle the limit left behind is not a turn end (the
  // same hold a retry kick has): the model pin below re-spawns the session for seconds, and a wake-up engine that polled
  // then would remind the agent on top of the prompt this move is about to send. A kick that moved the topic holds it already.
  const isHoldingTurnEnd = !apiRetryKicksInFlight.has(k);
  if (isHoldingTurnEnd) apiRetryKicksInFlight.add(k);
  try {
    cancelApiRetry(key); // retires the offer too: the switch consumed it
    const notice = `${getFallbackSwitchedNotice(from, to, runningModel, reason)}${isStoppingBackground ? `\n${t('fallback.backgroundStopped')}` : ''}`;
    console.log(`[fallback] ${k}: switched from ${from ? formatFallbackEntryById(from) : '?'} to ${formatFallbackEntryById(to)} after ${reason === 'signIn' ? 'its account was refused' : 'a usage limit'}${firstPrompt ? ' (cross-backend, bridged)' : ''}; resuming`);
    await say(notice);
    await resumeTopicOnNewSession(key, {
      modelToPin: getFallbackModelToPin(to, runningModel),
      // Read after the session is up: the open requests may have changed while it started.
      getFirstPrompt: () => firstPrompt ?? getLimitResumeMessage({
        continueNudge: t('apiRetry.continueNudge'),
        untakenRequestPrompts: getPromptsNotTakenIn(requestLimitWaitAnswerDeps?.ledger.listOpenRequestsOf(key) ?? []),
      }),
    });
    return { isSwitched: true, notice };
  } finally {
    if (isHoldingTurnEnd) apiRetryKicksInFlight.delete(k);
  }
}

/**
 * @description Whether {@link switchTopicToFallbackEntry} moves `key` from `from` onto `to` ACROSS backends — the move that ends the
 * conversation it leaves — rather than to another Claude account or another OpenCode model of the same conversation.
 */
function checkIsFallbackMoveAcrossBackends(key: SessionKey, from: FallbackChainEntry | null, to: FallbackChainEntry): boolean {
  if (from?.backend === 'claude' && to.backend === 'claude') return false;
  // An OpenCode topic on the server's default model has no rung (`from` is null), yet it is on OpenCode all the same.
  const isSameFamily = (from?.backend ?? getTopicBackendFamily(key)) === to.backend;
  return !(isSameFamily && to.backend === 'opencode');
}

/**
 * @description The move ACROSS backends both the usage-limit switch and the operator's manual switch make, first
 * half: record `account` as the topic's own Claude pick when one is given (the chain's rung, the operator's pick — a
 * switch that only names the account the topic follows passes `null`), then `switchThreadAdapter` stops the old
 * session, parks its id and brings back the target family's parked one. The context bridge is built BEFORE this, while
 * the adapter being left still runs, and the caller's `ending` holds the conversation from before the bridge.
 * `options.promptsReachedOrHeld` is what the agent took in, read when the bridge was built: it is handed to `switchThreadAdapter`'s close
 * of the requests, so a message is either carried by the bridge or told, never neither (review 27 nit 5). Resolves
 * whether the stop took background work with it — the caller tells the operator (the agent is told by the next prompt,
 * `switchThreadAdapter`).
 */
async function moveTopicToOtherBackend(key: SessionKey, ending: ConversationEnding, backend: BackendFamily, account: string | null, options: { isConversationKept?: boolean; promptsReachedOrHeld?: ReadonlySet<string>; openCodeAccount?: string | null } = {}): Promise<boolean> {
  if (account !== null) await state.setClaudeProfileOverride(key, account);
  // The old backend's stop and the id parking run as the conversation's one transition, after a re-spawn: a start or resume of the
  // old backend in flight is over first, and none comes back beside the new one (review 22, own pass). Held as ending the conversation
  // it leaves: what a stop queued ahead held is dropped with the line, never resumed into the backend being left — the bridge was built
  // before the move and never carries it (review 23 #1, review 24 #1).
  const lostWork = await ending.run(() => switchThreadAdapter(key, backend === 'claude' ? resolveClaudeBackendName(key) : openCodeAdapterName, options));
  return checkHasLostBackgroundWork(lostWork);
}

/**
 * @description The second half, after a move (across backends or between accounts): start or resume the topic's
 * session, pin the model the move asks for, and send it the first prompt (`getFirstPrompt`, read once the session is up;
 * `null` sends nothing — a topic with nothing to hand over just starts, `args` being the text typed with the command).
 * A session that cannot start posts why and sends nothing.
 */
async function resumeTopicOnNewSession(
  key: SessionKey,
  options: { modelToPin: string | null; getFirstPrompt: () => LimitResumeMessage | null; args?: string },
): Promise<void> {
  const k = keyToString(key);
  const ensured = await ensureAgentSession(key, { args: options.args });
  if (ensured.message) await replyToThread(key, ensured.message);
  if (!ensured.ok) return;
  if (options.modelToPin !== null) {
    const error = await getThreadAdapter(key).setModel?.(key, options.modelToPin);
    if (error) console.warn(`[fallback] ${k}: pinning the model ${options.modelToPin} failed: ${error}`);
  }
  const prompt = options.getFirstPrompt();
  if (prompt === null) return;
  // The move's continuation is tracked — every open request's counters reset, a limit stop lifted — only once its first prompt reached a
  // session: at once when forwarded, at its replay when it waited in a startup window. One that reached none (no session left, or a
  // window that dropped it) starts no turn, and a watch tracked for it would wait for good (review 20 #1).
  // The requests whose prompts it carries are named as it was built, never read again at its replay (review 21 nit 3).
  const trackContinuation = (): Promise<void> => requestWakeUpEngine?.trackContinuationTurn(key, { isCountersReset: true, carriedRequestIds: prompt.carriedRequestIds }) ?? Promise.resolve();
  const delivery = await deliverPromptOrBuffer(key, prompt.text, (outcome) => {
    if (outcome === 'replayed') {
      trackContinuation().catch((e) => console.error(`[fallback] ${k}: tracking the move's replayed first prompt failed:`, e instanceof Error ? e.message : e));
      return;
    }
    console.warn(`[fallback] ${k}: the first prompt after the move waited for a session start that dropped it; no turn is tracked for it`);
  });
  if (delivery === 'noSession') {
    console.warn(`[fallback] ${k}: the first prompt after the move reached no session; no turn is tracked for it`);
    return;
  }
  if (delivery === 'forwarded') await trackContinuation();
}

// ── a MANUAL switch between the two backends (`utils/backendSwitchPlan.ts`, `commands/backendSwitch.ts`) ──

/** The backend family the topic's agent runs on now (its in-memory pick, else the persisted one); `null` for none or a shell. */
function getTopicBackendFamily(key: SessionKey): BackendFamily | null {
  return getBackendFamily(getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name);
}

/**
 * Whether the topic's agent holds a conversation — running, or asleep with its session kept — with at least one turn
 * to hand over. An agent just started and not yet spoken to has none; a transcript that cannot be read counts as
 * one, since a needless question costs a tap and a silent switch costs the context.
 */
async function checkHasConversationToHandOver(key: SessionKey): Promise<boolean> {
  if (getTopicBackendFamily(key) === null) return false;
  if (!getThreadAdapter(key).checkIsActive(key) && getResumableSessionId(key) === null) return false;
  const turns = await readConversationTurns(key, 1);
  return turns === null || turns.length > 0;
}

/**
 * @description Where a manual switch to `backend` takes the topic: Claude → its account (the pick, else the
 * default); OpenCode → the model it will run (a saved `/model` pick, else the server's default; `null` when the
 * server cannot say). The OpenCode model is for the question only — the switch leaves it alone.
 */
async function resolveBackendSwitchTarget(key: SessionKey, backend: BackendFamily): Promise<BackendSwitchTarget> {
  if (backend === 'claude') return { backend: 'claude', profile: state.resolveClaudeProfileName(key), isProfilePicked: false, model: null };
  // Back to a parked OpenCode session on a named login: the question names that login, and its model is read from its own server.
  const parkedLogin = state.getParkedSession(key)?.openCodeProfileId;
  const profile = parkedLogin === undefined ? undefined : getOpenCodeProfile(resolveDataDir(), parkedLogin);
  const adapter = profile === undefined ? getAdapter(openCodeAdapterName, key) : getOpenCodeProfileAdapter(profile);
  const modelLabel = await adapter.getProspectiveModelLabel?.(key).catch(() => null);
  return { backend: 'opencode', modelLabel: modelLabel ?? null, model: null, ...(profile === undefined ? {} : { account: profile.id }) };
}

/**
 * @description The gate every MANUAL start of the other backend goes through (`/claude`, `/opencode`, the agent
 * buttons): when the topic runs the other backend and holds a conversation,
 * ask first and let the answer make the switch. Returns whether it asked — the caller then stops; `false` means
 * nothing to hand over (a fresh topic, the same backend, a shell) and the caller goes ahead as it always did.
 * `userMessage` is the text typed with the command; the switch passes it on inside the context bridge.
 */
async function askBeforeCrossBackendSwitch(key: SessionKey, backend: BackendFamily, userMessage?: string): Promise<boolean> {
  const currentFamily = getTopicBackendFamily(key);
  if (currentFamily === null || !checkNeedsBackendSwitchConfirmation({
    currentAdapterName: getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name,
    targetBackend: backend,
    hasConversation: await checkHasConversationToHandOver(key),
  })) return false;
  await askBackendSwitch(key, { from: currentFamily, target: await resolveBackendSwitchTarget(key, backend), userMessage });
  return true;
}

/**
 * @description Move the topic onto the other backend by the operator's own choice — the cross-backend move of the
 * usage-limit switch (`moveTopicToOtherBackend` + `resumeTopicOnNewSession`): the context bridge is built from the
 * conversation being left, the target family's parked conversation comes back, and the bridge is the new session's
 * first prompt. A Claude account the operator PICKED (`isProfilePicked`) becomes the topic's own pick; `/claude` leaves
 * the topic following General. A topic with nothing to hand over (`isBridged: false`) just starts the target the way
 * `/claude` / `/opencode` do. `userMessage` rides inside the bridge.
 */
async function executeBackendSwitch(key: SessionKey, target: BackendSwitchTarget, options: { isBridged: boolean; userMessage?: string; ending?: ConversationEnding }): Promise<void> {
  // A person's message is refused from here until the new backend took the move's first prompt (the bridge, or the start that carries the
  // text typed with the command), as in the limit move (review 25 #1) — the tap's hold refuses it until this takes over.
  const stopRefusingMessages = conversationEndings.refuseMessages(key);
  try {
    // The move ends the conversation it leaves: held from here, ahead of the bridge, unless the tap that asked for it holds it already —
    // a stop under way drops what it held instead of resuming the backend being left (review 24 #1).
    const ending = options.ending ?? conversationEndings.hold(key);
    // What the agent took in, read at the moment the bridge reads its transcript (review 27 nit 5).
    const promptsReachedOrHeld = requestWakeUpEngine?.readPromptsReachedOrHeld(key);
    let bridge: string | null;
    let isStoppingBackground: boolean;
    try {
      bridge = options.isBridged
        ? await buildFallbackBridge(key, {
          fromLabel: formatThreadBackend(key),
          toLabel: formatBackendSwitchBridgeLabel(target),
          reason: 'manual',
          resetsAtText: null,
          userMessage: options.userMessage,
        })
        : null;
      isStoppingBackground = await moveTopicToOtherBackend(key, ending, target.backend, target.backend === 'claude' && target.isProfilePicked ? target.profile : null, {
        promptsReachedOrHeld,
        // A picked login (`null`: the store's) wins, and `/opencode` names none: it comes back to the parked session's login.
        openCodeAccount: target.backend === 'opencode' ? target.account : undefined,
      });
    } finally {
      ending.release();
    }
    // The operator hears that the background work died with the old session; its agent hears it in the first prompt.
    if (isStoppingBackground) await replyToThread(key, t('fallback.backgroundStopped'));
    cancelApiRetry(key); // a wait armed for the backend just left is over
    await resumeTopicOnNewSession(key, {
      modelToPin: getBackendSwitchModelToPin(target),
      getFirstPrompt: () => (bridge === null ? null : { text: bridge, carriedRequestIds: [] }),
      args: bridge === null ? options.userMessage : undefined,
    });
  } finally {
    stopRefusingMessages();
  }
}

/**
 * @description Whether a pick, made while a usage-limit wait is armed, names another model of the SAME Claude account that the
 * limit does not cover — the usage windows that model drains are all known and below 100 % (a Fable-only weekly limit does not
 * stop `sonnet`; an exhausted session window stops every model; a model draining the same windows as the one that hit the limit
 * is covered whatever the figures say). Such a pick lets the work continue, so it is the limit move; the
 * figures are brought up to date first (bounded: a slow endpoint never holds the tap). Any other pick is not beyond a limit.
 */
async function checkIsPickBeyondLimit(from: FallbackChainEntry | null, to: FallbackChainEntry): Promise<boolean> {
  if (from?.backend !== 'claude' || to.backend !== 'claude' || to.model === null || from.profile !== to.profile) return false;
  await refreshUsageWithinBudget((options) => claudeUsageRefresher.refreshAll(options));
  return checkIsClaudeModelClearOfLimit(state.getClaudeProfileInfo(to.profile)?.usage, from.model, to.model, Date.now());
}

/** The rung as a manual switch's target: a picked Claude account (+ model alias), or an OpenCode model, both named in the question. */
function buildBackendSwitchTargetOfRung(to: FallbackChainEntry): BackendSwitchTarget {
  if (to.backend === 'claude') return { backend: 'claude', profile: to.profile, isProfilePicked: true, model: to.model };
  const target: BackendSwitchTarget = { backend: 'opencode', modelLabel: buildOpenCodeModelLabel(to), model: { providerId: to.providerId, modelId: to.modelId } };
  return { ...target, account: to.account ?? null };
}

/** Tell the operator the OpenCode login move they picked will not happen. */
async function announceOpenCodeMoveCancelled(key: SessionKey, to: OpenCodeMoveTarget): Promise<void> {
  await withThreadLocale(key, async () => {
    await replyToThread(key, t('accounts.openCodeMoveCancelled', { name: formatOpenCodeMoveTargetName(to) }));
  });
}

/**
 * The moves onto another OpenCode login the operator asked for while the agent worked (D18, `utils/openCodePendingMoves.ts`): made
 * once the turn is over — the limit move when the turn ended in a usage limit (the wait is armed then), else the plain move.
 */
const pendingOpenCodeMoves = createPendingOpenCodeMoves({
  readTurnState: (key) => {
    if (getTopicBackendFamily(key) !== 'opencode') return 'left';
    // A turn that ended on an API error is not over until its handling (the limit plan, which claims the pick) has landed.
    if (apiErrorsInHandling.has(keyToString(key))) return 'working';
    return checkIsTurnOrWorkRunning(getThreadAdapter(key), key) ? 'working' : 'over';
  },
  apply: (key, to) => withThreadLocale(key, async () => {
    // The turn ended in a usage limit: the pick is the limit move, which continues the work (`decideOperatorSwitch`).
    if (getArmedApiRetry(key)?.kind === 'usageLimit') {
      const outcome = await switchTopicByOperator(key, to);
      if (outcome.kind === 'refused') await replyToThread(key, outcome.text);
      return 'done';
    }
    const result = await applyOpenCodeAccountMove(key, to, {});
    if (result.status === 'busy') return 'busy';
    console.log(`[accounts] ${keyToString(key)}: the OpenCode move onto ${to.account ?? 'the store login'} waited for the turn's end: ${result.status}`);
    await replyToThread(key, result.text);
    return 'done';
  }),
  announceCancelled: announceOpenCodeMoveCancelled,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs: 1000,
  log: (line) => console.log(line),
});

/** Whether `adapter` runs a turn for the topic or work of its own: a login move waits for both to end. */
function checkIsTurnOrWorkRunning(adapter: AgentAdapter, key: SessionKey): boolean {
  return adapter.checkIsBusy?.(key) === true || adapter.checkIsWorking?.(key) === true;
}

type OpenCodeAccountMoveResult = { status: 'moved' | 'deferred' | 'refused'; text: string };

/**
 * @description Move the topic's OpenCode conversation onto another login — a named one (`account`, its id) or the provider's login in
 * OpenCode's own store (`undefined`) — keeping its session id (every login's server shares one session store). The model: `model` when
 * given (the login must offer it), else the one the topic runs when that login offers it, else the provider's first model there (D17,
 * `pickOpenCodeAccountModel`). While the agent works the move waits for the turn's end (D18) — except after a usage limit
 * (`isAfterLimit`), when the turn is over whatever the flags say. Every call replaces a move still waiting.
 */
async function moveOpenCodeAccount(key: SessionKey, account: string | undefined, model: string | null, options: OpenCodeAccountMoveOptions = {}): Promise<OpenCodeAccountMoveResult> {
  await pendingOpenCodeMoves.drop(key);
  if (getTopicBackendFamily(key) !== 'opencode') return { status: 'refused', text: t('accounts.openCodeProfileRequiresTopic') };
  const to = await resolveOpenCodeMoveTarget(key, account, model);
  if (to === null) return { status: 'refused', text: t('accounts.openCodeProfileUnavailable') };
  const result = await applyOpenCodeAccountMove(key, to, options);
  if (result.status !== 'busy') return { status: result.status, text: result.text };
  pendingOpenCodeMoves.defer(key, to);
  return { status: 'deferred', text: t('accounts.openCodeMoveDeferred', { name: formatOpenCodeMoveTargetName(to) }) };
}

/** The sign-in method menu of a named OpenCode login (its provider's methods; one method starts at once). */
function showOpenCodeLoginSignInMethods(key: SessionKey, profile: OpenCodeProfile): Promise<void> {
  return showConnectMethodPicker(key, profile.provider, profile);
}

/**
 * What the usage pollers recorded for an OpenCode account (`account` absent = the provider's store login): the store's per-provider
 * record, or a named login's own (read for the sign-in it holds now). `/accounts` and `/limits` show it.
 */
function readOpenCodeAccountUsage(target: { provider: string; account?: string }): ClaudeUsageSnapshot | undefined {
  if (target.account === undefined) return state.getOpenCodeProviderUsage(target.provider)?.usage;
  return openCodeWorkerAccounts.getNamedLoginUsage(target.account) ?? undefined;
}

/**
 * @description Remove a named OpenCode login (D21): its sign-ins under way stop first (none may write into it afterwards), each topic that
 * runs on it moves to the provider's store login with its conversation, even mid-turn — its server stops with the login (`moved`); a topic
 * the store login cannot take (no sign-in or no model of that provider) keeps its conversation and meets the provider's sign-in error at
 * its next prompt (`stayed`). A topic waiting on a usage limit of the removed login does not keep that wait (D21, agent): it moves the way
 * an operator's pick does (`switchTopicByOperator` — the limit move: the wait is dropped and the work continues at once). Then the
 * login's files go, its server stops and its usage record is dropped.
 */
async function removeNamedOpenCodeLogin(profile: OpenCodeProfile): Promise<{ moved: number; stayed: number }> {
  await cancelOpenCodeOAuthLoginsOfAccount(profile.id);
  let moved = 0;
  let stayed = 0;
  for (const { key } of state.listBindings()) {
    if (state.getAgent(key)?.openCodeProfileId !== profile.id) continue;
    const isMoved = getTopicBackendFamily(key) === 'opencode' && await moveTopicOffRemovedOpenCodeLogin(key);
    if (isMoved) moved += 1;
    else stayed += 1;
  }
  // A topic that parked this login with its OpenCode session (a round trip through Claude) comes back on the store login.
  for (const { key } of state.listBindings()) {
    const parked = state.getParkedSession(key);
    if (parked?.openCodeProfileId !== profile.id) continue;
    const kept: ParkedSession = { ...parked };
    delete kept.openCodeProfileId;
    await state.setParkedSession(key, kept);
  }
  await removeOpenCodeAccount(profile);
  state.deleteOpenCodeAccountUsage(profile.id);
  return { moved, stayed };
}

/** One topic of {@link removeNamedOpenCodeLogin} onto the store login: the limit move while a usage-limit wait is armed, else a move now. */
async function moveTopicOffRemovedOpenCodeLogin(key: SessionKey): Promise<boolean> {
  if (getArmedApiRetry(key)?.kind !== 'usageLimit') return (await moveOpenCodeAccount(key, undefined, null, { isBusyIgnored: true })).status === 'moved';
  const to = await resolveOpenCodeMoveTarget(key, undefined, null);
  return to !== null && (await switchTopicByOperator(key, to)).kind === 'switched';
}

/**
 * The OpenCode adapters the boot repairs go over: the shared server's always, then the adapter of every named login a bound topic runs on
 * (a login whose folder is gone has no server to repair).
 */
function listOpenCodeAdaptersWithTopics(): AgentAdapter[] {
  const accounts = new Set<string>();
  for (const { key } of state.listBindings()) {
    const agent = state.getAgent(key);
    if (agent?.name === openCodeAdapterName && agent.openCodeProfileId !== undefined) accounts.add(agent.openCodeProfileId);
  }
  const profiles = [...accounts].flatMap((id) => {
    const profile = getOpenCodeProfile(resolveDataDir(), id);
    return profile === undefined ? [] : [profile];
  });
  return [getAdapter(openCodeAdapterName), ...profiles.map((profile) => getOpenCodeProfileAdapter(profile))];
}

/** What the move messages call the login a move goes to: the name every screen shows (the store login's: its provider id until renamed). */
function formatOpenCodeMoveTargetName(to: OpenCodeMoveTarget): string {
  return getOpenCodeAccountName(state.getOpenCodeDefaultLabels(), { provider: to.providerId, account: to.account });
}

/** The named login `account` (absent = the store login) and the models its server offers, as `provider/model` labels; `null` when the login is gone. */
async function readOpenCodeLoginModels(account: string | undefined): Promise<{ profile: OpenCodeProfile | undefined; models: string[] } | null> {
  const profile = account === undefined ? undefined : getOpenCodeProfile(resolveDataDir(), account);
  if (account !== undefined && profile === undefined) return null;
  return { profile, models: (await getOpenCodeProfileAdapter(profile).getAvailableModels?.()) ?? [] };
}

/**
 * @description The rung a move onto `account` goes to, read from that login's own catalog (D17's model rule); `null` when the login is
 * gone, the provider cannot be told (the store login with no model known) or the login offers no fitting model.
 */
async function resolveOpenCodeMoveTarget(key: SessionKey, account: string | undefined, requestedModel: string | null): Promise<OpenCodeMoveTarget | null> {
  const login = await readOpenCodeLoginModels(account);
  if (login === null) return null;
  const { profile, models } = login;
  const running = getThreadAdapter(key).getCurrentModel?.(key) ?? null;
  const providerId = profile?.provider ?? parseOpenCodeModelLabel(requestedModel ?? running ?? '')?.providerId;
  if (providerId === undefined) return null;
  const label = pickOpenCodeAccountModel({ models, providerId, requested: requestedModel, running });
  const parsed = label === null ? null : parseOpenCodeModelLabel(label);
  if (parsed === null) return null;
  return account === undefined ? { backend: 'opencode', ...parsed } : { backend: 'opencode', ...parsed, account };
}

/**
 * How a login move treats the topic's state: `isAfterLimit` — the limit move itself (it ignores a working turn and leaves the wait it is
 * part of to its caller); `isBusyIgnored` — a move that cannot wait for the turn's end (the login it leaves is being removed): it ignores
 * a working turn and keeps an armed retry, which then fires under the new login.
 */
interface OpenCodeAccountMoveOptions {
  isAfterLimit?: boolean;
  isBusyIgnored?: boolean;
}

/**
 * @description The move onto `to` now, as the conversation's one transition: `busy` when the agent works (unless `isAfterLimit` or
 * `isBusyIgnored`), `refused` when the topic runs no OpenCode or the login is gone; on a failed resume onto the new login the topic goes
 * back to where it ran. An operator's move ends an armed retry (it is the new start); the two other moves keep it.
 */
async function applyOpenCodeAccountMove(key: SessionKey, to: OpenCodeMoveTarget, options: OpenCodeAccountMoveOptions): Promise<{ status: 'moved' | 'busy' | 'refused'; text: string }> {
  return runCommandSessionTransition(key, async () => {
    const refused = (text: string) => ({ status: 'refused' as const, text });
    if (getTopicBackendFamily(key) !== 'opencode') return refused(t('accounts.openCodeProfileRequiresTopic'));
    const current = getThreadAdapter(key);
    if (options.isAfterLimit !== true && options.isBusyIgnored !== true && checkIsTurnOrWorkRunning(current, key)) return { status: 'busy', text: '' };
    const profile = to.account === undefined ? undefined : getOpenCodeProfile(resolveDataDir(), to.account);
    if (to.account !== undefined && !profile) return refused(t('accounts.openCodeProfileUnavailable'));
    const previous = state.getAgent(key)?.openCodeProfileId;
    const target = getOpenCodeProfileAdapter(profile);
    const oldModel = current.getCurrentModel?.(key) ?? null;
    const model = buildOpenCodeModelLabel(to);
    const sessionId = current.checkIsActive(key) ? state.getOpenCodeSessionId(key) : null;
    if (current !== target && sessionId) {
      startupPromptBuffer.markStarting(keyToString(key));
      // The conversation goes on under the other login: its stop is no end (an armed retry, the compaction state stay — S5 W2).
      openCodeAccountMoveStops.add(keyToString(key));
      try {
        await current.stopSessionAndWait?.(key);
      } finally {
        openCodeAccountMoveStops.delete(keyToString(key));
      }
    }
    const modelError = await target.setModel?.(key, model);
    if (!modelError) {
      await state.setAgent(key, { name: openCodeAdapterName, openCodeProfileId: profile?.id, model });
      if (current === target || !sessionId || await resumeSleepingSession(key, sessionId) === null) {
        if (options.isAfterLimit !== true && options.isBusyIgnored !== true) cancelApiRetry(key);
        await updatePinnedStatus(key).catch(() => {});
        return { status: 'moved', text: t('accounts.openCodeProfilePicked', { name: formatOpenCodeMoveTargetName(to) }) };
      }
      await state.setAgent(key, { name: openCodeAdapterName, openCodeProfileId: previous, model: oldModel ?? undefined });
      if (oldModel) await current.setModel?.(key, oldModel);
    }
    if (sessionId && current !== target && await resumeSleepingSession(key, sessionId) !== null) {
      startupPromptBuffer.discardPrompts(keyToString(key));
    }
    return refused(t('accounts.openCodeProfileUnavailable'));
  });
}

/**
 * @description The ONE path an operator's own pick takes — a row of `/limits` or `/accounts`, a model page,
 * `/accounts use` (`utils/operatorSwitchPlan.ts` decides which move it is):
 *   - a usage-limit wait is armed → the limit move (the wait is dropped and the work continues, a conversation is
 *     handed over without the question);
 *   - the backend the topic runs → a Claude pick changes the account (the live session is re-spawned, same
 *     conversation) and pins the rung's model when it names one; an OpenCode pick is the `/model` apply (its reply);
 *     a topic with no agent only records a Claude pick for its next start;
 *   - the other backend → the hand-over question when there is a conversation, else the switch at once.
 * The outcome tells the screen what to say; the question and the limit move's notice are already posted.
 */
async function switchTopicByOperator(key: SessionKey, to: FallbackChainEntry): Promise<OperatorSwitchOutcome> {
  // The operator's own pick of an account whose API credits were used up is the act that ends that mark (topped up, or
  // trying anyway): a failing request marks it again. An API account keeps the refusal as unconfirmed, so the first turn that
  // goes through still records the renewal.
  if (to.backend === 'claude') state.liftClaudeProfileCreditExhaustion(to.profile);
  // A newer pick replaces an OpenCode login move still waiting for the turn's end (D18).
  await pendingOpenCodeMoves.drop(key);
  const currentFamily = getTopicBackendFamily(key);
  const from = getTopicFallbackPosition(key);
  const isUsageLimitWaitArmed = getArmedApiRetry(key)?.kind === 'usageLimit';
  const route = decideOperatorSwitch({
    isUsageLimitWaitArmed,
    from,
    to,
    currentFamily,
    // Read only where it decides: with a wait armed a pick on the other backend is the limit move whatever it finds, so nothing is read
    // ahead of the move's hold on the conversation (review 24, own pass).
    hasConversation: !isUsageLimitWaitArmed && currentFamily !== null && currentFamily !== to.backend && await checkHasConversationToHandOver(key),
    isPickBeyondLimit: isUsageLimitWaitArmed && await checkIsPickBeyondLimit(from, to),
  });
  const target = buildBackendSwitchTargetOfRung(to);
  const label = formatBackendSwitchTarget(target);
  switch (route) {
    case 'limitMove': {
      const moved = await switchTopicToFallbackEntry(key, from, to, { isAnnounced: true });
      if (moved.isFailed) return { kind: 'refused', text: moved.notice };
      if (to.backend === 'opencode') return { kind: 'switched', text: t('backendSwitch.switched', { to: label }), label };
      return { kind: 'switched', text: t('account.setThisTopic', { name: getClaudeProfileLabel(to.profile), apply: t(`account.applied.${moved.isSwitched ? 'respawned' : 'deferred'}`) }), label };
    }
    case 'sameFamily': {
      if (to.backend === 'opencode') {
        if (to.account !== state.getAgent(key)?.openCodeProfileId) {
          const moved = await moveOpenCodeAccount(key, to.account, buildOpenCodeModelLabel(to));
          return moved.status === 'refused' ? { kind: 'refused', text: moved.text } : { kind: moved.status === 'moved' ? 'switched' : 'deferred', text: moved.text, label };
        }
        const { isOk, message, setModelError } = await applyModelSelection(key, buildOpenCodeModelLabel(to));
        return isOk ? { kind: 'switched', text: message, label } : { kind: 'refused', text: t('cb.model_error', { error: setModelError ?? message }) };
      }
      const runningModel = readRunningModelBeforeMove(key, from, to);
      // A model named for the account the topic already runs is a model change: it must not turn the topic's
      // following of General into a pick of its own.
      const isModelChangeOnly = to.model !== null && to.profile === resolveLiveClaudeProfileName(key);
      let switchedText = '';
      if (!isModelChangeOnly) {
        await state.setClaudeProfileOverride(key, to.profile);
        const outcome = await applyClaudeProfileToThread(key);
        switchedText = t('account.setThisTopic', { name: getClaudeProfileLabel(to.profile), apply: t(`account.applied.${outcome}`) });
      }
      const modelToPin = getFallbackModelToPin(to, runningModel);
      if (modelToPin === null) return { kind: 'switched', text: switchedText === '' && to.model !== null ? t('cb.model_set', { model: to.model }) : switchedText, label };
      const { isOk, message, setModelError } = await applyModelSelection(key, modelToPin);
      if (!isOk) return { kind: 'refused', text: t('cb.model_error', { error: setModelError ?? message }) };
      return { kind: 'switched', text: switchedText === '' ? message : `${switchedText}\n${message}`, label };
    }
    case 'askFirst': {
      // The route asks only when the topic runs a backend to hand over from.
      if (currentFamily === null) throw new Error(`${keyToString(key)}: the hand-over question was asked for a topic that runs no agent`);
      await askBackendSwitch(key, { from: currentFamily, target });
      return { kind: 'asked' };
    }
    case 'switchNow': {
      await executeBackendSwitch(key, target, { isBridged: false });
      return { kind: 'switched', text: t('backendSwitch.switched', { to: label }), label };
    }
  }
}

const { askBackendSwitch, registerBackendSwitchCallbacks } = createBackendSwitch({
  ...botCore,
  getCurrentFamily: getTopicBackendFamily,
  holdConversationEnding: (key) => conversationEndings.hold(key),
  performBackendSwitch: (key, target, options) => executeBackendSwitch(key, target, { isBridged: true, userMessage: options.userMessage, ending: options.ending }),
});
/**
 * @description A tap on a «switch to …» button of a limit notice: honoured only while the thread's open offer
 * is the button's episode and the index is inside that offer (a stale notice changes nothing). The
 * confirmation to edit the notice into, or `null` when the tap expired.
 */
async function takeFallbackSwitchOffer(key: SessionKey, episodeId: number, index: number): Promise<string | null> {
  const offer = fallbackSwitchOffers.get(keyToString(key)) ?? null;
  const decision = getFallbackSwitchTapDecision({ openOffer: offer, requestedEpisodeId: episodeId, index });
  if (decision.kind === 'expired' || offer === null) return null;
  const { notice } = await switchTopicToFallbackEntry(key, offer.from, decision.to, { isAnnounced: false });
  return notice;
}

/**
 * The `claude_profiles` MCP tool's answer: snapshots refreshed on demand (a minute's cache; the account a resumed session
 * was stopped on is re-read at once), then the launch pick — a new agent, or the session's own account when it is warm.
 * Only the accounts the operator's `/limits` list holds with an enabled rung are named once it lists any Claude account (an
 * account billed to API credits among them goes first, `getClaudeLaunchPick`). A resumed session reported stopped on an API
 * account is CHECKED, not believed (`verifyClaudeApiAgentStop`): one probe on its key marks the credit used up only if the API
 * refuses for the balance; otherwise the account is just kept off agents for an hour. The check runs beside the usage refresh
 * with a timeout of its own, so the answer is held for the longer of the two, never their sum. The refresh is waited for only
 * up to `claudeLaunchRefreshBudgetMs`; past it the cached figures are answered (an agent that waits on a silent tool call is
 * dropped by its own client after 300 s). A query by worker ROLE (`/workers`, `utils/workerRoles.ts`) reads the role's default first:
 * a Claude role's model goes into the pick (the Fable window counts for a Fable role); an OpenCode role's model is checked against
 * the catalog, read beside the refresh within the same budget — an unread catalog never makes the role unavailable.
 */
async function listClaudeProfilesForAgent(query: ClaudeProfilesQuery): Promise<ClaudeProfilesReport> {
  const workerRoles = readWorkerRolesSettings();
  const isOpenCodeRole = query.role !== null && resolveWorkerRole(workerRoles, query.role).value.cli === 'opencode';
  // The agent launches its worker under whichever folder the answer names, so every folder is put right before it is named.
  for (const view of getClaudeProfileUsageViews()) repairClaudeProfileFolder(view.configDir);
  const stoppedApiProfile = getApiProfileStoppedByAgent(getClaudeProfileUsageViews(), query, Date.now());
  const [openCodeCatalog] = await Promise.all([
    isOpenCodeRole ? readOpenCodeCatalogForWorker() : Promise.resolve(null),
    refreshClaudeUsageForLaunch(claudeUsageRefresher, { currentProfile: query.currentProfile, isStoppedByLimit: query.isStoppedByLimit, maxAgeMs: claudeUsageOnDemandMaxAgeMs }),
    stoppedApiProfile === null
      ? Promise.resolve()
      : verifyClaudeApiAgentStop(stoppedApiProfile, claudeApiAgentStopPorts).then(
        () => undefined,
        (e) => console.warn(`[credit] ${stoppedApiProfile}: checking an agent's stop report failed:`, e instanceof Error ? e.message : e),
      ),
  ]);
  const report = buildClaudeProfilesCreditReport(
    getClaudeProfileUsageViews(),
    getWorkerRolePickModel(workerRoles, query.role, query.model),
    Date.now(),
    {
      currentProfile: query.currentProfile,
      isStoppedByLimit: query.isStoppedByLimit,
      lastRunEndedAtMs: query.lastRunEndedAtMs,
      chainScope: getClaudeLaunchChainScope(state.getFallbackChain()),
    },
  );
  const worker = buildWorkerRoleReportForQuery(workerRoles, query.role, report.profiles, openCodeCatalog);
  // Every OpenCode account of every provider: the provider catalog (peeked — never starting the server) adds the providers OpenCode
  // enables without a stored sign-in and each provider's key variables.
  const accountsCatalog = await readOpenCodeProviderCatalog({ isServerStartAllowed: false });
  return { ...report, openCodeAccounts: openCodeWorkerAccounts.getAccounts(accountsCatalog), ...(worker === null ? {} : { worker }) };
}

/**
 * The OpenCode catalog for a worker role's check, waited for at most the launch refresh budget; `null` when it could not be read in
 * time (or failed) — the role is then NOT called unavailable. The adapter caches the list, so a recent read answers at once.
 */
async function readOpenCodeCatalogForWorker(): Promise<readonly string[] | null> {
  let budgetTimer: NodeJS.Timeout | undefined;
  const budget = new Promise<null>((resolve) => {
    budgetTimer = setTimeout(() => resolve(null), claudeLaunchRefreshBudgetMs);
  });
  const read = (async (): Promise<readonly string[] | null> => (await getAdapter(openCodeAdapterName).getAvailableModels?.()) ?? null)().catch((e: unknown) => {
    console.warn('[workers] the OpenCode catalog is unavailable:', e instanceof Error ? e.message : e);
    return null;
  });
  try {
    return await Promise.race([read, budget]);
  } finally {
    clearTimeout(budgetTimer);
  }
}

const { registerFallbackChainCommands, registerFallbackChainCallbacks, openAutoSwitchView, runAutoSwitchCommand, applyAutoSwitch } = createFallbackChain({
  ...botCore,
  applyAutoContinue: applyAutoContinueLimits,
  getArmedLimitRetryFireAt,
  getInstanceTimezone: getCurrentTimezone,
  refreshClaudeUsage: (options) => claudeUsageRefresher.refreshAll(options),
  detectFallbackOptions,
  getTopicPosition: getTopicFallbackPosition,
  takeSwitchOffer: takeFallbackSwitchOffer,
  // The reminders module is built further down; these run only when a 🔔 button is drawn or tapped, long after both exist.
  reminders: {
    readScope: (key, isGeneral) => readLimitRemindersScope(key, isGeneral),
    applyPickAndWord: (key, isGeneral, pick) => applyLimitRemindersPick(key, isGeneral, pick),
  },
  peekOpenCodeProviderCatalog: () => readOpenCodeProviderCatalog({ isServerStartAllowed: false }),
});

const { registerTodoCommands, registerTodoCallbacks } = createTodo({
  ...botCore,
  getTodoRegistry,
  readTodoSettings,
  getSettingsPath: () => getInstanceSettingsPath(),
  listTodoProjects,
  getConversationLabel: getTodoConversationLabel,
  getConversationActivity: getTodoPeerActivity,
});

// ── The limit reminders (`/limits_reminders`): `connectors/telegram/commands/limitReminders.ts`, `utils/limitRemindersScreenPlan.ts` ──
const {
  registerLimitRemindersCommands,
  registerLimitRemindersCallbacks,
  openPicker: openLimitRemindersPicker,
  readScope: readLimitRemindersScope,
  applyPickAndWord: applyLimitRemindersPick,
} = createLimitReminders({
  ...botCore,
  readInstanceLimitReminders: readLimitRemindersSettings,
  getSettingsPath: () => getInstanceSettingsPath(),
});

const { registerLimitsBoardCommands, registerLimitsBoardCallbacks } = createLimitsBoard({
  ...botCore,
  getInstanceTimezone: getCurrentTimezone,
  refreshUsage: (options) => claudeUsageRefresher.refreshAll(options),
  detectFallbackOptions,
  getTopicPosition: getTopicFallbackPosition,
  pickClaudeAccount: (key, isGeneral, name) => pickClaudeAccount(key, isGeneral, name),
  switchTopicByOperator,
  listClaudeModels: async (key) => (await getThreadAdapter(key).getAvailableModels?.()) ?? [],
  runAutoSwitchCommand,
  getArmedLimitRetryFireAt,
  openRemindersPicker: openLimitRemindersPicker,
  getOpenCodeAccountUsage: readOpenCodeAccountUsage,
  peekOpenCodeProviderCatalog: () => readOpenCodeProviderCatalog({ isServerStartAllowed: false }),
  startOpenCodeAccountSignIn: async (key, account) => {
    const profile = getOpenCodeProfile(resolveDataDir(), account);
    if (profile === undefined) await replyToThread(key, t('connect.accountGone', { name: getOpenCodeAccountLabel(account) }));
    else await showOpenCodeLoginSignInMethods(key, profile);
  },
});


/**
 * Whether a sign-in of an OpenCode account is under way in any topic — `provider`'s store login, or the named login `profileId`: its OAuth
 * flow running, its key awaited, or its method menu posted lately (it may still get its tap).
 */
function checkIsOpenCodeSignInUnderWay(account: { provider: string; profileId?: string }): boolean {
  return checkIsOpenCodeSignInRunning(account.provider, account.profileId)
    || [...pendingProviderConnects.values()].some((pending) => pending.providerId === account.provider && pending.profile?.id === account.profileId)
    || checkIsConnectMenuWaiting(connectMethodLists.values(), account, Date.now());
}

/**
 * The providers among `providers` whose FIRST account — OpenCode's own store login — a ➕ Add is giving them (`checkIsOpenCodeStoreLoginBeingAdded`
 * over the accounts as listed now, environment-key logins included). `/esc` passes only its own topic's store-login menus that still wait
 * (`getWaitingStoreMenuProviders`), so the running OpenCode server's catalog (never a server start) is asked only then — every other
 * `/esc` reaches the agent without it.
 */
async function getStoreLoginsBeingAdded(providers: readonly string[]): Promise<Set<string>> {
  if (providers.length === 0) return new Set(); // no waiting store-login menu here: no catalog read
  const read = readOpenCodeAccountsOfCatalog(await readOpenCodeProviderCatalog({ isServerStartAllowed: false }));
  const storeLabels = state.getOpenCodeDefaultLabels();
  return new Set(providers.filter((provider) => checkIsOpenCodeStoreLoginBeingAdded({ provider, storeLabels, read })));
}

/** The named logins a «➕ Add» created that have not signed in yet: removed once their first sign-in is cancelled or never starts. */
const newOpenCodeLogins = createNewOpenCodeLogins({
  readProfile: (id) => getOpenCodeProfile(resolveDataDir(), id),
  checkIsSignedIn: checkIsOpenCodeProfileSignedIn,
  checkIsSignInUnderWay: (profile) => checkIsOpenCodeSignInUnderWay({ provider: profile.provider, profileId: profile.id }),
  remove: async (profile) => { await removeNamedOpenCodeLogin(profile); },
});

const {
  registerClaudeAccountCommands,
  registerClaudeAccountCallbacks,
  checkIsAwaitingProfileName,
  cancelProfileNameCapture,
  submitProfileName,
  pickClaudeAccount,
  onClaudeProfileAuthStatus: recordClaudeProfileAuthStatus,
  onClaudeProfileApiKey: storeClaudeProfileApiKey,
} = createClaudeAccounts({
  ...botCore,
  getDataDir: resolveDataDir,
  getInstanceTimezone: getCurrentTimezone,
  refreshClaudeUsage: (options) => claudeUsageRefresher.refreshAll(options),
  syncClaudeProfiles: (options) => syncClaudeProfilesAndRefusals(options),
  readClaudeAuthStatus: readClaudeAuthStatusUnder,
  startClaudeProfileLogin: (key, profile) => startClaudeAuthLogin(key, profile),
  applyClaudeProfile: applyClaudePickToThread,
  applyClaudeProfileEverywhere,
  noteClaudeAccountsChanged: () => noteClaudeProfileUsability(),
  switchTopicByOperator,
  readOpenCodeAccounts: async (options) => {
    const catalog = await readOpenCodeProviderCatalog(options);
    return { catalog, ...readOpenCodeAccountsOfCatalog(catalog) };
  },
  listOpenCodeModelsOfAccount: async (account) => (await readOpenCodeLoginModels(account))?.models ?? [],
  getOpenCodeAccountUsage: (account) => {
    const usage = readOpenCodeAccountUsage({ provider: account.provider, ...(account.id === openCodeStoreAccountId ? {} : { account: account.id }) });
    return usage === undefined ? undefined : { usage };
  },
  removeOpenCodeLogin: removeNamedOpenCodeLogin,
  getTopicRun: (key) => ({ family: getTopicBackendFamily(key), rung: getTopicFallbackPosition(key) }),
  disconnectOpenCodeProvider: applyProviderDisconnect,
  startOpenCodeConnect: showConnectMethodPicker,
  showOpenCodeSignInMethods: showOpenCodeLoginSignInMethods,
  pickOpenCodeProfile: async (key, profile) => (await moveOpenCodeAccount(key, profile?.id, null)).text,
  checkIsOpenCodeStoreSignInRunning: (provider) => checkIsOpenCodeSignInUnderWay({ provider }),
  noteNewOpenCodeLogin: (profile) => newOpenCodeLogins.note(profile),
  releaseAbandonedOpenCodeLogins: async () => { await newOpenCodeLogins.releaseAbandoned(); },
  applyAutoSwitch,
  verifyAnthropicApiKey: (apiKey) => verifyAnthropicApiKey(apiKey),
  getProfileUsageView: getClaudeProfileUsageView,
  checkIsProfileMissingFromLimitsList: (name) => checkIsClaudeProfileMissingFromChain(state.getFallbackChain(), name),
});
claudeProfileAuthStatusSink = recordClaudeProfileAuthStatus;
claudeProfileApiKeySink = storeClaudeProfileApiKey;

const {
  registerSttCommands,
  registerSttCallbacks,
  startSttAutoInstall,
  resumeSttInstallAtBoot,
  getAwaitedSttStep,
  checkIsAnySttInputAwaited,
  submitSttInput,
  cancelSttInput,
} = createStt({
  ...botCore,
  getConfigPath: () => getSttConfigPath(),
  getDataDir: resolveDataDir,
  getResolvedSettings: getResolvedSttSettings,
  getOwnerContext: () => resolveSttOwnerContext(),
  owner: sttOwner,
  installJobs: sttInstallJobs,
  getGeneralKey: () => {
    const groupId = getAllowedGroupId();
    return groupId !== null ? makeTelegramKey(groupId, GENERAL_THREAD_ID) : null;
  },
});

const {
  registerTopicCommand,
  registerTopicCallbacks,
  checkIsAwaitingTopicInput,
  submitTopicInput,
  cancelTopicInput,
  cancelTopicWizard,
} = createTopicCommand({
  ...botCore,
  checkIsDmKey,
  disarmFolderCreation: (key) => {
    awaitingFolderName.delete(keyToString(key));
  },
  listAvailableSubdirs: () => listAvailableSubdirs(ENV.workRoot),
  createWorkFolder,
  bindNewTopic,
});

registerClaudeAccountCommands();

registerTopicCommand();

registerFallbackChainCommands();

registerLimitsBoardCommands();
registerLimitRemindersCommands();
registerTodoCommands();

registerSttCommands();

const { registerSelfUpdateCommands, registerSelfUpdateCallbacks } = createSelfUpdate({
  ...botCore,
  getUpdateEngine: () => updateEngine,
  getSettingsPath: () => getInstanceSettingsPath(),
  now: () => Date.now(),
  // The instance's time zone is `process.env.TZ` (`/timezone`), which `toLocaleTimeString` follows.
  formatClock: (epochMs) => new Date(epochMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
});

registerSelfUpdateCommands();

registerCompactionCommands();

/**
 * @description Build the agent-picker keyboard.
 *
 * One callback button per available adapter (2 per row); the adapter whose
 * name matches `currentName` carries a `✓` marker. Shared by the `/start` +
 * post-bind welcome buttons (initial render) and the `agent_<name>` callback
 * (re-render after a press) so the marker can never drift between the two
 * (B16, mirrors B12).
 */
function buildAgentKeyboard(
  available: ReadonlyArray<{ name: string; label: string }>,
  currentName: string,
) {
  const buttons = available.map(a =>
    Markup.button.callback(a.name === currentName ? `${a.label} ✓` : a.label, `agent_${a.name}`),
  );
  return Markup.inlineKeyboard(buttons, { columns: 2 });
}

/** Max chars of a session title rendered on an inline resume button. */
const sessionButtonTitleMaxLength = 40;

/**
 * @description Shared `/sessions` (and `/resume` synonym) handler.
 *
 * Lists resumable sessions for the thread's bound folder as BOTH numbered
 * text and tappable inline buttons, then arms session-pick mode so a bare
 * digit reply resumes the matching session. Guards mirror the `resume_<idx>`
 * button: topical-thread-only + binding required. Reused by the `/sessions`
 * and `/resume` commands and the `open_sessions` inline button so the picker
 * source stays single-sourced.
 */
async function handleSessionsList(key: SessionKey): Promise<void> {
  if (checkIsGeneral(key)) {
    await replyToThread(key, t('cb.resume_only_topical'));
    return;
  }
  if (!state.getBinding(key)) {
    const subdirs = listAvailableSubdirs(ENV.workRoot);
    const extra = buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!state.getBinding(key));
    await replyToThread(key, t('thread.no_binding'), extra);
    return;
  }

  // Guarded by the `!state.getBinding` early-return above, so workDir is
  // non-null here; the explicit check keeps the no-fallback contract honest.
  const workDirDecision = getWorkDirStartDecision(key);
  if (!workDirDecision.ok) {
    await replyToThread(key, workDirDecision.message);
    return;
  }
  const workDir = workDirDecision.workDir;
  const adapter = getThreadAdapter(key);
  let sessions: AgentSession[];
  try {
    sessions = await adapter.getSessions(key, workDir);
  } catch (e) {
    console.error('[Bot] getSessions:', e);
    await replyToThread(key, t('session.load_failed'));
    return;
  }

  if (sessions.length === 0) {
    await replyToThread(key, t('session.none'));
    return;
  }

  // Audit S4 / #7: stash the full id list per thread so the `resume_<idx>`
  // callback (and the digit reply) can recover the full id — Telegram's
  // callback_data cap would otherwise truncate long OpenCode session ids.
  const shown = sessions.slice(0, sessionsDisplayLimit);
  const kStr = keyToString(key);
  threadSessionLists.set(kStr, shown.map(s => s.id));
  awaitingSessionSelection.add(kStr);

  const lines = [t('session.list_header', { label: adapter.label })];
  const buttons = shown.map((s, idx) => {
    const timeAgo = formatTimeAgo(s.updatedAt);
    const title = (s.title || s.id).slice(0, sessionButtonTitleMaxLength);
    lines.push(`${idx + 1}. ${title} (${timeAgo})`);
    return Markup.button.callback(`${title} (${timeAgo})`, `resume_${idx}`);
  });
  lines.push('');
  lines.push(t('session.list_footer', { max: shown.length }));

  await replyToThread(key, lines.join('\n'), Markup.inlineKeyboard(buttons, { columns: 1 }));
}

/**
 * @description Resume the session at `idx` in the thread's last shown list.
 *
 * Core shared by the `resume_<idx>` inline button and the digit-reply path.
 * Recovers the full session id from `threadSessionLists`; if the cache was
 * lost (bot restarted between showing the list and the pick), reports it
 * via `onExpired`. Returns the user-facing result message to send, or
 * `null` when `onExpired` already handled the stale-cache case. `ending` is the
 * button's hold on the conversation, taken ahead of its toast; the digit reply
 * has none, and the pick holds it here (review 24 #1).
 */
async function resumeSessionByIndex(
  key: SessionKey,
  idx: number,
  onExpired: () => Promise<void>,
  ending?: ConversationEnding,
): Promise<string | null> {
  const sessionId = getListedSessionId(key, idx);
  if (sessionId === null) {
    ending?.release();
    await onExpired();
    return null;
  }
  // As the conversation's one transition: no ensure resumes the old conversation beside the pick, and no idle stop runs under it
  // (review 20 nit 3). A prompt that comes meanwhile routes to a wake, whose ensure waits for the pick in the same queue.
  return (ending ?? conversationEndings.hold(key)).run(() => resumePickedSession(key, sessionId));
}

/** The session id at `idx` in the thread's last shown `/sessions` list; `null` when that list is gone (a restart) or holds no such row. */
function getListedSessionId(key: SessionKey, idx: number): string | null {
  const list = threadSessionLists.get(keyToString(key));
  return list !== undefined && idx >= 0 && idx < list.length ? list[idx] : null;
}

/** {@link resumeSessionByIndex}'s resume of the picked session, inside the conversation's transition. */
async function resumePickedSession(key: SessionKey, sessionId: string): Promise<string> {
  // Pick-mode is armed only by `handleSessionsList` (binding-gated), but a
  // binding can vanish (/unbind) between listing and picking — resume must
  // never run against an unbound thread (no WORK_ROOT fallback).
  const workDirDecision = getWorkDirStartDecision(key);
  if (!workDirDecision.ok) return workDirDecision.message;
  const workDir = workDirDecision.workDir;
  const adapter = getThreadAdapter(key);
  markNeedsNewMessage(key);
  // What the conversation being left took in, read off its process before the resume replaces it: the requests close only once the pick
  // came up (a failed pick keeps the conversation it meant to leave), and by then the probe reads the picked one (review 26 #1).
  const promptsReachedOrHeld = requestWakeUpEngine?.readPromptsReachedOrHeld(key);
  try {
    // The ONLY resume path that posts the "last N messages" context block —
    // silent re-attach (bot restart) and crash recovery must stay quiet.
    await adapter.resumeSession(key, workDir, sessionId, { isWithRecentContext: true });
    // Another session took over this topic; it does not know the open requests — a person whose words the agent never read is told
    // (review 26 #2) —, and the question the idle compaction re-asked for the conversation it replaces would send its label into the
    // picked one.
    cancelEndingConversationRequests(key, promptsReachedOrHeld);
    closeReAskedQuestion(key);
    closeSetAsideQuestionsInBackground(key);
    // Persist the PICKED id — without this the next restart re-attaches to
    // whatever id the last fresh start wrote, silently dropping the user's
    // pick (live incident 2026-06-10).
    await persistSessionStart(key, adapter);
    // Stamp "now" as the start time: this is when the thread began using the
    // picked session (the original transcript's creation time isn't cheaply
    // recoverable). The agent row exists (persisted above), so the merge lands.
    await state.setAgentStartedAt(key, formatIsoLocalOffset(Date.now()));
    return t('session.resumed');
  } catch (e) {
    return getAgentStartFailureText(adapter.label, e, (error) => t('session.resume_failed', { error }));
  }
}

command(['sessions', 'resume'], (_ctx, key) => handleSessionsList(key));

/**
 * @description `/quitall` — kill every active agent across every thread.
 *
 * General-only because it's a workspace-wide operation that's easy to
 * fire by mistake; restricting to General + needing an explicit command
 * matches the «admin-style» surface (see `/doctor`, `/status` global,
 * `/list`). Plan §20.x / §11 Этап 7.
 *
 * We walk persisted bindings (`state.listBindings`) rather than the
 * adapter's in-memory session map so we catch sessions whose adapter
 * instance has been replaced after a re-attach. For each, ask the
 * adapter that thread is configured for and stop only if it's active —
 * idempotent, so re-running is safe.
 */
command('quitall', async (_ctx, key) => {
  if (!checkIsGeneral(key)) {
    await replyToThread(key, t('quit_all.general_only'));
    return;
  }

  // Same sweep semantics as `/quit`: kill any adapter that's actually
  // active for this key, not only the one the thread map points at —
  // otherwise a desynced thread (state says opencode but claude tmux is
  // running) gets counted as inactive and skipped. `attempted` /
  // `stopped` count *adapter sessions*, not threads, so the user-facing
  // summary preserves the "M of N" semantic when a stop call fails.
  let stopped = 0;
  let active = 0;
  // A Telegram command stops Telegram sessions only: a Jira issue's work is not this topic's to stop (J2b, R3).
  const conversations = getTelegramConversations(state.listBindings());
  // Each topic as its one transition, after a re-spawn and marked as ended, as `/quit` (review 22 own pass, review 23 #1); the topics side
  // by side, so one waiting behind a long resume holds no other back, and each waits for its own processes' exits (review 23 nit 4).
  await Promise.all(conversations.map(async ({ key: bKey }) => {
    cancelEndingConversationRequests(bKey);
    const result = await conversationEndings.hold(bKey).run(async () => {
      const swept = await stopAndWaitAllAdaptersFor(bKey);
      // Same release-for-good semantics as `/quit`, per swept thread.
      await releaseConversationIds(bKey);
      return swept;
    });
    active += result.attempted;
    stopped += result.stopped.length;
  }));

  if (active === 0) {
    await replyToThread(key, t('quit_all.none_active'));
    return;
  }
  await replyToThread(key, t('quit_all.summary', { stopped: String(stopped), total: String(active) }));
});

/**
 * Delay between the two `SIGINT`s that `/quit` sends to Claude CLI.
 *
 * Claude CLI debounces back-to-back Ctrl+C: the second press has to
 * land AFTER the first one has been rendered ("press Ctrl+C again to
 * exit") but BEFORE the prompt clears. 250ms is comfortably inside
 * that window on every machine we've tried — tighter values
 * occasionally collapse both presses into a single keystroke.
 */
const CLAUDE_DOUBLE_SIGINT_GAP_MS = 250;

// `/quit` (alias `/q`) — THE session-end command: gracefully ends the
// current thread's agent for every adapter shape.
// Two distinct paths because the agents themselves have very
// different "exit" semantics:
//
// • Claude CLI runs in a tmux session. Its canonical exit is two
//   Ctrl+C in quick succession (the first cancels the current turn,
//   the second leaves the CLI). We replay that by sending `SIGINT`
//   through the adapter twice with a small gap — softer than a
//   `tmux kill-session`.
//
// • Every other adapter (OpenCode HTTP server, the raw terminal shell,
//   any future backend) has no "double Ctrl+C" to leave cleanly — the
//   only real teardown is `stopSession` (abort the running generation /
//   `tmux kill-session`, drop the session). We call it directly so
//   `/quit` behaves like a real exit instead of two no-op aborts.
command(['quit', 'q'], async (_ctx, key) => {
  // User took over (/quit) → cancel any pending API-error retry silently. /quit
  // does NOT go through releaseThreadSession (it stops adapters + clears ids
  // inline), so the cancel is wired here explicitly.
  cancelApiRetry(key);
  pendingOpenCodeMoves.forget(key);
  // /quit ends the work: its open requests close, a person whose words the agent never read told (review 26 #2) — read now, while the
  // process is still the one that took them in or not.
  cancelEndingConversationRequests(key);
  cancelClaudeAuthLogin(key); // /quit teardown → kill any in-flight /login pty
  cancelOpenCodeOAuthLogin(key); // /quit teardown → kill any in-flight /connect oauth pty
  clearAuthNotice(key); // /quit teardown → retire any pinned logged-out notice
  // As the conversation's one transition (it waits for a json-stream re-spawn first): a start, a resume or a re-spawn in flight is
  // over before /quit reads what runs, so none brings a process back for a conversation /quit released (review 22, own pass), and a
  // start or resume that comes after waits behind it. Marked as ending the conversation: a stop queued ahead drops what it held instead
  // of resuming the conversation for it (review 23 #1).
  const reply = await conversationEndings.hold(key).run(async () => {
    const adapter = getThreadAdapter(key);
    const adapterName = getThreadAdapterNameRaw(key);
    const primaryActive = adapter.checkIsActive(key);

    // Defensive: any *other* adapter that's also active for this thread is
    // a leftover from a previous botched switch. Kill it first so it can't
    // keep streaming after the user's "quit". Re-using the sweep helper
    // instead of an open-coded loop avoids drift between the call sites.
    const otherAdapters = getKnownAdapterNames().filter(n => n !== adapterName);
    stopAllAdaptersFor(key, otherAdapters);

    if (!primaryActive) {
      // A sleeping conversation is released for good: the next message gets the no-agent hint, /claude or /opencode starts a fresh one.
      if (getResumableSessionId(key) !== null) {
        await releaseConversationIds(key);
        return t('agent.sleeping_released');
      }
      return 'No agent running';
    }
    markNeedsNewMessage(key);

    // Close any still-pending OpenCode question on the server BEFORE the teardown
    // below (a stopped session can't accept the reject; an unrejected question
    // re-surfaces on the next reattach). No-op for Claude / no pending question.
    adapter.rejectQuestion?.(key);

    if (adapterName === 'claude') {
      adapter.sendSignal(key, 'SIGINT');
      await new Promise((r) => setTimeout(r, CLAUDE_DOUBLE_SIGINT_GAP_MS));
      adapter.sendSignal(key, 'SIGINT');
      // Explicit quit releases the session for good — no auto-reattach later.
      await state.clearAgentSessionIds(key);
      return t('agent.exit_signal_sent', { label: adapter.label });
    }

    // OpenCode, terminal, any future adapter: tear down via stopSession. «Stopped» is said once it is: a `/claude` sent on the
    // reply must find the session gone, not «already running».
    if (adapter.stopSessionAndWait) await adapter.stopSessionAndWait(key);
    else adapter.stopSession(key);
    // Explicit quit releases the session for good — no auto-reattach later.
    await state.clearAgentSessionIds(key);
    return t('agent.stopped', { label: adapter.label });
  });
  await replyToThread(key, reply);
});

// ── /sleep — put the topic to sleep now (`utils/sleepPlan.ts`, `connectors/telegram/commands/sleep.ts`) ──

/**
 * Topics `/sleep` is stopping right now: the stop's `suspended` / `stopped` event leaves the lost work and the conversation's state
 * to it — no lost-work line, no automatic resume, no release of the compaction record.
 */
const topicsBeingPutToSleep = new Set<string>();

/** How long `/sleep` waits for an interrupted turn to end before it stops the process all the same (the stop ends the turn too). */
const sleepInterruptWaitMs = 10_000;
const sleepInterruptPollMs = 200;

/** @description The topic's agent as `/sleep` sees it: the backend picked or persisted (`none` for no agent at all). */
function getSleepTopicAgent(key: SessionKey): SleepTopicAgent {
  const adapterName = getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name;
  if (adapterName === undefined) return 'none';
  if (adapterName === terminalAdapterName) return 'terminal';
  if (adapterName === claudeTmuxAdapterName) return 'tmuxClaude';
  return 'sleepable';
}

/** @description How `/sleep` would handle the topic's schedules now, the processes of its running worker watches read first. */
async function readSleepSchedulePlan(key: SessionKey): Promise<SleepSchedulePlan> {
  const records = state.getThreadSchedules(key);
  const processes = await readWorkerProcesses(getSleepWorkerPids(records));
  return getSleepSchedulePlan(records, (pid) => processes.get(pid) ?? { kind: 'unreadable' }, Date.now());
}

/** @description What `/sleep` reads of a topic before it decides (`getSleepEntry`); General reads nothing more. */
async function readSleepTopic(key: SessionKey): Promise<SleepTopicReading> {
  const emptySchedules = { kept: [], removed: [], workerStops: [], quietWatches: [], reminderCount: 0 };
  if (checkIsGeneral(key)) {
    return { isGeneral: true, agent: 'none', isProcessActive: false, hasConversation: false, isTurnRunning: false, isRetryArmed: false, isIdleWorkArmed: false, schedules: emptySchedules };
  }
  const schedules = await readSleepSchedulePlan(key);
  const adapter = getThreadAdapter(key);
  const isProcessActive = adapter.checkIsActive(key);
  return {
    isGeneral: false,
    agent: getSleepTopicAgent(key),
    isProcessActive,
    hasConversation: getResumableSessionId(key) !== null,
    isTurnRunning: isProcessActive && adapter.checkIsBusy?.(key) === true,
    isRetryArmed: getArmedApiRetry(key) !== null,
    isIdleWorkArmed: checkIsIdleWorkArmed(key),
    schedules,
  };
}

/** @description The scheduler's unpin port: the ids that are worth another try come back, so a pin Telegram did not answer for is not forgotten. */
async function unpinThreadMessages(threadKeyStr: string, messageIds: readonly number[]): Promise<number[]> {
  const key = keyFromString(threadKeyStr);
  if (!checkIsTelegramPrimitiveKey(key, 'unpinMessage')) return [];
  return unpinMessagesReportingRetryable(
    messageIds,
    (messageId) => sendUnpin(key, messageId),
    (messageId, error) => console.warn(`[scheduler] unpin ${keyToString(key)} msg ${messageId} failed: ${describeSendError(error)}`),
  );
}

/**
 * @description The ports of the ONE schedule removal (`scheduler/scheduleRemoval.ts`) for the bot's own removers — `/sleep` and the end of a quiet
 * worker watch; `schedule_cancel` passes the MCP surface's deps, which are the same.
 */
function getScheduleRemovalPorts(): ScheduleRemovalPorts {
  // Built at the call: the state store exists only once the bot started.
  return { store: state, disarmJob: (jobId) => schedulerEngine?.disarmJob(jobId), unpinMessages: unpinThreadMessages, deleteMessage: checkStatusLinePorts.deleteMessage };
}

/** @description Remove a job `/sleep` drops, with its status line and any alert pins an earlier version left (`removeScheduleCompletely`). */
async function removeScheduleForSleep(record: ScheduleRecord): Promise<void> {
  await removeScheduleCompletely(getScheduleRemovalPorts(), record.id);
}

/** @description Make a worker watch quiet: its end posts its line and wakes nobody (`ScheduleRecord.isWakeQuiet`). */
async function setWorkerWatchQuiet(record: ScheduleRecord): Promise<void> {
  await state.updateScheduleIfPresent(record.id, (current) => ({ ...current, isWakeQuiet: true, updatedAt: new Date().toISOString() }));
}

/** What one pass over the topic's schedules did. */
interface SleepScheduleSweep {
  removedJobs: SleepJob[];
  keptJobs: SleepJob[];
  stoppedWorkers: SleepWorker[];
  unstoppedWorkers: SleepWorker[];
  quietWorkers: SleepWorker[];
  reminderCount: number;
}

/**
 * @description One pass of `/sleep` over the topic's schedules (`getSleepSchedulePlan`): remove what would wake the agent, stop the
 * workers it may stop (their watches removed once they are gone; one that would not stop keeps a quiet watch), make the other live
 * workers' watches quiet. Run before the agent is stopped — nothing fires meanwhile — and again after, for a job the stopping turn
 * created.
 */
async function sweepSchedulesForSleep(key: SessionKey): Promise<SleepScheduleSweep> {
  const plan = await readSleepSchedulePlan(key);
  const now = Date.now();
  const sweep: SleepScheduleSweep = {
    removedJobs: [],
    keptJobs: plan.kept.map((record) => getSleepJob(record, now)),
    stoppedWorkers: [],
    unstoppedWorkers: [],
    quietWorkers: [],
    reminderCount: plan.reminderCount,
  };
  for (const record of plan.removed) {
    await removeScheduleForSleep(record);
    sweep.removedJobs.push(getSleepJob(record, now));
  }
  for (const workerStop of plan.workerStops) {
    const outcomes = await Promise.all(workerStop.processes.map(stopWorkerProcess));
    const pids = workerStop.processes.map((workerProcess) => workerProcess.pid).join(', ');
    if (outcomes.includes('stuck')) {
      console.warn(`[sleep] ${keyToString(key)}: worker "${workerStop.worker.name}" (pid ${pids}) did not stop; its watch is kept quiet`);
      await setWorkerWatchQuiet(workerStop.watch);
      sweep.unstoppedWorkers.push(workerStop.worker);
      continue;
    }
    console.log(`[sleep] ${keyToString(key)}: worker "${workerStop.worker.name}" (pid ${pids}) stopped (${outcomes.join(', ')}); its watch is removed`);
    await removeScheduleForSleep(workerStop.watch);
    sweep.stoppedWorkers.push(workerStop.worker);
  }
  for (const watch of plan.quietWatches) {
    await setWorkerWatchQuiet(watch);
    sweep.quietWorkers.push(getSleepWorker(watch, []));
  }
  return sweep;
}

/**
 * @description The running turn ends before the stop, the way `/esc` ends it: a question it waits on is denied and retired, the
 * turn interrupted; then a bounded wait for its end, so a compaction that is due can still run. A turn that will not end is ended by
 * the stop.
 */
async function interruptTurnForSleep(key: SessionKey, adapter: AgentAdapter): Promise<void> {
  markNeedsNewMessage(key);
  adapter.rejectQuestion?.(key);
  adapter.sendEscape?.(key);
  if (pendingQuestions.has(keyToString(key))) await retirePendingQuestion(key);
  for (let waitedMs = 0; adapter.checkIsBusy?.(key) === true && waitedMs < sleepInterruptWaitMs; waitedMs += sleepInterruptPollMs) {
    await new Promise((resolve) => setTimeout(resolve, sleepInterruptPollMs));
  }
}

/**
 * @description `/sleep` itself: the topic's agent stops now, as at its idle mark, and nothing it set up wakes it again — only a
 * person's message, or a job the person asked for (`utils/sleepPlan.ts`). In order: the armed retry or limit wait and the
 * open requests go (a person whose words the agent never read is told, as `/quit` does); the schedules are swept (jobs removed,
 * workers stopped or their watches made quiet) and what that did is written into the agent's note at once; a running turn is
 * interrupted; the idle mark's compaction runs when it is due (json-stream); the process stops, the conversation kept — despite the
 * agent's own pending work, which is told to it with the note; the idle countdown and an armed compaction go; the schedules are swept
 * once more, into the note too. The note waits for the prompt that wakes it. A step after the first sweep that throws ends it there:
 * the outcome carries the failure and what the first sweep had already done (`SleepOutcome.failure`).
 */
async function putTopicToSleep(key: SessionKey): Promise<SleepOutcome> {
  const kStr = keyToString(key);
  const adapter = getThreadAdapter(key);
  const isLimitWaitCancelled = getArmedApiRetry(key)?.kind === 'usageLimit';
  // Read before the cancel drops it with the saved wait.
  const limitWaitNoticeId = isLimitWaitCancelled ? state.getLimitWaitNoticeId(key) : undefined;
  cancelApiRetry(key);
  // Its notice no longer promises a resume (its switch buttons go with the edit).
  if (limitWaitNoticeId !== undefined) await editThreadMessage(key, limitWaitNoticeId, t('sleep.limitNoticeCancelledText'));
  // Read now, while the process is still the one that took the requests' words in or not.
  cancelEndingConversationRequests(key);
  const firstSweep = await sweepSchedulesForSleep(key);
  // Noted at once, before anything else can fail or wake the agent: the removed jobs' prompts survive a later step that throws, and a
  // message held while the stop runs — replayed by the stop's own transition (`resumeForHeldPrompts`) — reaches the agent with the note.
  // Such a message wakes the agent before `/sleep` is over: it is told the first sweep, and the second sweep's note waits for its next
  // prompt (rare: a message in the seconds the stop takes).
  await addSweepsToSleepNote(key, [firstSweep]);
  let lostWork: LostWork | null = null;
  try {
    if (adapter.checkIsActive(key) && adapter.checkIsBusy?.(key) === true) await interruptTurnForSleep(key, adapter);
    await compactBeforeSleep(key);
    topicsBeingPutToSleep.add(kStr);
    try {
      await suspendThreadSession(key, { isForced: true });
      lostWork = takeLostWorkOf(key, adapter);
    } finally {
      topicsBeingPutToSleep.delete(kStr);
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : 'unknown error';
    console.error(`[sleep] ${kStr}: putting the topic to sleep failed after the first sweep: ${error}`);
    topicIndicator.requestRefresh(key);
    return getSleepOutcome([firstSweep], { lostWork: null, isLimitWaitCancelled, failure: error });
  }
  clearThreadIdleWork(key);
  // A retry the interrupted turn's error armed meanwhile would resume the agent all the same.
  cancelApiRetry(key);
  const secondSweep = await sweepSchedulesForSleep(key);
  await addSweepsToSleepNote(key, [secondSweep]);
  const outcome = getSleepOutcome([firstSweep, secondSweep], { lostWork: lostWork !== null && checkHasLostWork(lostWork) ? lostWork : null, isLimitWaitCancelled, failure: null });
  if (outcome.lostWork !== null) await foldLostWorkIntoNextPrompt(key, { ...outcome.lostWork, reason: 'slept', lostAt: Date.now() });
  console.log(`[sleep] ${kStr}: asleep — ${outcome.removedJobs.length} job(s) removed, ${outcome.stoppedWorkers.length} worker(s) stopped, ${outcome.quietWorkerCount} left running under a quiet watch, ${outcome.keptJobs.length} job(s) and ${outcome.reminderCount} reminder(s) kept`);
  topicIndicator.requestRefresh(key);
  await updatePinnedStatus(key).catch(() => {});
  return outcome;
}

/** @description What the sweeps of one `/sleep` did, for the topic: the jobs kept are the last sweep's reading. */
function getSleepOutcome(sweeps: readonly SleepScheduleSweep[], rest: Pick<SleepOutcome, 'lostWork' | 'isLimitWaitCancelled' | 'failure'>): SleepOutcome {
  const lastSweep = sweeps[sweeps.length - 1];
  return {
    removedJobs: sweeps.flatMap((sweep) => sweep.removedJobs),
    keptJobs: lastSweep?.keptJobs ?? [],
    stoppedWorkers: sweeps.flatMap((sweep) => sweep.stoppedWorkers),
    unstoppedWorkers: sweeps.flatMap((sweep) => sweep.unstoppedWorkers),
    quietWorkerCount: sweeps.reduce((count, sweep) => count + sweep.quietWorkers.length, 0),
    reminderCount: lastSweep?.reminderCount ?? 0,
    ...rest,
  };
}

/** @description Add what the sweeps did to the note the agent reads when it wakes (merged with one it was not told yet). Flushed. */
async function addSweepsToSleepNote(key: SessionKey, sweeps: readonly SleepScheduleSweep[]): Promise<void> {
  await state.setSleepNote(key, mergeSleepNotes(state.getSleepNote(key), {
    at: Date.now(),
    removedJobs: sweeps.flatMap((sweep) => sweep.removedJobs).map((job) => ({ name: job.name, scheduleText: job.agentScheduleText, prompt: job.prompt })),
    stoppedWorkers: sweeps.flatMap((sweep) => sweep.stoppedWorkers).map(getSleepNoteWorker),
    quietWorkers: sweeps.flatMap((sweep) => [...sweep.unstoppedWorkers, ...sweep.quietWorkers]).map(getSleepNoteWorker),
  }));
}

const { registerSleepCommand, registerSleepCallbacks } = createSleep({
  ...botCore,
  readSleepTopic,
  putTopicToSleep,
});
registerSleepCommand();

// ── tmux-style controls (Claude CLI) ──

command('c', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  // The operator interrupted the turn: its open request closes silently.
  cancelConversationRequest(key);
  markNeedsNewMessage(key);
  adapter.sendSignal(key, 'SIGINT');
  await replyToThread(key, 'Ctrl+C sent');
});

command('y', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (adapter.checkIsActive(key)) {
    markNeedsNewMessage(key);
    adapter.sendInput(key, 'y');
  }
});

command('n', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (adapter.checkIsActive(key)) {
    markNeedsNewMessage(key);
    adapter.sendInput(key, 'n');
  }
});

command('enter', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (adapter.sendEnter) {
    markNeedsNewMessage(key);
    adapter.sendEnter(key);
  } else {
    await replyToThread(key, `Not supported for ${adapter.label}`);
  }
});

command('up', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (adapter.sendArrow) adapter.sendArrow(key, 'Up');
  else await replyToThread(key, `Not supported for ${adapter.label}`);
});

command('down', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (adapter.sendArrow) adapter.sendArrow(key, 'Down');
  else await replyToThread(key, `Not supported for ${adapter.label}`);
});

command('tab', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (adapter.sendTab) adapter.sendTab(key);
  else await replyToThread(key, `Not supported for ${adapter.label}`);
});

command(escapeCommandNames, async (ctx, key) => {
  // A talker's /esc only interrupts the running turn: the prompts below are an admin's (a sign-in, a name for an account or a
  // topic), and ending one is the admin's own word.
  const isAdmin = (await authoriseTopicSpeaker(ctx))?.role !== 'talker';
  if (isAdmin) {
    // A pending «Add account» name prompt (or ✏️'s new name), a pending sign-in (`/login`, `/connect` OAuth) and a `/topic` wizard
    // take priority: the first /esc only cancels it, so the topic stops waiting for typed input.
    const cancelledCapture = cancelProfileNameCapture(key);
    if (cancelledCapture !== null) {
      await replyToThread(key, t(cancelledCapture === 'rename' ? 'account.renameCancelled' : 'account.askNameCancelled'));
      return;
    }
    if (cancelPendingLogin(key)) {
      await replyToThread(key, t('login.cancelled'));
      return;
    }
    // A `/topic` wizard is ended at whatever step it waits (it says so itself).
    if (await cancelTopicWizard(key)) return;
    // The sign-in method menu of an account a ➕ Add just created, not tapped yet: /esc ends that sign-in, and the account goes with it — a
    // named login at once, a provider's first (store) login's name at the next name check — so its name is free again (final review 3 W1,
    // final review 4 W1).
    const storeLoginsBeingAdded = await getStoreLoginsBeingAdded(getWaitingStoreMenuProviders(connectMethodLists.values(), keyToString(key), Date.now()));
    const endedMenus = endWaitingConnectMenus(connectMethodLists.values(), keyToString(key), (menu) => (menu.profile === undefined
      ? storeLoginsBeingAdded.has(menu.providerId)
      : newOpenCodeLogins.checkIsNew(menu.profile.id)));
    if (endedMenus.length > 0) {
      const account = await getOpenCodeAccountTitle(endedMenus[0].providerId, endedMenus[0].profile);
      await replyToThread(key, t('connect.newAccountCancelled', { account: formatOpenCodeAccountTitle(account) }));
      await newOpenCodeLogins.releaseAbandoned();
      return;
    }
  }
  const adapter = getThreadAdapter(key);
  if (adapter.sendEscape) {
    // An admin's interrupt also drops the OpenCode login move that waited for this turn's end (D18) — before the turn ends, so the
    // move is never made — and says so: the operator was told it would happen. A talker's interrupt leaves the admin's pick alone.
    if (isAdmin) await pendingOpenCodeMoves.drop(key, { isAnnounced: true });
    // The operator interrupted the turn: its open request closes silently.
    cancelConversationRequest(key);
    markNeedsNewMessage(key);
    // A turn blocked on a question ends with it: the question is closed on the agent first (an open OpenCode one is
    // re-found at every reattach; a Claude stream-json one is denied), then the turn is stopped — neither waits for Telegram. Only
    // then the question's buttons are retired, as when a prompt walks away from it (that edit goes through the send pacer).
    adapter.rejectQuestion?.(key);
    adapter.sendEscape(key);
    if (pendingQuestions.has(keyToString(key))) await retirePendingQuestion(key);
  } else {
    await replyToThread(key, `Not supported for ${adapter.label}`);
  }
}, { isTalkerAllowed: true });

command('output', async (_ctx, key) => {
  const adapter = getThreadAdapter(key);
  if (!adapter.getFullOutput) {
    await replyToThread(key, `Not supported for ${adapter.label}`);
    return;
  }
  const output = adapter.getFullOutput(key, 500);
  if (!output) {
    await replyToThread(key, 'Agent not running or no output');
    return;
  }
  const chunks: string[] = [];
  let current = '';
  for (const line of output.split('\n')) {
    if (current.length + line.length + 1 > 4000) {
      chunks.push(current);
      current = line;
    } else {
      current += (current ? '\n' : '') + line;
    }
  }
  if (current) chunks.push(current);
  // Audit S11 / #26: the first chunk used to land via `replyToThread`
  // without flipping `needsNewMessage`, so it could overwrite a fresh
  // agent edit by accident. Also surface truncation explicitly so the
  // user knows N chunks were dropped instead of silently seeing only 5.
  markNeedsNewMessage(key);
  const MAX_CHUNKS = 5;
  const visible = chunks.slice(0, MAX_CHUNKS);
  const dropped = chunks.length - visible.length;
  for (let i = 0; i < visible.length; i++) {
    let chunk = visible[i] || '(empty)';
    if (i === visible.length - 1 && dropped > 0) {
      chunk += `\n\n…and ${dropped} more chunk${dropped === 1 ? '' : 's'} omitted`;
    }
    await replyToThread(key, chunk);
  }
});

/**
 * @description `/trace` — toggle the output-trace recorder at runtime.
 *
 *   /trace on        → trace THIS topic's events
 *   /trace off       → stop tracing this topic
 *   /trace on all    → trace every thread (cross-thread forensics)
 *   /trace off all   → clear the all-threads flag AND the per-thread set
 *   /trace           → status: this thread on/off, all-flag, traced count
 *
 * Replaces the boot-time `OUTPUT_TRACE` env var. The toggle is persisted in
 * `state.json` and re-seeded into `outputTrace.ts` at boot, so a `/trace`
 * setting survives a hot rebuild mid-debug. Lifecycle-independent: nothing in
 * the session lifecycle (stop, /new, /quit, resume, /unbind) touches it.
 */
command('trace', async (_ctx, key, parsed) => {
  const args = parsed.args.map((arg) => arg.toLowerCase());
  const config = state.getTraceConfig();
  const keyStr = keyToString(key);

  // Bare `/trace` — status only.
  if (args.length === 0) {
    const onLabel = t('trace.statusOnLabel');
    const offLabel = t('trace.statusOffLabel');
    const isThisThreadOn = config.allThreads || config.threadKeys.includes(keyStr);
    await replyToThread(key, t('trace.statusReply', {
      thisThread: isThisThreadOn ? onLabel : offLabel,
      allThreads: config.allThreads ? onLabel : offLabel,
      count: config.threadKeys.length,
    }));
    return;
  }

  const [action, scope] = args;
  const isAllScope = scope === 'all';
  if ((action !== 'on' && action !== 'off') || (scope !== undefined && !isAllScope)) {
    await replyToThread(key, t('trace.usageHint'));
    return;
  }

  let nextConfig: { allThreads: boolean; threadKeys: string[] };
  let reply: string;
  if (action === 'on' && isAllScope) {
    nextConfig = { allThreads: true, threadKeys: config.threadKeys };
    reply = t('trace.onAllThreadsReply');
  } else if (action === 'off' && isAllScope) {
    nextConfig = { allThreads: false, threadKeys: [] };
    reply = t('trace.offAllThreadsReply');
  } else if (action === 'on') {
    nextConfig = { allThreads: config.allThreads, threadKeys: [...config.threadKeys, keyStr] };
    reply = t('trace.onThisThreadReply');
  } else {
    nextConfig = {
      allThreads: config.allThreads,
      threadKeys: config.threadKeys.filter(k => k !== keyStr),
    };
    reply = t('trace.offThisThreadReply');
  }

  // Persist first, then seed the in-memory writer from the normalised config so
  // the two never drift (the store dedups/sorts the thread keys).
  await state.setTraceConfig(nextConfig);
  setTraceConfig(state.getTraceConfig());
  await replyToThread(key, reply);
});

/**
 * @description `/timestamps` — toggle the per-thread prompt-timestamp injection.
 *
 *   /timestamps on   → prepend the send-time (local-offset ISO top line) to
 *                      every prompt forwarded to THIS topic's agent
 *   /timestamps off  → stop injecting
 *   /timestamps      → status: this thread on/off
 *
 * Agent-facing only: the line rides the forwarded prompt like the thread-context
 * preamble and is never posted to the topic. Persisted in `state.json`
 * (mirrors `/trace`'s shape), lifecycle-independent — nothing in the session
 * lifecycle touches it. Default OFF. Use case: long multi-day sessions where
 * the agent needs absolute time to interpret "yesterday" / "2-3 days ago".
 */
command('timestamps', async (_ctx, key, parsed) => {
  const args = parsed.args.map((arg) => arg.toLowerCase());

  // Bare `/timestamps` — status only.
  if (args.length === 0) {
    await replyToThread(
      key,
      t(state.checkIsTimestampsEnabled(key) ? 'timestamps.statusOnReply' : 'timestamps.statusOffReply'),
    );
    return;
  }

  const [action] = args;
  if ((action !== 'on' && action !== 'off') || args.length > 1) {
    await replyToThread(key, t('timestamps.usageHint'));
    return;
  }

  await state.setTimestampsEnabled(key, action === 'on');
  await replyToThread(key, t(action === 'on' ? 'timestamps.onReply' : 'timestamps.offReply'));
});

/**
 * @description `/schedule` (S7) — a thin prompt wrapper. The bot owns NO
 * scheduling logic: it wraps the user's request in an agent-facing instruction
 * (forward template with args, interview template without) and delivers it
 * EXACTLY like a plain user message — reusing the agent session or starting one
 * with the thread's last-used agent. All the intelligence (parse the time,
 * call schedule_create / schedule_list / schedule_cancel) lives in the agent +
 * the bot's MCP tools (S5/S6). Until those land the agent simply replies it
 * can't schedule — an accepted intermediate state.
 *
 *   /schedule <free text>  → forward template wrapping {text}
 *   /schedule              → interview template (agent asks what + when)
 *
 * Routing mirrors the plain-text handler via the shared choke points:
 * `ensureAgentSession` does the bind-check + start (returns `unbound` →
 * bind-required reply, same as every agent-facing path), then
 * `deliverPromptByState` opens the request and routes the prompt at its write:
 * forwarded (active) or buffered (mid-startup, or behind a stop).
 */
command('schedule', async (ctx, key, parsed) => {
  const text = parsed.argsText;
  // The agent has no clock of its own, so the wrapper carries the CURRENT
  // instant + zone: without it "tomorrow at 9" resolves against whatever the
  // model assumes rather than the zone the schedule will actually fire in.
  const zone = getCurrentTimezone();
  const timeNote = t('schedule.currentTimeNote', {
    now: formatZoneNowWithDate(zone, Date.now()),
    zone,
  });
  const wrappedPrompt = text
    ? t('schedule.forwardPromptTemplate', { text, timeNote })
    : t('schedule.interviewPromptTemplate', { timeNote });

  const result = await ensureAgentSession(key);
  if (!result.ok) {
    // A bound topic that never started an agent (`no-adapter`) gets a
    // schedule-specific warning: a scheduled run needs an agent to launch,
    // so there is nothing to schedule until one is started. Every other
    // failure (e.g. `unbound`) keeps the shared reply.
    const message = result.reason === 'no-adapter' ? t('schedule.noAgent') : result.message;
    await replyToThread(key, message);
    return;
  }
  // Fresh-start notice (empty when the session was already active / starting).
  if (result.message) await replyToThread(key, result.message);

  await deliverPromptByState(key, wrappedPrompt, { source: 'schedule', requesterId: getTopicRequesterId(ctx.from) });
});

const reminderWizards = new Map<string, ReminderWizardSession>();

const {
  cancelReminderWizard,
  claimReminderTextCapture,
  expireReminderWizard,
  finishReminderWizard,
  registerReminderCommands,
  registerReminderCallbacks,
} = createReminders({
  ...botCore,
  reminderWizards,
  getSchedulerEngine: () => schedulerEngine,
});

registerReminderCommands();

/**
 * @description `/clear` — delete the bot's messages in this thread.
 *
 * Plan §11 Этап 3 / §13.20 (T6):
 *   - Read ids from state.json (not in-memory `messageIds`).
 *   - Chunk by 100 (Bot API limit on deleteMessages).
 *   - Surface 48h truncation in the reply so the user understands why
 *     not all messages disappear (U2).
 *   - Requires `can_delete_messages` admin right; we degrade gracefully
 *     if Telegram says we can't.
 */
// `/clear_messages` (formerly `/clear`): delete the thread's Telegram
// messages. The bare `/clear` was freed for the agent — it now falls through
// to the verbatim-forward path (Claude TUI wipes its context, OpenCode treats
// it as plain text), and that path resets the thread-context preamble marker.
command('clear_messages', async (ctx, key) => {
  // Audit S11 / #19: snapshot and clear under the state lock so the
  // agent's concurrent `pushMessageId` writes between snapshot and
  // wipe don't get dropped without being deleted. New ids pushed
  // during the delete loop stay in state and get cleaned by the next
  // `/clear_messages` invocation.
  const messageIds = [ctx.message.message_id];
  const all = await state.takeMessageIds(key, messageIds);
  if (all.length === 0) {
    await replyToThread(key, t('clearMessages.no_messages'));
    return;
  }

  let deleted = 0;
  const batchSize = 100;
  for (let i = 0; i < all.length; i += batchSize) {
    const batch = all.slice(i, i + batchSize);
    try {
      await enqueueSend(key, () =>
        bot.telegram.callApi('deleteMessages', {
          chat_id: getTelegramChatId(key),
          message_ids: batch,
        }),
      );
      deleted += batch.length;
    } catch (e) {
      const desc = checkIsApiError(e) ? getErrorDescription(e) : String(e);
      if (/not enough rights|can't delete/i.test(desc)) {
        await replyToThread(key, t('error.tg.perm.delete'));
        return;
      }
      // `deleteMessages` is all-or-nothing per batch: a single un-deletable
      // id (>48h, already gone) sinks every fresh id alongside it. Fall back
      // to per-id deletes so we recover what we can. (Review HIGH #1.)
      for (const id of batch) {
        try {
          await enqueueSend(key, () => bot.telegram.deleteMessage(getTelegramChatId(key), id));
          deleted += 1;
        } catch {
          // Expired / already deleted — drop silently.
        }
      }
    }
  }

  const ms = getThreadMessageState(key);
  ms.lastMessageId = null;
  ms.lastMessageText = null;
  ms.needsNewMessage = true;

  console.log(`[clear_messages] ${keyToString(key)}: deleted ${deleted}/${all.length}`);
  await replyToThread(key, t('clearMessages.summary', { deleted, total: all.length }));
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Bot commands list (text vs slash) — known slash commands the bot handles
// ═══════════════════════════════════════════════════════════════════════════════

// Slash tokens the text handler must NOT forward to the agent. Covers every
// bot-owned command (incl. the raw-key controls c/y/n/enter/up/down/tab/esc)
// PLUS the retired commands (agent/cancel/unbind/where/stop/stopall/stop-all)
// and the spelling `quit-all`: their handlers were removed (`quit-all` never
// worked — Telegram ends a command at the hyphen, so a typed `/quit-all` is
// routed as `/quit`), but keeping the tokens here makes a stray `/where` (or
// `/stop`, or an entity-less `/quit-all`) inert instead of typing a meaningless
// prompt into the agent.
const botCommands = new Set([
  'start', 'claude', 'opencode', 'oc', 'terminal', 'agent', 'sessions', 'resume', 'cancel', 'model', 'connect',
  'disconnect', 'stop', 'stopall', 'stop-all', 'quit-all', 'status', 'c', 'y', 'n', 'enter', 'up', 'down', 'tab', 'esc', 'escape', 'interrupt', 'output', 'clear_messages',
  'bind', 'topic', 'unbind', 'where', 'ls', 'list', 'new', 'whoami', 'version', 'help', 'language', 'lang',
  'doctor', 'mcp', 'rename_session', 'compact', 'compact_on_idle', 'compact_summary', 'compact_self_review', 'bot_skills', 'workers', 'worker_models', 'question_wait', 'topic_status', 'task_agents', 'runners', 'auto_continue_limits', 'limits', 'limits_autoswitch', 'limits_reminders', 'limit_reminders', 'trace', 'timestamps', 'timezone', 'schedule', 'reminders', 'todo', 'thinking', 'tool_results',
  'subagent', 'claude_mode', 'effort', 'verbosity', 'quit', 'q', 'quitall', 'sleep', 'pair', 'account', 'accounts', 'fallback', 'stt', 'voice', 'speech', 'update', 'access',
]);

/**
 * @description The bare `/clear` is no longer bot-owned (it was renamed to
 * `/clear_messages`); it's forwarded verbatim to the agent. Forwarding it
 * resets the thread-context preamble marker so the next prompt re-informs the
 * agent of its context after its own context is wiped.
 */
const forwardedClearCommand = '/clear';

// ═══════════════════════════════════════════════════════════════════════════════
//  Text message handler — main conversational entrypoint
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description A talker's text — the one early branch, so no armed step, command or guide of the admin path
 * can be reached by checks spread through the handler. What it does: it is refused if it is a slash text (agent slash
 * commands control the conversation, and the commands the bot owns were decided before the message got here); a pasted
 * OAuth callback URL is deleted as a secret, whoever sent it; a raw-shell topic is refused; otherwise it is a prompt like any
 * other — buffered behind a session start, delivered to a live agent, or waking a sleeping conversation — and with no agent
 * at all the talker is told so (never offered the folder picker, never starting one). It never feeds an input step an admin
 * armed (a sign-in code, a key, a name, a reminder's text): those routes are not here — and while an admin's tmux `/login` code box
 * is open the message is refused, since a prompt would end that sign-in. A message refused anywhere above changes nothing.
 */
async function handleTalkerText(ctx: NarrowedContext<Context, Update.MessageUpdate<Message.TextMessage>>, key: SessionKey): Promise<void> {
  const text = stripCommandBotMention(ctx.message.text.trim());
  // A FORWARDED message is content: its `/…` is words like any other. A slash the talker typed is refused.
  if (!checkIsTelegramForward(ctx.message) && text.startsWith('/')) {
    await replyToThread(key, t('access.adminOnlyCommandRefusal'));
    return;
  }
  await state.pushMessageId(key, ctx.message.message_id);
  // The safety net for a pasted OAuth callback URL holds for everybody: it is a secret, never a prompt.
  if (parseOAuthCallbackFromReply(text)) {
    await deleteThreadMessage(key, ctx.message.message_id);
    await replyToThread(key, t('connect.oauth_callback_no_flow'));
    return;
  }
  if (await refuseTalkerInTerminalTopic(key)) return;
  const adapter = getThreadAdapter(key);
  // An admin's tmux `/login` paste box is open: a prompt would press Escape first and end the sign-in the admin is in the middle of
  // (the admin's own text is typed into the box instead — that route is not a talker's).
  if (adapter.isLoginPastePending?.(key)) {
    await replyToThread(key, t('access.loginPendingForTalkerNotice'));
    return;
  }
  // The talker took over before a pending API-error retry fired, as any sender does — only now: a message that was refused above
  // changed nothing, so a usage-limit wait armed for the topic is still armed (it would otherwise end without its resume).
  cancelApiRetry(key);
  const messageContext = getMessageContext(key, ctx.message);
  const intake: TopicRequestIntake = { source: 'text', requesterId: getTopicRequesterId(ctx.from) };
  const sentAtMs = ctx.message.date * 1000;
  if (checkIsArrivalRoutedAtWrite(key)) {
    await deliverPromptDuringStartup(key, text, intake, messageContext);
    return;
  }
  if (adapter.checkIsActive(key)) {
    await deliverActivePrompt(key, adapter, text, intake, sentAtMs, messageContext, { replyToMessageId: getTelegramReplyTargetId(ctx.message) });
    return;
  }
  // A sleeping conversation is resumed by the message itself, as for anybody (L-D4).
  if (await resumeSleepingSessionForPrompt(key)) {
    await deliverActivePrompt(key, getThreadAdapter(key), text, intake, sentAtMs, messageContext, { replyToMessageId: getTelegramReplyTargetId(ctx.message) });
    return;
  }
  await replyToThread(key, t('access.noAgentForTalkerNotice'));
}

/**
 * @description A raw-shell topic takes no talker: what is typed into a shell reaches it with no label, so none of the marks
 * and guards that tell the agent whose words these are can apply. Posts the refusal and answers `true` for such a topic.
 */
async function refuseTalkerInTerminalTopic(
  key: SessionKey,
  sendRefusal: (text: string) => Promise<unknown> = (text) => replyToThread(key, text),
): Promise<boolean> {
  if (getThreadAdapter(key).name !== 'terminal') return false;
  await sendRefusal(t('access.terminalTopicRefusal'));
  return true;
}

bot.on(message('text'), async (ctx) => {
  const speaker = await authoriseTopicSpeaker(ctx);
  if (!speaker) return;
  const { key } = speaker;
  // A REPLY to a question the bot set aside is its late answer — from the operator and from a topic member alike. It is not a prompt:
  // it cancels no question that waits now, and reaches the agent as the late-answer message.
  if (await answerSetAsideQuestionByReply(ctx.from, key, { message_id: ctx.message.message_id, text: ctx.message.text, replyToMessageId: getTelegramReplyTargetId(ctx.message), isForwarded: checkIsTelegramForward(ctx.message) }, speaker.role)) return;
  if (speaker.role === 'talker') {
    await handleTalkerText(ctx, key);
    return;
  }

  // User took over before a pending API-error retry fired → cancel it silently
  // (no give-up notice). Fires for EVERY authorised inbound text — a plain
  // prompt AND an owned slash-command — before the bot-command early-return.
  cancelApiRetry(key);

  // In groups Telegram appends `@botusername` to slash commands
  // (`/context` → `/context@my_bot`). Strip it up-front so BOTH the
  // bot-owned-command check below AND the verbatim forward to the agent see
  // the bare command — otherwise the agent's CLI gets `/context@my_bot` and
  // silently ignores it (the long-standing mention bug, first hit on /compact
  // back when that one was still forwarded).
  const text = stripCommandBotMention(ctx.message.text.trim());
  const kStr = keyToString(key);
  // A FORWARDED message is content, never control input: its words are somebody else's, so a `/quit` in it is not an
  // order, a bare digit is not a pick or an answer — the mark the agent reads says so. The routes
  // that take text as an ANSWER the bot asked for (a pasted code, a name, a key, a reminder's text) still take it.
  const isForwarded = checkIsTelegramForward(ctx.message);
  const isSlashText = !isForwarded && text.startsWith('/');

  // Slash commands we don't own → forward to the agent (e.g. `/context`, `/help`).
  if (isSlashText) {
    const cmd = text.slice(1).split(' ')[0].split('@')[0].toLowerCase();
    // A slash command ends a pending «Add account» name prompt (the command itself runs normally).
    cancelProfileNameCapture(key);
    cancelTopicInput(key);
    // ... and an armed `/stt` address or key step.
    await cancelSttInput(key);
    // ... and the `/runners` address step.
    cancelRunnersAddressWait(key);
    if (botCommands.has(cmd)) return;
    // `/login` on a json-stream Claude thread (idle or per-turn lifecycle) has no
    // TUI to host the OAuth flow → run it out-of-band (spawn `claude auth login`,
    // relay the URL). Every other backend keeps the verbatim forward (tmux's TUI
    // hosts /login itself). The route reads the RAW backend pick, so an
    // OpenCode/terminal thread is never wrongly intercepted once json-stream is
    // the default.
    const loginRoute = getLoginCommandRoute({
      command: cmd,
      rawBackendName: getThreadAdapterNameRaw(key),
      checkIsJsonStreamBackend,
    });
    if (loginRoute === 'outOfBand') {
      await state.pushMessageId(key, ctx.message.message_id);
      await startClaudeAuthLogin(key);
      return;
    }
  }

  // Always track inbound message ids so /clear can delete user messages too.
  await state.pushMessageId(key, ctx.message.message_id);

  // json-stream `/login` has reached the "paste code" stage → the next plain text
  // is the OAuth code. Mirror the /connect secret handling and the tmux login-paste
  // route: type it into the auth process, delete the message, ack. A message that
  // is not a plausible code is answered with the waiting hint (+ `/esc to cancel`),
  // never forwarded. Gating on the relayed-URL stage (not merely "a flow exists")
  // keeps a message typed in the pre-URL boot window from being swallowed/deleted
  // as a code. A slash command falls through (so /quit, /new, etc. still run and
  // their teardown cancels the pending login; /esc cancels it outright).
  if (checkIsAuthLoginAwaitingCode(key) && !isSlashText) {
    await submitClaudeAuthLoginCode(key, text, ctx.message.message_id);
    return;
  }

  // An OpenCode `/connect` OAuth flow has reached the reply stage (paste-style
  // code OR loopback callback) → the next plain text is the OAuth reply: a
  // pasted callback URL or a validated code. Recognised → consumed + deleted as
  // a secret; NOT recognised → the flow stays armed and hints (never forwarded
  // to the agent). A slash command falls through so /quit, /new, etc. still run
  // + cancel the flow.
  if (checkIsOpenCodeOAuthAwaitingReply(key) && !isSlashText) {
    await submitOpenCodeOAuthReply(key, text, ctx.message.message_id);
    return;
  }

  // `/account` «Add» asked for the new profile's name → this message is it (a bad name keeps the prompt
  // armed and says so; a slash command above already disarmed it).
  if (checkIsAwaitingProfileName(key) && !isSlashText) {
    await submitProfileName(key, text, ctx.message.message_id);
    return;
  }

  // `/topic` asked for the new topic's name, or for the name of a folder to create → this message is the answer (a bad
  // name keeps the prompt armed and says so; a slash command above already ended it).
  if (checkIsAwaitingTopicInput(key) && !isSlashText) {
    await submitTopicInput(key, text);
    return;
  }

  // `/stt` asked for a server address or an API key → this message is the answer. A plausible key is deleted at
  // once and never echoed; anything else re-arms the step. A slash command above already disarmed it.
  if (getAwaitedSttStep(key) !== null && !isSlashText) {
    await submitSttInput(key, text, ctx.message.message_id);
    return;
  }

  // Safety net: a pasted OAuth callback URL with NO flow in progress (e.g. a
  // stale one from a browser that timed out, or a re-paste after the flow ended)
  // must NOT be forwarded to the agent as a prompt — that both leaks the code
  // into the transcript and produced the confusing header error (live
  // 2026-07-20). Delete it as a secret and hint to re-run /connect.
  if (!isSlashText && parseOAuthCallbackFromReply(text)) {
    await deleteThreadMessage(key, ctx.message.message_id);
    await replyToThread(key, t('connect.oauth_callback_no_flow'));
    return;
  }

  const pendingProviderConnect = pendingProviderConnects.get(kStr);
  if (pendingProviderConnect && isSlashText) {
    pendingProviderConnects.delete(kStr);
    await replyToThread(key, t('connect.cancelled'));
    void newOpenCodeLogins.releaseAbandoned();
  } else if (pendingProviderConnect) {
    pendingProviderConnects.delete(kStr);
    await handleProviderConnectKey(
      key,
      pendingProviderConnect.providerId,
      text,
      ctx.message.message_id,
      pendingProviderConnect.profile,
    );
    // A key that did not sign the login in (and armed no new prompt) ends its sign-in.
    void newOpenCodeLogins.releaseAbandoned();
    return;
  }

  // `/reminders` step 4: this message IS the reminder text. Placed AFTER the
  // secret-capture flows above (the `/login` OAuth code, the `/connect` provider
  // key, the pasted-callback guard) — those must never be diverted into a
  // reminder — and BEFORE the startup buffer, so a wizard in a topic whose agent
  // happens to be booting still captures its text instead of buffering it as a
  // prompt. A slash command wins over the wait (it cancels the wizard and runs
  // normally); an expired wait retires the wizard and lets the message through; a
  // wait another concurrent message already CLAIMED falls through untouched, so the
  // one wizard yields exactly one reminder.
  const reminderTextRoute = claimReminderTextCapture(key);
  if (reminderTextRoute === 'capture' || reminderTextRoute === 'expired') {
    if (isSlashText) {
      await cancelReminderWizard(key);
    } else if (reminderTextRoute === 'expired') {
      await expireReminderWizard(key);
    } else {
      await finishReminderWizard(key, text);
      return;
    }
  }

  // `/runners` → «Enter another address»: this General message is the address runners dial. A slash command wins over the wait.
  if (ctx.from !== undefined && (await handleRunnersAddressText(key, text, ctx.from))) return;

  // Session is mid-startup → buffer the prompt and replay it once the agent is
  // ready, instead of dropping it into the "no agent running" guidance below. A
  // command ending or replacing the conversation → refused at the write, never the
  // guidance nor a write into the agent it ends (review 25 #1).
  if (checkIsArrivalRoutedAtWrite(key)) {
    await deliverPromptDuringStartup(key, text, { source: 'text', requesterId: getTopicRequesterId(ctx.from) }, getMessageContext(key, ctx.message));
    return;
  }

  // Set when this very message bound the topic: its welcome is already the answer, so the idle-thread hint at the end
  // stays out.
  let isJustAutoBound = false;

  // Audit S2 / #5: if `forum_topic_created` was emitted by a non-allowed
  // admin, we stashed the topic name in `pendingTopicNames` without
  // binding. Now that an allowed user is engaging this thread, retry the
  // fuzzy auto-bind once. Failure leaves the binding empty — text below
  // will route to the picker UX, same as on a topic without a cache hit.
  // Skip entirely when the thread is armed for create-folder: the user
  // explicitly chose to create a new folder, so this message is the name —
  // don't let a stale topic-name cache hijack it into a different bind.
  if (!checkIsGeneral(key) && !state.getBinding(key) && !awaitingFolderName.has(kStr)) {
    const pendingEntry = pendingTopicNames.get(kStr);
    const pending = getFreshPendingTopicName(pendingEntry, Date.now(), PENDING_TOPIC_NAME_TTL_MS);
    if (pending) {
      const match = findAutobindSubdir(pending.name, listAvailableSubdirs(ENV.workRoot));
      if (match) {
        try {
          pendingTopicNames.delete(kStr);
          // The name rides on the binding for the thread-context preamble (S1): an authorised user's as given, a member's
          // replaced by the folder's own name — the match is all the bot vets of it.
          isJustAutoBound = await autoBindTopicByName(key, match, getAutoBindTopicName(pending, match));
        } catch (e) {
          console.warn(`[deferred-autobind] failed for "${match}":`, e);
        }
      } else if (!pending.isFromAdmin) {
        // No folder matches: a name only a non-admin gave has nothing else to do. An authorised user's stays for the
        // bind the picker leads to, which keeps it (until it is bound or the TTL runs out).
        pendingTopicNames.delete(kStr);
      }
    } else if (pendingEntry) {
      // TTL expired — clean the entry.
      pendingTopicNames.delete(kStr);
    }
  }

  const adapter = getThreadAdapter(key);

  // Create-folder mode (armed by the «create new folder» button in the /bind
  // picker). The whole next message is the folder name — checked BEFORE the
  // numeric model / session branches so a numeric folder name (e.g. "2025")
  // isn't mistaken for a pick. /cancel and other commands already exited above
  // (slash commands return early), so reaching here means real name text. An
  // invalid name keeps the thread armed for a retry; success disarms it.
  if (awaitingFolderName.has(kStr)) {
    const { ok } = await createAndBindFolder(key, text);
    if (ok) awaitingFolderName.delete(kStr);
    return;
  }

  // Numeric model selection after `/model`.
  // Audit S12 / #20: previous code returned only when `adapter.setModel` was
  // truthy; on adapters that don't implement it (legacy void return) execution
  // fell through and the same numeric reply was forwarded to the agent as a prompt. `applyNumberedModelPick`
  // always replies (even for the unsupported case), so we always return after a
  // numeric pick — the user clearly intended a model pick, not a prompt.
  if (!isForwarded && /^\d+$/.test(text) && awaitingModelSelection.has(kStr)) {
    await applyNumberedModelPick(key, parseInt(text, 10));
    return;
  }

  // Session-pick mode (armed by `/sessions` / `/resume`). Only while the
  // thread is armed is a bare digit treated as a pick — a normal numeric
  // prompt is never hijacked. See `checkSessionPickAction` for the rules.
  if (!isForwarded && awaitingSessionSelection.has(kStr)) {
    const sessionList = threadSessionLists.get(kStr) ?? [];
    const pick = checkSessionPickAction(text, sessionList.length);
    if (pick.kind === 'invalid') {
      // Stay armed so the user can retry with a valid number.
      await replyToThread(key, t('session.invalid', { max: sessionList.length }));
      return;
    }
    if (pick.kind === 'cancel') {
      awaitingSessionSelection.delete(kStr);
      await replyToThread(key, t('session.cancelled'));
      return;
    }
    if (pick.kind === 'select') {
      awaitingSessionSelection.delete(kStr);
      const result = await resumeSessionByIndex(key, pick.index, async () => {
        await replyToThread(key, t('session.expired'));
      });
      if (result !== null) await replyToThread(key, result);
      return;
    }
    // passthrough: not a number — exit pick-mode and let normal handling run.
    awaitingSessionSelection.delete(kStr);
  }

  // Claude TUI prompt on screen + a bare control reply (option digit or y/n)
  // → drive it in place. `getClaudeReplyRoute` decides precedence: a real
  // AskUserQuestion SELECTOR wins for a control reply; free-form prose breaks
  // out as a fresh prompt. Forwarding a digit as a prompt would first send
  // Escape (interruptAndWaitIdle) and cancel the menu — live-caught with
  // /login: the user replied "1" and got "⎿ Login interrupted".
  //   • selector → sendInput(digit) types the digit + an instant Enter, which
  //     jumps the selector to that option and confirms it.
  // Claude's native session SURVEY is auto-dismissed by the adapter (Escape) and
  // never surfaced, so a bare digit during a survey window is NOT a route here —
  // it falls through to the normal prompt path instead of being dropped.
  const replyRoute = getClaudeReplyRoute({
    isQuestionPending: !isForwarded && (adapter.isQuestionPending?.(key) ?? false),
    isLoginPastePending: adapter.isLoginPastePending?.(key) ?? false,
    text,
  });
  if (replyRoute === 'selector') {
    markNeedsNewMessage(key);
    adapter.sendInput(key, text);
    return;
  }
  // Claude `/login` OAuth code paste: type the code VERBATIM into the box (no
  // Escape, no thread-context preamble — both would break the login flow). The
  // code is a single-use secret, so delete the user's message from the topic
  // and post a short confirmation instead of leaving the token in history.
  if (replyRoute === 'loginPaste') {
    markNeedsNewMessage(key);
    adapter.sendInput(key, text);
    await deleteThreadMessage(key, ctx.message.message_id);
    await replyToThread(key, t('agent.login_code_relayed', { agent: 'Claude' }));
    return;
  }

  // Terminal backend: a plain text message IS a shell command. Type it straight
  // in via `sendInput` (which appends Enter and arms a fresh rolling message),
  // bypassing `forwardPromptToAgent` entirely — no `[thread context]` preamble
  // (a shell isn't an agent that needs to know WHERE it works), no typing loader,
  // no interrupt logic. A bare `/clear` is likewise just typed in as input.
  if (adapter.name === 'terminal' && adapter.checkIsActive(key)) {
    adapter.sendInput(key, text);
    return;
  }

  // Forward text to a running agent (shared choke point for text + voice). It
  // owns the pending-question route (digit answers / free-form cancels), the G2
  // wedge backstop, and the actual forward. The Claude-selector + terminal
  // branches above already returned for their own cases, so this is reached only
  // for a generic active prompt. The message's real send time (Telegram `date`,
  // unix seconds) rides along for the `/timestamps` injection, and a Telegram
  // REPLY or FORWARD folds its context into the prompt (see `getMessageContext`).
  if (adapter.checkIsActive(key)) {
    const messageContext = getMessageContext(key, ctx.message);
    await deliverActivePrompt(key, adapter, text, { source: 'text', requesterId: getTopicRequesterId(ctx.from) }, ctx.message.date * 1000, messageContext, { replyToMessageId: getTelegramReplyTargetId(ctx.message) });
    return;
  }

  // A sleeping conversation (its process stopped, its session kept) is resumed by
  // the message itself (L-D4) — the prompt continues the same conversation.
  if (await resumeSleepingSessionForPrompt(key)) {
    await deliverActivePrompt(key, getThreadAdapter(key), text, { source: 'text', requesterId: getTopicRequesterId(ctx.from) }, ctx.message.date * 1000, getMessageContext(key, ctx.message), { replyToMessageId: getTelegramReplyTargetId(ctx.message) });
    return;
  }

  // Idle thread — guide the user. Three sub-states:
  //   • General → it's never bindable, just point at topical threads.
  //   • Topical without binding → offer the subdir picker (plan §20.6).
  //   • Topical with binding → existing /claude /opencode hint.
  if (checkIsGeneral(key)) {
    await replyToThread(key, t('thread.general_no_agent'));
    return;
  }
  const binding = state.getBinding(key);
  if (!binding) {
    const subdirs = listAvailableSubdirs(ENV.workRoot);
    const extra = buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!state.getBinding(key));
    await replyToThread(key, t('thread.no_binding'), extra);
    return;
  }
  if (isJustAutoBound) return;
  await replyToThread(key, t('thread.no_agent_with_binding', { subdir: binding.subdir }));
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Voice message handler
// ═══════════════════════════════════════════════════════════════════════════════

bot.on(message('voice'), async (ctx) => {
  const speaker = await authoriseTopicSpeaker(ctx);
  if (!speaker) return;
  const { key } = speaker;
  // A talker's voice note goes to the agent like their text does — marked as theirs — but never into a raw shell.
  if (speaker.role === 'talker' && await refuseTalkerInTerminalTopic(key)) return;

  // User took over (voice note) before a pending API-error retry fired → cancel
  // it silently, like the text handler.
  cancelApiRetry(key);

  await state.pushMessageId(key, ctx.message.message_id);

  const sttSettings = getResolvedSttSettings();
  if (sttSettings.engines.length === 0) {
    await replyToThread(key, t(getNoEngineNoticeCode(sttSettings)));
    return;
  }
  // The local engine may be cold: start its load now, so it overlaps the download and the topic's voice queue. The voice's
  // job reuses this one ask, so the engine is started once per voice, whatever the outcome.
  const warmedEndpoint = warmUpFirstEngine(sttSettings.engines, (line) => console.warn(line));

  // Offload the slow download+transcribe+forward off the telegraf update loop:
  // awaiting it here would stall intake of EVERY update until Groq replies
  // (up to 20s, longer on retries) and freeze the whole bot. The per-thread
  // FIFO queue preserves per-topic order; different topics run in parallel.
  // Do NOT await — the handler must return so the batch settles fast. A
  // rejected job is guarded so it can never become an unhandledRejection
  // (processVoiceJob already reports its own errors via replyToThread).
  const fileId = ctx.message.voice.file_id;
  const durationSeconds = ctx.message.voice.duration;
  const sentAtMs = ctx.message.date * 1000;
  // A Telegram REPLY on the voice note folds the quoted message into the prompt, a
  // FORWARD of it the mark of its origin. Compute it HERE (only the handler has
  // `ctx`); the job runs later off the update loop and only sees `key`/`bot`.
  const messageContext = getMessageContext(key, ctx.message);
  // Armed LAST, right before the job is queued: nothing between here and the queue may throw and strand an armed note. The
  // clock runs from the voice's arrival, so a voice waiting in line behind an earlier one gets its note too; the job finishes it
  // the moment its text arrives, and the `finally` is the backstop for a job that never ran or ended some other way.
  const progressNote = startVoiceProgressNote(key);
  // What the job needs to treat the transcript as a LATE ANSWER when the voice note is a reply to a set-aside question's message.
  const reply: VoiceReply = { from: ctx.from, role: speaker.role, messageId: ctx.message.message_id, replyToMessageId: getTelegramReplyTargetId(ctx.message) };
  void getVoiceTranscriptionQueue(key)
    .run(() => processVoiceJob(key, fileId, durationSeconds, getTopicRequesterId(ctx.from), warmedEndpoint, progressNote, reply, sentAtMs, messageContext))
    .catch((err) => {
      console.error('[Bot] Voice job error (already handled):', err);
    })
    .finally(() => progressNote.finish());
});

/** The facts of a voice note a transcript may be a late answer by: who sent it, in which role, as which message, and what it replies to. */
interface VoiceReply {
  from: User | undefined;
  role: 'admin' | 'talker';
  messageId: number;
  /** The message it is genuinely a reply to (`getTelegramReplyTargetId`), `null` for none. */
  replyToMessageId: number | null;
}

/**
 * @description Background worker for a single voice note: download → transcribe
 * → status emit → (buffer / binding checks / forward).
 * Byte-for-byte the old voice handler's post-gate body — moved verbatim out of
 * the handler so it runs OFF the telegraf update loop (per-thread serialized).
 * Uses only `key`/`bot`, never the request `ctx`, so it survives past the
 * handler's return. `sentAtMs` is the voice note's real Telegram send time,
 * captured by the handler for the `/timestamps` injection (transcription can
 * take ~20s, so "now" at forward time would drift). `messageContext` is the
 * message-context block the handler built from `ctx.message` (a Telegram REPLY
 * or a FORWARD of the voice note), plumbed here since the job no longer has `ctx`; so is
 * `requesterId`, the sender the transcript's request is filed under, and
 * `warmedEndpoint`, the first engine's endpoint asked for when the note arrived
 * (the job reuses that one ask — see `warmUpFirstEngine`), and `progressNote`, the
 * «transcribing…» note armed on arrival, which the job finishes as soon as the
 * text is here or the voice failed — BEFORE the echo or the failure notice, never
 * at the end of the job (delivering the prompt may take long). `reply` says who sent the voice note and what it replies to: a voice reply
 * to a question the bot set aside is that question's late answer, its transcript the answer (like a typed reply).
 */
async function processVoiceJob(
  key: SessionKey,
  fileId: string,
  durationSeconds: number,
  requesterId: string,
  warmedEndpoint: WarmedEndpoint | null,
  progressNote: VoiceProgressNote,
  reply: VoiceReply,
  sentAtMs?: number,
  messageContext?: MessageContext,
): Promise<void> {
  try {
    // Audit S14 / #33: `getFileLink` builds the bot-token URL in one
    // place inside Telegraf instead of us materialising the token in a
    // JS string. The previous manual interpolation worked but
    // accidentally leaking the token into any future log call would
    // expose the bot.
    const fileUrlObj = await bot.telegram.getFileLink(fileId);
    const fileUrl = fileUrlObj.toString();

    const tempDir = '/tmp';
    const tempFile = path.join(tempDir, `voice_${getTelegramChatId(key)}_${getTelegramThreadId(key)}_${Date.now()}.ogg`);
    try {
      // Ride the same warm, IPv4-pinned keep-alive agent as the Telegram API
      // calls (avoids the cold-handshake stall that used to trip the timeout),
      // and retry transient failures automatically so the user never has to
      // re-send the voice note.
      await downloadFile(fileUrl, tempFile, {
        agent: telegramAgent,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        onRetry: (attempt, err, delayMs) => {
          console.warn(`[Bot] voice download attempt ${attempt} failed (${err.message}); retrying in ${delayMs}ms`);
        },
      });
    } catch (downloadErr) {
      const msg = downloadErr instanceof Error ? downloadErr.message : String(downloadErr);
      console.warn(`[Bot] voice download failed after retries: ${msg}`);
      await progressNote.finish();
      await replyToThread(key, `${t('voice.failed')} (${msg})`);
      return;
    }
    const result = await transcribeVoiceFile(key, tempFile, durationSeconds, warmedEndpoint);
    dataDirFs.unlink(tempFile, () => {});
    // Text or failure — either way the wait is over. The note is gone BEFORE the echo or the failure notice goes out (the finish is
    // bounded, so a stalled delete holds the answer back for a moment at most; what it cut short ends in the background).
    await progressNote.finish();

    if (!result.ok) {
      await replyToThread(key, `${t('voice.failed')} (${result.error})`);
      return;
    }
    const transcript = result.text;
    console.log(`[Bot] voice transcribed: "${transcript}"`);
    // Acknowledge the user's own input on the UNPACED path so the "🎤 …" echo
    // surfaces immediately instead of queuing behind the thread's streaming
    // agent output (which is what made it arrive minutes late under load).
    void replyToThread(key, t('voice.transcribed', { text: transcript }), {}, { unpaced: true }).catch(() => {});

    // A voice REPLY to a question the bot set aside is its late answer, as a typed reply is: the transcript is the answer (a topic member's
    // only when it names an option; a forwarded voice note never answers). Taken before any other route, like the typed one — answering the
    // agent's question is the one thing foreign words may do here.
    if (await answerSetAsideQuestionByReply(reply.from, key, { message_id: reply.messageId, text: transcript, replyToMessageId: reply.replyToMessageId, isForwarded: messageContext?.isForwarded === true }, reply.role)) return;

    // `/reminders` step 4 accepts a voice note as well as typed text, so the
    // transcript is routed here — right after the 🎤 echo and BEFORE the
    // startup-buffer / binding gates, which would
    // otherwise treat it as a prompt. Same single creation path as the text side.
    // The step is an ADMIN's: a topic member's voice note neither fills it nor closes it when it has expired — it goes on as a prompt.
    const reminderVoiceRoute = checkIsForeignWords(messageContext) ? null : claimReminderTextCapture(key);
    if (reminderVoiceRoute === 'capture') {
      await finishReminderWizard(key, transcript);
      return;
    }
    if (reminderVoiceRoute === 'expired') await expireReminderWizard(key);

    // Session is mid-startup → buffer the transcript and replay it once ready; a command ends or replaces the conversation → refused at
    // the write (review 25 #1: a transcript is ready seconds after its voice note, often while a move or a release runs).
    if (checkIsArrivalRoutedAtWrite(key)) {
      await deliverPromptDuringStartup(key, transcript, { source: 'voice', requesterId }, messageContext);
      return;
    }

    // A voice prompt wakes a sleeping conversation like a text one does (L-D4).
    if (!getThreadAdapter(key).checkIsActive(key) && !(await resumeSleepingSessionForPrompt(key))) {
      await sendNoAgentGuidance(key, messageContext?.nonOperatorSender !== undefined, (text, extra) => replyToThread(key, text, extra));
      return;
    }

    // Same choke point as text: a voice transcript while a question is pending
    // CANCELS it (a transcript is free-form prose, never a bare digit) and is
    // delivered as a fresh prompt — closing the gap where voice queued behind a
    // blocked question-turn and the user got no reply.
    // Read AFTER the wake: the resume may have switched the thread's adapter.
    await deliverActivePrompt(key, getThreadAdapter(key), transcript, { source: 'voice', requesterId }, sentAtMs, messageContext);
  } catch (err) {
    console.error('[Bot] Voice handling error:', err);
    await progressNote.finish();
    await replyToThread(key, 'Error processing voice message');
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  File intake handler — photo / document / video / video_note / audio / animation
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Detect Telegram's "file is too big" rejection from `getFile` /
 * `getFileLink` (400 with that description) so we can map it to the friendly
 * `file.too_big` reply instead of a generic failure. Bot API refuses to serve
 * a download link for files over the 20 MB cap.
 */
function checkIsFileTooBigApiError(err: unknown): boolean {
  if (!checkIsApiError(err)) return false;
  return /file is too big/i.test(getErrorDescription(err));
}

/**
 * @description Handle an inbound media message: gate exactly like the text
 * path, download the file into the bot-owned per-thread dir, then announce it
 * to the agent through the same `forwardPromptToAgent` choke point so the
 * preamble / buffering / `/clear` marker all apply uniformly.
 *
 * Gating mirrors the text handler: group gate (`authoriseContext`), inbound
 * id tracking, startup-buffer replay, then the active-session check with the
 * same no-agent / no-binding hints. The file is downloaded ONLY once we know
 * an agent is active (or mid-startup) — an idle/unbound thread gets the hint
 * and nothing hits disk, per the locked decision.
 */
/**
 * @description What a message gets when no agent works or sleeps in its topic: General is no place for an agent; an unbound topic is
 * offered the folder picker, a bound one the hint to start an agent. A TALKER gets one line — an admin starts the agent —
 * and never the picker: they bind and start nothing. `sendHint` is how the line is sent (an album sends it once).
 */
async function sendNoAgentGuidance(
  key: SessionKey,
  isFromTalker: boolean,
  sendHint: (text: string, extra?: SendExtra) => Promise<unknown>,
): Promise<void> {
  if (isFromTalker) {
    await sendHint(t('access.noAgentForTalkerNotice'));
    return;
  }
  if (checkIsGeneral(key)) {
    await sendHint(t('thread.general_no_agent'));
    return;
  }
  const binding = state.getBinding(key);
  if (!binding) {
    const subdirs = listAvailableSubdirs(ENV.workRoot);
    const extra = buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!state.getBinding(key));
    await sendHint(t('thread.no_binding'), extra);
    return;
  }
  await sendHint(t('thread.no_agent_with_binding', { subdir: binding.subdir }));
}

/**
 * @description Evaluate the file-intake gate for a thread: an idle thread (no
 * active agent and not mid-startup) gets the same friendly guidance as the text
 * path and nothing hits disk. Returns `true` when intake may proceed.
 *
 * The hint reply is routed through `sendHint` rather than sent directly so the
 * album path can dedupe it to once-per-album; the single-file path passes
 * `replyToThread` verbatim.
 */
async function checkFileIntakeGatePassed(
  key: SessionKey,
  sendHint: (text: string, extra?: SendExtra) => Promise<unknown>,
  isFromTalker: boolean,
): Promise<boolean> {
  // A command ends or replaces the conversation: the file is not delivered, and nothing is downloaded for it (review 25 #1).
  if (conversationEndings.checkIsRefusingMessages(keyToString(key))) {
    await sendHint(t('agent.queued_prompt_dropped_by_command'));
    return false;
  }
  if (startupPromptBuffer.checkIsStarting(keyToString(key)) || getThreadAdapter(key).checkIsActive(key)) return true;
  // A file sent to a sleeping conversation wakes it (L-D4) and is taken in by the resumed session.
  if (await resumeSleepingSessionForPrompt(key, sendHint)) return true;

  await sendNoAgentGuidance(key, isFromTalker, sendHint);
  return false;
}

/**
 * @description Download one inbound media file into the bot-owned per-thread
 * dir, returning its absolute saved path, or `null` if it could not be fetched.
 *
 * On a known-too-big file, an over-cap API error, or a download failure it
 * sends the matching error reply through `onError` (so the album path can
 * dedupe it) and returns `null`. The size pre-check is the caller's job for the
 * single-file fast path; for albums it is folded in here so each item is sized.
 */
async function downloadIncomingFile(
  ctx: NarrowedContext<Context, Update.MessageUpdate>,
  key: SessionKey,
  meta: TelegramFileMeta,
  onError: (text: string) => Promise<unknown>,
): Promise<string | null> {
  if (checkIsFileTooBig(meta.fileSize)) {
    await onError(t('file.too_big', { cap: FILE_DOWNLOAD_CAP_MB }));
    return null;
  }

  let fileUrl: string;
  try {
    fileUrl = (await ctx.telegram.getFileLink(meta.fileId)).toString();
  } catch (err) {
    if (checkIsFileTooBigApiError(err)) {
      await onError(t('file.too_big', { cap: FILE_DOWNLOAD_CAP_MB }));
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Bot] getFileLink failed for ${meta.kind}: ${msg}`);
      await onError(t('file.download_failed'));
    }
    return null;
  }

  try {
    const dir = await ensureThreadFilesDir(getDataDir(), key);
    const unixSeconds = Math.floor(Date.now() / 1000);
    const fileName = buildSavedFileName(unixSeconds, meta.fileUniqueId, meta.kind, meta.fileName);
    const savedPath = path.join(dir, fileName);
    await downloadFile(fileUrl, savedPath, {
      agent: telegramAgent,
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      onRetry: (attempt, err, delayMs) => {
        console.warn(`[Bot] file download attempt ${attempt} failed (${err.message}); retrying in ${delayMs}ms`);
      },
    });
    return savedPath;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[Bot] file download failed after retries: ${msg}`);
    await onError(t('file.download_failed'));
    return null;
  }
}

/**
 * @description Deliver one already-built prompt to the thread's agent, routed at the moment of the write
 * (`utils/promptDelivery.ts`): behind an open start or stop window it is buffered, into a live session it is forwarded through the
 * normal choke point, and a conversation with neither is woken first. The single "buffer-or-forward" unit of every prompt that may
 * meet a start or a stop — the person's prompts through {@link deliverPromptByState}'s buffer step, a scheduled run, the Jira
 * connector's posts, the lost-work post, an API-error retry's "continue" nudge and a move's first prompt — so the window handling
 * never drifts between them, and no caller hands it a state it read before an await.
 */
const promptDeliveryDeps: PromptDeliveryDeps = {
  startupBuffer: startupPromptBuffer,
  forwardPrompt: (key, text, options) => forwardPromptToAgent(key, getThreadAdapter(key), text, undefined, { isPersonInput: options.isPersonInput, isMidTurnAnswerWatched: options.isMidTurnAnswerWatched, isAccountsNoteCarrier: options.isAccountsNoteCarrier, lostWorkTelling: options.lostWorkTelling, waitBeforeRoute: options.waitBeforeRoute }),
  checkIsSessionActive: (key) => checkIsAcceptingInput(key),
  // A tracker conversation has no topic to say a resume's notice in: it is logged.
  wakeSession: (key) => (checkIsTelegramKey(key)
    ? wakeSleepingSessionForPrompt(key)
    : wakeSleepingSessionForPrompt(key, async (notice) => { console.log(`[promptDelivery] ${keyToString(key)}: ${notice}`); })),
  checkIsRefusingMessages: (key) => conversationEndings.checkIsRefusingMessages(keyToString(key)),
  reportNoSession: async (key, isAlreadyTold, options) => {
    console.warn(`[promptDelivery] ${keyToString(key)}: no session is left to take the prompt, and nothing could be woken for it`);
    // Only a person's own prompt is theirs to be told about; what the bot made says so in its own way (its caller reads `noSession`).
    if (options.isPersonInput === true && !isAlreadyTold) await replyToThread(key, t('agent.no_session'));
  },
  reportRefused: async (key, options) => {
    console.warn(`[promptDelivery] ${keyToString(key)}: a command ends or replaces the conversation; the prompt is not delivered`);
    if (options.isPersonInput === true) await replyToThread(key, t('agent.queued_prompt_dropped_by_command'));
  },
  announceQueued: async (key) => {
    await replyToThread(key, t('agent.queued_starting', { label: getThreadAdapter(key).label }));
  },
};

/**
 * @description Whether a prompt written now reaches `key`'s live process (`AgentAdapter.checkIsAcceptingInput`, else `checkIsActive`): a
 * process a release or a move is stopping opens no window, and a prompt written into it is abandoned while its request reads it as
 * written — routed as no live session, it wakes the conversation, whose ensure waits behind that stop (review 24 nit 3).
 */
function checkIsAcceptingInput(key: SessionKey): boolean {
  const adapter = getThreadAdapter(key);
  return adapter.checkIsAcceptingInput?.(key) ?? adapter.checkIsActive(key);
}

function deliverPromptOrBuffer(
  key: SessionKey,
  promptText: string,
  onBufferedSettled?: BufferedPromptSettled,
  options: PromptDeliveryOptions = {},
): Promise<PromptDelivery> {
  return deliverPromptWithDeps(promptDeliveryDeps, key, promptText, onBufferedSettled, options);
}

/**
 * @description One member of an in-flight album, buffered in the collector
 * between the per-item download and the debounced flush. `caption` is the
 * caption that rode THIS item (Telegram puts it on a single, arbitrary album
 * member); the flush picks the first non-empty one.
 */
interface AlbumCollectorItem {
  /**
   * The originating message id. Album members arrive with monotonically
   * increasing ids, so sorting by it at flush time restores the user's visual
   * order even though Telegraf dispatches the burst concurrently (per-item
   * downloads can finish out of order).
   */
  messageId: number;
  albumFile: AlbumFile;
  caption?: string;
  /**
   * The message-context block when THIS item was sent as a REPLY or forwarded. A
   * client may mark every album member or only some, so the flush, like the
   * caption's, takes the first one.
   */
  messageContext?: MessageContext;
  /** The sender, by Telegram user id — the album's request is filed under them. */
  requesterId: string;
}

/**
 * @description Per-(thread, media_group) album batcher. Telegram delivers an
 * album as N messages sharing `media_group_id` in a quick burst; this coalesces
 * them so the agent gets ONE combined prompt after the burst settles, and gating
 * / error hints fire once per album. The flush delivers the combined prompt
 * through {@link deliverPromptByState}, routed at its write — after the flush's
 * request is opened — so a session that finished booting (or stopping) mid-burst
 * takes it the way it stands then.
 */
const albumCollector = createMediaGroupCollector<AlbumCollectorItem>({
  debounceMs: ALBUM_DEBOUNCE_MS,
  onFlush: (groupKey, items) => {
    const { key } = parseAlbumGroupKey(groupKey);
    void withThreadLocale(key, async () => {
      if (items.length === 0) return; // Group existed only to hold a claimed hint.
      // Restore the user's visual order — downloads may have completed (and
      // thus collected) out of order under Telegraf's concurrent dispatch.
      const orderedItems = [...items].sort((a, b) => a.messageId - b.messageId);
      const files = orderedItems.map((item) => item.albumFile);
      const caption = orderedItems.find((item) => item.caption && item.caption.trim())?.caption;
      const messageContext = orderedItems.find((item) => item.messageContext)?.messageContext;
      const promptText = buildAlbumPromptText(files, caption);
      // User took over (album upload) before a pending API-error retry fired →
      // cancel it silently, like the text/voice handlers.
      cancelApiRetry(key);
      // A user album is genuine user activity: the idle countdown restarts.
      notePersonActivity(key);
      try {
        await deliverPromptByState(key, promptText, { source: 'album', requesterId: orderedItems[0].requesterId }, undefined, messageContext);
      } catch (err) {
        // The files were downloaded already (each item before the flush): what failed is the album's prompt.
        console.error('[Bot] album flush failed:', err);
        await replyToThread(key, t('agent.prompt_not_delivered', { error: err instanceof Error ? err.message : String(err) })).catch(() => {});
      }
    });
  },
});

/** Join a thread key and a media_group_id into the collector's group key. */
function buildAlbumGroupKey(key: SessionKey, mediaGroupId: string): string {
  return `${keyToString(key)}|${mediaGroupId}`;
}

/** Inverse of {@link buildAlbumGroupKey} — recover the owning thread key. */
function parseAlbumGroupKey(groupKey: string): { key: SessionKey } {
  const separatorIndex = groupKey.indexOf('|');
  const threadKeyString = separatorIndex === -1 ? groupKey : groupKey.slice(0, separatorIndex);
  return { key: keyFromString(threadKeyString) };
}

/**
 * @description Handle one media message that is part of an album (carries a
 * `media_group_id`). Gating and download happen per item — but the gating hint
 * and the download-error reply are deduped to once per album via the collector's
 * one-shot guard, and only the COMBINED prompt is debounced (the flush in
 * {@link albumCollector}). A successful download is buffered into the collector;
 * a failed one still lets the album flush announce the rest.
 */
async function handleAlbumFile(
  ctx: NarrowedContext<Context, Update.MessageUpdate>,
  key: SessionKey,
  meta: TelegramFileMeta,
  mediaGroupId: string,
  isFromTalker: boolean,
): Promise<void> {
  const groupKey = buildAlbumGroupKey(key, mediaGroupId);

  // Gate per item, but reply at most once per album. The guard is claimed
  // lazily so a passing gate never burns the one-shot slot.
  const gatePassed = await checkFileIntakeGatePassed(key, async (text, extra) => {
    if (albumCollector.checkShouldAnnounceOnce(groupKey)) {
      await replyToThread(key, text, extra);
    }
  }, isFromTalker);
  if (!gatePassed) return;

  const savedPath = await downloadIncomingFile(ctx, key, meta, async (text) => {
    if (albumCollector.checkShouldAnnounceOnce(groupKey)) {
      await replyToThread(key, text);
    }
  });
  if (savedPath === null) return; // Error already deduped; let the rest flush.

  albumCollector.collect(groupKey, {
    messageId: ctx.message.message_id,
    albumFile: { kind: meta.kind, savedPath, fileSize: meta.fileSize },
    caption: meta.caption,
    messageContext: getMessageContext(key, ctx.message),
    requesterId: getTopicRequesterId(ctx.from),
  });
}

async function handleIncomingFile(
  ctx: NarrowedContext<Context, Update.MessageUpdate>,
  key: SessionKey,
  isFromTalker: boolean,
): Promise<void> {
  const meta = getTelegramFileMeta(ctx.message);
  if (!meta) return; // Not one of the six kinds (e.g. sticker) — ignore.

  // Always track inbound ids so /clear_messages can delete user uploads too.
  await state.pushMessageId(key, ctx.message.message_id);

  // Album item (shares media_group_id with siblings) → batch them into one
  // combined prompt instead of N prompts that abort each other.
  const mediaGroupId = getMediaGroupId(ctx.message);
  if (mediaGroupId) {
    await handleAlbumFile(ctx, key, meta, mediaGroupId, isFromTalker);
    return;
  }

  const gatePassed = await checkFileIntakeGatePassed(key, (text, extra) =>
    replyToThread(key, text, extra),
    isFromTalker,
  );
  if (!gatePassed) return;

  const savedPath = await downloadIncomingFile(ctx, key, meta, (text) => replyToThread(key, text));
  if (savedPath === null) return;

  const promptText = buildFilePromptText(meta.kind, savedPath, meta.fileSize, meta.caption);
  // User took over (file upload) before a pending API-error retry fired →
  // cancel it silently, like the text/voice handlers.
  cancelApiRetry(key);
  // A user file is genuine user activity: the idle countdown restarts.
  notePersonActivity(key);
  // A file sent as a REPLY carries the message it answers, a forwarded one its origin, as a typed or spoken message does.
  const messageContext = getMessageContext(key, ctx.message);
  await deliverPromptByState(key, promptText, { source: 'file', requesterId: getTopicRequesterId(ctx.from) }, undefined, messageContext);
}

bot.on(
  // anyOf-composed per-kind filter — `message('photo', 'document', …)` would
  // be an AND over the fields and never match a real media message (see
  // incomingFileMessageFilter).
  incomingFileMessageFilter,
  async (ctx) => {
    const speaker = await authoriseTopicSpeaker(ctx);
    if (!speaker) return;
    const { key } = speaker;
    const isFromTalker = speaker.role === 'talker';
    // A talker's file goes to the agent like their text does — marked as theirs — but never into a raw shell. An album is refused once,
    // not once per item.
    const mediaGroupId = getMediaGroupId(ctx.message);
    if (isFromTalker && await refuseTalkerInTerminalTopic(key, async (text) => {
      if (!mediaGroupId || albumCollector.checkShouldAnnounceOnce(buildAlbumGroupKey(key, mediaGroupId))) await replyToThread(key, text);
    })) return;
    try {
      await handleIncomingFile(ctx, key, isFromTalker);
    } catch (err) {
      console.error('[Bot] File handling error:', err);
      await replyToThread(key, t('file.download_failed'));
    }
  },
);

// ═══════════════════════════════════════════════════════════════════════════════
//  Edited message — explicit UX hint instead of silent ignore
// ═══════════════════════════════════════════════════════════════════════════════

bot.on('edited_message', async (ctx) => {
  const speaker = await authoriseTopicSpeaker(ctx);
  if (!speaker) return;
  const { key } = speaker;
  // Reply once per edit so the user isn't left wondering. The bot does NOT
  // treat the edit as a re-prompt to the agent (plan §16.3, E6).
  await replyToThread(key, t('edited.hint'));
});

// ═══════════════════════════════════════════════════════════════════════════════
//  my_chat_member — auto-welcome when the bot is added to the group (§20.2)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Detect when *this* bot JOINS the configured group and
 * post the greeting into General (`formatGroupWelcome`: what the bot is, the
 * version that runs, the setup steps). Without this, a fresh deployment is
 * silent: the user adds the bot, sees nothing, and has to dig through the
 * README to find out what rights the bot needs.
 *
 * Filters:
 *   - chat must be the allowlisted group (we don't react in foreign chats),
 *   - the member that changed must be us (other admins being promoted etc.
 *     are not interesting),
 *   - the change must be a join (`checkHasJoinedGroup`): out of the group
 *     before, a member or an administrator now. The greeting's own steps —
 *     make the bot an admin, add a right `/doctor` asked for — are
 *     `my_chat_member` changes too, and must not bring it back.
 */
bot.on('my_chat_member', async (ctx) => {
  const chat = ctx.chat;
  if (!chat || chat.id !== getAllowedGroupId()) return;
  const upd = ctx.update.my_chat_member;
  const botId = bot.botInfo?.id;
  if (!botId || upd.new_chat_member.user.id !== botId) return;
  if (!checkHasJoinedGroup(upd.old_chat_member, upd.new_chat_member)) return;

  // We don't know which message_thread_id General actually has on this
  // group (it can be 1, or undefined for non-forum chats). For a forum
  // supergroup it's always the constant `GENERAL_THREAD_ID = 1`.
  const generalKey: SessionKey = makeTelegramKey(chat.id, GENERAL_THREAD_ID);
  await replyToThread(
    generalKey,
    formatGroupWelcome(t, { workRoot: ENV.workRoot }),
    { parse_mode: 'Markdown' },
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
//  chat_member — admin promotion/demotion invalidates the admin cache
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description React to member-status changes in the served group: a
 * promotion/demotion changes the admin set that gates access, so the cached
 * set is invalidated and the next authorisation re-fetches it live — a demoted
 * admin loses access immediately instead of at the 1h TTL. Regular-member
 * joins/leaves can't change the admin set and are ignored
 * (`checkShouldInvalidateAdminCache`). Requires `chat_member` in
 * `allowed_updates` (NOT in Telegram's default set — see `botAllowedUpdates`).
 */
bot.on('chat_member', async (ctx) => {
  if (ctx.chat?.id !== getAllowedGroupId()) return;
  const { old_chat_member, new_chat_member } = ctx.update.chat_member;
  // A person who left, was removed or banned loses every talker entry and waiting invitation: coming back needs a new grant.
  if (checkHasLeftGroup(new_chat_member)) {
    const { user } = new_chat_member;
    await state.removeUserFromAllTopics({ userId: user.id.toString(), username: user.username, name: getDisplayName(user) })
      .catch((e) => console.warn('[access] dropping the talker entries of a member who left failed:', e instanceof Error ? e.message : e));
  }
  if (!checkShouldInvalidateAdminCache(old_chat_member.status, new_chat_member.status)) return;
  adminCache.invalidate();
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Forum service events — created / deleted / closed / reopened
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Auto-bind a newly-created thread when its name matches an
 * existing subdir; otherwise greet the user with the picker.
 *
 * Idempotent: the same event may arrive twice on bot restart, and the user's
 * very first message can race the service message. If a binding already
 * exists for this key we only re-send the welcome — never overwrite the
 * chosen subdir (plan §13.9, D16).
 */
bot.on(message('forum_topic_created'), async (ctx) => {
  const key = getThreadKey(ctx);
  if (!key) return;
  if (checkIsGeneral(key)) return; // General isn't created this way; defensive.

  const topicName = ctx.message.forum_topic_created.name ?? '';
  const existing = state.getBinding(key);

  // Already bound — service event arrived after the user's first message
  // (or on restart). Don't overwrite; quietly skip the welcome too, the
  // user has already seen the welcome.
  if (existing) return;

  // Audit S2 / #5: topic creation may be open to all members (group setting),
  // not only admins. If the creator isn't an authorised user (group
  // admin/creator), we MUST NOT auto-bind — a non-admin could pick a name that
  // fuzzy-matches a sensitive WORK_ROOT subdir, the bot would auto-bind, and the
  // next message from an authorised user would launch an agent against the
  // attacker-chosen folder. Stash the topic name so a later authorised-user
  // message in the same thread can still benefit from fuzzy auto-bind.
  const userId = ctx.from?.id;
  const action = await getForumTopicCreatedAction({ creatorId: userId, botUserId: bot.botInfo?.id, checkIsCreatorAllowed: () => checkIsAllowedUser(ctx) });
  // `/topic` binds and greets the topic it created itself; its own service message needs nothing more.
  if (action === 'ignoreOwn') return;
  if (action === 'cacheNameOnly') {
    if (topicName) {
      pendingTopicNames.set(keyToString(key), { name: topicName, ts: Date.now(), isFromAdmin: false });
    }
    console.warn(
      `[security] forum_topic_created in chat ${ctx.chat.id} by user ${userId ?? '?'} (not a group admin) — name cached, no auto-bind`,
    );
    return;
  }

  const subdirs = listAvailableSubdirs(ENV.workRoot);
  // Fuzzy match: NFC + lower + separator-collapsed (see `findAutobindSubdir`
  // for the precise drift coverage). Anything more aggressive would start
  // guessing — auto-bind has to stay predictable, mis-matches fall through
  // to the picker UX.
  const match = findAutobindSubdir(topicName, subdirs);
  if (match) {
    try {
      // The creation event carries the topic name — it rides on the binding for the thread-context preamble (S1).
      if (await autoBindTopicByName(key, match, topicName)) return;
    } catch (e) {
      console.warn(`[forum_topic_created] auto-bind failed for "${match}":`, e);
      // Fall through to picker.
    }
  }

  // The picker is the way on, and the bind through it is the topic's first: set the name an authorised user gave aside, so
  // that bind keeps it (the shared-folder row of a later topic names this one by it).
  if (topicName && !state.getBinding(key)) {
    pendingTopicNames.set(keyToString(key), { name: topicName, ts: Date.now(), isFromAdmin: true });
  }
  const extra = buildBindKeyboard(subdirs, 0, BIND_PAGE_SIZE, !!state.getBinding(key));
  await replyToThread(key, t('thread.welcome_pick'), extra);
});

/**
 * @description A forum topic was renamed (or its icon changed). When the name
 * changed, persist it so the thread-context preamble can tell the agent its
 * current topic name — the owner's OWN name: a trailing status mark of the bot's
 * is cut off it (`getOwnerRenameOutcome`), and the name saved is remembered as the
 * one the topic shows now. Admin-gated like the created/closed/reopened trio: a
 * non-authorised member's rename must not reshape what the bot remembers.
 *
 * This is also the ONLY way the bot learns the name of a pre-existing topic
 * (the Bot API can't query a topic title on demand). If the topic isn't bound
 * yet, refresh `pendingTopicNames` so a later auto-bind still gets the name.
 */
bot.on(message('forum_topic_edited'), async (ctx) => {
  const key = getThreadKey(ctx);
  if (!key) return;
  const newName = ctx.message.forum_topic_edited.name;
  // Icon-only edit (no `name`) — nothing for the preamble to track.
  if (!newName) return;
  const userId = ctx.from?.id;
  // The bot's OWN rename (its status mark) comes back as this service message: never an owner's rename (stored as a name) nor a
  // stranger's (a `[security]` line) — only a line to delete, so the topic shows no trace of the change.
  if (userId !== undefined && userId === bot.botInfo?.id) {
    await topicIndicator.handleOwnRenameLine(key, ctx.message.message_id, newName);
    return;
  }
  if (!userId || !(await checkIsAllowedUser(ctx))) {
    console.warn(`[security] forum_topic_edited in chat ${ctx.chat.id} by user ${userId ?? '?'} (not a group admin) — name not updated`);
    return;
  }
  await applyOwnerTopicRename(key, newName);
});

/**
 * @description An authorised sender renamed a topic: what the bot keeps of its name. Shared by the live `forum_topic_edited` update and
 * the renames read before a cold start drops the waiting updates (`applyRenamesThatWaitedForColdStart`).
 */
async function applyOwnerTopicRename(key: SessionKey, newName: string): Promise<void> {
  const binding = state.getBinding(key);
  // The owner's own words are what is kept: a trailing mark of the bot's is not part of them (`getOwnerRenameOutcome`).
  const renamed = getOwnerRenameOutcome(newName, binding?.indicatorAppliedName, binding?.topicName, topicIndicator.getRecentAppliedNames(key));
  if (binding) {
    // The name saved IS what the topic shows now; the candidate (a guess) is settled by it.
    await state.setBindingTopicNaming(key, {
      topicName: renamed.base,
      topicNameCandidate: null,
      indicatorAppliedName: newName,
      indicatorDroppedMark: renamed.droppedMark,
    });
    // What the topic shows now is the owner's name (with or without our mark): look at it again.
    topicIndicator.requestRefresh(key);
  } else {
    // No binding yet — keep the freshest name for a later fuzzy auto-bind.
    pendingTopicNames.set(keyToString(key), { name: renamed.base, ts: Date.now(), isFromAdmin: true });
  }
}

/**
 * @description A COLD start drops the updates that waited while the bot was down, and with them an owner's rename of a topic — the bot
 * would write the old name plus a mark over it. So they are read once first (`waitingTopicRenames.ts`) and only the renames of bound
 * topics, by an authorised sender, are applied through {@link applyOwnerTopicRename}; the bot's own «renamed» lines are deleted as a live
 * one is; everything else is dropped by the launch as before. Never throws: a read that fails is the old behaviour.
 */
async function applyRenamesThatWaitedForColdStart(): Promise<void> {
  const renames = await readWaitingTopicRenames(
    (request) => bot.telegram.callApi('getUpdates', request),
    (error) => console.warn('[boot] reading the topic renames that waited failed — they are dropped with the other updates:', error instanceof Error ? error.message : error),
    botAllowedUpdates,
  );
  const botUserId = bot.botInfo?.id ?? (await bot.telegram.getMe()).id;
  let appliedCount = 0;
  for (const renamed of renames) {
    const chat = renamed.chat;
    const key = getThreadKeyForRoute({
      chat: { id: chat.id, type: chat.type, is_forum: 'is_forum' in chat ? chat.is_forum : undefined },
      message: { message_thread_id: renamed.message_thread_id, is_topic_message: renamed.is_topic_message },
    });
    if (!key) continue;
    const senderId = renamed.from?.id;
    if (senderId !== undefined && senderId === botUserId) {
      await topicIndicator.handleOwnRenameLine(key, renamed.message_id, renamed.forum_topic_edited.name);
      continue;
    }
    if (!state.getBinding(key)) continue;
    if (!(await checkIsAllowedSender(checkIsOwnerDm(chat), senderId))) {
      console.warn(`[security] forum_topic_edited in chat ${chat.id} by user ${senderId ?? '?'} (not a group admin) — name not updated`);
      continue;
    }
    await applyOwnerTopicRename(key, renamed.forum_topic_edited.name);
    appliedCount += 1;
  }
  console.log(`Cold start: ${renames.length} topic rename(s) waited while the bot was down, ${appliedCount} applied; the other waiting updates are dropped`);
}

// Audit S2 / #5: closed/reopened events can come from a member who isn't an
// authorised user. We deliberately diverge from "trust Telegram's state":
// better to leave our `closed` flag stale than to let a non-authorised user
// shape what the bot remembers about a thread. An authorised user re-engaging
// the thread will surface any drift via the `topic-closed` send-error path
// (which retries / surfaces a hint).
bot.on(message('forum_topic_closed'), async (ctx) => {
  const key = getThreadKey(ctx);
  if (!key) return;
  const userId = ctx.from?.id;
  if (!userId || !(await checkIsAllowedUser(ctx))) {
    console.warn(`[security] forum_topic_closed in chat ${ctx.chat.id} by user ${userId ?? '?'} (not a group admin) — state not updated`);
    return;
  }
  await state.setBindingClosed(key, true);
  // Topic closed — the session is no longer reachable from here, so any
  // re-engagement starts fresh. Drop the last-injected preamble so the next
  // prompt re-informs the agent of its context (the `closed` boundary in the
  // plan's start/stop/closed marker-reset rule).
  clearThreadContextMarker(key);
  // Refresh the banner so the `🔒 closed` marker appears immediately. Edits
  // INTO a closed topic are still allowed by Telegram even when sends aren't,
  // so we can update the existing pinned message without re-pinning.
  await updatePinnedStatus(key).catch(() => {});
});

bot.on(message('forum_topic_reopened'), async (ctx) => {
  const key = getThreadKey(ctx);
  if (!key) return;
  const userId = ctx.from?.id;
  if (!userId || !(await checkIsAllowedUser(ctx))) {
    console.warn(`[security] forum_topic_reopened in chat ${ctx.chat.id} by user ${userId ?? '?'} (not a group admin) — state not updated`);
    return;
  }
  await state.setBindingClosed(key, false);
  await updatePinnedStatus(key).catch(() => {});
});

// `forum_topic_deleted` is intentionally NOT handled here: Telegram doesn't
// reliably emit a service message for topic deletion (and Telegraf 4.16.3
// doesn't model it in its filter union), so we GC reactively via the 400
// "message thread not found" branch in `handleSendError` (plan §13.10, E5).
// That path also catches deletions that happen while the bot is offline,
// which any service-message-based handler would miss anyway.

// ═══════════════════════════════════════════════════════════════════════════════
//  Callback queries — model, agent switch, resume, opt buttons, qa answers
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Inline-button binding picker shown by `/bind` (without args),
 * by the no-binding text-handler fallback, and by `forum_topic_created`.
 *
 * `bind_<subdir>` — subdir comes verbatim from the keyboard we just built,
 * so it's pre-filtered to entries actually present in WORK_ROOT. We still
 * route through `applyBinding` for validation parity with the slash command
 * (case the disk state changes between keyboard send and callback receive).
 */
/**
 * @description Pagination handler for the `/bind` keyboard.
 *
 * Edits the *existing* picker message in-place (`editMessageReplyMarkup`)
 * rather than sending a fresh keyboard — keeps the thread clean and
 * preserves the surrounding text. A no-op edit (same page tapped twice)
 * returns Telegram's "message is not modified" 400 which we swallow.
 *
 * Note: `bind_page_(\d+)$` is registered BEFORE `bind_(.+)$` so the
 * page-callback isn't accidentally interpreted as a folder name. Order
 * matters in Telegraf's action regex dispatch — first match wins.
 */
bot.action(/^bind_page_(\d+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  if (checkIsGeneral(key)) {
    await ctx.answerCbQuery(t('cb.bind_only_topical'));
    return;
  }
  const page = parseInt(ctx.match[1], 10);
  const subdirs = listAvailableSubdirs(ENV.workRoot);
  const keyboard = buildBindKeyboard(subdirs, page, BIND_PAGE_SIZE, !!state.getBinding(key));
  // Answered BEFORE the edit: the edit waits in the paced send queue, which can outlive the callback.
  await ctx.answerCbQuery();
  const pickerMessageId = getCallbackMessageId(ctx);
  if (pickerMessageId !== null) await editThreadKeyboard(key, pickerMessageId, keyboard.reply_markup, 'bind_page');
});

// Middle "N/M" pill in the nav row — pure UI, no state change.
bot.action(bindPageNoopCallback, async (ctx) => {
  await ctx.answerCbQuery();
});

// «Create new folder» — first option in the /bind picker. Arms the thread's
// await-folder-name mode; the next text message is the name (see the text
// handler). Callback id deliberately avoids the `bind_` prefix so it can't be
// matched by the `bind_<subdir>` regex below.
bot.action(bindCreateFolderCallback, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  if (checkIsGeneral(key)) {
    await ctx.answerCbQuery(t('cb.bind_only_topical'));
    return;
  }
  const pickerMessageId = getCallbackMessageId(ctx);
  // A picker a bind (or a leave) holds is spent: a name asked for now would bind a second time.
  if (pickerMessageId !== null && bindPickerClaims.has(key, pickerMessageId)) {
    await answerCallbackQuerySafely(ctx, t('cb.bind_picker_used'));
    return;
  }
  await ctx.answerCbQuery(t('bind.create_cb'));
  armFolderCreation(key, pickerMessageId);
  // Remembered like a picker: the bind this question leads to deletes it (a refused name keeps it, the question stays open).
  const promptMessageId = await replyToThread(key, t('bind.create_prompt'));
  if (promptMessageId !== null) openBindMessages.remember(keyToString(key), promptMessageId, Date.now());
});

// «Leave current dir» — the folded-in `/unbind`, shown only in a bound topic.
// Callback id deliberately avoids the `bind_` prefix so it can't be matched by
// the `bind_<subdir>` regex below.
bot.action(bindLeaveCurrentCallback, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  if (checkIsGeneral(key)) {
    await ctx.answerCbQuery(t('cb.bind_only_topical'));
    return;
  }
  // Claimed like a bind: two taps in a row unbind once, and a picker a bind holds is no more a place to leave from.
  const pickerMessageId = getCallbackMessageId(ctx);
  const run = await bindPickerClaims.runClaimed(key, pickerMessageId, async () => {
    // Leaving the folder ends the conversation, known at the tap: held from here, ahead of the toast and the leave's paced sends, so a stop
    // under way drops what it held instead of resuming the conversation for it in the folder being left (review 24 #1).
    const ending = conversationEndings.hold(key);
    try {
      await answerCallbackQuerySafely(ctx);
      await unbindThread(key, ending);
    } finally {
      ending.release();
    }
    if (pickerMessageId !== null) await removeBindPicker(key, pickerMessageId);
    await closeOpenBindMessages(key);
    // The welcome's buttons have no folder to act on now.
    await stripWelcomeKeyboards(key, openWelcomeMessages.take(keyToString(key)).map((entry) => entry.messageId));
    return true;
  });
  if (run === 'busy') await answerCallbackQuerySafely(ctx, t('cb.bind_picker_used'));
});

// `/topic`'s buttons: patterns of their own (`topic_…`), disjoint from the `bind_<subdir>` regex below.
registerTopicCallbacks();

bot.action(/^bind_(.+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  if (checkIsGeneral(key)) {
    await ctx.answerCbQuery(t('cb.bind_only_topical'));
    return;
  }
  // The picker is claimed before any await: a bind takes seconds (the folder's facts are probed, the sends are paced), and a
  // second tap landing meanwhile must not bind — or welcome — a second time. A bind that does not happen (a refused folder,
  // a failure on the way) gives the picker back.
  const subdir = ctx.match[1];
  const pickerMessageId = getCallbackMessageId(ctx);
  const run = await bindPickerClaims.runClaimed(key, pickerMessageId, async () => {
    // A toast that comes too late (the query expired) changes nothing about the bind the person asked for.
    await answerCallbackQuerySafely(ctx, t('cb.binding_to', { subdir }));
    const result = await applyBinding(key, subdir);
    if (!result.ok) {
      await replyToBindResult(key, result);
      return false;
    }
    if (pickerMessageId !== null) await removeBindPicker(key, pickerMessageId);
    await replyToBindResult(key, result);
    return true;
  });
  if (run === 'busy') await answerCallbackQuerySafely(ctx, t('cb.bind_picker_used'));
});

// ─── /language inline picker callbacks ───────────────────────────────────────
//
// Registration order matters: `lang_auto` is registered BEFORE the generic
// `lang_(.+)` so the latter's `.+` can't swallow it (first-match-wins).

/**
 * @description Finalise a language pick: edit the picker message to a short
 * confirmation in the NEW effective locale and DROP the inline keyboard (the
 * menu disappears once a choice is made). Wrapped in `runWithLocale` because the
 * per-update locale middleware resolved the OLD locale before the override was
 * written (mirrors the text set/auto success paths).
 */
async function confirmLanguageSelection(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (chatId === undefined) return;
  const resolved = getResolvedChatLocale(chatId, getTelegramLocale(ctx));
  const text = runWithLocale(resolved.locale, () =>
    t('language.status', { display: formatLanguageDisplay(resolved) }),
  );
  try {
    // No reply_markup → the inline keyboard is removed, leaving only the text.
    await ctx.editMessageText(text);
  } catch (e) {
    const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
    if (!/message is not modified/i.test(desc)) console.warn('[lang_cb] edit failed:', desc || e);
  }
}

bot.action(languageAutoCallback, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  await state.setChatLocaleOverride(getTelegramChatId(key), null);
  await ctx.answerCbQuery();
  await confirmLanguageSelection(ctx);
});

bot.action(/^lang_(.+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  // A stale button could carry a code the bot no longer knows — normalize and
  // ignore silently rather than persist an invalid override.
  const locale = normalizeLocale(ctx.match[1]);
  if (!locale) { await ctx.answerCbQuery(); return; }
  await state.setChatLocaleOverride(getTelegramChatId(key), locale);
  await ctx.answerCbQuery();
  await confirmLanguageSelection(ctx);
});

// ─── /timezone inline picker callbacks ───────────────────────────────────────
//
// Registration order matters exactly as it does for `/language`: the literal
// `tzauto` / `tzback` ids are registered BEFORE the generic `tz_(\d+)_(\d+)`
// matcher (first-match-wins in Telegraf).

/**
 * @description Replace the picker message in place with `text` + `keyboard`,
 * or with `text` alone (keyboard dropped) when none is given — the same
 * "menu disappears once a choice is made" finish `/language` uses.
 */
async function editTimezonePickerMessage(
  ctx: Context,
  text: string,
  keyboard?: TimezonePickerKeyboard,
): Promise<void> {
  try {
    await ctx.editMessageText(text, keyboard);
  } catch (e) {
    const desc = checkIsApiError(e) ? getErrorDescription(e) : '';
    if (!/message is not modified/i.test(desc)) console.warn('[tz_cb] edit failed:', desc || e);
  }
}

/** Finalise a zone pick: confirm in place and drop the keyboard. */
async function confirmTimezoneSelection(ctx: Context, timezone: string | null): Promise<void> {
  await editTimezonePickerMessage(ctx, await applyTimezoneSelection(timezone));
}

bot.action(timezoneAutoCallback, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  await ctx.answerCbQuery();
  await confirmTimezoneSelection(ctx, null);
});

bot.action(timezonePickerBackCallback, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  await ctx.answerCbQuery();
  const view = buildTimezoneRegionView();
  await editTimezonePickerMessage(ctx, view.text, view.keyboard);
});

// Region tapped (or a page arrow) → render that region's zone page.
bot.action(regionPageCallbackRe, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const render = buildTimezoneZonePicker(
    Number(ctx.match[1]),
    Number(ctx.match[2]),
    state.getTimezone(),
  );
  if (!render) { await ctx.answerCbQuery(t('timezone.picker_expired')); return; }
  await ctx.answerCbQuery();
  await editTimezonePickerMessage(
    ctx,
    t('timezone.picker_zones', {
      region: render.region,
      // Pages are zero-based on the wire and one-based for humans.
      page: render.currentPage + 1,
      total: render.totalPages,
    }),
    render.keyboard,
  );
});

// Zone tapped → set it. A stale index that no longer resolves answers
// "expired" rather than silently applying a neighbouring zone.
bot.action(zonePickCallbackRe, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const timezone = getTimezoneAt(Number(ctx.match[1]), Number(ctx.match[2]));
  if (timezone === null) { await ctx.answerCbQuery(t('timezone.picker_expired')); return; }
  await ctx.answerCbQuery();
  await confirmTimezoneSelection(ctx, timezone);
});

registerModelCallbacks();

registerCompactionCallbacks();
// The buttons of a set-aside question (`qs_<id>_<i>`): disjoint from the live (`qa_`) and the re-asked (`reask_`) ones.
registerQuestionSetAsideCallbacks(bot);

registerAutoContinueLimitsCallbacks();
registerBotSkillsCallbacks();
registerWorkerRolesCallbacks();
registerQuestionWaitCallbacks();
registerTopicStatusCallbacks();
registerTopicAccessCallbacks();
registerTaskAgentsCallbacks();
registerRunnersCallbacks();
registerBackendSwitchCallbacks();
registerSleepCallbacks();
registerClaudeAccountCallbacks();
registerFallbackChainCallbacks();
registerLimitsBoardCallbacks();
registerLimitRemindersCallbacks();
registerTodoCallbacks();
registerSttCallbacks();

registerSelfUpdateCallbacks();

// «⏭ Skip once» on the `/limits` board and the `/limits_autoswitch` screen: drop THIS armed resume and
// leave the on/off setting alone. The episode is identified by the `fireAt` baked
// into the callback data, so an untouched older picker can never cancel a LATER
// episode (pure `getArmedRetrySkipDecision`); a stale tap changes nothing and says
// so. A later limit error arms again normally — `cancelApiRetry` only clears the
// record, it sets no "never again" flag.
bot.action(new RegExp(`^${skipArmedRetryCallbackPrefix}(\\d+)$`), async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const requestedFireAt = parseSkipArmedRetryCallbackData(`${skipArmedRetryCallbackPrefix}${ctx.match[1]}`);
  const decision = requestedFireAt === null
    ? 'expired'
    : getArmedRetrySkipDecision({ armedFireAt: getArmedLimitRetryFireAt(key), requestedFireAt });
  await withThreadLocale(key, async () => {
    if (decision === 'expired') {
      await ctx.answerCbQuery(t('autoContinueLimits.skipExpired'));
      return;
    }
    cancelApiRetry(key);
    // The skipped resume was the only thing to continue the work — the operator writes when to.
    await requestWakeUpEngine?.stopWakingForLimitWait(key);
    await ctx.answerCbQuery(t('autoContinueLimits.skipDone'));
    await consumeAutoContinueLimitsPicker(
      key,
      ctx.callbackQuery?.message as Message | undefined,
      t('autoContinueLimits.skippedNotice'),
    );
  });
});

registerReminderCallbacks();

bot.action(/^ccmode_(.+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const target = ctx.match[1];
  if (!checkIsClaudeBackend(target)) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  // Compare against the EFFECTIVE backend (what /claude would start), same as
  // the command handler — the raw thread name may be a legacy default-adapter
  // fallback that never matches what a start would actually open.
  const current = resolveClaudeBackendName(key);
  if (target === current) { await ctx.answerCbQuery(t('cb.claudeMode_already')); return; }
  await ctx.answerCbQuery(t('cb.claudeMode_switching'));
  await replyToThread(key, appendTmuxDeprecatedHint(target, await applyClaudeBackendSwitch(key, target)));
  // Re-render the picker so the `✓` follows the new backend (mirrors effort_cb).
  const pickerMessageId = getCallbackMessageId(ctx);
  if (pickerMessageId !== null) {
    await editThreadKeyboard(key, pickerMessageId, buildClaudeModeKeyboard(resolveClaudeBackendName(key)).reply_markup, 'ccmode_cb');
  }
});

registerDisplayModeCallbacks();

bot.action(/^agent_(.+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const adapterName = ctx.match[1];
  try {
    // Resolve up-front so an unknown name throws into the catch (→ "unknown
    // agent") before any side effect, and so the toast can name the label.
    const adapter = getAdapter(adapterName);
    // A tap onto a shell from an agent's conversation ends it, known now: held ahead of the toast, so a stop under way drops what it held
    // instead of resuming the conversation for it (review 24, own pass). Onto the other agent the hand-over read decides first.
    const startAdapterName = resolveStartAdapterName(key, adapterName);
    const ending = getBackendFamily(startAdapterName) === null && checkIsStartLeavingConversation(key, startAdapterName) ? conversationEndings.hold(key) : undefined;
    try {
      await ctx.answerCbQuery(t('cb.agent_switched', { label: adapter.label }));
      // One-tap start: switch + start the agent (was select-only — the user then
      // had to type /claude). `handleAgentStart` owns the General / binding /
      // already-active guards and the self-greeting ready-text suppression, and
      // `switchThreadAdapter` inside it persists the adapter choice.
      await handleAgentStart(key, adapterName, undefined, ending);
    } finally {
      ending?.release();
    }
    if (state.getBinding(key)) {
      await updatePinnedStatus(key).catch(() => {});
    }

    // Re-render the picker so the `✓` marker follows the newly-selected agent
    // instead of staying stuck on the previous one (B16, mirrors B12). The
    // start keeps the picker message visible (it is neither edited nor deleted),
    // so the stale marker would otherwise persist.
    const pickerMessageId = getCallbackMessageId(ctx);
    if (pickerMessageId !== null) {
      await editThreadKeyboard(key, pickerMessageId, buildAgentKeyboard(getAvailableAdapters(), adapterName).reply_markup, 'agent_cb');
    }
  } catch {
    await ctx.answerCbQuery(t('cb.unknown_agent'));
  }
});

// Inline [resume] buttons posted by `handleSessionsList`. The button only
// carries the list index (`resume_<idx>`) because Telegram caps callback_data
// at 64 bytes; the full id lives in `threadSessionLists`. Shares the resume
// core with the digit-reply path via `resumeSessionByIndex`.
bot.action(/^resume_(\d+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const idx = Number(ctx.match[1]);
  // The pick replaces the conversation, known at the tap: held ahead of the toast, so a stop under way drops what it held instead of
  // resuming the conversation the pick leaves (review 24 #1). A row the list no longer has replaces nothing.
  const ending = getListedSessionId(key, idx) === null ? undefined : conversationEndings.hold(key);
  try {
    await ctx.answerCbQuery();
    // A pick from the button also closes pick-mode (mirrors a digit reply).
    awaitingSessionSelection.delete(keyToString(key));
    const result = await resumeSessionByIndex(key, idx, async () => {
      await replyToThread(key, t('session.expired'));
    }, ending);
    if (result !== null) await replyToThread(key, result);
  } finally {
    ending?.release();
  }
});

// The agent's own question buttons (`qa_`, and `reask_` in the compaction module) are the taps a talker may make: they answer the
// agent, so they ask the speaker gate; every other button — `opt_`, which types a digit into whatever a Claude TUI shows, included —
// keeps asking the admin gate.
bot.action(/^opt_(\d+)$/, async (ctx) => {
  const key = await authoriseContext(ctx);
  if (!key) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const optNum = ctx.match[1];
  const adapter = getThreadAdapter(key);
  if (adapter.checkIsActive(key)) {
    markNeedsNewMessage(key);
    adapter.sendInput(key, optNum);
    await ctx.answerCbQuery(t('cb.sent_option', { option: optNum }));
  } else {
    await ctx.answerCbQuery(t('cb.agent_not_running'));
  }
});

bot.action(/^qa_(\d+)_(\d+)$/, async (ctx) => {
  const speaker = await authoriseTopicSpeaker(ctx);
  if (!speaker) { await ctx.answerCbQuery(t('cb.access_denied')); return; }
  const { key } = speaker;
  const qIdx = parseInt(ctx.match[1], 10);
  const optIdx = parseInt(ctx.match[2], 10);
  const kStr = keyToString(key);
  // A button still showing on the message of a question the bot SET ASIDE meanwhile (the edit to the `qs_` buttons is paced by the send
  // gate, or was refused): that question is open and answerable, so the tap answers IT through the set-aside path.
  if (await answerLiveTapOnSetAsideQuestion(ctx, speaker, qIdx, optIdx)) return;
  const pending = pendingQuestions.get(kStr);
  if (!pending) { await ctx.answerCbQuery(t('cb.no_pending_question')); return; }
  // A button on a message of a set-aside question that is not the open one is stale: that question is no longer the one waiting, and
  // its `qa_<i>_<j>` would answer whatever the agent asks next.
  const tappedMessageId = getCallbackMessageId(ctx);
  if (tappedMessageId !== null && checkIsSetAsideQuestionMessage(key, tappedMessageId)) { await ctx.answerCbQuery(t('cb.no_pending_question')); return; }
  // A button must belong to the question currently on screen. With sequential
  // posting we only ever show `currentIndex`, so a click for any other index is
  // a stale button from a question that was already answered/advanced.
  if (qIdx !== pending.currentIndex) {
    await ctx.answerCbQuery(t('cb.no_pending_question'));
    return;
  }
  const question = pending.data.questions[qIdx];
  if (!question || !question.options[optIdx]) {
    await ctx.answerCbQuery(t('cb.invalid_option'));
    return;
  }
  const selectedLabel = question.options[optIdx].label;
  // The agent's question is its way to ask the OPERATOR: an answer a topic member chose says so, in the answer itself.
  const answeredBy = speaker.role === 'talker' && ctx.from ? getTelegramTalkerContext(ctx.from).nonOperatorSender : undefined;
  const isAnswerShown = await applyQuestionAnswer(key, [selectedLabel], answeredBy);
  if (isAnswerShown) {
    // The question message was just edited to carry the whole answer under the question: the toast only
    // confirms the tap, so a label too long for it is cut there and not posted a second time.
    await answerCallbackWithFittedText(ctx, selectedLabel);
  } else {
    // The message could not be edited (it is gone, or the edit failed): nothing in the topic shows the answer, so a
    // label too long for the toast is posted in full.
    await answerCallbackWithWholeText(ctx, selectedLabel, (wholeLabel) => replyToThread(key, wholeLabel));
  }
});

/**
 * @description Whether a person's text or voice note that arrives now takes {@link deliverPromptDuringStartup}'s route — routed only at
 * its write — rather than the live-agent route or the no-agent guidance: the session is starting or being stopped (its window open), or a
 * command ends or replaces the conversation (`ConversationEndings.checkIsRefusingMessages`: the write refuses it, its request closed and
 * the person told — never written into the agent the command ends, never «Run /claude or /opencode» while a move starts the next one,
 * review 25 #1).
 */
function checkIsArrivalRoutedAtWrite(key: SessionKey): boolean {
  const conversationKey = keyToString(key);
  return startupPromptBuffer.checkIsStarting(conversationKey) || conversationEndings.checkIsRefusingMessages(conversationKey);
}

/**
 * @description Deliver a free-form prompt (text OR voice) that ARRIVED while the thread's session is starting or being stopped, or while a
 * command ends or replaces the conversation ({@link checkIsArrivalRoutedAtWrite}) — the startup twin of {@link deliverActivePrompt}: no
 * pending question or wedged turn is looked at (a session in its window has none to answer). The window it arrived in only chose this
 * route: the prompt itself is routed by {@link deliverPromptByState} when it is written, after its request was opened, so a window that
 * closed meanwhile never keeps it — it goes to the session that window brought up, or wakes the one its stop left asleep — and a command
 * still running then refuses it. A buffered prompt carries its request's header and its message-context block
 * (`deliverPersonPromptAtWrite`), since the replay forwards the buffered text as is.
 */
async function deliverPromptDuringStartup(
  key: SessionKey,
  text: string,
  intake: TopicRequestIntake,
  messageContext?: MessageContext,
): Promise<void> {
  // The same for a bare option number typed in that window: it answers the question asked again. A FORWARDED "1" is somebody
  // else's words, not the operator's pick: it is delivered, marked, like any other message. A topic member's number DOES
  // answer — the one thing foreign words may do here: members answer the agent's questions, and only that (every other
  // control guard asks `checkIsForeignWords`).
  if (messageContext?.isForwarded !== true && await answerReAskedQuestionByNumber(key, text, messageContext)) return;
  // A person wrote, in a window where the session is starting or being stopped: it counts like a message that reaches
  // `deliverActivePrompt` — the idle countdown restarts, and a question the idle compaction re-asked is closed (the idle fire
  // posts it just before the stop, so this window is where a message instead of a tap most often lands).
  notePersonActivity(key);
  await deliverPromptByState(key, text, intake, undefined, messageContext);
}

/**
 * @description The single choke point for delivering a free-form prompt (text OR
 * voice) to a thread whose agent is already active. In order:
 *  1. If an OpenCode question is pending, route the reply: a bare digit in range
 *     ANSWERS that option (unchanged path); ANY other free-form input CANCELS
 *     the question and is delivered as a fresh prompt — a real message means
 *     "move on", never the question's answer.
 *  2. Else the G2 wedge backstop: an OpenCode turn the bot lost track of can
 *     still be wedged behind an open question (the `pendingQuestions` map empty,
 *     e.g. `question.asked` dropped at ask time). Abort the turn and tell the
 *     user before forwarding so the prompt doesn't queue behind it forever.
 *  3. Forward the prompt (a bare `/clear` first purges thread context + files).
 *
 * Step 1 is the OpenCode AND the Claude stream-json backends (both raise the `question` event and implement
 * `answerQuestion`). The tmux-scrape Claude and the terminal never reach it (no `pendingQuestions` entry): for them
 * `forwardPromptToAgent` interrupts the TUI selector itself.
 */
async function deliverActivePrompt(
  key: SessionKey,
  adapter: AgentAdapter,
  text: string,
  intake: TopicRequestIntake | null,
  sentAtMs?: number,
  messageContext?: MessageContext,
  /** `replyToMessageId`: the message the text is genuinely a reply to (`getTelegramReplyTargetId`), `null` for none. */
  options: { replyToMessageId?: number | null } = {},
): Promise<LatePromptOutcome | null> {
  // A FORWARDED message is content, never control input: it answers no question and purges no context, whatever its words are.
  // A topic member's words are not the operator's either — but a bare option number of theirs DOES answer the agent's question
  // (members may answer questions, the one thing foreign words may do here), so the two answer routes below ask `isForwarded`
  // alone, while the context wipe asks `checkIsForeignWords`.
  const isForwarded = messageContext?.isForwarded === true;
  // A bare option number answers the question the idle compaction asked again (a tap's own label comes in with no intake).
  if (intake !== null && !isForwarded && await answerReAskedQuestionByNumber(key, text, messageContext)) return null;
  // A genuine USER message (text or voice) — the idle countdown restarts, whether it answers a pending
  // question or is a fresh prompt.
  notePersonActivity(key);
  const pending = pendingQuestions.get(keyToString(key));
  if (pending && adapter.answerQuestion) {
    // A REPLY to a message other than the question that waits NOW (one that was answered, closed or set aside, or any other message)
    // is not a response to this question: no number in it is a pick — «2» typed as a reply to an old question's message would answer
    // the one the owner never looked at. Its words still move the agent on like any text: below, they cancel the waiting question.
    const { replyToMessageId } = options;
    const isReplyToAnotherMessage = replyToMessageId != null && replyToMessageId !== pending.messageId && replyToMessageId !== pending.originalMessageId;
    const currentQuestion = pending.data.questions[pending.currentIndex];
    const route = getQuestionReplyRoute(text, currentQuestion);
    if (route.kind === 'answer' && !isForwarded && !isReplyToAnotherMessage) {
      // Answering a pending question (bare digit) is a pick, not a prompt about
      // the quote — the reply context is deliberately dropped here. Not a request
      // either: the turn it unblocks continues under the open one. A forwarded digit
      // is not a pick: it falls to the free-form route below and reaches the agent marked.
      await applyQuestionAnswer(key, route.labels, messageContext?.nonOperatorSender);
      return null;
    }
    // Free-form text cancels the question and is a fresh prompt — a request (S7).
    await deliverPersonPromptInRequest(key, text, intake, messageContext, (opening) => cancelPendingQuestionAndForward(key, adapter, text, sentAtMs, messageContext, opening, intake !== null));
    return null;
  }

  // A bare `/clear` forwarded to the agent wipes its context (Claude TUI), so
  // the next prompt must re-carry the thread-context preamble. Reset the marker
  // before forwarding — the slash text itself never gets a preamble. The agent's
  // context is gone, so any intake files it might reference are now useless —
  // purge the thread's files dir in the same breath.
  if (text === forwardedClearCommand && !checkIsForeignWords(messageContext)) {
    clearThreadContextMarker(key);
    await purgeThreadFiles(getDataDir(), key).catch((e) =>
      console.warn(`[file] purge on /clear failed for ${keyToString(key)}:`, e),
    );
  }

  // Backstop (G2): NO pendingQuestions entry, yet an OpenCode turn can still be
  // wedged behind an open question the bot lost track of (question.asked dropped
  // at ask time, or a restore that couldn't run). Forwarding now would queue the
  // prompt behind the dead turn forever, so if the adapter reports the session
  // wedged, abort the turn and tell the user the previous question was cancelled
  // — THEN forward. Strict check (open question for THIS session only), so a
  // genuinely streaming turn / live sub-agent is never aborted. Claude has no
  // such method → unchanged.
  if (await adapter.checkIsWedgedOnQuestion?.(key)) {
    adapter.sendSignal(key, 'SIGINT');
    await replyToThread(key, t('agent.question_cancelled_for_prompt'));
  }
  return deliverPromptByState(key, text, intake, sentAtMs, messageContext);
}

/**
 * @description The ONE way a person's prompt is delivered — text, voice, a file, an album, `/schedule`, a re-asked question's label, a
 * late answer (the end of {@link deliverActivePrompt} and {@link deliverPromptDuringStartup}): open the request the prompt belongs to
 * (none for `intake` null — an answer to the agent's own question is never a request), deliver it by the state of the session at the
 * write ({@link deliverPersonPromptAtWrite}), and settle the request. It touches no pending question and no wedged turn: that is the
 * caller's.
 */
async function deliverPromptByState(
  key: SessionKey,
  text: string,
  intake: TopicRequestIntake | null,
  sentAtMs?: number,
  messageContext?: MessageContext,
): Promise<LatePromptOutcome> {
  // The request (S7) is opened AFTER the user takeover cancelled an armed limit
  // wait (the handlers' `cancelApiRetry`) and before the forward, so its id is
  // durable by the time the agent reads it.
  // A person's prompt that opens a request starts a turn that may carry the accounts note; the answer to the agent's own question
  // (`intake` null) is bookkeeping and never does.
  return deliverPersonPromptInRequest(key, text, intake, messageContext, (opening) => deliverPersonPromptAtWrite(key, text, { opening, sentAtMs, messageContext, isAccountsNoteCarrier: intake !== null }));
}

/**
 * The person's prompts on their way to their write, request id → conversation: from the moment the request is created — inside the
 * create, synchronously with it appearing open — until the prompt's delivery is settled. An ending command's cancel does not tell them:
 * the prompt's own route tells its person (refused while the command runs, refused once it is over because the command closed its request
 * — {@link personPromptsEndedInDelivery} —, or with no session), and the command telling it too gave the person the line twice, or a false
 * one (review 27 #1).
 */
const personPromptsInDelivery = new Map<string, string>();

/**
 * The requests of {@link personPromptsInDelivery} an ending command closed (`cancelEndingConversationRequests`, marked at its call): the
 * prompt is refused at its write even once the command is over, never written into the conversation that follows under a request that is
 * closed — unwatched, and naming a request its agent cannot answer (review 28 nit 4).
 */
const personPromptsEndedInDelivery = new Set<string>();

/**
 * @description Open a person's prompt's request (`openTopicRequest`), `deliver` the prompt and settle the request by where it went,
 * the request marked in delivery ({@link personPromptsInDelivery}) from its creation until the settle is over, on every way out. The one
 * way a person's prompt that may open a request is delivered: {@link deliverPromptByState} and the free text that cancels a question.
 */
async function deliverPersonPromptInRequest(
  key: SessionKey,
  text: string,
  intake: TopicRequestIntake | null,
  messageContext: MessageContext | undefined,
  deliver: (opening: TopicRequestOpening) => Promise<LatePromptOutcome>,
): Promise<LatePromptOutcome> {
  const marked: { requestId: string | null } = { requestId: null };
  try {
    const opening = await openTopicRequest(key, text, intake, messageContext, (requestId) => {
      marked.requestId = requestId;
      personPromptsInDelivery.set(requestId, keyToString(key));
    });
    const outcome = await deliver(opening);
    await settleTopicRequestAfterDelivery(key, opening, outcome);
    return outcome;
  } finally {
    if (marked.requestId !== null) {
      personPromptsInDelivery.delete(marked.requestId);
      personPromptsEndedInDelivery.delete(marked.requestId);
    }
  }
}

/**
 * @description Whether a person's prompt is refused at its write: a command ends or replaces the conversation now (review 25 #1), or one
 * closed the prompt's request while it was in delivery — then it is refused once the command is over as well (review 28 nit 4).
 */
function checkIsPersonPromptRefused(key: SessionKey, requestId: string | null): boolean {
  return conversationEndings.checkIsRefusingMessages(keyToString(key)) || (requestId !== null && personPromptsEndedInDelivery.has(requestId));
}

/**
 * @description Write a person's prompt by the state of the session NOW (`deliverLatePrompt`), never by one read before an await: the
 * idle stop or a start may have begun or ended during the caller's awaits (its request opened, a file downloaded, a question
 * cancelled). A command that ends or replaces the conversation runs → refused, ahead of any window: its request closed, the person told
 * (review 25 #1); a start's or a stop's window open → buffered behind it, its header and message-context block folded in (the replay
 * forwards the text as is); a live session → forwarded; neither → the sleeping conversation is woken, then forwarded. A wake that finds
 * nothing tells the person, unless it said why itself; one that found the conversation ended by a release while it waited says that
 * (review 25 #2). The forward can itself end in no session — a prompt that waited for an adopt replay found the session gone and nothing
 * to wake; it has told the person already (`forwardPromptToAgent`).
 */
function deliverPersonPromptAtWrite(
  key: SessionKey,
  text: string,
  options: { opening: TopicRequestOpening; sentAtMs?: number; messageContext?: MessageContext; isAccountsNoteCarrier: boolean },
): Promise<LatePromptOutcome> {
  const { opening, sentAtMs, messageContext, isAccountsNoteCarrier } = options;
  const { header: requestHeader, requestId } = opening;
  // Decided once, here, where the request is known; the buffered and the forwarded paths carry it.
  const isMidTurnAnswerWatched = checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId }, state.getDisplayPrefs(key).view);
  return deliverLatePrompt({
    checkIsWindowOpen: () => startupPromptBuffer.checkIsStarting(keyToString(key)),
    checkIsSessionActive: () => checkIsAcceptingInput(key),
    // A command ends or replaces the conversation, or one closed this prompt's request while it was in delivery: the prompt is not
    // delivered — read ahead of any window (review 25 #1, review 28 nit 4).
    checkIsRefused: () => checkIsPersonPromptRefused(key, requestId),
    // The request closes here, ahead of the line, so a switch closing the conversation's requests meanwhile does not tell it again; the
    // caller's own close of a `noSession` prompt then finds it closed.
    reportRefused: () => reportDroppedPersonPrompt(key, requestId, true),
    buffer: async () => {
      const bufferedText = `${requestHeader}${getPromptWithThreadMessageContext(key, text, messageContext)}`;
      await deliverPromptOrBuffer(key, bufferedText, createPersonBufferedSettle(key, requestId), { isPersonInput: true, isMidTurnAnswerWatched, isAccountsNoteCarrier });
    },
    wake: () => wakeSleepingSessionForPrompt(key),
    forward: () => forwardPromptToAgent(key, getThreadAdapter(key), text, sentAtMs, { messageContext, requestHeader, requestId, isPersonInput: true, isMidTurnAnswerWatched, isAccountsNoteCarrier }),
    reportNoSession: async (isAlreadyTold) => {
      if (!isAlreadyTold) await replyToThread(key, t('agent.no_session'));
    },
  });
}

/**
 * @description The settle of a person's prompt that waits in a startup buffer. One its window's end DROPPED — the start failed, nothing
 * started after a failed resume, its replay's write threw, a command that ends or replaces the conversation waits behind it — never
 * reached the agent, and nothing else will post it: the request it opened closes (`cancelled`, like a prompt that found no session; its
 * watch goes with it) and the person, who was told it is queued, is told why: that the agent was starting, or — read at the drop, while
 * the command holds the conversation — that the conversation was being ended or switched (review 24 nit 5). Fire and forget: a failure
 * is logged.
 */
function createPersonBufferedSettle(key: SessionKey, requestId: string | null): BufferedPromptSettled {
  return (outcome) => {
    if (outcome !== 'dropped') return;
    const isDroppedForEndingCommand = conversationEndings.checkIsEnding(keyToString(key));
    void withThreadLocale(key, () => reportDroppedPersonPrompt(key, requestId, isDroppedForEndingCommand)).catch((e) =>
      console.error(`[startupPromptBuffer] ${keyToString(key)}: reporting a dropped message failed:`, e),
    );
  };
}

/**
 * @description A person's prompt that never reached the agent — dropped from a window, or refused while a command ends or replaces the
 * conversation: its request closes and the person is told why. Marked in {@link personDropsBeingTold} from the call (synchronously, in the
 * drop's own tick) until the request is closed and the line out, so a switch that closes the conversation's requests meanwhile does not
 * tell the same message again.
 */
async function reportDroppedPersonPrompt(key: SessionKey, requestId: string | null, isDroppedForEndingCommand: boolean): Promise<void> {
  if (requestId !== null) personDropsBeingTold.add(requestId);
  try {
    console.warn(`[startupPromptBuffer] ${keyToString(key)}: a message never reached the agent${isDroppedForEndingCommand ? ' (a command ends the conversation)' : ''}; ${requestId ?? 'no request'} is closed`);
    await settleTopicRequestAfterDelivery(key, { requestId }, 'noSession');
    await replyToThread(key, isDroppedForEndingCommand
      ? t('agent.queued_prompt_dropped_by_command')
      : t('agent.queued_prompt_dropped', { label: getThreadAdapter(key).label }));
  } finally {
    if (requestId !== null) personDropsBeingTold.delete(requestId);
  }
}

/** The requests whose person's drop is being told right now ({@link reportDroppedPersonPrompt}): a switch's close tells none of them. */
const personDropsBeingTold = new Set<string>();

/**
 * @description Deliver a LATE ANSWER to the agent — what the owner chose for a question the bot set aside, worded by
 * `buildLateAnswerPrompt` — as a message of the owner's: written to a live session behind whatever it is doing, buffered behind a
 * start, or waking a sleeping conversation. Unlike {@link deliverActivePrompt} it is NOT free text for the question the agent may be
 * waiting on NOW (that one is a different question, and the owner has not answered it): it never cancels it and never aborts a
 * wedged turn. It cancels an armed usage-limit wait first, as typed text does. It carries no message context: the text is the bot's
 * block, and a topic member's answer says who gave it inside the answer itself (an author mark ahead of it would end at the block's
 * own header).
 */
async function deliverLateAnswerPrompt(key: SessionKey, text: string): Promise<LatePromptOutcome> {
  // The owner took over, like with any message they type: an armed usage-limit wait is over (the answer is not written INTO it, and its
  // own «continue» nudge would come on top of the answer later).
  cancelApiRetry(key);
  noteThreadActivity(key);
  return deliverPromptByState(key, text, null);
}

/**
 * @description Close the on-screen state of a pending question that ends without an answer: clear the bot's
 * pending-question state (which unpins it) and edit the question's message so its buttons are gone and a note says that
 * nobody answered it. The message is never deleted — the question and its options
 * stay readable. Closing the question on the agent is the caller's, before it stops or aborts the turn.
 * Returns whether the message itself was edited — it IS the notice then.
 *
 * The edit runs through `runQuestionLifecycleOp` (same serializer as the answer path) so it can't race a concurrent
 * re-post-to-bottom. The `messageId` + question are captured BEFORE clearing, since `clearPendingQuestion` drops the state.
 */
async function retirePendingQuestion(key: SessionKey): Promise<boolean> {
  const pending = pendingQuestions.get(keyToString(key));
  clearPendingQuestion(key);
  return closeCapturedQuestionMessage(key, pending?.messageId ?? null, pending?.data.questions[pending.currentIndex]);
}

/**
 * @description The edit half of {@link retirePendingQuestion}, for a question whose id and text were captured before its
 * state was cleared (also: read from the saved state at boot, where no memory entry ever existed). `false` when there is no
 * message to edit, else whether the edit landed.
 */
async function closeCapturedQuestionMessage(
  key: SessionKey,
  messageId: number | null,
  question: OpenCodeQuestion | undefined,
): Promise<boolean> {
  if (messageId === null || !question) return false;
  return runQuestionLifecycleOp(key, () => closeQuestionMessage(key, messageId, question, 'unanswered'));
}

/**
 * @description {@link retirePendingQuestion} for the teardown and boot paths that do not wait for the edit (it goes through
 * the send pacer): a failure is logged, never an unhandled rejection.
 */
function retirePendingQuestionInBackground(key: SessionKey): void {
  retirePendingQuestion(key).catch((e) => console.error('[pendingQuestion] retire failed:', e));
}

/**
 * @description Cancel a pending OpenCode question because the user sent free-form
 * input instead of answering it, then deliver that input as a fresh prompt. In
 * order: retire the question's on-screen state ({@link retirePendingQuestion}),
 * close it on the server, abort the wedged OpenCode turn (`SIGINT` → `/session/:id/
 * abort`), post the "previous question cancelled" notice, then forward.
 */
async function cancelPendingQuestionAndForward(
  key: SessionKey,
  adapter: AgentAdapter,
  text: string,
  sentAtMs?: number,
  messageContext?: MessageContext,
  opening: TopicRequestOpening = noTopicRequest,
  /** The prompt opened a request (a person's free text, not the label of a tap): it may carry the accounts note. */
  isAccountsNoteCarrier = false,
): Promise<LatePromptOutcome> {
  // When the question bubble itself was closed with its «not answered» note, that IS the
  // cancellation notice — a second standalone "previous question cancelled" line is
  // pure noise (the reported triple message). The standalone notice is kept only
  // for the no-bubble case.
  const didLabelQuestionMessage = await retirePendingQuestion(key);

  // Close the question on the OpenCode server too (not just the bot-local +
  // Telegram state above): an abandoned-but-still-open question keeps getting
  // re-found by `restoreOpenQuestion` (`GET /question` on every reattach) and
  // re-posted after a restart. Runs while the session is still active — the
  // SIGINT below then unblocks the wedged turn. No-op for Claude / no pending
  // question (the adapter guards both).
  adapter.rejectQuestion?.(key);
  adapter.sendSignal(key, 'SIGINT');
  // Exactly ONE cancellation notice: skip the standalone line when the question
  // bubble was already relabelled to cancelled above.
  if (!didLabelQuestionMessage) {
    await replyToThread(key, t('agent.question_cancelled_for_prompt'));
  }
  // Routed at the write: the SIGINT ended the turn, and a per-turn topic's stop may have begun (or ended) during the notice.
  return deliverPersonPromptAtWrite(key, text, { opening, sentAtMs, messageContext, isAccountsNoteCarrier });
}

/**
 * @description Record one answer for the CURRENTLY shown OpenCode question and
 * either advance to the next unanswered question or, once every question is
 * answered, reply to the agent with the full answer matrix (S2). Shared by the
 * inline-button (`qa_`) and custom-text answer paths so both collect answers
 * locally instead of closing the request on the first answer with empties.
 */
async function applyQuestionAnswer(key: SessionKey, answerForCurrent: string[], answeredBy?: string): Promise<boolean> {
  // Serialized: an in-flight re-post (delete+re-send) must fully finish before
  // the answer reads `messageId` for its ✅-edit — otherwise the edit targets
  // a message the re-post just deleted (live 2026-06-10: "message to edit not
  // found" + the next question never reached the topic).
  return runQuestionLifecycleOp(key, () => applyQuestionAnswerInner(key, answerForCurrent, answeredBy));
}

/**
 * Resolves to whether the topic now shows the whole answer: the answered question's message was edited to carry it.
 * `answeredBy` (the description of a person who is not the operator) rides in the answer the agent reads — each part of a
 * question of several parts says who chose it — and never in the note the topic shows, which stays the chosen label.
 */
async function applyQuestionAnswerInner(key: SessionKey, answerForCurrent: string[], answeredBy?: string): Promise<boolean> {
  const kStr = keyToString(key);
  const pending = pendingQuestions.get(kStr);
  if (!pending) return false;

  const answeredQuestion = pending.data.questions[pending.currentIndex];
  const { nextState, action } = recordAnswerAndAdvance(pending, answeredBy === undefined ? answerForCurrent : getAnswerWithAttribution(answerForCurrent, answeredBy));

  // Mark the answered question's message as done: the question stays as asked, the chosen answer takes the place of
  // its buttons.
  const isAnswerShown = pending.messageId !== null && answeredQuestion !== undefined && await editQuestionMessageWithNote(
    key,
    pending.messageId,
    answeredQuestion,
    t('agent.question_answered_note', { answer: answerForCurrent.join(', ') }),
  );

  if (action.kind === 'submit') {
    const adapter = getThreadAdapter(key);
    clearPendingQuestion(key);
    if (adapter.answerQuestion) {
      // Load-bearing: send the REAL collected answers (all questions), not the
      // old per-answer matrix that blanked every other question.
      adapter.answerQuestion(key, action.matrix);
      markNeedsNewMessage(key);
    }
    return isAnswerShown;
  }

  // More questions remain: persist the advanced state, then post the next one
  // (which re-owns `messageId`). DO NOT reply to the agent yet.
  // The next question is a new message of its own: it has no original yet, the one of the question answered is not its record.
  setPendingQuestion(key, { ...nextState, originalMessageId: null });
  await postPendingQuestionAt(key);
  return isAnswerShown;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Adapter event handlers (output / status / question / closed / error)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @description Whether the thread's backend streams output the DM draft "cursor"
 * can accumulate. BOTH streaming backends qualify now: OpenCode marks
 * continuations directly (`openCodeAdapter` tracks `lastEmittedLength`), while
 * the Claude scrape adapter emits each poll's prose delta with NO continuation
 * meta — the DM transport synthesises the flag for it (`getDmDraftContinuation`,
 * gated on `checkAdapterOutputsDeltas`) so the answer accumulates into one
 * full-snapshot draft instead of finalizing per poll. Group mode never reaches
 * here (the group transport is the thin `queueOutput` path).
 */
function checkAdapterSupportsDraftStreaming(key: SessionKey): boolean {
  const name = getThreadAdapterNameRaw(key);
  return name !== undefined && (name === openCodeAdapterName || name === 'claude' || checkIsJsonStreamBackend(name));
}

/**
 * @description Whether the thread's adapter emits incremental deltas without
 * continuation meta (the Claude scrape adapter). The DM cursor reads this to
 * synthesise the continuation flag so Claude's per-poll prose deltas accumulate
 * into ONE draft rather than each finalizing as its own message.
 */
function checkAdapterOutputsDeltas(key: SessionKey): boolean {
  return getThreadAdapter(key).outputsDeltas === true;
}

function handleAgentOutput(key: SessionKey, output: string, meta?: OutboundHints): void {
  console.log(`[Bot] output ${keyToString(key)} (${output.length}): ${output.slice(0, 100)}...`);
  if (!output.trim()) return;
  traceAgentEmit('output', key, output);

  // Agent output = a turn is producing content (something to compress) AND the
  // topic is active — reset the compact-on-idle watchdog (F2). Both hooks self-
  // skip while THIS thread's own compaction streams (loop guard).
  markThreadTurnProducedOutput(key);
  noteThreadActivity(key);

  // A backend's own streamed compaction summary (OpenCode) obeys `/compact_summary`, like the summary the bot posts for the
  // other backends: off → the compaction ends in its short notices, plus the summary's self-review section, which is
  // shown in hide mode too; on → the summary is shown without the marker lines the agent was asked to write.
  if (meta?.isCompactionSummary) {
    const summaryTail = routeStreamedCompactionSummaryTail(key, output, meta);
    if (summaryTail === null) return;
    deliverAgentOutput(key, summaryTail.text, { ...meta, isContinuation: summaryTail.isContinuation });
    return;
  }
  deliverAgentOutput(key, output, meta);
}

/**
 * @description The rest of {@link handleAgentOutput} for the text that is going to the topic: the answers-only view, the
 * sub-agent chunks, the questions and the answer itself.
 */
function deliverAgentOutput(key: SessionKey, output: string, meta?: OutboundHints): void {
  // Answers-only view (S9): the agent's text — sub-agent chunks and progress
  // bursts included — never reaches the topic; a native question still does (it
  // falls through to its branch below). A real answer still retires a pinned
  // logged-out notice: that notice is the bot's own and shows in every view
  // (same guards as the clearing below — not an error surface, not a sub-agent
  // chunk, not a spinner burst).
  if (!checkIsAgentEventShownInTopic(key, meta?.isQuestion ? 'question' : 'output')) {
    if (!meta?.isSubagent && !checkIsProgressChunk(output) && classifyAgentApiError(output, Date.now()) === null) clearAuthNotice(key);
    return;
  }

  // Sub-agent chunk (`/subagent full`, S4): render it visibly marked and
  // OUTSIDE the parent reply's edit-in-place continuation chain — it must
  // never become `lastMessageId`/`lastMessageText` or flip `needsNewMessage`
  // (a child transcript as the continuation base would corrupt the parent's
  // accounting). Each flush is its own marked message (the prefix rides the
  // first chunk of a long split) — acceptable v1, `full` mode is opt-in. It
  // also deliberately does NOT delete the status frame: the parent is still
  // mid-turn while its sub-agent streams.
  if (meta?.isSubagent) {
    void sendStandaloneAgentMessage(key, `${buildSubagentOutputPrefix()} ${output}`);
    return;
  }

  // A scraped Claude question (S4): send it as its OWN message (id captured)
  // instead of the coalescing output cursor, then PIN it so the muted topic
  // fires a notification. `markNeedsNewMessage` so the agent's following answer
  // starts a fresh message below the question rather than appending onto it.
  // The unpin is the adapter's `questionGone` event (selector left) or
  // `clearPendingQuestion` (hard teardown). OpenCode questions never reach here
  // (they use the discrete `question` event + `postPendingQuestionAt`).
  if (meta?.isQuestion) {
    getOutboundFor(key).setActivity(key, 'idle');
    // The connector owns the whole sequence: land in-flight content ABOVE the
    // question, send it as its OWN pinnable message (`keepVisible`), and pin it
    // so the muted topic fires a notification.
    void getOutboundFor(key).deliver(key, { text: output, keepVisible: true }, meta);
    markNeedsNewMessage(key);
    return;
  }

  // Bot-side safety net for Claude-CLI "thinking" bursts that slip past
  // the adapter classifier (`checkIsStatusOutput`'s ≤200-char / ≤3-line
  // heuristic). When the diff between two polls happens to contain
  // 4+ progress ticks or pushes the chunk over 200 chars, the adapter
  // routes it as substantive `output` and the thread used to receive a
  // wall of spinner messages. The redirect into `handleAgentStatus`
  // sends the chunk through the same coalescer that single-line ticks
  // already use, so a long-thinking session edits ONE rolling message
  // instead of flooding the topic. Adapter-agnostic — same fix protects
  // OpenCode and any future adapter without touching their code.
  // See `progressLine.ts` for the regex and the chunk-purity rule.
  if (checkIsProgressChunk(output)) {
    // Collapse a redraw burst (many stacked ticks / increasing `/compact`
    // percentages) down to its latest frame before it reaches the
    // coalescer, so the rolling status message shows only the current
    // state instead of a growing wall of intermediate percentages.
    void handleAgentStatus(key, collapseProgressChunk(output));
    return;
  }

  // Recovery: a real answer means the session is working again → retire any
  // pinned logged-out notice and clear its one-notice guard so a LATER logout
  // notifies afresh. Placed AFTER the sub-agent / question / progress-chunk
  // early-returns. Also SKIP when this output is itself an error surface (Claude
  // `⎿ … /login` under `/tool_results full`, or OpenCode's `OpenCode error: …`
  // line): those flow as `output` too, and clearing on them would let a repeated
  // `session.error` clear-then-repin-and-RE-NOTIFY — the very double-notification
  // the one-per-episode guard exists to prevent.
  if (classifyAgentApiError(output, Date.now()) === null) clearAuthNotice(key);

  // The real answer is starting → resolve the thinking message per mode. Only
  // `minimal` removes its live indicator now (nothing should remain); `full` /
  // `short` leave their persisted message in place. No-op when no thinking
  // message exists (non-OpenCode threads, or a turn without reasoning).
  if (getThreadMessageState(key).thinkingMessageId !== null) {
    const thinkingMode = state.getDisplayPrefs(key).thinking;
    if (getThinkingAnswerStartAction(thinkingMode) === 'delete') clearThinkingMessage(key);
  }

  // Real output supersedes any not-yet-sent status frame. Without this,
  // a thinking-text edit queued ~50 ms before could still hit Telegram
  // and briefly overwrite the visible status with stale text after the
  // real output already landed. Clearing `pendingText` here is safe even
  // mid-flush: the loop re-checks `pendingText` after every send. A status frame that
  // is still waiting for its ordering `finalize` (`handleAgentStatus`) is older than
  // this output too.
  supersedeStatusFrames(key);

  const msgState = getThreadMessageState(key);
  const hadStatusMessage = msgState.statusMessageId !== null;

  if (hadStatusMessage) {
    const adapter = getThreadAdapter(key);
    if (adapter.outputsDeltas) msgState.needsNewMessage = true;
  }
  // S3: do NOT stop the typing loader on the first output. It is a persistent
  // "working" state now — the loader self-sustains while output is streaming OR
  // the agent is busy and self-stops only when the topic is drained + idle
  // (teardown paths clear it). Stopping here made the topic look idle mid-answer.
  // Delete UNCONDITIONALLY — not only when a frame is currently visible. A
  // liveness/scrape `sendStatusFrame` create may be mid-`await` with its id not
  // yet stored; calling `deleteStatusMessage` here bumps the frame generation so
  // that in-flight create discards its message instead of resurrecting it as an
  // orphan under the freshly-arrived output (the leftover-spinner half of #11).
  // When no id is tracked it's a cheap no-op delete that still bumps the gen.
  void deleteStatusMessage(key).catch(() => {});

  // Defense-in-depth backstop (flood 2026-06-16): suppress a FRESH permanent
  // output that is byte-identical to one recently sent to this thread, capping a
  // runaway regardless of which emit path produced it (the table flood was ~500
  // identical copies). Guard ONLY fresh permanent output: a continuation is the
  // OpenCode append chain (its tail is expected to repeat-then-extend), and
  // status/transient/question frames never reach here (separate events). Short
  // blocks pass (the helper's min-chars gate) so a legitimately-repeated short
  // answer is never eaten. On a suppressed duplicate: do NOT deliver, log once.
  if (!meta?.isContinuation && identicalOutputGuard.checkAndRecord(keyToString(key), output, Date.now())) {
    console.log(`[Bot] identical-output backstop suppressed a repeat ${keyToString(key)} (${output.length} chars)`);
    return;
  }

  // Hand the turn's content to the connector as SEMANTIC text plus advisory
  // hints — it decides rendering, splitting and pacing. Inside the Telegram
  // connector the routing is still selected once at boot by CHAT_MODE (the
  // OutputTransport chat-mode seam): group routes to the unchanged `queueOutput`
  // edit-in-place persist path; DM owns the draft-cursor manager (streaming tail
  // → draft, complete one-shot → finalize-then-post, Claude baseline →
  // queueOutput).
  void getOutboundFor(key).deliver(key, { text: output }, meta);

  // Bug #11: the agent may KEEP working after this chunk (which just deleted the
  // status frame). Arm the liveness loop so that once output streaming pauses
  // while still busy, the activity frame reappears — without waiting for the
  // next opportunistic scraped spinner (which may never come during a quiet
  // think). Claude-only; idempotent if already armed; self-disarms on idle.
  startClaudeLiveness(key);
}

/**
 * @description Adapter `status` event entry point. Wraps {@link handleAgentStatus}
 * (the pure send-a-frame primitive) with the two Claude-only liveness side
 * effects that must NOT happen for the liveness loop's own re-injected frames
 * (those call `handleAgentStatus` directly): record the scraped activity text as
 * the loop's preferred frame text, and arm the busy-state-driven loop (bug #11)
 * so the frame survives the gaps between scrape emits.
 */
function handleAdapterStatus(key: SessionKey, status: string): void {
  if (status.trim()) {
    const adapter = getThreadAdapter(key);
    if (adapter instanceof ClaudeCliAdapter) {
      getThreadMessageState(key).lastActivityText = status;
      startClaudeLiveness(key);
    }
  }
  void handleAgentStatus(key, status);
}

/**
 * @description Receive a `status` (thinking/spinner) event from the adapter.
 *
 * Does not send to Telegram directly — instead it parks the latest text in
 * the per-thread coalescer and (re)starts the flush loop if one isn't
 * already running. See {@link StatusCoalesceState} for the rationale: a
 * burst of status events from a busy agent used to translate 1:1 into
 * `editMessageText` operations on the rate-limiter FIFO, pushing real
 * `output` sends behind a wall of stale thinking frames.
 */
async function handleAgentStatus(key: SessionKey, status: string): Promise<void> {
  if (!status.trim()) return;
  // Answers-only view (S9): no status / progress frame — the liveness loop's
  // re-injected frames and the adapter's spinners alike. Typing stays the cue.
  if (!checkIsAgentEventShownInTopic(key, 'status')) return;
  // While an OpenCode question is pending the agent is BLOCKED waiting for the
  // user, so a status frame ("🔧 question…", tool spinner) shows no forward
  // progress — and it actively harms the layout: a new status message lands
  // below the question, the repost-to-bottom then moves the QUESTION below it,
  // trapping the frame ABOVE the (multi-)question stack. Its id becomes
  // `statusMessageId`, so every post-answer frame edits that stranded message far
  // above the answers instead of a fresh one at the bottom (live 2026-08-14).
  // Drop the frame + clear any parked text; a fresh status resumes
  // below the answered questions once the question resolves (`statusMessageId`
  // was nulled by `handleAgentQuestion`'s `deleteStatusMessage`, so the first
  // post-clear frame creates a new bottom-most message). No-op for Claude/
  // terminal — they hold no `pendingQuestions` entry.
  if (pendingQuestions.has(keyToString(key))) {
    getStatusCoalesceState(key).pendingText = null;
    return;
  }
  console.log(`[Bot] status ${keyToString(key)}: ${status.slice(0, 100)}`);
  traceAgentEmit('status', key, status);
  // The status frame is a Telegram message, and its coalescer reads the Telegram
  // chat's rate limit — which throws for another platform's key (D19). Every tool
  // call emits a status, so without this a Jira session crashed the process.
  if (!checkIsTelegramPrimitiveKey(key, 'handleAgentStatus')) return;

  // S3: a status/thinking frame does NOT stop the typing state — both are
  // "working" cues and typing persists while the agent is busy. The loader
  // self-stops when the topic drains + idles; teardown paths clear it explicitly.

  // DM streaming v2 — status is ALWAYS the bottom-most message. If a content
  // cursor draft is still active, finalize it to a permanent message FIRST so the
  // status frame posts BELOW the latest content (never stranded above it). The
  // delete-status-on-output in `handleAgentOutput` is the other half: when content
  // resumes the stale status is removed and the next status re-posts below again.
  // Group mode now drains any coalesced-but-unsent output here too (S2), so the
  // status likewise lands below content rather than above a still-buffered chunk;
  // a fully-delivered turn is a no-op. The wait is capped like that of every post
  // after the streamed text: a landing that never ends must not keep the tool's
  // frame off the topic for ever.
  //
  // That drain waits for the buffered content's paced Bot API sends, and the agent's next text can
  // arrive meanwhile. Parked after the wait, this frame would still be created — below the text
  // that outran it (`sendStatusFrame` reads the frame generation only after the wait) — a «🔧 tool»
  // line left under the finished turn, which the next tool status then edits instead of posting its
  // own message. So a frame that something newer superseded meanwhile (`supersedeStatusFrames`) is
  // dropped — and so is one whose coalescer a teardown replaced during the wait.
  const c = getStatusCoalesceState(key);
  const supersedeCountAtArrival = c.supersedeCount;
  await landStreamedOutputWithinLimit(() => getOutboundFor(key).finalize(key), keyToString(key));
  if (statusCoalescers.get(keyToString(key)) !== c || c.supersedeCount !== supersedeCountAtArrival) return;
  c.pendingText = status;
  // Don't start a flush while one is already running OR while a deferred
  // retry is armed for a 429 cooldown — in both cases the newest
  // `pendingText` is picked up by the running loop / the armed timer, and a
  // fresh flush would only re-defer and try to arm a second timer.
  if (!c.inFlight && !c.deferRetryTimer) {
    void flushStatusCoalescer(key);
  }
}

/**
 * @description Drain the per-thread status coalescer.
 *
 * Loops while `pendingText` keeps being refreshed by new `handleAgentStatus`
 * calls. Each iteration consults {@link getStatusFlushAction} for the current
 * `pendingText`, so:
 *
 *  - intermediate frames that arrive during a send are dropped (the loop
 *    only sees the latest one on its next iteration);
 *  - at most one send per thread is in flight at any time, regardless of
 *    how fast Claude's poller emits new frames;
 *  - if `handleAgentOutput` clears `pendingText`, the loop exits cleanly
 *    on the next iteration without queueing a stale edit;
 *  - an identical frame is skipped (no `400 "message is not modified"`);
 *  - while the chat is in a 429 cooldown the loop *defers*: it stops sending
 *    disposable spinner frames (which would burn the budget interactive
 *    replies and real output need) and re-arms once after the cooldown so the
 *    newest frame still shows.
 */
async function flushStatusCoalescer(key: SessionKey): Promise<void> {
  const c = getStatusCoalesceState(key);
  if (c.inFlight) return;
  c.inFlight = true;
  try {
    while (c.pendingText !== null) {
      const text = c.pendingText;
      const action = getStatusFlushAction({
        nextText: text,
        lastSentText: c.lastSentText,
        isRateLimited: checkIsRateLimited(getTelegramChatId(key)),
      });

      if (action === 'defer') {
        // Leave the newest frame in `pendingText`; resume once after the
        // cooldown lifts. Arm at most one timer — new events meanwhile only
        // refresh `pendingText` (see `handleAgentStatus`).
        armStatusDeferRetry(key, c);
        break;
      }

      // Consume the frame for both `send` and `skip`.
      c.pendingText = null;
      if (action === 'skip') continue;

      const sent = await sendStatusFrame(key, text);
      if (sent) c.lastSentText = text;
    }
  } finally {
    c.inFlight = false;
  }
}

/**
 * @description Arm a one-shot timer to resume a status flush deferred during
 * a 429 cooldown. Idempotent: if a retry is already armed, does nothing (the
 * newest `pendingText` will be picked up when it fires).
 */
function armStatusDeferRetry(key: SessionKey, c: StatusCoalesceState): void {
  if (c.deferRetryTimer) return;
  const waitMs = getRateLimitRemainingMs(getTelegramChatId(key)) + COOLDOWN_RETRY_SLACK_MS;
  c.deferRetryTimer = setTimeout(() => {
    c.deferRetryTimer = null;
    void flushStatusCoalescer(key);
  }, waitMs);
}

/**
 * @description Edit (or create) the thread's transient status message
 * with `status`. Lifted out of the old `handleAgentStatus` body so the
 * coalescer loop can call it once per latest-frame, instead of one
 * IIFE per incoming event.
 *
 * Returns `true` if the (first chunk of the) frame reached Telegram, so the
 * coalescer can record it as `lastSentText` and skip a redundant re-send.
 */
async function sendStatusFrame(key: SessionKey, status: string): Promise<boolean> {
  const msgState = getThreadMessageState(key);
  // Render-aware split: status frames are sent through `renderAgentHtml` below,
  // which inflates the source past Telegram's cap, so size chunks by their
  // rendered length (same measure the durable-output flush plan uses).
  const chunks = splitMessage(status, undefined, chunk => renderAgentHtml(chunk).length);
  // Capture the generation BEFORE any create: a `deleteStatusMessage` that races
  // an in-flight create bumps it, telling us to discard the just-created message
  // rather than resurrect `statusMessageId` as an orphan (the leftover-spinner
  // bug). Single source of truth for the frame across liveness tick, scrape
  // coalescer, and the output-supersede delete.
  const generationAtStart = msgState.statusFrameGeneration;
  // Store a freshly-created message id IFF no delete landed mid-create; otherwise
  // the message is already orphaned by that delete → remove it, store nothing.
  const storeOrDiscardCreatedFrame = async (createdId: number | null): Promise<boolean> => {
    if (createdId === null) return false;
    if (getStatusFrameStoreDecision(generationAtStart, msgState.statusFrameGeneration) === 'discard') {
      await deleteThreadMessage(key, createdId);
      return false;
    }
    setStatusFrameId(key, createdId);
    return true;
  };
  let landed = false;
  try {
    const firstRendered = renderAgentHtml(chunks[0]);
    if (msgState.statusMessageId) {
      const editId = msgState.statusMessageId;
      const ok = await editThreadMessage(key, editId, firstRendered, {
        parse_mode: 'HTML',
      }, chunks[0]);
      // A delete that landed during the edit already nulled (or replaced) the id;
      // don't claim the frame as live — let the create path below re-evaluate.
      if (ok && msgState.statusMessageId === editId) {
        landed = true;
      } else if (!ok) {
        // Edit failed (e.g. the message was deleted under us). Only null it if it
        // still points at the message we tried to edit — a concurrent delete may
        // already have moved it. Then create a replacement under the gen guard.
        if (msgState.statusMessageId === editId) setStatusFrameId(key, null);
        const id = await replyChunkWithFallback(key, firstRendered, chunks[0]);
        landed = await storeOrDiscardCreatedFrame(id);
      }
    } else {
      const id = await replyChunkWithFallback(key, firstRendered, chunks[0]);
      landed = await storeOrDiscardCreatedFrame(id);
    }
    for (let i = 1; i < chunks.length; i++) {
      const rendered = renderAgentHtml(chunks[i]);
      const id = await replyChunkWithFallback(key, rendered, chunks[i]);
      await storeOrDiscardCreatedFrame(id);
    }
  } catch (err) {
    console.error('[sendStatusFrame] Failed:', err);
  }
  // S3: a status/liveness frame landed below any pending question — bring the
  // question back to the bottom (debounced; no-op when no question is pending).
  if (landed) onThreadActivityWhileQuestionPending(key);
  return landed;
}

// ── Thinking (chain-of-thought) lifecycle — OpenCode (#1, #6) ────────────────
//
// SINGLE OWNER of the dedicated `thinkingMessageId`, kept separate from
// `statusMessageId` so the live "☁️ thinking …" indicator persists across tool
// status churn. The adapter emits a mode-AGNOSTIC `thinking` event; the bot
// applies the per-thread mode (`state.getDisplayPrefs(key).thinking`). The live
// indicator shows in ALL modes — the mode only controls what remains after
// reasoning ends. See `utils/thinkingRender.ts` for the pure mode×phase matrix.

/** Headroom (chars) reserved above the per-message cap for the rendered cloud
 * header + the truncation marker when a long `full`-mode reasoning body must be
 * tail-trimmed to fit one editable message. */
const thinkingDetailedHeaderHeadroom = 200;

/**
 * @description Render the thinking-frame body for a mode×phase, ready to pass to
 * `renderAgentHtml`. Pure-ish (only reads i18n): the live label is identical in
 * all modes; `full` appends the accumulated reasoning text (tail-trimmed to
 * one message); `done` collapses to the "💭 thought for {N}s" line for `short`.
 */
function buildThinkingFrameText(mode: DisplayVerbosityMode, payload: ThinkingEvent): string {
  if (payload.phase === 'done') {
    // Only `short` collapses to a duration line here; `full` keeps its last
    // live body (the caller does not re-render on `keep`).
    const seconds = formatThinkingDurationSeconds(payload.durationMs ?? 0);
    return t('thinking.thoughtForSeconds', { seconds: seconds.toString() });
  }
  const header = t('thinking.live');
  if (mode !== 'full' || !payload.text.trim()) return header;
  // Full mode: header + the accumulated reasoning. Keep the TAIL (the most
  // recent reasoning, what is "currently" streaming) when it overflows one
  // message, with a leading "…" so the trim is visible.
  const bodyBudget = MAX_MESSAGE_LEN - thinkingDetailedHeaderHeadroom;
  let body = payload.text;
  if (body.length > bodyBudget) body = `…${body.slice(body.length - bodyBudget)}`;
  return `${header}\n\n${body}`;
}

/**
 * @description Adapter `thinking` event entry point. Reads the per-thread
 * thinking {@link DisplayVerbosityMode}, decides the action via the pure
 * {@link getThinkingEventAction}, and drives the dedicated thinking message.
 *
 * - `editLiveLabel` / `editLiveDetailed` → coalesced live edit of one message.
 * - `collapseToDuration` → final edit to "💭 thought for {N}s", then persist.
 * - `keep` → leave the message as-is (full done), persist.
 *
 * "Persist" means clear `thinkingMessageId` so the NEXT response starts a fresh
 * thinking message — the existing one stays in the chat untouched.
 */
function handleAgentThinking(key: SessionKey, payload: ThinkingEvent): void {
  traceAgentEmit('thinking', key, payload.text);
  // Answers-only view (S9): no thinking frame, so there is never one to resolve.
  if (!checkIsAgentEventShownInTopic(key, 'thinking')) return;
  const mode = state.getDisplayPrefs(key).thinking;
  const action = getThinkingEventAction(mode, payload.phase);

  if (action === 'keep') {
    // Full done: nothing to send — the last live frame already shows the
    // full reasoning. Detach the id so the next response opens a fresh message.
    finishThinkingMessage(key);
    return;
  }

  if (action === 'holdForAnswer') {
    // Minimal done: leave the live indicator AND keep its id tracked so the
    // answer-start trigger (`handleAgentOutput`) can delete it. Nothing to send.
    return;
  }

  // `editLiveLabel` / `editLiveDetailed` (live) and `collapseToDuration` (short
  // done) all SEND a frame. The short-done frame is terminal: the flush detaches
  // the id only AFTER editing the collapse onto the same message.
  const frameText = buildThinkingFrameText(mode, payload);
  queueThinkingFrame(key, frameText, action === 'collapseToDuration');
}

/**
 * @description Detach the tracked thinking message id WITHOUT deleting the
 * message — it stays in the chat as the persisted reasoning record. The next
 * response's first `thinking` frame then creates a brand-new message. The
 * in-flight coalescer keeps the id it captured, so a frame still being sent
 * finishes against the right message.
 */
function finishThinkingMessage(key: SessionKey): void {
  setThinkingFrameId(key, null);
  const coalescer = thinkingCoalescers.get(keyToString(key));
  // Drop the dedup baseline so the NEXT response's first frame is never skipped
  // as "identical" against this response's last frame.
  if (coalescer) coalescer.lastSentHtml = null;
}

/**
 * @description Park the latest thinking frame in the coalescer and (re)start the
 * single-flight flush loop. Newest frame always wins; at most one edit is in
 * flight per thread. `isTerminal` marks the short-mode collapse frame — after it
 * drains, the flush detaches the tracked id so the next response is fresh.
 */
function queueThinkingFrame(key: SessionKey, frameText: string, isTerminal: boolean): void {
  const c = getThinkingCoalesceState(key);
  c.pending = renderAgentFrame(frameText);
  if (isTerminal) c.detachAfterDrain = true;
  if (!c.inFlight) void flushThinkingCoalescer(key);
}

/**
 * @description Drain the per-thread thinking coalescer: edit (or create) the
 * single thinking message with the latest pending frame. Identical frames are
 * skipped (no `400 "message is not modified"`); intermediate frames that arrive
 * during a send are dropped (the loop only sees the latest on its next pass).
 * When `detachAfterDrain` is armed (short-mode collapse), the tracked id is
 * detached only AFTER the final frame is edited onto the same message.
 */
async function flushThinkingCoalescer(key: SessionKey): Promise<void> {
  const c = getThinkingCoalesceState(key);
  if (c.inFlight) return;
  c.inFlight = true;
  try {
    while (c.pending !== null) {
      const frame = c.pending;
      c.pending = null;
      if (frame.html === c.lastSentHtml) continue;
      const sent = await sendThinkingFrame(key, frame);
      if (sent) c.lastSentHtml = frame.html;
    }
    if (c.detachAfterDrain) {
      c.detachAfterDrain = false;
      finishThinkingMessage(key);
    }
  } finally {
    c.inFlight = false;
  }
}

/**
 * @description Edit the thread's thinking message in place, or create it on the
 * first frame. The frame is pre-rendered HTML (one message — `full`-mode bodies
 * are tail-trimmed to fit) with its source text as the plain twin that goes out
 * if Telegram refuses the markup. Returns `true` when the frame reached Telegram.
 */
async function sendThinkingFrame(key: SessionKey, frame: AgentFrame): Promise<boolean> {
  const msgState = getThreadMessageState(key);
  try {
    if (msgState.thinkingMessageId !== null) {
      const editId = msgState.thinkingMessageId;
      const ok = await editThreadMessage(key, editId, frame.html, { parse_mode: 'HTML' }, frame.plain);
      // A clear (session end / takeover) may have nulled the id mid-edit — only
      // treat the edit as live if the id still points at the message we edited.
      if (ok && msgState.thinkingMessageId === editId) return true;
      if (!ok && msgState.thinkingMessageId === editId) setThinkingFrameId(key, null);
      return false;
    }
    // Create the first frame. Capture the generation BEFORE the send: a
    // `clearThinkingMessage` racing this create bumps it, so we delete the
    // just-created message instead of resurrecting it as an orphan under a
    // "session ended" / question UI (the leftover-frame guard).
    const generationAtStart = msgState.thinkingFrameGeneration;
    const id = await replyChunkWithFallback(key, frame.html, frame.plain);
    if (id === null) return false;
    if (msgState.thinkingFrameGeneration !== generationAtStart) {
      await deleteThreadMessage(key, id);
      return false;
    }
    setThinkingFrameId(key, id);
    return true;
  } catch (err) {
    console.error('[sendThinkingFrame] Failed:', err);
    return false;
  }
}

// ── Tool results — OpenCode (#8, S3) ─────────────────────────────────────────
//
// The adapter emits a mode-AGNOSTIC `toolResult` event for every completed
// tool call that produced output (the transient 🔧 status keeps flowing
// independently in all modes). The bot resolves the per-thread tool-results
// `DisplayVerbosityMode` here and renders the body as its OWN fresh message —
// never edited into the answer's continuation chain. See
// `utils/toolResultRender.ts` for the pure mode matrix + truncation caps.

/**
 * @description Adapter `toolResult` event entry point. `minimal` drops the body
 * (only the transient 🔧 status shows); `short` truncates
 * via the pure caps and appends a "… (truncated, /tool_results full)" footer;
 * `full` renders the whole body. The message is a header line `🔧 <tool> →`
 * (+ the tool's title when present, matching the transient status) over a
 * fenced code block.
 */
function handleAgentToolResult(key: SessionKey, payload: ToolResultEvent): void {
  traceAgentEmit('toolResult', key, payload.output);
  // Answers-only view (S9): tool results are the agent's stream.
  if (!checkIsAgentEventShownInTopic(key, 'toolResult')) return;
  const action = getToolResultRenderAction(state.getDisplayPrefs(key).toolResults);
  if (action === 'drop') return;

  // The accounts note rides the END of a bot send tool's result for the agent only (`limitNotes/noteText.ts`): the topic never shows it.
  const output = checkIsBotMcpToolName(payload.tool) ? stripLimitNote(payload.output) : payload.output;
  const { text, isTruncated } = action === 'truncated'
    ? getTruncatedToolResult(output)
    : { text: output, isTruncated: false };

  const header = payload.title ? `🔧 ${payload.tool} → ${payload.title}` : `🔧 ${payload.tool} →`;
  const footer = isTruncated ? `\n${t('toolResults.truncated_footer')}` : '';
  void sendStandaloneAgentMessage(key, `${header}\n${buildFencedToolResultBody(text)}${footer}`);
}

/**
 * @description Send a STANDALONE agent message — a tool-result body (S3) or a
 * marked sub-agent chunk (S4) — through the same render machinery agent output
 * uses: render-aware split (`splitMessage` re-balances the ``` fences across
 * chunks — a `full` body can exceed Telegram's cap) + `renderAgentHtml` with
 * plain-text fallback. Unlike `sendOutputImmediate` it deliberately never
 * touches `lastMessageId` / `lastMessageText` / `needsNewMessage`: a
 * standalone message must not become the base of the answer's edit-in-place
 * continuation chain (the in-flight reply keeps growing in its own message
 * above it).
 */
async function sendStandaloneAgentMessage(key: SessionKey, text: string): Promise<void> {
  const chunks = splitMessage(text, undefined, chunk => renderAgentHtml(chunk).length);
  for (const chunk of chunks) {
    await replyChunkWithFallback(key, renderAgentHtml(chunk), chunk);
  }
  // A standalone message is "other output" that landed below any pending
  // question — bring the question back to the bottom (debounced; no-op when
  // none pending).
  onThreadActivityWhileQuestionPending(key);
}

// ── Claude liveness loop (bug #11) ──────────────────────────────────────────
//
// SINGLE OWNER of the "recreate/keep-alive while busy" half of the
// `statusMessageId` lifecycle. The other half — "delete on real output" — stays
// in `handleAgentOutput`. They do not thrash because every liveness tick first
// checks `checkIsOutputStreaming`: while output owns the message the tick is a
// `noop`, so a just-deleted frame is recreated only once streaming pauses while
// the agent is still busy. The frame text rides the SAME coalescer + send path
// (`sendStatusFrame` via `handleAgentStatus`) as scraped spinner ticks, so the
// 429-aware defer/dedup machinery applies unchanged — no second send path.

/**
 * @description Build the liveness frame text via the pure
 * {@link buildClaudeLivenessFrameText}. Prefers the latest scraped activity line
 * (the whimsical `✻ Verb… (Ns · tokens)` the adapter emits as `status`), else a
 * neutral localized fallback, plus a live `m:ss` elapsed tail (S1 un-freeze) so
 * the frame visibly advances even when the scraped text is static — the elapsed
 * is the part the dedup's glyph-strip does NOT remove.
 */
function getClaudeLivenessFrameText(state: ThreadMessageState, nowMs: number): string {
  const glyph = CLAUDE_LIVENESS_GLYPHS[state.livenessGlyphIndex % CLAUDE_LIVENESS_GLYPHS.length];
  return buildClaudeLivenessFrameText({
    glyph,
    activityText: state.lastActivityText,
    fallbackText: t('agent.workingIndicator', { glyph }),
    workingSince: state.workingSince,
    nowMs,
  });
}

/**
 * @description One liveness tick: re-check busy, run the pure decision, execute
 * it on the shared status path, then re-arm or stop. Self-disarming — the timer
 * stops itself the instant the session goes idle, so the lifecycle handlers only
 * need to call {@link stopClaudeLiveness} for the hard teardown paths (stop /
 * close / quit / error), not for the normal busy→idle return.
 */
function runClaudeLivenessTick(key: SessionKey): void {
  const state = getThreadMessageState(key);
  const adapter = getThreadAdapter(key);
  // Gate to Claude: only its tmux-scrape path has the #11 gap (OpenCode liveness
  // is a separate plan). `checkIsBusy` is Claude's cheap sync footer signal.
  if (!(adapter instanceof ClaudeCliAdapter) || !adapter.checkIsBusy) {
    stopClaudeLiveness(key);
    return;
  }

  // S2 hard anti-hang net: the scraped TUI pane has not changed for ≥30s ⇒ the
  // agent is idle no matter what the footer busy signal says. Force-remove the
  // working frame, stop the loop, and LATCH suppression so no fresh frame is
  // created until the next prompt re-arms activity. A genuine long think keeps
  // the pane changing every second, so this never trips mid-think. Mirror the
  // proven question-takeover teardown (stop → clear pending → delete) so no
  // in-flight coalescer frame is stranded with no loop left to remove it.
  if (
    adapter.getMsSincePaneChange &&
    checkShouldForceIdleRemoval({
      msSincePaneChange: adapter.getMsSincePaneChange(key),
      idlePaneThresholdMs: claudeIdlePaneMs,
    })
  ) {
    state.statusIdleSuppressed = true;
    stopClaudeLiveness(key);
    supersedeStatusFrames(key);
    void deleteStatusMessage(key).catch(() => {});
    return;
  }

  const now = Date.now();
  const isBusy = adapter.checkIsBusy(key);
  // S2: once Claude actually goes busy the busy-onset grace has served its
  // purpose — normal busy ticking owns the frame from here. Clearing it lets the
  // loop stop cleanly when the turn ends instead of lingering for the full grace.
  if (isBusy) state.busyOnsetArmedUntil = 0;
  const withinArmingGrace = !isBusy && state.busyOnsetArmedUntil > now;
  const idleTransition = state.wasBusy && !isBusy;
  state.wasBusy = isBusy;

  const action = getClaudeLivenessAction({
    isBusy,
    hasStatusFrame: state.statusMessageId !== null,
    isOutputStreaming: checkIsOutputStreaming(key),
    idleTransition,
    isSuppressed: state.statusIdleSuppressed,
  });

  switch (action) {
    case 'create':
    case 'tick': {
      // Decouple the SEND cadence from the 1s idle-CHECK cadence: re-render the
      // working frame at most every `claudeWorkingStatusRefreshMs` so the live
      // `m:ss` elapsed advances visibly without a per-second editMessageText
      // flood. A `create` (no frame yet) always sends so the frame appears
      // immediately. The push rides the SAME coalescer scraped ticks use
      // (429-aware, dedups identical text) — no second send path. S3: under a
      // live 429 cooldown the throttle stretches to the remaining cooldown so the
      // frame stops adding edits to an already-throttling chat (it was ~half the
      // 429-storm traffic).
      if (
        checkShouldSendLivenessFrame({
          isCreate: action === 'create',
          msSinceLastSent: now - state.lastLivenessSentAt,
          refreshMs: claudeWorkingStatusRefreshMs,
          remainingCooldownMs: getRateLimitRemainingMs(getTelegramChatId(key)),
        })
      ) {
        state.livenessGlyphIndex = (state.livenessGlyphIndex + 1) % CLAUDE_LIVENESS_GLYPHS.length;
        state.lastLivenessSentAt = now;
        void handleAgentStatus(key, getClaudeLivenessFrameText(state, now));
      }
      break;
    }
    case 'delete':
      void deleteStatusMessage(key).catch(() => {});
      break;
    case 'noop':
      break;
  }

  // Stop only when the session is truly idle, no frame is tracked, AND the status
  // coalescer is fully drained. A coalescer send sets `statusMessageId` only after
  // its network await, so stopping while one is in flight (or queued / deferred
  // behind a 429) would strand the just-sent frame with no loop to delete it on
  // idle — the orphan that lingers until the next message (live 2026-06-29: a hung
  // "☁️ thinking …" whose final frame landed exactly as the agent went idle).
  // While busy, a frame lingers (mid-delete), or a send is pending, keep ticking
  // so the next tick refreshes / removes it. Never leave a frame stuck post-idle.
  const coalescer = getStatusCoalesceState(key);
  const statusSendPending =
    coalescer.inFlight || coalescer.pendingText !== null || coalescer.deferRetryTimer !== null;
  if (
    getClaudeLivenessShouldStop({
      isBusy,
      hasStatusFrame: state.statusMessageId !== null,
      statusSendPending,
      withinArmingGrace,
    })
  ) {
    stopClaudeLiveness(key);
  } else {
    armClaudeLivenessTimer(key, state);
  }
}

/**
 * @description (Re)arm the single per-thread liveness timer. Idempotent on the
 * timer handle: clears any existing one first so two callers can't stack timers.
 */
function armClaudeLivenessTimer(key: SessionKey, state: ThreadMessageState): void {
  if (state.livenessTimer) clearTimeout(state.livenessTimer);
  state.livenessTimer = setTimeout(() => {
    state.livenessTimer = null;
    withThreadLocale(key, () => runClaudeLivenessTick(key));
  }, CLAUDE_LIVENESS_TICK_MS);
  // Don't keep the event loop alive just for a spinner.
  state.livenessTimer.unref?.();
}

/**
 * @description Start the liveness loop for a Claude thread. Called on every
 * proof of activity (a scraped `status`, or an `output` chunk that may be
 * followed by more work). Idempotent: if a timer is already armed the running
 * loop owns the rest, so this returns without touching its edge-tracking
 * (`wasBusy`) — clobbering it here could mask a busy→idle edge the tick is about
 * to act on. Seeds `wasBusy = true` only when arming a FRESH timer: the caller
 * just observed activity, so the next tick should treat an idle reading as a
 * genuine busy→idle transition. The first tick runs on the NEXT cadence, not
 * immediately — the triggering event already painted the frame.
 *
 * Arming a FRESH timer is a new busy turn, so it (re)bases the working-status
 * elapsed (`workingSince`) and clears the S2 idle-suppress latch — genuine new
 * activity re-enables the working frame after a pane-static force-removal.
 *
 * `reason` (S2) distinguishes the two arm triggers:
 *  - `'activity'` (default; scrape `output`/`status`) — busy work was just
 *    observed, so seed `wasBusy = true` (the next idle reading is a real
 *    busy→idle edge) and no grace is needed.
 *  - `'busyOnset'` (a prompt was just forwarded) — Claude may not have flipped
 *    busy yet, so seed `wasBusy = false` and open a {@link claudeBusyOnsetGraceMs}
 *    arming grace so the first idle tick does not self-stop the loop before the
 *    think starts.
 */
type ClaudeLivenessArmReason = 'activity' | 'busyOnset';

function startClaudeLiveness(key: SessionKey, reason: ClaudeLivenessArmReason = 'activity'): void {
  const adapter = getThreadAdapter(key);
  if (!(adapter instanceof ClaudeCliAdapter) || !adapter.checkIsBusy) return;
  // The loop keeps a Telegram working frame alive and its tick reads the Telegram
  // chat's rate limit, which throws for another platform's key (D19).
  if (!checkIsTelegramPrimitiveKey(key, 'startClaudeLiveness')) return;
  const state = getThreadMessageState(key);
  if (state.livenessTimer) return;
  if (reason === 'busyOnset') {
    state.wasBusy = false;
    state.busyOnsetArmedUntil = Date.now() + claudeBusyOnsetGraceMs;
  } else {
    state.wasBusy = true;
    state.busyOnsetArmedUntil = 0;
  }
  state.workingSince = Date.now();
  state.statusIdleSuppressed = false;
  armClaudeLivenessTimer(key, state);
}

/**
 * @description Stop and clear the thread's liveness timer (no leaked timers).
 * Called on every hard lifecycle teardown so the loop can't recreate a frame
 * after the session is gone. Leaves `statusMessageId` alone — the caller's own
 * `deleteStatusMessage` owns removing the visible frame.
 */
function stopClaudeLiveness(key: SessionKey): void {
  const state = threadMessageStates.get(keyToString(key));
  if (!state?.livenessTimer) return;
  clearTimeout(state.livenessTimer);
  state.livenessTimer = null;
  state.wasBusy = false;
  // The turn is over — clear the elapsed base so the next turn restarts at 0:00,
  // and drop any busy-onset arming grace so a teardown can't leave it armed.
  state.workingSince = null;
  state.busyOnsetArmedUntil = 0;
}

// ── Sub-agent status (OpenCode minimal/short) — dedicated self-updating message ─
//
// SINGLE OWNER of the dedicated `subagentStatusMessageId`, kept separate from
// `statusMessageId` so the "🤖 sub-agent: <title> · m:ss" working indicator is
// ONE message edited in place — not the flood the shared transient status
// produced (a NEW `sendMessage` per child-text burst). The adapter emits a
// mode-AGNOSTIC `subagentStatus` event; the bot resolves the lifecycle via the
// pure `getSubagentStatusAction` and ticks an elapsed counter every
// `subagentTickMs`. Only minimal/short produce this event (`/subagent full`
// streams the child transcript as its own chunks — the stream IS the indicator).

/**
 * @description Edit the open sub-agent status message with the current elapsed
 * time. Best-effort: a failed edit just retries on the next tick. No-op (and
 * stops the timer) once the message is gone, so a racing teardown can't leave a
 * self-re-arming timer running.
 */
async function refreshSubagentStatus(key: SessionKey): Promise<void> {
  const state = getThreadMessageState(key);
  const messageId = state.subagentStatusMessageId;
  if (messageId === null) return;
  const elapsedMs = Date.now() - (state.subagentStartedAt ?? Date.now());
  const text = buildSubagentElapsedText(state.subagentTitle, elapsedMs);
  // S1' coalescing: skip when an edit is already draining the pacer, or when the
  // text is unchanged from the last edit we DECIDED to enqueue. Both guards, and
  // recording the decision synchronously BELOW (not after the send resolves), are
  // what keep a burst of same-second `subagentStatus{active:true}` refreshes from
  // stacking hundreds of identical `editMessageText` closures into the per-thread
  // FIFO — that backlog drained one every 2s and head-of-line-blocked the agent's
  // own answer, hanging the topic (live 2026-08-07).
  if (!checkShouldEnqueueSubagentStatus({
    nextText: text,
    lastEnqueuedText: state.lastSubagentText,
    isEditInFlight: state.subagentEditInFlight,
  })) return;
  state.subagentEditInFlight = true;
  // Record the DECISION synchronously (before the pacer-delayed await) so
  // concurrent same-text refreshes are suppressed immediately, not only once the
  // send finally lands.
  state.lastSubagentText = text;
  try {
    const sent = await editThreadMessage(
      key,
      messageId,
      renderAgentHtml(text),
      { parse_mode: 'HTML' },
      text,
    );
    // Guard the post-await mutations against a close+reopen that swapped the
    // frame WHILE this edit was draining the pacer: `lastSubagentText` /
    // `subagentEditInFlight` now belong to a DIFFERENT frame that owns its own
    // state (reset on its open), so clobbering them here would drop its dedup or
    // permit a duplicate edit. Only touch them while THIS frame is still open.
    if (state.subagentStatusMessageId !== messageId) return;
    // A GENUINE (non-benign) failure clears the decision record so the next tick
    // retries — `editThreadMessage` already treats "message is not modified" as
    // success, so a benign 400 keeps the dedup and never churns.
    if (!sent) state.lastSubagentText = null;
  } finally {
    if (state.subagentStatusMessageId === messageId) state.subagentEditInFlight = false;
  }
}

/**
 * @description Arm (re-arm) the unref'd self-re-arming tick timer that re-edits
 * the sub-agent status message with the updated elapsed time. Mirrors
 * {@link armClaudeLivenessTimer}: clears any existing timer first (single armed
 * timer), unref'd so it never holds the event loop open, and self-stops once
 * the message is gone (the next tick sees a null id and returns).
 */
function armSubagentTimer(key: SessionKey, state: ThreadMessageState): void {
  if (state.subagentTimer) clearTimeout(state.subagentTimer);
  state.subagentTimer = setTimeout(() => {
    state.subagentTimer = null;
    if (state.subagentStatusMessageId === null) return;
    // S2 safety net: a frame whose owning session is no longer active, or that
    // has outlived any realistic delegation, is CLOSED instead of re-armed — a
    // server-side session death emits no clean idle/finish, so without this the
    // timer would churn the frame forever (live incident 2026-08-03). A silent
    // death leaves `checkIsActive` true, so the age cap is the load-bearing net.
    if (
      checkShouldExpireSubagentStatus({
        startedAtMs: state.subagentStartedAt,
        nowMs: Date.now(),
        maxAgeMs: subagentStatusMaxAgeMs,
        isOwningSessionActive: getThreadAdapter(key).checkIsActive(key),
      })
    ) {
      clearSubagentStatus(key);
      return;
    }
    void withThreadLocale(key, () => refreshSubagentStatus(key).finally(() => {
      // Re-arm only while the message is still open — a close that landed during
      // the edit nulls the id, so we stop instead of resurrecting the loop.
      if (state.subagentStatusMessageId !== null) armSubagentTimer(key, state);
    }));
  }, subagentTickMs);
  state.subagentTimer.unref?.();
}

/**
 * @description Tear down a thread's sub-agent status message + timer. Called on
 * the delegation's end (`active:false`) and on every hard teardown that already
 * clears thinking/status (close, stop, error, question takeover) so the
 * "working" indicator never lingers after the work it described is gone.
 * Best-effort delete; the in-memory fields are nulled synchronously so a racing
 * emit can't resurrect a stale frame.
 */
function clearSubagentStatus(key: SessionKey): void {
  const state = getThreadMessageState(key);
  if (state.subagentTimer) {
    clearTimeout(state.subagentTimer);
    state.subagentTimer = null;
  }
  const id = state.subagentStatusMessageId;
  setSubagentFrameId(key, null);
  state.subagentStartedAt = null;
  state.subagentTitle = null;
  state.lastSubagentText = null;
  // Reset the coalescing flag so a later frame is never wedged silent by a
  // teardown that landed mid-edit (an in-flight edit's own `finally` also
  // clears it; this covers the close-before-resolve race).
  state.subagentEditInFlight = false;
  if (id !== null) deleteThreadMessage(key, id).catch(() => {});
}

/**
 * @description Adapter `subagentStatus` event entry point (OpenCode
 * minimal/short). Drives the dedicated sub-agent status message via the pure
 * {@link getSubagentStatusAction}:
 *
 * - `open`    — record start time + title, create the message, arm the tick timer.
 * - `refresh` — update the sticky title (when the event carried one), re-edit
 *   with the current elapsed time, keep the timer armed.
 * - `close`   — {@link clearSubagentStatus} (stop timer + delete message).
 * - `noop`    — a defensive `active:false` with nothing open; do nothing.
 *
 * Wrapped so async sends never throw back into the EventEmitter (mirrors
 * `handleAgentQuestion`).
 */
function handleSubagentStatus(key: SessionKey, payload: SubagentStatusEvent): void {
  // Answers-only view (S9): no sub-agent frame; a frame opened before a view
  // switch mid-turn is closed by its own `active: false` through this gate's exemption below.
  if (!checkIsAgentEventShownInTopic(key, 'subagentStatus') && payload.active) return;
  const state = getThreadMessageState(key);
  // `subagentStartedAt` is set synchronously when an `open` begins (before its
  // `await`), so a second `active:true` arriving while the first create is still
  // in flight resolves to `refresh` (a harmless no-op until the id lands) rather
  // than opening a SECOND message that orphans the first.
  const hasMessage = state.subagentStatusMessageId !== null || state.subagentStartedAt !== null;
  const action = getSubagentStatusAction({ hasMessage, eventActive: payload.active });

  if (action === 'noop') return;
  if (action === 'close') {
    clearSubagentStatus(key);
    return;
  }

  (async () => {
    try {
      if (action === 'open') {
        state.subagentStartedAt = Date.now();
        state.subagentTitle = payload.title;
        // Fresh frame — clear the dedup record + coalescing flag so the first
        // tick's edit lands even if it renders the same text as a prior (cleared)
        // frame, and a stale in-flight flag can't wedge the new frame silent.
        state.lastSubagentText = null;
        state.subagentEditInFlight = false;
        const text = buildSubagentElapsedText(state.subagentTitle, 0);
        const id = await replyToThread(key, renderAgentHtml(text), { parse_mode: 'HTML' }, { plainFallbackText: text });
        if (id === null) return;
        // A close (teardown) may have landed during the create — don't leave the
        // just-created message orphaned and untracked; remove it.
        if (state.subagentStartedAt === null) {
          deleteThreadMessage(key, id).catch(() => {});
          return;
        }
        setSubagentFrameId(key, id);
        armSubagentTimer(key, state);
        return;
      }
      // refresh: keep the sticky title (overwrite only with a non-null one).
      if (payload.title !== null) state.subagentTitle = payload.title;
      await refreshSubagentStatus(key);
      if (state.subagentStatusMessageId !== null && state.subagentTimer === null) {
        armSubagentTimer(key, state);
      }
    } catch (err) {
      console.error('[handleSubagentStatus] Failed:', err);
    }
  })();
}

/**
 * @description The question wait changed (`/question_wait`): the questions that wait now are timed again from the moment each was
 * asked — one conversation's (`key`), or, when the instance value changed, every waiting one (those that follow it get a new moment,
 * the others keep theirs). A wait that is already over sets the question aside at once; «Wait for my answer» takes the timer off.
 */
function rearmQuestionSetAsideTimers(key: SessionKey | null): void {
  if (key !== null) {
    armQuestionSetAsideTimer(key);
    return;
  }
  for (const keyString of pendingQuestions.keys()) {
    const pendingKey = tryKeyFromString(keyString);
    if (pendingKey) armQuestionSetAsideTimer(pendingKey);
  }
}

function handleAgentQuestion(key: SessionKey, questionData: OpenCodePendingQuestion): void {
  console.log(`[Bot] question ${keyToString(key)} (${questionData.requestId}): ${questionData.questions.length}`);
  // Idempotent across restart: this handler ALSO fires from the adapter's
  // `restoreOpenQuestion` on reattach (the server still has the question open).
  // If the SAME question (matched by requestId) is already persisted,
  // `restorePendingQuestions` re-arms its original buttons + any local
  // multi-question progress, and `restoreOpenQuestion` already re-set the
  // adapter's own `session.pendingQuestion` BEFORE emitting — so re-posting
  // here would only duplicate the question message in the topic. Skip it. A
  // fresh LIVE question isn't persisted until this handler runs, so this never
  // skips a genuinely new one.
  const persistedQuestion = state.getPendingQuestions()[keyToString(key)];
  if (persistedQuestion && persistedQuestion.data.requestId === questionData.requestId) {
    return;
  }
  // A question whose set-aside copy is still open in the topic is not posted again: the agent is told it is the same one.
  if (answerQuestionAskedAgain(key, questionData)) return;
  postAgentQuestion(key, questionData);
}

/**
 * @description Put a question the agent asked to the topic as the one that WAITS: the question UI takes over from the agent's
 * status, the message is posted (and pinned) in the lifecycle queue, and the question wait starts.
 */
function postAgentQuestion(key: SessionKey, questionData: OpenCodePendingQuestion): void {
  // The agent asks anew: a question the idle compaction re-asked earlier is superseded, and its buttons would now answer
  // the wrong question — it is closed as unanswered.
  closeReAskedQuestion(key);
  // A pending status frame is now stale — the question UI replaces it. Stop the
  // liveness loop first so it can't recreate a frame under the question prompt
  // (Claude-only; a no-op for OpenCode threads, which never arm it).
  stopClaudeLiveness(key);
  supersedeStatusFrames(key);
  deleteStatusMessage(key).catch(() => {});
  // The question UI takes over — remove any live thinking frame so it doesn't
  // sit above the prompt (it would otherwise persist past the answer).
  clearThinkingMessage(key);
  // A question UI supersedes the sub-agent "working" line — remove it too.
  clearSubagentStatus(key);
  // The question UI takes over mid-stream — FINALIZE any in-flight content (DM:
  // the live draft so its already-accumulated text lands as a permanent message
  // above the prompt, not dropped; the finalize IS the persistence — no parallel
  // queueOutput in DM. Group: drain any coalesced-but-unsent output so the answer
  // lands above the prompt rather than behind it, S2). Started HERE, so the text is
  // taken before anything else moves; the question is posted once it has landed (or
  // after `streamedOutputLandingLimitMs`). A fully-delivered turn is a no-op for both.
  const streamedOutputLanding = landStreamedOutputWithinLimit(() => landStreamedOutputOfThread(key), keyToString(key));
  // The question UI replaces the "working" cue — stop the typing loader.
  getOutboundFor(key).setActivity(key, 'idle');

  // Audit S13 / #31: register the pending question BEFORE the async
  // network round-trip. A user hammering an inline button right after
  // the question arrives used to find an empty `pendingQuestions` entry
  // (the network reply was still in flight) and get a confusing
  // "no pending question" answerCbQuery. The messageId is patched in
  // after `replyToThread` resolves.
  //
  // S2: post ONLY the first question. The rest are shown one at a time as the
  // user answers, with answers collected locally (`answers`) and replied to the
  // agent as a full matrix once every question is answered. Posting all at once
  // was the bug: answering the first reply-closed the request with empty
  // answers for the rest.
  setPendingQuestion(key, {
    data: questionData,
    messageId: null,
    answers: new Array(questionData.questions.length).fill(null),
    currentIndex: 0,
    askedAt: Date.now(),
  });
  // The question waits for the owner only for the question wait: then the agent is told to go on without it.
  armQuestionSetAsideTimer(key);

  void runQuestionLifecycleOp(key, async () => {
    await streamedOutputLanding;
    await postPendingQuestionAt(key);
  });
}

/**
 * @description Post a question as a NEW message of the topic — its text (header, question, numbered options with their descriptions)
 * with `keyboard` as its buttons. Resolves the id of the message, `null` when no send landed.
 *
 * Markdown first, then plain when Telegram refuses it. Only a post that FAILED is retried: one whose outcome is unknown may already
 * be in the topic, and a second copy of the question would be posted under it (its id stays unknown; its buttons still answer it).
 */
async function sendQuestionMessage(key: SessionKey, question: OpenCodeQuestion, keyboard: InlineKeyboardMarkup | undefined): Promise<number | null> {
  let outcome = await replyToThreadDetailed(
    key,
    buildQuestionBodyLines(question, escapeMarkdown).join('\n'),
    buildKeyboardExtra(keyboard, { parse_mode: 'Markdown' }),
  );
  if (outcome.kind === 'failed') {
    outcome = await replyToThreadDetailed(
      key,
      buildQuestionBodyLinesPlain(question).join('\n'),
      buildKeyboardExtra(keyboard),
    );
  }
  return outcome.kind === 'sent' ? outcome.messageId : null;
}

/**
 * @description Render + send ONE OpenCode question (the one at the pending
 * state's `currentIndex`) as the newest thread message, then patch the
 * resulting message id back onto the pending state (in memory + persisted).
 *
 * This is the SINGLE owner of the pending `messageId` for an on-screen
 * transition — the initial post (S1), the "advance to the next question" step
 * (S2), and the "re-post at the bottom" step (S3) all route through here so
 * they never double-set or orphan the id.
 *
 * S1: option descriptions are rendered under each numbered label in the body
 * via {@link buildQuestionBodyLines}; the inline buttons stay label-only.
 * Callback ids stay `qa_<qIdx>_<optIdx>` against the absolute question index so
 * a restored old button still resolves.
 *
 * **Why the send does NOT go through `ConnectorOutbound.deliver`** (unlike the
 * sibling Claude question path, which does):
 *  - `deliver` renders through `renderAgentHtml` and sends as HTML. This body is
 *    classic Markdown escaped by `escapeMarkdown`, so the backslashes it adds
 *    would reach the user literally (`get\_user\_id`, a broken
 *    `\<code>…\</code>`). Re-escaping it for HTML instead is a different render,
 *    which cannot be proven without a live Telegram smoke.
 *  - `deliver` resolves `void`, and this path is the single owner of the pending
 *    `messageId`: it persists it (so buttons still resolve after a restart),
 *    registers it, deletes the message when the question advanced mid-send, and
 *    pins ONLY after that staleness re-check — `deliverStandalone` pins as soon
 *    as the send returns, with no such check.
 * Closing this properly means moving bot-authored Markdown templates onto the
 * connector's dialect, which is a follow-up plan, not a question-path change.
 */
async function postPendingQuestionAt(key: SessionKey): Promise<void> {
  const kStr = keyToString(key);
  const pending = pendingQuestions.get(kStr);
  if (!pending) return;

  const qIdx = pending.currentIndex;
  const question = pending.data.questions[qIdx];
  if (!question) return;

  // Single owner of `messageId` per transition: this post is about to put the
  // question at the bottom, so any armed re-post is moot — and a re-post that
  // fired DURING our send would read the previous question's `messageId` and
  // delete the wrong message (live race 2026-06-10: the answered-Q1 "✅"
  // confirmation vanished and Q2 was posted twice). Cancel the timer and hold
  // the in-flight flag until the new id is stored.
  const repostState = getQuestionRepostState(key);
  if (repostState.repostTimer) {
    clearTimeout(repostState.repostTimer);
    repostState.repostTimer = null;
  }
  repostState.isPostInFlight = true;

  // Ask the connector rather than assuming. The body ALWAYS enumerates the
  // options as numbered text (`buildQuestionBodyLines`), so a surface with no
  // tappable controls loses only the tap — the user answers with the index,
  // which `getOpenCodeReplyRoute` already accepts. Telegram says yes; a tracker
  // comment stream will not. The keyboard itself is the connector's to build:
  // the button width cap and its elision rule are Telegram's, not the core's.
  const keyboard = getOutboundFor(key).capabilities.tappableOptions
    ? buildQuestionOptionsKeyboard(question, (optionIndex) => `qa_${qIdx}_${optionIndex}`)
    : undefined;

  try {
    const messageId = await sendQuestionMessage(key, question, keyboard);

    if (messageId !== null) {
      // Patch the messageId on the existing entry (it may already have been
      // cleared/advanced by an answer callback firing in between). Route
      // through `setPendingQuestion` so the persisted copy gets the live
      // button message id too — that id is what lets the OLD buttons resolve
      // after a restart, and what S3 deletes when re-posting to the bottom.
      const existing = pendingQuestions.get(kStr);
      if (existing && existing.data === pending.data && existing.currentIndex === qIdx) {
        existing.messageId = messageId;
        existing.originalMessageId ??= messageId;
        setPendingQuestion(key, existing);
        markQuestionMessageSent(key, messageId);
        // Pin the question so the muted topic fires a notification (S2). The
        // "unpin previous if different" step inside also retires the prior pin on
        // a Q1→Q2 advance (Q1 stays as a "✅" message but loses its pin).
        // Capability-gated: a surface with no pin just leaves the question as an
        // ordinary message, which is all a tracker comment can be anyway.
        if (getOutboundFor(key).capabilities.pinMessages) void pinThreadQuestion(key, messageId);
      } else {
        // The question advanced / was answered / was closed while our send sat in the
        // queue (a fast digit reply can beat the post — seen live 2026-06-10:
        // a stale unanswered-looking "❓" landed and lingered). The message we
        // just sent describes a question that no longer exists: it is closed as
        // unanswered (its buttons would be dead), never deleted.
        await closeQuestionMessage(key, messageId, question, 'unanswered');
      }
    }
  } catch (err) {
    console.error('[postPendingQuestionAt] Failed:', err);
  } finally {
    repostState.isPostInFlight = false;
  }
}

/**
 * @description Claude `questionGone` event — the scraped TUI selector left the
 * screen (answered / dismissed), so remove its pin. This is Claude's unpin path
 * for the normal answer case: Claude has no `pendingQuestions` entry, so it can't
 * lean on `clearPendingQuestion` (which OpenCode uses). The hard-teardown paths
 * (stop / quit / unbind / closed / error) still route through
 * `clearPendingQuestion` and unpin there for BOTH backends.
 */
function handleQuestionGone(key: SessionKey): void {
  void unpinThreadQuestion(key);
}

function handleAgentClosed(key: SessionKey): void {
  // A process that is gone takes no mid-turn accounts note.
  withdrawAccountsInbox(key);
  // What the process held that died with it (its own background work), taken before the cleanup below.
  const lostWork = takeLostWorkOf(key);
  // Session is gone — the not-yet-sent output gets its ONE final attempt (a 429
  // drops what it keeps, nothing is retried after the stop), so the agent's last
  // words may still land just after the "session ended" notice; the pending status
  // frame is dropped.
  clearThreadQueues(key);
  // Session gone — stop the liveness loop so it can't recreate a frame after
  // the close (it would otherwise outlive the session via its self-re-arm).
  stopClaudeLiveness(key);
  deleteStatusMessage(key).catch(() => {});
  // A closed session won't finish reasoning — remove a live thinking frame so it
  // doesn't linger above the "session ended" notice.
  clearThinkingMessage(key);
  // A closed session has no running delegation — remove the sub-agent status.
  clearSubagentStatus(key);
  retirePendingQuestionInBackground(key);
  // A closed session has nothing to resume — drop any armed retry silently.
  cancelApiRetry(key);
  clearAuthNotice(key); // session closed → retire any pinned logged-out notice
  // The process died on its own: the topic's name says stuck until the next turn (the banner refresh below asks for the mark).
  topicsStuckUntilNextTurn.add(keyToString(key));
  // A closed session has nothing to compact — drop the idle watchdog + any arm.
  clearThreadCompaction(key);
  const adapter = getThreadAdapter(key);
  // Work died with the process: the lost-work line (and the resume it announces) replaces the bare "session ended".
  if (lostWork) scheduleLostWorkNote(key, lostWork, 'exited');
  else replyToThread(key, t('agent.session_ended', { label: adapter.label })).catch(() => {});
  // Banner now reads `idle`; closed sessions may also persist with the
  // wrong model/agent label otherwise.
  updatePinnedStatus(key).catch(() => {});
}

const msPerHour = 60 * 60 * 1000;

/** The pending-work hold in force, in hours, as the topic line names it (`utils/jsonStreamPendingWork.ts`; a test instance's shorter one). */
const pendingWorkHoldHours = Number(((ENV.testTimings.backgroundHoldMaxMs ?? pendingWorkHoldDefaultMs) / msPerHour).toFixed(1));

/** What the conversation's last process took with it when it ended, handed over once by its adapter. */
function takeLostWorkOf(key: SessionKey, adapter: AgentAdapter = getThreadAdapter(key)): LostWork | null {
  return adapter.takeLostWork?.(key) ?? null;
}

/**
 * The conversations a usage-limit switch is re-spawning right now: the re-spawn's `started` leaves the loss to the
 * switch, which folds it into its own first prompt — decided at the call site, never by which of the two ran first.
 */
const lostWorkFoldingKeys = new Set<string>();

/**
 * @description Keep a loss for the NEXT prompt the conversation gets, with no line and no resume of its own: a move
 * that already says so in its notice and sends a first prompt (a limit switch's continue nudge, a backend switch's
 * hand-over bridge, a return to a parked conversation).
 */
async function foldLostWorkIntoNextPrompt(key: SessionKey, record: LostWorkRecord): Promise<void> {
  console.log(`[lost-work] ${keyToString(key)}: the agent's own work ended with the process (${record.reason}); the move's first prompt tells the agent`);
  await state.setLostWork(key, mergeLostWorkRecords(state.getLostWork(key), record));
}

/** {@link noteLostWork} from an event handler: in the conversation's locale, not awaited, a failure logged. */
function scheduleLostWorkNote(key: SessionKey, lostWork: LostWork | null, reason: LostWorkReason): void {
  if (!lostWork) return;
  void withThreadLocale(key, () => noteLostWork(key, lostWork, reason)).catch((e) => console.warn(`[lost-work] ${keyToString(key)}:`, e instanceof Error ? e.message : e));
}

/**
 * @description A process ended with the agent's own work pending (`utils/lostWork.ts`): keep the loss until the agent
 * is told, post the ONE plain line in a topic, and — unless the plan says the note waits for the next prompt — resume
 * the conversation with the note as its prompt. Runs in the conversation's locale.
 */
async function noteLostWork(key: SessionKey, lostWork: LostWork | null, reason: LostWorkReason): Promise<void> {
  if (!lostWork) return;
  const kStr = keyToString(key);
  const now = Date.now();
  const record = mergeLostWorkRecords(state.getLostWork(key), { ...lostWork, reason, lostAt: now });
  await state.setLostWork(key, record);
  const lastAutoResumeAt = state.getLostWorkResumedAt(key);
  const isLimitWaitArmed = getArmedApiRetry(key)?.kind === 'usageLimit';
  const plan = getLostWorkPlan({
    reason,
    isLimitWaitArmed,
    msSinceLastAutoResume: lastAutoResumeAt === undefined ? null : now - lastAutoResumeAt,
    // A tracker issue's agent answers only through a request: a bare note would have nowhere to answer — its open request is woken instead.
    isRequestRequired: !checkIsTelegramKey(key),
    hasOpenRequest: (topicRequestLedger?.listOpenRequestsOf(key).length ?? 0) > 0,
  });
  let planText = plan.isAutoResume ? 'resuming it with a note' : 'the note rides the next prompt';
  if (plan.isRequestWake) planText = 'its open request is woken, and the note rides that wake';
  console.log(`[lost-work] ${kStr}: the process ended (${reason}) with the agent's own work pending (${record.backgroundTasks.length} background task(s), ${record.scheduledJobCount} scheduled job(s)${record.hasUnreadTaskResult ? ', an unread task result' : ''}${record.wasTurnInFlight ? ', a cut-off turn' : ''}); ${planText}`);
  if (plan.isRequestWake) scheduleTrackerRestartWake(key, `its process ended (${reason}) with its own work pending`, { isLostWork: true });
  let linePlan = plan;
  if (plan.isAutoResume) {
    await state.setLostWorkResumedAt(key, now);
    // The line says what happened: a resume that failed leaves the note for the next prompt, worded by the same rule.
    if (!(await resumeConversationForLostWork(key))) linePlan = getHeldLostWorkPlan({ reason, isLimitWaitArmed });
  }
  if (checkIsTelegramKey(key)) replyToThread(key, formatLostWorkTopicLine(record, linePlan, pendingWorkHoldHours, t)).catch(() => {});
}

/**
 * @description Wake the open requests of a tracker conversation whose process is gone — `restarted`, staggered by the
 * wake-up engine — instead of leaving them to the 90-minute backstop. A Telegram topic resumes through its own
 * lost-work path and is never woken here. The lost-work cooldown guards it as well: a conversation woken
 * automatically within it is left to the backstop, so a crash loop is no wake loop.
 */
function scheduleTrackerRestartWake(key: SessionKey, why: string, options: { isLostWork?: boolean } = {}): void {
  if (checkIsTelegramKey(key) || !requestWakeUpEngine) return;
  const lastAutoResumeAt = state.getLostWorkResumedAt(key);
  if (lastAutoResumeAt !== undefined && Date.now() - lastAutoResumeAt < lostWorkResumeCooldownMs) {
    console.log(`[requests] ${keyToString(key)}: ${why}; it was woken automatically less than ${lostWorkResumeCooldownMs / 60_000} min ago, so the backstop takes it`);
    return;
  }
  if (requestWakeUpEngine.scheduleRestartWake(key, options)) {
    console.log(`[requests] ${keyToString(key)}: ${why}; its open request is woken shortly`);
    return;
  }
  // Said, not silent: the caller's own line may have promised a wake (`noteLostWork`).
  console.log(`[requests] ${keyToString(key)}: ${why}; no wake was scheduled (one is already waiting, or no open request needs it: each is held by a watch that owes nobody an answer, as at a boot)`);
}

/**
 * @description The boot's pass over the open requests of tracker conversations: one whose process did not come back
 * with the boot (not adopted — the conversation sleeps) and that waits for nothing of its own — no post retry, no
 * progress follow-up, no armed usage-limit wait, not given up — is woken `restarted` ({@link scheduleTrackerRestartWake}).
 * A process that died with its own work pending is in it too: its lost-work note rides the same wake.
 */
function scheduleRestartWakesAtBoot(requestLedger: RequestLedger): void {
  const keys = new Map<string, SessionKey>();
  for (const { key, request } of requestLedger.listOpenRequests()) {
    if (checkIsTelegramKey(key) || keys.has(keyToString(key))) continue;
    if (checkIsWakingStopped(request) || request.nextPostRetryAt !== undefined || request.nextWakeAt !== undefined) continue;
    if (getThreadAdapter(key).checkIsActive(key) || getArmedApiRetry(key)?.kind === 'usageLimit') continue;
    keys.set(keyToString(key), key);
  }
  for (const key of keys.values()) scheduleTrackerRestartWake(key, 'its session did not come back with the boot while a request was open');
}

/**
 * @description Resume the conversation with the lost-work note as its prompt; `false` when the post failed — the note
 * then stays for the next prompt.
 */
async function resumeConversationForLostWork(key: SessionKey): Promise<boolean> {
  const record = state.getLostWork(key);
  if (!record) return true;
  await state.clearLostWork(key);
  const posted = await postToSession(createLostWorkPostDeps(), keyToString(key), buildLostWorkNote(record, getLocaleEndonym(getActiveLang())));
  if (posted.ok) return true;
  console.warn(`[lost-work] ${keyToString(key)}: the resume failed (${posted.reason === 'forward-failed' ? posted.error : posted.reason}); the note rides the next prompt`);
  await state.setLostWork(key, mergeLostWorkRecords(state.getLostWork(key), record));
  return false;
}

/** The session post of a lost-work note: a bot note to the agent, not a request — no request is opened for it. */
function createLostWorkPostDeps(): PostToSessionDeps {
  return {
    ...createSessionPostDeps(),
    forwardPrompt: async (conversationKey, text) => {
      await deliverPromptToSession((onBufferedSettled) => deliverPostPrompt(keyFromString(conversationKey), text, onBufferedSettled));
    },
  };
}

function handleAgentError(key: SessionKey, error: Error): void {
  console.error(`[Bot] adapter error ${keyToString(key)}:`, error.message);
  topicsStuckUntilNextTurn.add(keyToString(key));
  topicIndicator.requestRefresh(key);
  stopClaudeLiveness(key);
  supersedeStatusFrames(key);
  deleteStatusMessage(key).catch(() => {});
  clearThinkingMessage(key);
  clearSubagentStatus(key);
  retirePendingQuestionInBackground(key);
  replyToThread(key, `Error: ${error.message}`).catch(() => {});
}

/**
 * @description What a session of another platform leaves behind when it closes
 * or stops — the request-side half of {@link handleAgentClosed} /
 * {@link handleAgentStopped}, without their Telegram frames and notices (J2b, R2).
 */
function clearForeignSessionState(key: SessionKey): void {
  // A gone session has nothing to resume or compact, and a new one starts without context.
  cancelApiRetry(key);
  clearThreadCompaction(key);
  clearThreadContextMarker(key);
}

/**
 * @description `started` from the adapter — flip the pinned banner to
 * `running` and refresh its model row. Fired by both `claudeCliAdapter`
 * and `openCodeAdapter` (`emit('started', key)`).
 */
function handleAgentStarted(key: SessionKey): void {
  // A note written for the session this one replaces is never taken by the new one.
  withdrawAccountsInbox(key);
  updatePinnedStatus(key).catch(() => {});
  // A fresh/adopted session arms the compact-on-idle watchdog (F2); it won't fire
  // until a turn produces output AND the topic then sits idle (no catch-up burst).
  // NOT `noteThreadActivity`: a session start (including a restart's reattach) is
  // not activity in the topic, so the countdown must continue from the PERSISTED
  // activity instant rather than restart at the full 55 minutes. A genuinely fresh
  // session has no persisted instant and so gets the full window anyway.
  rearmThreadIdleTimer(key);
  // A re-spawn (model, effort, account) began without the old process's background work — unless a usage-limit switch
  // is re-spawning it: that switch folds the loss into its own first prompt (`switchTopicToFallbackEntry`).
  if (!lostWorkFoldingKeys.has(keyToString(key))) scheduleLostWorkNote(key, takeLostWorkOf(key), 'restarted');
}

/**
 * @description `stopped` from the adapter — flip the banner back to `idle`.
 * Skipped via the in-flight unbind guard inside `updatePinnedStatus` so the
 * stop-then-unbind sequence doesn't re-pin a stale banner.
 */
/**
 * @description The Telegram frames a process that is GONE leaves behind — shared
 * by an explicit stop ({@link handleAgentStopped}) and the idle stop
 * ({@link handleAgentSuspended}). Give the thread's queued-but-unsent output its ONE
 * final attempt ({@link clearThreadQueues}: never retried after the stop); stop the liveness loop and
 * remove its frame (a gone process is idle, a lingering "working…" indicator would
 * be a stuck spinner — the timer first, so it cannot recreate the frame right after
 * the delete); the "thinking …" frame and the sub-agent status for the same reason;
 * and the pending question (F1): no stop path fires the adapter's `questionGone`
 * (Claude's pane is killed; OpenCode emits no resolve), so a pinned question would
 * leak forever — retiring it chains `unpinThreadQuestion` and closes its message as unanswered (the question stays
 * in the topic, its buttons would be dead), matching `handleAgentClosed` / `handleAgentError`.
 */
function clearGoneProcessFrames(key: SessionKey): void {
  clearThreadQueues(key);
  stopClaudeLiveness(key);
  deleteStatusMessage(key).catch(() => {});
  clearThinkingMessage(key);
  clearSubagentStatus(key);
  retirePendingQuestionInBackground(key);
}

/**
 * The topics whose OpenCode process is being stopped only to move the conversation onto another login of the provider
 * (`applyOpenCodeAccountMove`): the `stopped` event of that process is no end of the conversation.
 */
const openCodeAccountMoveStops = new Set<string>();

function handleAgentStopped(key: SessionKey): void {
  // An account move stops the old login's process, and the same conversation goes on under the new one: only the gone process's
  // frames go, as on an idle stop — an armed retry, the thread-context marker and the compaction state stay with the conversation.
  // `/sleep` stops an OpenCode session the same way: the conversation sleeps, the next message resumes it.
  if (openCodeAccountMoveStops.has(keyToString(key)) || topicsBeingPutToSleep.has(keyToString(key))) {
    clearGoneProcessFrames(key);
    updatePinnedStatus(key).catch(() => {});
    return;
  }
  // Single convergence point for every `stopSession`-driven stop path —
  // `/quit` (OpenCode/terminal), `/quitall`, `/new`, `/unbind`, and adapter
  // switch all emit `stopped`.
  clearGoneProcessFrames(key);
  // Session ended — a future session starts with empty context, so forget the
  // last-injected thread-context preamble; the next prompt re-carries it.
  clearThreadContextMarker(key);
  // A stopped session has nothing to resume — drop any armed retry silently.
  cancelApiRetry(key);
  clearAuthNotice(key); // session stopped → retire any pinned logged-out notice
  // A stopped session has nothing to compact — drop the idle watchdog + any
  // armed agent-triggered compaction.
  clearThreadCompaction(key);
  updatePinnedStatus(key).catch(() => {});
}

/**
 * @description `conversationLost` from the adapter: a live re-spawn (an account, model or effort change) found the
 * conversation's transcript gone — it held turns, the stopped process left only a metadata stub — and began a NEW
 * conversation under the same id. The agent has forgotten everything, so say so in the one line a failed resume gets
 * (`agent.resume_failed_fresh`), and forget that the thread-context preamble was injected: the new conversation was
 * never told it.
 */
function handleConversationLost(key: SessionKey): void {
  topicsStuckUntilNextTurn.add(keyToString(key));
  topicIndicator.requestRefresh(key);
  dropLostConversationWatermark(key);
  clearThreadContextMarker(key);
  replyToThread(key, t('agent.resume_failed_fresh')).catch(() => {});
}

/**
 * @description The seen watermark measured the conversation a live re-spawn found gone; the one begun under its id
 * has taken no turn. Kept, it would make that conversation's next wake fail as lost — a second notice for one loss
 * (Telegram) or a second whole prompt (a tracker). Its first turn writes a new one.
 */
function dropLostConversationWatermark(key: SessionKey): void {
  state.clearSeenWatermark(key).catch((e) => console.error(`[Bot] clearSeenWatermark failed for ${keyToString(key)}:`, e));
}

/**
 * @description `suspended` from the adapter — the idle stop (L3): the process is
 * gone, the conversation stays. The frame cleanup of {@link handleAgentStopped}
 * WITHOUT what a real end drops: the armed retry (a limit wait resumes the
 * sleeping session itself, L-D6), the compaction state (its instants describe the
 * context the resume restores), the thread-context marker (the conversation still
 * has the preamble) and the open request (its wake-ups resume the session).
 * Posts nothing — `/status` says the agent sleeps.
 */
function handleAgentSuspended(key: SessionKey): void {
  withdrawAccountsInbox(key);
  clearGoneProcessFrames(key);
  updatePinnedStatus(key).catch(() => {});
  // `/sleep` takes what the process held itself and tells the agent with its own note (`putTopicToSleep`).
  if (topicsBeingPutToSleep.has(keyToString(key))) return;
  // An idle stop takes pending work with it only once the hold ran out.
  scheduleLostWorkNote(key, takeLostWorkOf(key), 'holdExpired');
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Startup orchestration — state init, re-attach, setMyCommands, launch
// ═══════════════════════════════════════════════════════════════════════════════

export const COMMANDS_MENU = [
  { command: 'help', description: '❓ Context-aware help' },
  { command: 'doctor', description: '🔍 Self-diagnostics' },
  { command: 'bind', description: '📁 Bind thread to a subfolder' },
  { command: 'topic', description: '🧵 New topic on a folder (name, then folder)' },
  { command: 'ls', description: '📂 List WORK_ROOT subfolders' },
  { command: 'list', description: '🧵 List all bound threads' },
  { command: 'mcp', description: '🔌 List active MCP servers' },
  { command: 'claude', description: '▶️ Start Claude Code' },
  { command: 'opencode', description: '▶️ Start OpenCode' },
  { command: 'terminal', description: '🖥 Open a raw shell in the bound folder' },
  { command: 'claude_mode', description: '🔀 Claude backend: json-stream ⇄ per-turn ⇄ tmux (deprecated)' },
  { command: 'new', description: '🆕 Restart session' },
  { command: 'model', description: '🧠 Switch model' },
  { command: 'effort', description: '⚙️ Reasoning effort' },
  { command: 'verbosity', description: '🔊 Output verbosity (thinking+tools+sub-agents)' },
  { command: 'thinking', description: '☁️ Thinking verbosity' },
  { command: 'tool_results', description: '🔧 Tool-results verbosity' },
  { command: 'subagent', description: '🤖 Sub-agent verbosity' },
  { command: 'sessions', description: '📋 Previous sessions (alias /resume)' },
  { command: 'resume', description: '📋 Resume a previous session' },
  { command: 'rename_session', description: '✏️ Rename the current session (OpenCode)' },
  { command: 'quit', description: '🚪 Quit agent (alias /q)' },
  { command: 'sleep', description: '💤 Put the agent to sleep now: stop it, drop what would wake it' },
  { command: 'quitall', description: '🚪 Quit ALL agents (General-only)' },
  { command: 'compact', description: '🧹 Compact agent context' },
  { command: 'compact_on_idle', description: '🧹 Auto-compact after idle (toggle)' },
  { command: 'compact_summary', description: '📄 Post the compaction summary (toggle)' },
  { command: 'compact_self_review', description: '💡 Agent self-review on compaction: its mistakes and what to change in its instructions' },
  { command: 'bot_skills', description: '🧰 The bot\'s own skills for agents (on/off)' },
  { command: 'workers', description: '🛠 Worker models and effort per role' },
  { command: 'question_wait', description: '⏳ How long the agent waits for your answer to its question' },
  { command: 'topic_status', description: '❓ Marks at the end of topic names: question, working, finished, asleep' },
  { command: 'task_agents', description: '🧵 How many tracker task agents work at once' },
  { command: 'runners', description: '🖥 Runners — machines for the agents\' tests and builds' },
  { command: 'accounts', description: '👤 Claude accounts and OpenCode providers (switch, add, re-login, remove, connect, disconnect)' },
  { command: 'limits', description: '🚧 Usage limits — switch this topic' },
  { command: 'limits_autoswitch', description: '🔁 Automatic switching on a usage limit' },
  { command: 'limits_reminders', description: '🔔 How often agents are reminded of the accounts\' limits' },
  { command: 'stt', description: '🎙 Voice recognition: engines, language, local engine' },
  { command: 'update', description: '🔄 Bot updates: automatic, notify only, off' },
  { command: 'schedule', description: '⏰ Schedule a prompt (agent does the work)' },
  { command: 'reminders', description: '🔔 Reminders — add, list, delete (no agent)' },
  { command: 'todo', description: '📋 Agents\' published todo lists' },
  { command: 'status', description: '📊 Show status' },
  { command: 'output', description: '📜 Last 500 lines' },
  { command: 'trace', description: '🛰 Output-trace recorder on/off' },
  { command: 'timestamps', description: '🕒 Prepend send time to forwarded prompts' },
  { command: 'language', description: '🌐 Bot language for this chat/group' },
  { command: 'timezone', description: '🌍 Timezone for schedules and time context' },
  { command: 'access', description: '🔑 Who may talk to the agent in this topic (without being an admin)' },
  { command: 'whoami', description: '🪪 Show debug ids' },
  { command: 'pair', description: '🔗 Bind this group to the bot' },
  { command: 'version', description: 'ℹ️ Versions of bot + CLI tools' },
  { command: 'enter', description: '↵ Press Enter' },
  { command: 'up', description: '⬆️ Arrow Up' },
  { command: 'down', description: '⬇️ Arrow Down' },
  { command: 'tab', description: '⇥ Tab' },
  { command: 'interrupt', description: '⏹ Interrupt the running turn — the next message steers it (alias /esc)' },
  { command: 'esc', description: '⎋ Escape (interrupt / dismiss / cancel a pending login; alias /interrupt)' },
  { command: 'y', description: '✅ Send "y"' },
  { command: 'n', description: '❌ Send "n"' },
  { command: 'c', description: '🛑 Ctrl+C' },
  { command: 'clear_messages', description: '🗑 Delete this thread\'s messages' },
];

/**
 * @description Post the silent-reattach recap for one thread after a successful
 * re-adopt: how many AGENT messages were produced while the bot was down (vs the
 * persisted watermark) plus the last few turns. The anti-spam gate
 * ({@link checkShouldPostReattachRecap}) lives in the recap module: post when
 * `missedCount > 0` (real missed output, ANY boot mode) OR — only on a COLD start
 * (`isColdStart`) — the watermark-unknown fallback. The fallback is cold-start
 * gated precisely so a watermark-less session (first run after ship, pruned
 * transcript) does NOT re-spam every active topic on every hot rebuild.
 *
 * Adapters without `getReattachRecap` (Terminal) are skipped. Best-effort: a
 * read/format failure logs and posts nothing — it never blocks the reattach
 * scan or crashes boot.
 *
 * `watermark` is the PRE-adopt snapshot read by the caller BEFORE `adopt/resume`
 * (S1-wiring): the concurrent live-advance (Claude's idle-poll tracker / OpenCode's
 * `session.idle`) starts running the instant the session polls, so re-reading the
 * watermark here could see it already moved to the tail and silently suppress a
 * genuine recap. Taking the snapshot before adopt freezes the recap baseline.
 *
 * Idempotency: after the recap is computed the persisted watermark is ALWAYS
 * advanced to the session's current head (`recap.headWatermark`) — whether or not
 * a recap posted, and even on `missedCount === 0` — so the same gap can never
 * re-report on the next reattach. Skipped only when the head is unknown (the
 * record read failed) → retry on the next reattach. The collaborators are
 * injectable (`deps`) so the orchestration is unit-testable; production uses the
 * real {@link replyToThread} / {@link StateStore.setSeenWatermark}.
 */
interface PostReattachRecapDeps {
  reply: (key: SessionKey, text: string) => Promise<unknown>;
  advanceWatermark: (key: SessionKey, watermark: SeenWatermark) => void;
}

const defaultPostReattachRecapDeps: PostReattachRecapDeps = {
  reply: (key, text) => replyToThread(key, text),
  advanceWatermark: (key, watermark) => {
    void state.setSeenWatermark(key, watermark);
  },
};

export async function postReattachRecap(
  key: SessionKey,
  adapter: Pick<AgentAdapter, 'getReattachRecap'>,
  workDir: string,
  sessionId: string,
  watermark: SeenWatermark | null,
  isColdStart: boolean,
  deps: PostReattachRecapDeps = defaultPostReattachRecapDeps,
): Promise<void> {
  if (!adapter.getReattachRecap) return;
  try {
    const recap = await adapter.getReattachRecap(key, workDir, sessionId, watermark);
    const shouldPost = checkShouldPostReattachRecap({
      missedCount: recap.missedCount,
      isWatermarkKnown: recap.isWatermarkKnown,
      hasTurns: recap.turns.length > 0,
      isColdStart,
    });
    // The recap is what a topic reader missed while the bot was down; a conversation of
    // another platform has no topic, and its answers reach it only through `answer_request` (R2).
    if (shouldPost && checkIsTelegramKey(key)) {
      const text = withThreadLocale(key, () => formatReattachRecap(recap));
      if (text) await deps.reply(key, text);
    }
    if (recap.headWatermark) {
      deps.advanceWatermark(key, recap.headWatermark);
    }
  } catch (e) {
    console.warn(`[reattach] recap post failed for ${keyToString(key)}:`, e instanceof Error ? e.message : e);
  }
}

/**
 * @description The bindings of the platforms this instance serves — what every
 * boot scan that adopts, resumes or heals sessions walks (Jira plan J3b, R10):
 * a binding of another platform left in this state is never brought back here.
 */
function getServedBindings(): ReturnType<StateStore['listBindings']> {
  return getServedConversations(state.listBindings(), ENV.servedPlatforms);
}

/**
 * @description Re-adopt tmux sessions and OpenCode SSE streams that
 * outlived the bot process.
 *
 * Plan §10.2 / §13.19 (E1). Runs **before** `bot.launch()` so the first
 * user message in any thread already finds a live adapter session, not
 * a stale "agent not running" reply.
 *
 * A successful re-adopt is SILENT unless the agent kept WORKING during the
 * downtime: {@link postReattachRecap} then posts ONE bounded recap of the
 * missed output (gated on `missedCount`), so nothing produced while the bot was
 * down is lost (the old "session is still alive" notice it replaced only added
 * noise). `opts.quietReattach` governs ONLY the per-topic ERROR notice this
 * scan can still post — the workDir-refused case (the bound folder
 * vanished, so the session can't be re-adopted): held on a hot reload
 * (nodemon swap, sub-threshold downtime — the user didn't notice the
 * blink), shown on a real cold start. The classifier lives in
 * `bootClassifier.ts`; this function only consumes the flag.
 */
async function reattachExistingSessions(
  opts: { quietReattach: boolean } = { quietReattach: false },
): Promise<void> {
  // 0. Rehydrate per-thread adapter choice from state.agents into the
  //    in-memory `threadAdapterNames` map. Without this, every thread
  //    reverts to the default adapter after a restart, so `getThreadAdapter(key)`
  //    would return the wrong adapter even though the *actual* tmux /
  //    opencode session was correctly adopted below. (Review CRITICAL #3.)
  let rehydrated = 0;
  for (const { key } of getServedBindings()) {
    const agent = state.getAgent(key);
    if (!agent?.name) continue;
    try {
      setThreadAdapter(key, agent.name);
      rehydrated += 1;
    } catch (e) {
      // Unknown adapter in state (renamed / removed). Log and move on.
      console.warn(
        `[reattach] cannot rehydrate ${keyToString(key)} (agent=${agent.name}):`,
        e instanceof Error ? e.message : e,
      );
    }
  }
  console.log(`[reattach] rehydrated adapter choice for ${rehydrated} threads`);

  // 1. Claude — tmux sessions. Always resolve the claude adapter directly,
  //    not via `getThreadAdapter(generalKey)`: General may be unbound or
  //    bound to opencode, which would silently skip the entire claude scan
  //    (review CRITICAL #1).
  const claudeAdapter = getAdapter('claude');
  if (claudeAdapter instanceof ClaudeCliAdapter) {
    try {
      const found = getServedConversations(await claudeAdapter.listExistingTmuxSessions(), ENV.servedPlatforms);
      let adopted = 0;
      let killed = 0;
      let reconciled = 0;
      for (const { key, sessionName } of found) {
        // One session's failure (a foreign key, a broken record) must not stop the others being adopted.
        try {
          const binding = state.getBinding(key);
          if (!binding) {
            // No binding at all → genuine orphan, no thread owns it.
            await claudeAdapter.killOrphanTmuxSession(sessionName);
            killed += 1;
            continue;
          }
          // A thread whose resolved backend is json-stream must never re-adopt a
          // stale tmux-claude session — kill it and let the json-stream reattach
          // (2b) own this thread instead.
          if (getThreadAdapterNameRaw(key) === claudeJsonStreamAdapterName) {
            await claudeAdapter.killOrphanTmuxSession(sessionName);
            killed += 1;
            continue;
          }
          let agent = state.getAgent(key);
          // If state and reality disagree (agent missing, or names another
          // adapter, or claudeSessionId is gone), try to reconstruct state
          // from the live tmux argv before declaring the session an orphan.
          // The running tmux session is the source of truth — `state.json`
          // can fall out of sync if the bot crashed mid-write (the 500ms
          // debounce never flushed) or if a previous `switchThreadAdapter`
          // call left a leftover session of the other adapter alive.
          const needsReconcile = !agent || agent.name !== 'claude' || !agent.claudeSessionId;
          if (needsReconcile) {
            const recovered = await claudeAdapter.recoverSessionIdFromTmux(sessionName);
            if (recovered) {
              const patched: { name: string; model?: string; claudeSessionId: string; startedAt?: string } = {
                name: 'claude',
                claudeSessionId: recovered,
              };
              if (agent?.model !== undefined) patched.model = agent.model;
              // Carry the session-start time through the reconcile rebuild so a
              // restart doesn't reset it (a missing one is backfilled below).
              if (agent?.startedAt !== undefined) patched.startedAt = agent.startedAt;
              // Drop the row first so a stale opencodeSessionId doesn't
              // ride along into the new shape (setAgent merges).
              await state.removeAgent(key);
              await state.setAgent(key, patched);
              setThreadAdapter(key, 'claude');
              agent = state.getAgent(key);
              reconciled += 1;
              console.log(`[reattach] reconciled state for ${keyToString(key)} (recovered claudeSessionId=${recovered})`);
            } else {
              await claudeAdapter.killOrphanTmuxSession(sessionName);
              killed += 1;
              continue;
            }
          }
          // After reconcile, agent is always populated with claudeSessionId.
          if (!agent?.claudeSessionId) {
            await claudeAdapter.killOrphanTmuxSession(sessionName);
            killed += 1;
            continue;
          }
          const workDirDecision = getWorkDirStartDecision(key);
          if (!workDirDecision.ok) {
            console.warn(`[reattach] claude ${keyToString(key)} refused: ${workDirDecision.message}`);
            await claudeAdapter.killOrphanTmuxSession(sessionName);
            killed += 1;
            if (!opts.quietReattach) {
              replyToThread(key, workDirDecision.message).catch(() => {});
            }
            continue;
          }
          const workDir = workDirDecision.workDir;
          // Snapshot the persisted watermark BEFORE adopt: the live-advance tracker
          // starts moving it toward EOF the instant the adopted session polls, so a
          // post-adopt read could miss a genuine recap (S1-wiring).
          const preAdoptWatermark = state.getAgent(key)?.seenWatermark ?? null;
          if (await claudeAdapter.adoptExistingTmuxSession(key, sessionName, workDir, agent.claudeSessionId)) {
            adopted += 1;
            // The pane keeps the account it was started with; a changed pick reopens it (idle) or waits for the next start.
            const spawnedConfigDir = claudeAdapter.getSessionClaudeConfigDir(key);
            if (spawnedConfigDir !== undefined && !checkIsSameClaudeConfigDir(spawnedConfigDir, resolveThreadClaudeConfigDir(key))) {
              void applyClaudeProfileToThread(key)
                .then((outcome) => console.log(`[reattach] ${keyToString(key)}: the pane's account profile differs from the topic's pick: ${outcome}`))
                .catch((e) => console.warn(`[reattach] ${keyToString(key)}: moving the pane onto its profile failed:`, e instanceof Error ? e.message : e));
            }
            // Fire-and-forget: the body (a Claude fs read) must not serialize the
            // reattach scan. postReattachRecap swallows its own errors; the `.catch`
            // is defensive.
            void postReattachRecap(
              key,
              claudeAdapter,
              workDir,
              agent.claudeSessionId,
              preAdoptWatermark,
              !opts.quietReattach,
            ).catch(() => {});
          }
        } catch (e) {
          console.warn(`[reattach] claude ${sessionName} failed:`, e instanceof Error ? e.message : e);
        }
      }
      console.log(`[reattach] tmux: adopted ${adopted}, reconciled ${reconciled}, killed ${killed} orphans (quiet=${opts.quietReattach})`);
    } catch (e) {
      console.error('[reattach] tmux scan failed:', e);
    }
  }

  // 2. OpenCode — server-side sessions; resumeSession reconnects SSE.
  //    Resolve the opencode adapter directly: state.agents[key].name === 'opencode'
  //    is the source of truth here, not the (possibly stale) default-fallback
  //    from `getThreadAdapter(key)` (review CRITICAL #2).
  let reopened = 0;
  for (const { key } of getServedBindings()) {
    const agent = state.getAgent(key);
    if (!agent || agent.name !== 'opencode' || !agent.opencodeSessionId) continue;
    const opencodeAdapter = getAdapter(openCodeAdapterName, key);
    if (opencodeAdapter.checkIsActive(key)) continue;
    try {
      const workDirDecision = getWorkDirStartDecision(key);
      if (!workDirDecision.ok) {
        console.warn(`[reattach] opencode ${keyToString(key)} refused: ${workDirDecision.message}`);
        if (!opts.quietReattach) {
          replyToThread(key, workDirDecision.message).catch(() => {});
        }
        continue;
      }
      const workDir = workDirDecision.workDir;
      // Snapshot the persisted watermark BEFORE resume: the live-advance (OpenCode's
      // `session.idle`) starts moving it once the reconnected session settles, so a
      // post-resume read could miss a genuine recap (S1-wiring).
      const preAdoptWatermark = state.getAgent(key)?.seenWatermark ?? null;
      await opencodeAdapter.resumeSession(key, workDir, agent.opencodeSessionId);
      reopened += 1;
      // Fire-and-forget: the body (an OpenCode HTTP GET) must not serialize the
      // reattach scan. postReattachRecap swallows its own errors; the `.catch`
      // is defensive.
      void postReattachRecap(
        key,
        opencodeAdapter,
        workDir,
        agent.opencodeSessionId,
        preAdoptWatermark,
        !opts.quietReattach,
      ).catch(() => {});
    } catch (e) {
      console.warn(`[reattach] opencode ${keyToString(key)} failed:`, e instanceof Error ? e.message : e);
    }
  }
  console.log(`[reattach] opencode: reopened ${reopened} sessions (quiet=${opts.quietReattach})`);

  // 2b. Claude JSON-stream — EXTERNAL tmux-hosted processes (plan
  //     2026-07-05-jsonstream-restart-isolation): like the scrape backend, the
  //     sessions outlive the bot. First ADOPT every live `cjson-*` session —
  //     reopen the FIFO writer and resume the stdout tail from the persisted
  //     line-boundary offset, so everything produced during the downtime
  //     replays through the normal pipeline (which is why an adopt posts NO
  //     recap — the replay IS the delivery) — read only from the boot's
  //     `releaseAdoptedSessions` step on, once the restored state is back. A
  //     session whose thread released its persisted id (`/quit`, `/new`) or
  //     isn't a json-stream thread is an orphan and is killed, never adopted
  //     (locked decision). A bound
  //     json-stream thread with a persisted id but no live process SLEEPS
  //     (lifecycle plan L4): it is NOT re-spawned — its next trigger resumes it
  //     — and it gets the downtime recap read from the transcript alone. An
  //     adopted process keeps the bot-MCP tool list it got at its own start: one
  //     started under an earlier bot build is NOT stopped early — it follows the
  //     normal idle lifecycle (compaction at the idle mark, then the stop, never
  //     while its own work is pending) and the next trigger resumes it with the
  //     current tools (`checkIsAdoptedToolListStale`).
  const claudeJsonAdapter = getAdapter(claudeJsonStreamAdapterName);
  /** The conversations whose process was gone at boot with the agent's own work pending, by key — each told once. */
  const lostWorkFoundAtBoot = new Map<string, { key: SessionKey; lostWork: LostWork }>();
  let jsonAdopted = 0;
  let jsonKilled = 0;
  let jsonSleeping = 0;
  if (claudeJsonAdapter instanceof ClaudeJsonStreamAdapter) {
    try {
      const found = getServedConversations(await claudeJsonAdapter.listExistingTmuxSessions(), ENV.servedPlatforms);
      for (const { key, sessionName } of found) {
        // One session's failure (a foreign key, a broken record) must not stop the others being adopted.
        try {
          const binding = state.getBinding(key);
          const agent = state.getAgent(key);
          // Either json-stream lifecycle owns the same tmux name: the persisted agent name says which instance adopts.
          const ownerAdapter = agent && checkIsJsonStreamBackend(agent.name) ? getAdapter(agent.name) : null;
          if (!binding || !(ownerAdapter instanceof ClaudeJsonStreamAdapter) || !agent?.claudeSessionId) {
            await claudeJsonAdapter.killOrphanTmuxSession(sessionName);
            jsonKilled += 1;
            continue;
          }
          const workDirDecision = getWorkDirStartDecision(key);
          if (!workDirDecision.ok) {
            console.warn(`[reattach] claude-json-stream ${keyToString(key)} refused: ${workDirDecision.message}`);
            await claudeJsonAdapter.killOrphanTmuxSession(sessionName);
            jsonKilled += 1;
            // The vanished-folder notice is a topic message: a tracker conversation (json-stream only, R14)
            // has no topic and hears from its agent through `answer_request` alone (R2).
            if (!opts.quietReattach && checkIsTelegramKey(key)) replyToThread(key, workDirDecision.message).catch(() => {});
            continue;
          }
          if (await ownerAdapter.adoptExistingTmuxSession(
            key, sessionName, workDirDecision.workDir, agent.claudeSessionId, agent.jsonStreamTail ?? null,
          )) {
            jsonAdopted += 1;
            if (ownerAdapter.lifecycle === 'perTurn') {
              // A per-turn process that outlived the bot is stopped as soon as its turn (if any) ends (L5).
              stopAdoptedPerTurnSessionWhenIdle(key, ownerAdapter);
            }
            if (checkIsAdoptedToolListStale({ persistedDigest: agent.mcpToolDigest, currentDigest: botMcpToolDigestReader?.(key) ?? '' })) {
              console.log(`[reattach] ${keyToString(key)}: adopted with a stale tool list; it gets the current tools when it resumes after its idle stop`);
            }
            // The surviving process keeps the account it was spawned with. A switch the user picked while it worked is
            // restored with the adopt and still applies at the end of its turn; any other change of the resolved
            // profile reaches it when it resumes after its idle stop.
            const spawnedConfigDir = ownerAdapter.getSessionClaudeConfigDir(key);
            if (spawnedConfigDir !== undefined && !checkIsSameClaudeConfigDir(spawnedConfigDir, resolveThreadClaudeConfigDir(key))) {
              console.log(`[reattach] ${keyToString(key)}: adopted under profile dir ${spawnedConfigDir ?? 'default'}, the topic now resolves to ${resolveThreadClaudeConfigDir(key) ?? 'default'}`);
            }
          } else {
            // Dead/zombie — adopt cleaned it up itself; the thread sleeps (below)
            // and its next trigger resumes it from the persisted session id — at once
            // when its own work died with it (the agent is told, once the adopts are done).
            jsonKilled += 1;
            const lostWork = takeLostWorkOf(key, ownerAdapter);
            if (lostWork) {
              lostWorkFoundAtBoot.set(keyToString(key), { key, lostWork });
              // Told once: the record it came from drops it (the pass over the sleeping conversations below reads it too).
              if (agent.jsonStreamTail) void state.setJsonStreamTail(key, getTailRecordWithoutPendingWork(agent.jsonStreamTail));
            }
          }
        } catch (e) {
          console.warn(`[reattach] claude-json-stream ${sessionName} failed:`, e instanceof Error ? e.message : e);
        }
      }
    } catch (e) {
      console.error('[reattach] claude-json-stream scan failed:', e);
    }
  }
  for (const { key } of getServedBindings()) {
    const agent = state.getAgent(key);
    if (!agent || !checkIsJsonStreamBackend(agent.name) || !agent.claudeSessionId) continue;
    const ownerAdapter = getAdapter(agent.name);
    if (ownerAdapter.checkIsActive(key)) continue; // adopted above
    // Sleeping (L4): no process is started — the next trigger resumes the conversation. What the agent
    // produced while the bot was down is still recapped, read from the transcript on disk.
    jsonSleeping += 1;
    // A process that died while the bot was down (its tmux session gone with it) left its pending work in the record:
    // the agent is told — once: the record drops it now.
    const goneProcessLostWork = getLostWorkFromTailRecord(agent.jsonStreamTail ?? null, agent.claudeSessionId);
    if (agent.jsonStreamTail && checkHasLostWork(goneProcessLostWork) && !lostWorkFoundAtBoot.has(keyToString(key))) {
      lostWorkFoundAtBoot.set(keyToString(key), { key, lostWork: goneProcessLostWork });
      void state.setJsonStreamTail(key, getTailRecordWithoutPendingWork(agent.jsonStreamTail));
    }
    // A sleeping per-turn session with a compaction due gets its idle timer from the persisted stamps (L-D7).
    if (agent.name === claudePerTurnAdapterName) rearmThreadIdleTimer(key);
    const workDirDecision = getWorkDirStartDecision(key);
    if (!workDirDecision.ok) continue; // a vanished folder is reported when the next trigger tries to resume
    void postReattachRecap(
      key, ownerAdapter, workDirDecision.workDir, agent.claudeSessionId, agent.seenWatermark ?? null, !opts.quietReattach,
    ).catch(() => {});
  }
  console.log(`[reattach] claude-json-stream: adopted ${jsonAdopted}, sleeping ${jsonSleeping}, killed ${jsonKilled} orphans (quiet=${opts.quietReattach})`);
  // Not awaited: a resume must not hold up the rest of the boot (the prompt is buffered while the session starts).
  for (const { key, lostWork } of lostWorkFoundAtBoot.values()) scheduleLostWorkNote(key, lostWork, 'foundDead');

  // 3. Terminal — tmux shells (`term-…`). Like the Claude scan but simpler:
  //    a terminal has no session-id to recover, so adoption keys purely on a
  //    live binding whose agent is `terminal`. The tmux name is derived from
  //    the `SessionKey`. `adoptExistingTmuxSession` itself liveness/zombie-checks
  //    the specific session; a dead/missing one is garbage-collected, never
  //    re-spawned (an explicitly-stopped shell stays gone).
  const terminalAdapter = getAdapter('terminal');
  if (terminalAdapter instanceof TerminalAdapter) {
    try {
      const found = getServedConversations(await terminalAdapter.listExistingTmuxSessions(), ENV.servedPlatforms);
      let adopted = 0;
      let killed = 0;
      for (const { key, sessionName } of found) {
        // One session's failure (a foreign key, a broken record) must not stop the others being adopted.
        try {
          const binding = state.getBinding(key);
          const agent = state.getAgent(key);
          // No binding, or the thread isn't a terminal thread → genuine orphan.
          if (!binding || agent?.name !== 'terminal') {
            await terminalAdapter.killOrphanTmuxSession(sessionName);
            killed += 1;
            continue;
          }
          const workDirDecision = getWorkDirStartDecision(key);
          if (!workDirDecision.ok) {
            console.warn(`[reattach] terminal ${keyToString(key)} refused: ${workDirDecision.message}`);
            await terminalAdapter.killOrphanTmuxSession(sessionName);
            killed += 1;
            if (!opts.quietReattach) {
              replyToThread(key, workDirDecision.message).catch(() => {});
            }
            continue;
          }
          if (await terminalAdapter.adoptExistingTmuxSession(key, sessionName, workDirDecision.workDir)) {
            adopted += 1;
          } else {
            // Adopt failed (zombie pane / vanished) — it killed the session itself.
            killed += 1;
          }
        } catch (e) {
          console.warn(`[reattach] terminal ${sessionName} failed:`, e instanceof Error ? e.message : e);
        }
      }
      console.log(`[reattach] terminal: adopted ${adopted}, killed ${killed} orphans (quiet=${opts.quietReattach})`);
    } catch (e) {
      console.error('[reattach] terminal scan failed:', e);
    }
  }

  // Backfill a session-start timestamp for any reattached session whose agent
  // row predates the `startedAt` field (older state file) or lost it through
  // the claude reconcile rebuild above. NEVER overwrite an existing value — the
  // displayed start date must survive a restart, not reset to boot time. Only
  // active (reattached) threads get one; a dead/idle row is left untouched
  // (its startedAt, if any, still round-trips for a later `/sessions` resume).
  const backfillIso = formatIsoLocalOffset(Date.now());
  for (const { key } of getServedBindings()) {
    const agent = state.getAgent(key);
    if (!agent || agent.startedAt !== undefined) continue;
    let isActive = false;
    try {
      isActive = getThreadAdapter(key).checkIsActive(key);
    } catch {
      // Unknown adapter from a stale binding — nothing reattached, skip.
    }
    if (isActive) await state.setAgentStartedAt(key, backfillIso);
  }
}

/**
 * @description Restore persisted pending interactive questions into the
 * in-memory `pendingQuestions` map so the existing Telegram option buttons
 * work again after a restart (without this the map is lost, the agent's
 * question tool hangs forever, and the buttons go dead — the live bug this
 * fixes). MUST run AFTER {@link reattachExistingSessions} so session activity
 * is known.
 *
 * A persisted question is restored ONLY when its thread's session reattached
 * and is currently active (`adapter.checkIsActive`). Otherwise the question is
 * unreachable — the agent that asked it is gone — so it is dropped from the
 * store, preventing a stale entry from lingering across boots; its message is
 * kept, closed as unanswered, and its pin released. The persisted
 * `messageId` is preserved, so the OLD buttons resolve correctly; the question
 * is never re-posted.
 *
 * A question of a platform this instance does not serve is left as it is (Jira
 * plan J3b, R10): its session was never brought back here, and dropping it would
 * lose it for the instance that does serve it.
 */
function restorePendingQuestions(): void {
  let restored = 0;
  let dropped = 0;
  for (const [keyStr, value] of Object.entries(state.getPendingQuestions())) {
    let key: SessionKey;
    try {
      key = keyFromString(keyStr);
    } catch {
      // Hand-edited / corrupt key (can't come from `keyToString`): skip it,
      // keep booting. Tolerated-and-skipped, like state.ts's own key parsers.
      continue;
    }
    if (!checkIsServedConversation(key, ENV.servedPlatforms)) continue;
    const adapter = getThreadAdapter(key);
    if (adapter.checkIsActive(key)) {
      // Restore-compat (S2): an OLD persisted entry has only `{ data, messageId }`
      // — `answers`/`currentIndex` are undefined and would crash the answer
      // handlers. Migrate to the new shape and re-persist so disk catches up.
      const migrated = migratePendingQuestionState(value);
      setPendingQuestion(key, migrated);
      // The rest of its wait, counted from when it was asked — not a new one.
      armQuestionSetAsideTimer(key);
      restored += 1;
    } else {
      // The agent that asked it is gone, so nobody can answer it: it is closed like any question that ends unanswered —
      // its message stays with the «not answered» note in place of the buttons and its pin is released. The pin map is
      // lost with the restart, so it is seeded from the saved message id for the clear to unpin that message.
      const orphaned = migratePendingQuestionState(value);
      if (orphaned.messageId !== null) questionPinnedMessageId.set(keyStr, orphaned.messageId);
      clearPendingQuestion(key);
      closeCapturedQuestionMessage(key, orphaned.messageId, orphaned.data.questions[orphaned.currentIndex])
        .catch((e) => console.error('[pendingQuestion] closing the dropped question failed:', e));
      dropped += 1;
    }
  }
  console.log(`[reattach] pending questions: restored ${restored}, dropped ${dropped}`);
}

/**
 * @description Boot: the questions the bot set aside keep their buttons while their conversation can still be resumed (a live
 * adopted process, or a sleeping conversation whose id is kept — a late answer wakes it); those of a conversation that was released
 * while the bot was down end as «not answered», their pins released. MUST run AFTER {@link reattachExistingSessions} so session
 * activity is known. A platform this instance does not serve is left alone, like {@link restorePendingQuestions}.
 */
function restoreSetAsideQuestions(): void {
  for (const keyStr of Object.keys(state.getSetAsideQuestions())) {
    let key: SessionKey;
    try {
      key = keyFromString(keyStr);
    } catch {
      continue;
    }
    if (!checkIsServedConversation(key, ENV.servedPlatforms)) continue;
    if (getThreadAdapter(key).checkIsActive(key) || getResumableSessionId(key) !== null) continue;
    closeSetAsideQuestionsInBackground(key);
  }
}

/**
 * @description Bring back the questions the idle compaction re-asked, at boot. One whose conversation can still be
 * resumed (a live adopted process, or a sleeping conversation whose id is kept) gets its buttons working again — a tap
 * wakes it, as before the restart. One whose conversation is gone (released while the bot was down), or beside which a newer
 * question waits already, cannot be answered / must not be: its message is closed as unanswered, never left with buttons that
 * do nothing or that would answer the wrong question, and the saved record is dropped.
 * MUST run AFTER {@link reattachExistingSessions} so session activity is known. A platform this instance does not serve
 * is left alone, like {@link restorePendingQuestions}. A record saved BEFORE its re-ask was posted (`isPosted: false`: the bot
 * stopped during the idle compaction) names the message the question waited in: when the conversation can be resumed the
 * question is asked again now (nobody has had the chance to answer it) and that message says so; otherwise it is closed as
 * unanswered like any other.
 */
function restoreReAskedQuestions(): void {
  for (const [keyStr, saved] of Object.entries(state.getReAskedQuestions())) {
    let key: SessionKey;
    try {
      key = keyFromString(keyStr);
    } catch {
      continue;
    }
    if (!checkIsServedConversation(key, ENV.servedPlatforms)) continue;
    // A question waits already (restored a moment ago, or asked anew by the agent that reattached): the copy's buttons would
    // deliver their label into IT, and a question asked again now would sit beside it. Nor is there anything to deliver a label
    // to once the conversation is gone.
    const isConversationResumable = !pendingQuestions.has(keyStr) && (getThreadAdapter(key).checkIsActive(key) || getResumableSessionId(key) !== null);
    if (isConversationResumable) {
      if (saved.isPosted === false) {
        // The bot stopped between the start of an idle compaction and its re-ask: the question was rejected on the agent's side
        // and nobody has answered it — it is asked again now, and the message it waited in (what is saved) says so.
        reAskInterruptedQuestion(key, saved).catch((e) => console.error('[reAskedQuestion] asking the interrupted question again failed:', e));
      } else {
        restoreReAskedQuestion(key, saved);
      }
      continue;
    }
    // The copy is closed, never brought back; an interrupted question's message ends as unanswered, the one thing known of it.
    closeSavedReAskedQuestion(key, saved);
  }
}

/**
 * @description Re-arm persisted API-error retries (S6) so a pending kick —
 * especially a multi-hour usage-limit wait — survives a bot restart. MUST run
 * AFTER {@link reattachExistingSessions} (and right after
 * {@link restorePendingQuestions}) so each thread's session is already
 * adopted/resumed and the kick lands in a live session.
 *
 * The work is `restoreApiRetryTimers` (`apiRetryKick.ts`): each record re-populates
 * `apiRetryTimers` with one unref'd timer at `fireAt - now` (a past one fires ONE
 * catch-up after a short delay, not in the adopt tick). A saved record means ARMED
 * — a retry whose kick already ran is not in the state file any more — so what is
 * restored here has not fired yet. The arm notice is NOT re-posted (the user saw it
 * before the restart); the `↻ resuming` notice fires when the timer fires.
 *
 * A retry of a platform this instance does not serve is neither armed nor
 * dropped (Jira plan J3b, R10): its kick would start that conversation's session
 * here, under this instance's environment and tmux server.
 */
/**
 * @description Put back the limit probes that fired shortly before this boot (`restoreFiredLimitProbes`,
 * `apiRetryKick.ts`), so the same error on a probe's resume confirms its limit even when this bot reads it. MUST run
 * BEFORE {@link reattachExistingSessions}: an adopted json-stream session replays the error it wrote meanwhile.
 */
function restoreFiredLimitProbesAtBoot(): void {
  const restored = restoreFiredLimitProbes(
    {
      entries: apiRetryTimers,
      now: () => Date.now(),
      isServed: (key) => checkIsServedConversation(key, ENV.servedPlatforms),
      dropRecord: clearSavedFiredLimitProbe,
    },
    state.getLimitProbesFired(),
    retryRecurrenceGraceMs,
  );
  console.log(`[reattach] fired limit probes: restored ${restored}`);
}

function restoreApiRetries(): void {
  const restored = restoreApiRetryTimers(
    {
      entries: apiRetryTimers,
      now: () => Date.now(),
      isServed: (key) => checkIsServedConversation(key, ENV.servedPlatforms),
      fire: (key) => {
        void fireApiRetry(key);
      },
    },
    state.getApiRetries(),
  );
  console.log(`[reattach] api retries: re-armed ${restored}`);
}

/**
 * @description What a json-stream conversation's `stdout.jsonl` says of a limit episode now: the log's identity (ONE stat:
 * size and mtime describe the same instant) and the error it is parked on, with that error's place in the log
 * (`findParkedTerminalError` over the tail — never the whole log). `null` when there is no log; `parked` is `null` when the log
 * is not parked on an error, or its tail could not be read (`tailError` says why).
 */
function readLimitEpisodeEvidence(stdoutFile: string): { log: LimitEpisodeMarker; parked: ParkedTerminalError | null; tailError?: unknown } | null {
  let log: LimitEpisodeMarker;
  try {
    const stat = fs.statSync(stdoutFile);
    log = { sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null; // no stdout log for this thread — nothing a boot could recover
  }
  if (log.sizeBytes === 0) return { log, parked: null };
  try {
    const tailStart = Math.max(0, log.sizeBytes - limitEpisodeTailMaxBytes);
    return { log, parked: findParkedTerminalError(readFileByteRange(stdoutFile, tailStart, log.sizeBytes), tailStart) };
  } catch (tailError) {
    return { log, parked: null, tailError };
  }
}

/**
 * @description Record a json-stream conversation's parked limit error, as the log holds it now, as an episode already handled
 * (`limitEpisodesRecovered`, the marker {@link recoverLimitEpisodesFromDisk} checks). A live wait that ends without its resume —
 * «⏭ Skip once», a give-up, a used-up balance — leaves the error it waited on as the log's last terminal frame, and the next
 * boot's recovery armed it again: only the recovery itself wrote the marker. The marker names that error's place in the log, so
 * the frames a later boot appends after it (its `mcp_status` reply) leave it handled, while a NEW parked error is still recovered.
 */
function markLimitEpisodeSettled(key: SessionKey): void {
  const agent = state.getAgent(key);
  if (!agent || !checkIsJsonStreamBackend(agent.name)) return;
  const { stdoutFile } = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(getDataDir(), key));
  const evidence = readLimitEpisodeEvidence(stdoutFile);
  if (evidence === null) return;
  void state
    .setLimitEpisodeRecovered(key, buildLimitEpisodeMarker(evidence.log, evidence.parked))
    .catch((e) => console.error('[limitRecovery] marker persist failed:', e));
}

/**
 * @description What a conversation whose process is STOPPED (a sleeping per-turn session) weighs, read from its Claude transcript by the
 * session id and work folder the bot persisted — a stopped session has no live adapter state to ask. The idle compaction measures it
 * at its mark, before it decides to resume the session for a compaction. `null` when there is no session id or folder or no transcript.
 */
async function readSleepingConversationContext(key: SessionKey, isBaselineNeeded: boolean): Promise<ThreadContextReading | null> {
  const claudeSessionId = state.getAgent(key)?.claudeSessionId;
  const workDirDecision = getWorkDirStartDecision(key);
  if (!claudeSessionId || !workDirDecision.ok) return null;
  const transcriptPath = getClaudeTranscriptPath(workDirDecision.workDir, claudeSessionId);
  const [lastContextTokens, firstCallContextTokens] = await Promise.all([
    readClaudeContextUsedTokens(transcriptPath),
    isBaselineNeeded ? readClaudeFirstCallContextTokens(transcriptPath) : null,
  ]);
  return { lastContextTokens, firstCallContextTokens };
}

/**
 * @description When the parked `errorText` of a json-stream conversation was written, from its Claude transcript's
 * API-error entry ({@link readTranscriptErrorWrittenAtMs}); `null` when the transcript tail cannot be read or holds no such
 * entry — the recovery then goes by the stdout log's mtime.
 */
function readParkedErrorWrittenAtMs(key: SessionKey, claudeSessionId: string, errorText: string): number | null {
  const workDirDecision = getWorkDirStartDecision(key);
  if (!workDirDecision.ok) return null;
  return readTranscriptErrorWrittenAtMs(getClaudeTranscriptPath(workDirDecision.workDir, claudeSessionId), errorText);
}

/**
 * @description The threads whose limit episode the boot recovery armed and whose adopt is still replaying the downtime tail
 * ({@link handleApiError} leaves the replay's copy of that error alone). An entry lives until the replay is over. The replay
 * cannot come first: an adopted session's output is read only after the boot's restore step (`releaseAdoptedSessions`).
 */
const limitEpisodesOwnedByRecovery = new Set<string>();

/**
 * @description Recover a usage/session-limit episode that ENDED BEFORE this boot
 * and left no armed retry behind — the case {@link restoreApiRetries} cannot help
 * with, because there is nothing persisted to re-arm. It happens whenever the
 * limit wording was not yet recognised when the error landed: the topic is parked
 * on a limit error and a bot update alone would never resume it.
 *
 * JSON-STREAM CLAUDE ONLY (see `utils/limitEpisodeRecovery.ts`): that backend is
 * the one whose evidence outlives the bot — its terminal `result` frame sits at the
 * end of the session's append-only `stdout.jsonl`. Only the TAIL is read
 * ({@link limitEpisodeTailMaxBytes}), never the whole log. A recovered episode goes
 * through {@link handleApiError}, so the notice, the timer, the persistence and the
 * «wait for the reset» gate (`/limits_autoswitch`) behave exactly as for a live error — there is no second
 * arming path to keep in sync.
 *
 * MUST run AFTER {@link restoreApiRetries} so an already-armed thread is visible
 * and skipped. A re-armed episode whose reset time has passed (read against the
 * error's own time) resumes at once: the retry plan clamps the negative delay to
 * zero, and {@link handleApiError} announces no limit for a window that is over.
 *
 * Each arming STAMPS the episode (`state.json` `limitEpisodesRecovered`): the parked
 * error's place in the log and a stamp of its whole `result` line (`buildLimitEpisodeMarker`), so
 * an episode is recovered at most once: «⏭ Skip once», a user takeover and a
 * give-up all clear the armed record while leaving the same trailing error in the
 * log, and hot mode reloads the bot on every code change — without the stamp each
 * reload resurrected the settled wait. The place, not the log's size and mtime:
 * every boot asks an adopted session for its `mcp_status`, whose reply lands in the
 * log AFTER this step, so a stamp of the whole log was out of date by the next boot
 * and each restart re-armed the same parked error.
 *
 * The usage poll of this boot runs beside the reattach, so a recovered UNCONFIRMED
 * wording must not be confirmed by a reading the poll has not re-read or marked stale
 * yet: a reading older than the error proves nothing about it (`episodeWrittenAtMs`,
 * {@link handleUnconfirmedLimit}) — it is probed, and the probe's repeat confirms it.
 */
function recoverLimitEpisodesFromDisk(): void {
  const now = Date.now();
  let recovered = 0;
  for (const { key } of getServedBindings()) {
    const agent = state.getAgent(key);
    if (!agent || !checkIsJsonStreamBackend(agent.name) || !agent.claudeSessionId) continue;
    if (!getAdapter(agent.name).checkIsActive(key)) continue;
    // A topic with auto-continue OFF has nothing to recover — and routing a
    // 12h-old stale error through `handleApiError` would re-post the OFF notice
    // (its dedup is in-memory) after EVERY boot, i.e. on every hot reload.
    if (!state.checkIsAutoContinueOnLimitEnabled(key)) continue;
    const keyStr = keyToString(key);
    const { stdoutFile } = getJsonStreamSessionPaths(resolveJsonStreamSessionDir(getDataDir(), key));

    const evidence = readLimitEpisodeEvidence(stdoutFile);
    if (evidence === null || evidence.log.sizeBytes === 0) continue; // no stdout log for this thread (yet) — nothing to recover
    if (evidence.tailError !== undefined) {
      const reason = evidence.tailError;
      console.warn(`[limitRecovery] ${keyStr}: cannot read stdout tail:`, reason instanceof Error ? reason.message : reason);
      continue;
    }
    const { log, parked } = evidence;
    const errorText = parked?.text ?? null;
    const errorWrittenAtMs = errorText === null ? null : readParkedErrorWrittenAtMs(key, agent.claudeSessionId, errorText);

    const decision = decideLimitEpisodeRecovery({
      errorText,
      errorEndOffset: parked?.endOffset ?? null,
      errorStamp: parked?.stamp ?? null,
      errorWrittenAtMs,
      log,
      handled: state.getLimitEpisodeRecovered(key),
      now,
      hasArmedRetry: apiRetryTimers.has(keyStr),
    });
    if (decision.action === 'skip') {
      if (decision.reason !== 'noError') console.log(`[limitRecovery] ${keyStr}: skipped (${decision.reason})`);
      continue;
    }
    console.log(`[limitRecovery] ${keyStr}: re-arming a limit wait left over from before the restart`);
    // Stamp the episode BEFORE arming: this parked error is now handled, so a later boot must not recover it again even
    // once the armed record is gone («⏭ Skip once», a user takeover, or a give-up all clear it) — nor once frames that are
    // no turn (this very boot's `mcp_status` reply) land after it: the marker names the error's place, not the log's size.
    void state
      .setLimitEpisodeRecovered(key, buildLimitEpisodeMarker(log, parked))
      .catch(e => console.error('[limitRecovery] marker persist failed:', e));
    // This episode is the recovery's alone: the adopt replays the same error once the boot releases its output (after this
    // step), and `handleApiError` leaves that copy out until the replay is over.
    limitEpisodesOwnedByRecovery.add(keyStr);
    void (getAdapter(agent.name).whenAdoptReplayed?.(key) ?? Promise.resolve()).then(() => limitEpisodesOwnedByRecovery.delete(keyStr));
    // A usage reading older than the error proves nothing about it (an unconfirmed wording is probed, not confirmed by it):
    // this boot's usage poll, started before the reattach, may not have re-read the account or marked its reading stale yet.
    const episodeWrittenAtMs = errorWrittenAtMs ?? log.mtimeMs;
    void withThreadLocale(key, () => handleApiError(key, decision.cls, { isRecoveredEpisode: true, episodeWrittenAtMs }));
    recovered += 1;
  }
  if (recovered > 0) console.log(`[reattach] limit episodes: recovered ${recovered}`);
}

/**
 * @description Boot self-heal of the bot's OWN injected MCP server on the Claude
 * side — the mirror of OpenCode's `reconcileSchedulerMcpForActiveSessions`. A
 * json-stream session survives every bot restart, but its MCP client never
 * retries a server it once failed to reach, so a session that was alive across
 * the restart can hold a permanently-`failed` `charness` entry and lose
 * `schedule_*` / `compact_conversation` / `send_file_to_user` /
 * `send_messages_to_user` for the rest of its life. Ask every live session whose
 * backend exposes `healMcpServer` and reconnect the ones that report `failed`.
 *
 * Fire-and-forget per thread (boot must not wait on control round-trips), and
 * QUIET unless something was actually healed or the session did not answer — a
 * line per healthy thread would print the whole list on every hot reload.
 */
function healSchedulerMcpForActiveSessions(): void {
  for (const { key } of getServedBindings()) {
    const agent = state.getAgent(key);
    if (!agent?.name) continue;
    let adapter: AgentAdapter;
    try { adapter = getThreadAdapter(key); }
    catch { continue; } // unknown adapter in state — already reported by reattach
    if (!adapter.healMcpServer || !adapter.checkIsActive(key)) continue;
    const keyStr = keyToString(key);
    void adapter.healMcpServer(key, schedulerMcpServerName, legacySchedulerMcpServerName).then(
      (outcome) => {
        if (outcome === 'healed') {
          console.log(`[scheduler] MCP heal: reconnected ${schedulerMcpServerName} in ${keyStr}`);
        } else if (outcome === 'healedLegacy') {
          console.log(
            `[scheduler] MCP heal: reconnected ${legacySchedulerMcpServerName} in ${keyStr} — the agent started before the rename to ` +
              `${schedulerMcpServerName} and keeps the old tool names until it restarts`,
          );
        } else if (outcome === 'unavailable') {
          console.warn(`[scheduler] MCP heal: ${keyStr} left unhealed — its status ask went unanswered, or the reconnect was refused`);
        }
      },
      (e) => console.warn(`[scheduler] MCP heal failed for ${keyStr}:`, e instanceof Error ? e.message : e),
    );
  }
}

/**
 * @description Injected collaborators for {@link reconcileTransientFrames}, so the
 * boot reconciliation is unit-testable without a live Telegram client or
 * StateStore (mirrors the `deps` seam {@link postReattachRecap} uses). Defaults
 * wire the real bot client + the persist choke point.
 */
export interface ReconcileTransientFramesDeps {
  /** Delete one Telegram message; rejects with Telegram's error when it cannot (Telegraf resolves `true` otherwise). */
  deleteMessage: (chatId: number, messageId: number) => Promise<boolean>;
  /**
   * Replace the thread's `undeletedMessageIds` — the stale ids still to delete — and mirror the live + undeleted ids to disk.
   * Called with every stale id BEFORE the deletes (so the record survives a reattached session persisting its own frames, and a
   * second restart in the middle) and with the ones that must be retried AFTER them.
   */
  setUndeletedMessageIds: (key: SessionKey, messageIds: number[]) => void;
  /** Whether a failed delete is worth another try later ({@link checkIsRetryableTelegramError}). */
  checkIsRetryable: (error: unknown) => boolean;
}

const defaultReconcileTransientFramesDeps: ReconcileTransientFramesDeps = {
  deleteMessage: (chatId, messageId) => bot.telegram.deleteMessage(chatId, messageId),
  setUndeletedMessageIds,
  checkIsRetryable: checkIsRetryableTelegramError,
};

/**
 * @description Delete transient messages left on screen by an exit that did not
 * finish its own cleanup — a crash / SIGKILL (the graceful shutdown sweep never
 * ran) or a sweep whose deletes hit a bad moment: the "✽ working…" / thinking /
 * sub-agent frames and the «transcribing…» voice notes (S2, the crash safety net
 * behind S1). The snapshot MUST be captured BEFORE reattach (see {@link startBot}):
 * a reattached session's frame setters persist the fresh in-memory state and would
 * clobber the live persisted set first. Every snapshot id is stale by definition
 * (the fresh process holds no handle to it; a still-busy reattached session
 * repaints its OWN fresh frame), so deleting is always safe.
 *
 * The stale ids are first parked in the thread's `undeletedMessageIds` (persisted
 * with the live ids), then deleted; a delete that fails for a reason a later try can
 * fix (no answer from Telegram, a 429, a 5xx) KEEPS its id there — the next sweep and
 * the next boot retry it — while a final answer (already gone, too old to delete,
 * refused) settles it. Before, the persisted set was re-synced to the live ids at
 * once and a failed delete was forgotten: the frame stayed in the topic with no
 * record left. Resolves with how many stale ids were settled; never rejects.
 */
export async function reconcileTransientFrames(
  orphaned: Record<string, number[]>,
  deps: ReconcileTransientFramesDeps = defaultReconcileTransientFramesDeps,
): Promise<number> {
  const threads: Array<{ key: SessionKey; ids: number[] }> = [];
  for (const [keyStr, ids] of Object.entries(orphaned)) {
    let key: SessionKey;
    try {
      key = keyFromString(keyStr);
    } catch {
      // Hand-edited / corrupt key (can't come from `keyToString`): skip it,
      // keep booting. Tolerated-and-skipped, like restorePendingQuestions.
      continue;
    }
    deps.setUndeletedMessageIds(key, ids);
    threads.push({ key, ids });
  }
  const settledCounts = await Promise.all(threads.map(async ({ key, ids }) => {
    const keptIds = await deleteTransientMessages(
      ids,
      async (messageId) => { await deps.deleteMessage(getTelegramChatId(key), messageId); },
      deps.checkIsRetryable,
    );
    deps.setUndeletedMessageIds(key, keptIds);
    return ids.length - keptIds.length;
  }));
  const settled = settledCounts.reduce((total, count) => total + count, 0);
  const kept = threads.reduce((total, { ids }) => total + ids.length, 0) - settled;
  if (settled > 0) console.log(`[reattach] transient frames: deleted ${settled} stale`);
  if (kept > 0) console.warn(`[reattach] transient frames: ${kept} could not be deleted now; they stay recorded and are tried again at the next sweep and boot`);
  return settled;
}

/**
 * Bot composition for the reusable file-send service. Every gateway method
 * stays on the existing per-thread FIFO + global pacer + 429 retry/output-trace
 * path through `enqueueSend`; `buildSendExtra` preserves topic routing.
 */
const sendFilesToThread = createSendFilesToThread<SessionKey>({
  resolveTargetAndWorkDir: (threadKeyStr) => {
    let key: SessionKey;
    try {
      key = keyFromString(threadKeyStr);
    } catch {
      return { ok: false, error: `invalid threadKey "${threadKeyStr}"` };
    }

    const decision = getWorkDirStartDecision(key);
    return decision.ok
      ? { ok: true, target: key, workDir: decision.workDir }
      : { ok: false, error: decision.message };
  },
  // An upload may take long by its size and bounds its wait for Telegram's answer itself (`fileSendGateway.ts`).
  executeDelivery: (key, delivery, signal) => enqueueSend(key, delivery, signal, { hasOperationDeadline: false }),
  gateway: createTelegramFileSendGateway({
    sendPhoto: (key, input, caption, signal) =>
      bot.telegram.callApi(
        'sendPhoto',
        {
          chat_id: getTelegramChatId(key),
          photo: input,
          ...buildSendExtra(key, caption !== undefined ? { caption } : {}),
        },
        { signal },
      ),
    sendAnimation: (key, input, caption, signal) =>
      bot.telegram.callApi(
        'sendAnimation',
        {
          chat_id: getTelegramChatId(key),
          animation: input,
          ...buildSendExtra(key, caption !== undefined ? { caption } : {}),
        },
        { signal },
      ),
    sendVideo: (key, input, caption, signal) =>
      bot.telegram.callApi(
        'sendVideo',
        {
          chat_id: getTelegramChatId(key),
          video: input,
          ...buildSendExtra(key, caption !== undefined ? { caption } : {}),
        },
        { signal },
      ),
    sendDocument: (key, input, caption, signal) =>
      bot.telegram.callApi(
        'sendDocument',
        {
          chat_id: getTelegramChatId(key),
          document: input,
          ...buildSendExtra(key, caption !== undefined ? { caption } : {}),
        },
        { signal },
      ),
    sendMediaGroup: (key, mediaGroup, signal) => {
      // Album captions already ride the first media item; group-level extra only
      // carries thread routing.
      return bot.telegram.callApi(
        'sendMediaGroup',
        {
          chat_id: getTelegramChatId(key),
          media: mediaGroup,
          ...buildSendExtra(key, {}),
        },
        { signal },
      );
    },
  }),
  recordMessageIds: (key, messageIds) => state.pushMessageIds(key, messageIds),
});

/**
 * @description Land what the agent streamed before a call it just made — the text its backend still batches (or has written and
 * the bot has not read yet) and the output the topic still debounces or is sending — so what the call posts lands BELOW it.
 * The sender of `answer_request` and `send_messages_to_user` and the question path run it first.
 */
async function landStreamedOutputOfThread(key: SessionKey): Promise<void> {
  // The text may still sit in the adapter's own batch window (or unread in its output log): it has to reach the output queue
  // before that queue is landed.
  getThreadAdapter(key).flushPendingOutput?.(key);
  await getOutboundFor(key).finalize(key);
}

/**
 * Discrete-message sender behind `send_messages_to_user`. Each message is sent as
 * its OWN permanent message through `replyChunkWithFallback` (HTML-first with a
 * plain-text fallback), which paces via the global `enqueueSend` and records the
 * id for `/clear` — but does NOT touch the streaming edit-in-place state, so a
 * later agent reply is unaffected. Ordering holds because each chunk is awaited
 * before the next is enqueued.
 */
const sendMessagesToThread = createSendMessagesToThread<SessionKey>({
  resolveTarget: (threadKeyStr) => {
    try {
      return { ok: true, target: keyFromString(threadKeyStr) };
    } catch {
      return { ok: false, error: `invalid threadKey "${threadKeyStr}"` };
    }
  },
  sendChunk: async (key, chunk) => {
    const outcome = await replyChunkDetailed(key, renderAgentHtml(chunk), chunk);
    if (outcome.kind === 'unknown') throw new MessageDeliveryUnknownError();
    return outcome.kind === 'sent' ? outcome.messageId : null;
  },
  // Reuse the SAME secure file-send pipeline as `send_file_to_user` for an
  // attachment item — no second pipeline, no duplicated path-safety.
  sendFiles: sendFilesToThread,
  splitMessage,
  maxMessageLength: MAX_MESSAGE_LEN,
  measureRendered: (chunk) => renderAgentHtml(chunk).length,
  landStreamedOutput: landStreamedOutputOfThread,
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Requests — answer sinks and the wake-up engine's view of a session
//
//  The core (`requests/`) decides; these are the bot primitives it acts through.
//  Telegram is the only platform this process answers on so far.
// ═══════════════════════════════════════════════════════════════════════════════

/** The localized alert text per reason (the operator reads it in the topic). */
const requestAlertTextKeys: Readonly<Record<RequestAlertReason, string>> = {
  silentTurns: 'requests.alert.notAnsweringNotice',
  wakeCap: 'requests.alert.notAnsweringNotice',
  wakeFailed: 'requests.alert.unreachableNotice',
};

/**
 * @name ConnectorConversationHooks
 * @description What a connector is told about its own conversations by the core,
 * routed by `key.platform` (the core never parses a key). Telegram needs none.
 */
interface ConnectorConversationHooks {
  /** The request ledger's word on a request's prompt (Jira prompt context C4). */
  onPromptSettled: (key: SessionKey, requestId: string, outcome: RequestPromptOutcome) => void;
  /** The conversation's agent lost what it was told: a fresh session started, or a compaction completed (C6). */
  onContextReset: (key: SessionKey, reason: string) => void;
}

/** The conversation hooks of the platforms this process serves that have any. */
function createConnectorConversationHooks(jiraConnector: JiraConnector | null): ReadonlyMap<PlatformId, ConnectorConversationHooks> {
  const hooks = new Map<PlatformId, ConnectorConversationHooks>();
  if (jiraConnector) {
    hooks.set('jira', {
      onPromptSettled: (key, requestId, outcome) => jiraConnector.onPromptSettled(key, requestId, outcome),
      onContextReset: (key, reason) => jiraConnector.onContextReset(key, reason),
    });
  }
  return hooks;
}

/** Built at boot, once the connectors are prepared; empty until then (and for a Telegram-only instance). */
let connectorConversationHooks: ReadonlyMap<PlatformId, ConnectorConversationHooks> = new Map();

/**
 * @description Tell the conversation's connector its agent's context is gone (C6):
 * a fresh session, or a completed compaction. NOT an idle stop, a resume or a
 * restart — the conversation survives those. Distinct from
 * {@link clearThreadContextMarker}, which a stop clears too.
 */
function noteConversationContextReset(key: SessionKey, reason: string): void {
  // A completed compaction or a fresh session: the agent forgot the board too (D20), and the picture of the accounts' limits.
  noteTodoFreshContext(key);
  // The accounts note's inbox first (see `clearThreadContextMarker`): a note the hook took before the compaction is recorded, then forgotten.
  withdrawAccountsInbox(key);
  state.clearLimitNoteFingerprint(key);
  connectorConversationHooks.get(key.platform)?.onContextReset(key, reason);
}

/**
 * @description Build the answer sinks of the platforms this process serves.
 * Built once at boot and shared by `answer_request`, the wake-up alerts and the
 * alert release on close, so all three speak to the same sink.
 */
function createAnswerSinks(jiraAnswerSink: AnswerSink | null): AnswerSinks {
  const sinks = new Map<PlatformId, AnswerSink>([
    ['telegram', createTelegramAnswerSink({
      sendMessages: sendMessagesToThread,
      postAlert: (key, requestId, reason) =>
        withThreadLocale(key, () => replyToThread(key, t(requestAlertTextKeys[reason], { requestId }))),
      // An answer's pin and the alert's pin must notify: the operator runs topics muted and a pin is what pierces that.
      pinMessage: (key, messageId) => pinMessageQuiet(key, messageId, { disableNotification: false }),
      unpinMessage: (key, messageId) => unpinMessageQuiet(key, messageId),
      getAnswerPinMessageId: (key) => state.getAnswerPinMessageId(key),
      setAnswerPinMessageId: (key, messageId) => state.setAnswerPinMessageId(key, messageId),
    })],
  ]);
  // Jira answers are comments on the issue (Jira plan J6); the sink comes with the lazily loaded connector.
  if (jiraAnswerSink) sinks.set('jira', jiraAnswerSink);
  return sinks;
}

/**
 * @description The session a wake-up goes into: the conversation's own, resumed by
 * the ensure when it sleeps (L-D4). A tracker request whose prompt never reached
 * the agent — its post failed before any session came up (R28), or the resume
 * failed — gets a session started the way its post starts one: the wake-up
 * carries the whole request, so nothing the new session lacks is lost. A
 * reminder never starts one: a fresh session would not know what it reminds of.
 * A topic's wake-ups only ever resume.
 */
async function prepareRequestWakeUpSession(key: SessionKey, message: WakeUpMessage, fallbackAdapterName: string | undefined): Promise<boolean> {
  const isFreshStartAllowed = !checkIsTelegramKey(key) && message.isRequestPrompt;
  const ensured = await ensureAgentSession(key, { fallbackAdapterName, isResumeOnly: !isFreshStartAllowed });
  // A start still under way is not ready: a forward now would not reach it — the next retry will.
  return ensured.ok && getThreadAdapter(key).checkIsActive(key);
}

/**
 * @description Remind the agent of an open request inside its own session. Not a
 * request: it carries the open request's id and goes through the ordinary
 * prompt path (the engine only wakes an idle session, so nothing is interrupted),
 * marked as a reminder so a wedge recovery keeps replaying the request's prompt.
 */
async function forwardRequestWakeUp(key: SessionKey, _request: OpenRequestState, message: WakeUpMessage): Promise<void> {
  // The request's own prompt re-posted (R21) counts as that prompt, not a reminder.
  const outcome = await forwardPromptToAgent(key, getThreadAdapter(key), message.text, undefined, {
    isRequestReminder: !message.isRequestPrompt,
    lostWorkTelling: message.isAnswerOptional === true ? 'watchHeld' : 'plain',
  });
  // A wake that waited for an adopted session's replay and then found no session reached no agent: a failed wake (a post retry later,
  // the backstop for a restart wake, else `wakeFailed`), never a delivered one whose turn the engine would watch (review 21, own pass).
  if (outcome === 'noSession') throw new Error(noSessionForPostError);
}

/**
 * @description Remind the agent, in its own session, of what it wrote after its
 * final answer (`answerTail.ts`). Resumes a stopped session, never starts a new
 * one; marked as a reminder so a wedge recovery keeps replaying the real prompt.
 */
async function remindAnswerTail(key: SessionKey, text: string): Promise<boolean> {
  const ensured = await ensureAgentSession(key, { isResumeOnly: true });
  if (!ensured.ok || !getThreadAdapter(key).checkIsActive(key)) return false;
  // `false` when it waited for an adopted session's replay and then found no session (review 21, own pass).
  return (await forwardPromptToAgent(key, getThreadAdapter(key), text, undefined, { isRequestReminder: true })) !== 'noSession';
}

/**
 * @description How a conversation's session stands right now (`requests/sessionTurnProbe.ts`) — the one probe the
 * wake-up engine and the todo reminder both poll.
 */
const probeThreadTurn = createSessionTurnProbe({
  getAdapter: getThreadAdapter,
  checkHasPendingQuestion: (keyString) => pendingQuestions.has(keyString),
  checkHasQuestionPin: (keyString) => questionPinnedMessageId.has(keyString),
  checkIsCompacting: (keyString) => threadsCompacting.has(keyString),
  getApiRetryTimer: (keyString) => apiRetryTimers.get(keyString)?.timer,
  checkIsWedgeRecoveryInFlight: (keyString) => wedgeRecoveriesInFlight.has(keyString),
  checkIsRetryKickInFlight: (keyString) => apiRetryKicksInFlight.has(keyString),
  checkIsApiErrorInHandling: (keyString) => apiErrorsInHandling.has(keyString),
  checkIsSessionStarting: (keyString) => startupPromptBuffer.checkIsStarting(keyString),
  checkIsReplayingBufferedPrompts: (keyString) => startupPromptBuffer.checkIsReplaying(keyString),
  serializeKey: keyToString,
});

/**
 * @description The todo list's standalone reminder (D11 form b): a technical prompt, posted only into a live session
 * that is idle right now — never a resume, never an interrupt (`postToIdleSession`). It opens no request and is never
 * replayed; in a Jira conversation it is no hand-over and nothing of its turn reaches the issue (D58).
 */
async function postTodoReminder(key: SessionKey, text: string): Promise<boolean> {
  const adapter = getThreadAdapter(key);
  // A reminder dropped after an adopt replay (the session was no longer live and idle) was not posted.
  let isDropped = false;
  const isPosted = await postToIdleSession({
    checkIsIdle: () => adapter.checkIsActive(key) && !(adapter.checkIsBusy?.(key) ?? false),
    forward: async () => { isDropped = (await forwardPromptToAgent(key, adapter, text, undefined, { isTechnicalPrompt: true })) === 'dropped'; },
  });
  return isPosted && !isDropped;
}

/**
 * @description The person interrupted the turn (`/esc` and its aliases, `/c`): the conversation goes on, but its open requests close
 * silently and nothing wakes them. A command that ends or replaces the conversation closes them through
 * {@link cancelEndingConversationRequests} instead, which tells a person whose words were never read. Safe before the engine exists
 * (early boot).
 */
function cancelConversationRequest(key: SessionKey): void {
  void requestWakeUpEngine?.cancelConversation(key).catch((e) =>
    console.warn(`[requests] cancelling the request of ${keyToString(key)} failed:`, e instanceof Error ? e.message : e),
  );
}

/**
 * @description A command that ends or replaces the conversation — `/new`, the `/resume` pick, `/quit`, leaving the folder, each `/quitall`
 * topic, a move across backends, a start onto another agent or a shell (`switchThreadAdapter`) — closes its open requests, and a person
 * whose words the agent never took in is told: nobody reads them (review 25 #3; one rule for every such command, review 26 #2). A request
 * the agent took in closes in silence: its words are in the conversation it had. «Taken in» is the persisted mark or what the live process
 * says NOW (`readPromptsReachedOrHeld`, read synchronously here — call it before the command stops the process — or handed in by a command
 * that reads it earlier: the `/resume` pick ahead of the resume that replaces the process, a bridged move ahead of its bridge, so the
 * reading and the bridge describe the same moment): the mark lags until a settle or the 10-second poll (review 26 #1, review 27 nit 5).
 * Three prompts are not told here, so each person is told once: one waiting in a window — that window's drop tells it; one on its way to
 * its write ({@link personPromptsInDelivery}) — its own route refuses it, also once this command is over, since its request is closed here
 * ({@link personPromptsEndedInDelivery}, marked at this call; review 27 #1, review 28 nit 4); and one whose drop is already being told
 * (`personDropsBeingTold`). Fire and forget. An interrupt keeps {@link cancelConversationRequest}'s silent close.
 */
function cancelEndingConversationRequests(key: SessionKey, reachedOrHeld?: ReadonlySet<string>): void {
  const engine = requestWakeUpEngine;
  if (!engine) return;
  // Not the cancel's to tell: what the live process took in or a window holds, and a person's prompt on its way to its write (review 27 #1)
  // — which its own route refuses, even once this command is over, since the cancel closes its request (review 28 nit 4).
  const promptsReachedOrHeld = new Set([...(reachedOrHeld ?? engine.readPromptsReachedOrHeld(key)), ...personPromptsInDelivery.keys()]);
  for (const [requestId, conversationKey] of personPromptsInDelivery) {
    if (conversationKey === keyToString(key)) personPromptsEndedInDelivery.add(requestId);
  }
  void (async () => {
    const unreadRequestIds = (await engine.cancelConversation(key, promptsReachedOrHeld)).filter((requestId) => !personDropsBeingTold.has(requestId));
    // A topic line: a tracker conversation never moves to another agent (its fallback stays within Claude).
    if (unreadRequestIds.length === 0 || !checkIsTelegramKey(key)) return;
    console.warn(`[requests] ${keyToString(key)}: the conversation ended before its agent read ${unreadRequestIds.join(', ')}; the requests are closed and the topic told`);
    await withThreadLocale(key, () => replyToThread(key, t('agent.queued_prompt_dropped_by_command')));
  })().catch((e) =>
    console.warn(`[requests] cancelling the requests of ${keyToString(key)} as its conversation ends failed:`, e instanceof Error ? e.message : e),
  );
}

/**
 * @name SchedulerWiringDeps
 * @description What the bot MCP server needs from the boot that `wireScheduler`
 * cannot build itself: the request ledger behind `answer_request` and the gate
 * that opens once the boot re-attached the surviving sessions.
 */
interface SchedulerWiringDeps {
  requestLedger: RequestLedger;
  answerSinks: AnswerSinks;
  /** The Jira connector, when this instance serves Jira: its attachment tool is offered to Jira sessions (C10). */
  jiraConnector: JiraConnector | null;
  whenSessionsRestored: () => Promise<void>;
}

/**
 * @description How a prompt is posted into a conversation's session — the deps of
 * {@link postToSession}, shared by the scheduler's fire and the Jira connector's
 * requests (Jira plan J5, D21). The forward opens no request: a Jira request arrives with its request open and its header in the
 * text, and a scheduled run meets a topic's requests through the scheduler's own topic ports ({@link forwardScheduledRun},
 * {@link forwardTopicSchedulerRequestRun}).
 */
function createSessionPostDeps(): PostToSessionDeps {
  return {
    holdForLimitResume: (conversationKey, text, heldText) => holdPromptForLimitResume(keyFromString(conversationKey), text, heldText),
    checkBusy: (conversationKey) => {
      const key = keyFromString(conversationKey);
      return getThreadAdapter(key).checkIsBusy?.(key) ?? false;
    },
    ensureSession: async (conversationKey, fallbackAdapterName) => {
      const result = await ensureAgentSession(keyFromString(conversationKey), { fallbackAdapterName });
      if (result.ok) return { ok: true, isFresh: result.isFresh };
      // A post may start fresh, so the resume-only reasons cannot occur here; a resume that failed
      // continued into a fresh start, whose failure is what a post reports.
      const reason = result.reason === 'nothing-to-resume' || result.reason === 'resume-failed' ? 'start-failed' : result.reason;
      return { ok: false, reason };
    },
    forwardPrompt: async (conversationKey, text) => {
      // A prompt that waited for the session's start counts only once it reached it (a replay whose write failed is a failed post), and
      // one whose session went to sleep before the write with nothing to wake fails the post: no turn will take it.
      await deliverPromptToSession((onBufferedSettled) => deliverPostPrompt(keyFromString(conversationKey), text, onBufferedSettled, { isAccountsNoteCarrier: true }));
    },
    // The watches whose turn ended are settled before the post picks a request and builds its text; the reminders they decided, and the
    // ones handed to the post while it waited, are delivered after the post's own write (`requests/README.md` § Turn starts).
    settleEndedTurns: (conversationKey) => requestWakeUpEngine?.settleEndedTurnsForPost(keyFromString(conversationKey)) ?? Promise.resolve(deliverNoSettledWakes),
    notePostInFlight: (conversationKey) => requestWakeUpEngine?.notePostInFlight(keyFromString(conversationKey)) ?? deliverNoSettledWakes,
    // A command that ends or replaces the conversation runs: the post waits for it to be over, then goes to what follows — in a move,
    // after the bridge its own ensure would otherwise overtake (review 26 #5).
    waitForConversationChange: (conversationKey) => conversationEndings.waitForMessagesAccepted(conversationKey),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * @description A bot-made post's write: the last await before EACH routing of it waits while a command ends or replaces the
 * conversation (`ConversationEndings.waitForMessagesAccepted`, handed to the route as `waitBeforeRoute`) — before the first routing, and
 * again after a wake brought the conversation back or an adopt replay was waited out, with only synchronous code between each wait and
 * its routing. The post's earlier waits (`postToSession`) come before its ensures; after them a topic fire still queues behind the
 * topic's previous fire, may open the scheduler's request, or wakes the conversation — a move that began meanwhile would otherwise get
 * the prompt written into the backend it leaves, past the bridge it already built, and the run lost while recorded as delivered (review 27
 * nit 2, review 28 nit 2). A scheduled run's `headerRequest` — the request its header names, and the conversation's refusal serial when
 * that request was picked — is refused at a routing whose serial moved and whose request is closed (mini-review of round 28, #3; of round
 * 29, #2).
 */
function deliverPostPrompt(
  key: SessionKey,
  text: string,
  onBufferedSettled: BufferedPromptSettled,
  options: PromptDeliveryOptions = {},
  headerRequest: ScheduledRunHeaderRequest | null = null,
): Promise<PromptDelivery> {
  const conversationKey = keyToString(key);
  return deliverPromptOrBuffer(key, text, onBufferedSettled, {
    ...options,
    waitBeforeRoute: async () => {
      await conversationEndings.waitForMessagesAccepted(conversationKey);
      // A command ran since the pick — during this wait, or one that began and ended between two routings (an adopt replay's wait, a
      // wake's notice) — and closed the request this run's header names: written now, the agent that follows would read a request it
      // cannot answer, in a turn nothing watches. Refused before it routes; the fire picks again.
      if (headerRequest !== null && checkIsHeaderRequestClosedByCommand(conversationKey, headerRequest)) {
        throw new ScheduledRunTargetClosedError(headerRequest.requestId);
      }
    },
  });
}

/**
 * @name ScheduledRunHeaderRequest
 * @description The request a scheduled run's header names, and the conversation's refusal serial
 * (`ConversationEndings.readRefusalSerial`) read when that request was picked.
 */
interface ScheduledRunHeaderRequest {
  requestId: string;
  refusalSerialAtPick: number;
}

/**
 * @description The header's request of a Telegram topic's scheduled run, with the refusal serial read at its pick (by default now: call it
 * synchronously with the pick). A tracker conversation stays out (`null`): it never takes a refusal, a move across backends being a
 * topic's only.
 */
function getScheduledRunHeaderRequest(
  key: SessionKey,
  requestId: string | null,
  refusalSerialAtPick = conversationEndings.readRefusalSerial(keyToString(key)),
): ScheduledRunHeaderRequest | null {
  if (requestId === null || !checkIsTelegramKey(key)) return null;
  return { requestId, refusalSerialAtPick };
}

/** @description Whether a command ran since the header's request was picked and that request is closed now. */
function checkIsHeaderRequestClosedByCommand(conversationKey: string, headerRequest: ScheduledRunHeaderRequest): boolean {
  return conversationEndings.readRefusalSerial(conversationKey) !== headerRequest.refusalSerialAtPick
    && topicRequestLedger?.getOpenRequestById(headerRequest.requestId) === undefined;
}

/**
 * @description Write a scheduled run's prompt into a conversation's session and watch the turn it starts as the scheduled run of
 * the request it RIDES (`ridden`; `null` when none is open — a tracker's — so no turn is watched): a Jira issue's open request, or a
 * topic's job request or scheduler's request, told whether the fire's job is one of that request's own (`isRequestJob`). It goes through
 * the buffer-or-forward unit and opens no request: the request it rides owes the answer (`scheduler/scheduledRunTarget.ts`). A prompt
 * that never reached the agent — its window dropped it, or it found no session and nothing to wake — fails the post, as every session
 * post does: its run records the error, and a check's failure wake clears `isCheckFailing` so its next failing run wakes the agent again
 * (review 21 #2). No turn is watched for it.
 */
async function forwardScheduledRun(conversationKey: string, text: string, ridden: RiddenRequest | null): Promise<void> {
  const key = keyFromString(conversationKey);
  // Read in the tick of the pick (the caller picked `ridden` and called here with no await between).
  const headerRequest = getScheduledRunHeaderRequest(key, ridden?.requestId ?? null);
  // A tracker fire whose ridden request owes nothing, or with none open: its header says when to answer, so a lost-work note riding it
  // defers to it and claims no watch (a comment notifies the requester and the issue's watchers). A topic keeps its own resume and wording.
  const lostWorkTelling: LostWorkTelling = !checkIsTelegramKey(key) && ridden?.isAnswerOwed !== true ? 'runHeader' : 'plain';
  // A prompt that waited for the session's start counts only once it reached it: a replay whose write failed is a failed post, and so
  // is one that found no session. It fails before any watch is made.
  await deliverPromptToSession((onBufferedSettled) => deliverPostPrompt(key, text, onBufferedSettled, { isAccountsNoteCarrier: true, lostWorkTelling }, headerRequest));
  if (ridden !== null) {
    await requestWakeUpEngine?.trackForwardedTurn(key, ridden.requestId, { isRequestPrompt: false, isScheduledRun: true, isRequestJob: ridden.isRequestJob });
  }
}

/**
 * @description A topic's scheduled run with no request to ride (`pickTopicRunTarget` → `ownRequest`): open the scheduler's request
 * (S7, the scheduler's requester — it replaces only one the bot gave up on), forward the prompt behind its header and settle it as
 * the request's own scheduled run — the turn is tracked as one. A prompt that never reached the agent (its window dropped it — an adopt
 * replay's re-route's too —, it found no session, or its write failed) closes the request nobody was told about and fails the post, as
 * {@link forwardScheduledRun} does (review 21 #2).
 */
async function forwardTopicSchedulerRequestRun(conversationKey: string, text: string): Promise<void> {
  const key = keyFromString(conversationKey);
  // Read at the pick, ahead of the open: a command during the open's flush closes the request it opens, and counts.
  const refusalSerialAtPick = conversationEndings.readRefusalSerial(conversationKey);
  const opening = await openTopicRequest(key, text, { source: 'scheduledRun', requesterId: scheduledRunRequester });
  const buffered = createBufferedOutcome();
  const headerRequest = getScheduledRunHeaderRequest(key, opening.requestId, refusalSerialAtPick);
  let delivery: PromptDelivery;
  try {
    delivery = await deliverPostPrompt(key, `${opening.header}${text}`, buffered.settle, { isAccountsNoteCarrier: true }, headerRequest);
  } catch (error) {
    // The post failed before it could say where the prompt went: a write that failed, or a prompt an adopt replay's re-route buffered and
    // its window dropped. The scheduler's request nobody was told about closes as one that found no session. A request a command closed
    // (the header's own, refused before the routing) is closed already.
    if (!(error instanceof ScheduledRunTargetClosedError)) await settleTopicRequestAfterDelivery(key, opening, 'noSession');
    throw error;
  }
  // A prompt that waited for the session's start counts only once it reached it, and only then is its turn watched (a watch made in
  // the window would wait for good if the window dropped it). Dropped, the scheduler's request nobody was told about closes like one
  // that found no session, and the post fails.
  if (delivery === 'buffered' && (await buffered.getOutcome()) === 'dropped') {
    await settleTopicRequestAfterDelivery(key, opening, 'noSession');
    throw new Error(bufferedPromptDroppedError);
  }
  await settleTopicRequestAfterDelivery(key, { ...opening, isScheduledRun: true }, delivery);
  // Closed by the settle when no session was left to take the prompt: the post fails, not read as delivered.
  if (delivery === 'noSession') throw new Error(noSessionForPostError);
}

/**
 * @description Construct the scheduler stack (S8): run ledger → delivery (thin
 * lambdas over the bot's existing send/session functions) → timer engine
 * (assigned to the module-level {@link schedulerEngine}) → the bot-owned MCP
 * server handle (NOT started — the caller starts it and wires the injection
 * with the actually-bound port). Lives outside `startBot` only for readability;
 * it captures the same module-level state the rest of bot.ts uses.
 */
function wireScheduler(wiring: SchedulerWiringDeps): SchedulerMcpHandle {
  const { jiraConnector } = wiring;
  const ledger = new RunLedger();
  const delivery = createScheduleDelivery({
    ...createSessionPostDeps(),
    ...checkStatusLinePorts,
    // A scheduled fire and a check alert are ordinary silent output; a folded detail (the prompt, a check's output) goes
    // in an expandable quotation. Only a reminder is sent as it is, and pinned.
    announce: (threadKeyStr, text, options) => {
      const key = keyFromString(threadKeyStr);
      const extra = options?.isSilent ? { disable_notification: true } : {};
      if (options?.foldedDetail === undefined) return replyToThread(key, text, extra);
      // If Telegram ever rejects the markup, the retry is the same words as plain text — never the tags shown literally.
      const foldedMessage = buildFoldedMessage(text, options.foldedDetail);
      return replyToThread(key, foldedMessage.html, { ...extra, parse_mode: 'HTML' }, { plainFallbackText: foldedMessage.plain });
    },
    // The only scheduler pin left: a reminder, which pierces a muted topic on purpose.
    pin: async (threadKeyStr, messageId) => {
      const key = keyFromString(threadKeyStr);
      await enqueueSend(
        key,
        () => bot.telegram.pinChatMessage(getTelegramChatId(key), messageId, { disable_notification: false }),
      );
    },
    unpinMessages: unpinThreadMessages,
    runCheck: async (threadKeyStr, command, timeoutMs) => {
      const decision = resolveBoundWorkDir(ENV.workRoot, state.getBinding(keyFromString(threadKeyStr)));
      if (decision.kind !== 'proceed') return null;
      // A check runs what an agent wrote, and its output is posted into the topic: never with the bot's own secrets.
      return runCheckCommand({ command, cwd: decision.workDir, timeoutMs, env: getChildProcessEnvironment() });
    },
    setCheckFailing: async (jobId, isFailing) => {
      const record = state.getSchedules()[jobId];
      if (!record) return;
      await state.upsertSchedule({ ...record, isCheckFailing: isFailing, updatedAt: new Date().toISOString() });
      await state.flush();
    },
    clearAlertPins: (jobId, releasedMessageIds) => clearCheckAlertPins(state, jobId, releasedMessageIds),
    removeJob: async (jobId) => {
      await removeScheduleCompletely(getScheduleRemovalPorts(), jobId);
    },
    checkIsStatusShown: (threadKeyStr) => {
      const key = keyFromString(threadKeyStr);
      return checkIsCheckStatusShown({ isTelegram: checkIsTelegramKey(key), view: state.getDisplayPrefs(key).view });
    },
    // The status line is the bot's own message: silent (a heartbeat must never notify) and never pinned. Nothing here reaches an agent.
    postStatus: (threadKeyStr, text) => replyToThread(keyFromString(threadKeyStr), text, { disable_notification: true }),
    readWorkerActivity: async (threadKeyStr, runDir) => {
      const decision = resolveBoundWorkDir(ENV.workRoot, state.getBinding(keyFromString(threadKeyStr)));
      // A relative run directory is read from the bound folder, like a check command's working directory.
      return decision.kind === 'proceed' ? readWorkerActivity(path.resolve(decision.workDir, runDir)) : null;
    },
    statusIntervalOverrideMs: ENV.testTimings.checkStatusIntervalMs,
    // A topic whose view has requests: a fire rides the job's request or the scheduler's, and opens the scheduler's only when there is
    // none to ride (`scheduler/scheduledRunTarget.ts`).
    topicRun: {
      getRequestView: (threadKeyStr) => {
        const key = keyFromString(threadKeyStr);
        if (!checkIsTelegramKey(key)) return null;
        const { view } = state.getDisplayPrefs(key);
        return checkAreRequestsEnabled(view) ? { isPlainTextHidden: !checkIsStreamShown(view) } : null;
      },
      listOpenRequests: (threadKeyStr) => wiring.requestLedger.listOpenRequestsOf(keyFromString(threadKeyStr)),
      forwardRun: forwardScheduledRun,
      forwardOwnRequestRun: forwardTopicSchedulerRequestRun,
    },
    // A Jira issue's fires post nothing there and ride the open request (`scheduler/scheduledRunTarget.ts`).
    ...(jiraConnector
      ? {
        trackerRun: {
          describeConversation: (threadKeyStr: string) => {
            const key = keyFromString(threadKeyStr);
            return key.platform === 'jira' ? jiraConnector.describeConversation(key) : null;
          },
          listOpenRequests: (threadKeyStr: string) => wiring.requestLedger.listOpenRequestsOf(keyFromString(threadKeyStr)),
          forwardRun: forwardScheduledRun,
          fallbackAdapterName: jiraConnector.adapterName,
        },
      }
      : {}),
  });

  /**
   * The engine's deliver callback: the S4 pipeline plus the S8 unbound-pause
   * policy — a fire that hits an unbound topic parks the job (paused +
   * disarmed + one notice) instead of failing forever on every occurrence.
   * The engine's bookkeeping sees the paused record and leaves it disarmed.
   */
  const deliver = async (job: ScheduleRecord, fireContext: FireContext): Promise<DeliveryOutcome> => {
    const key = keyFromString(job.threadKey);
    const outcome = await withThreadLocale(key, () => delivery(job, fireContext));
    if (outcome.status === 'failed' && outcome.error === unboundDeliveryError) {
      await state.setSchedulePaused(job.id, true, 'unbound');
      schedulerEngine?.disarmJob(job.id);
      // The bot posts nothing on an issue: a tracker conversation's pause is a log line, and its jobs resume with its next usable bind.
      if (checkIsTelegramKey(key)) await withThreadLocale(key, () => replyToThread(key, t('schedule.pausedUnbound', { count: 1 }))).catch(() => {});
      else console.log(`[scheduler] job ${job.id} of ${job.threadKey} paused: its folder is not usable; it resumes when a request finds the folder usable again`);
    }
    return outcome;
  };

  schedulerEngine = createSchedulerEngine({
    store: state,
    ledger,
    deliver,
    now: () => Date.now(),
  });

  return createSchedulerMcpServer({
    store: state,
    armJob: (record) => schedulerEngine?.armJob(record),
    disarmJob: (jobId) => schedulerEngine?.disarmJob(jobId),
    getThreadsForDirectory: (directory) =>
      // A `dir:` scope is an OpenCode registration, which serves Telegram topics only:
      // an issue of another platform bound to the same folder is never in it.
      getThreadKeysForDirectory(getTelegramConversations(state.listBindings()), ENV.workRoot, directory),
    getThreadAdapterName: (threadKeyStr) => {
      const key = keyFromString(threadKeyStr);
      return getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name;
    },
    unpinMessages: unpinThreadMessages,
    // A cancelled check's status line goes through the same best-effort delete the delivery uses.
    deleteMessage: checkStatusLinePorts.deleteMessage,
    // Routed through the outbound seam: the agent-facing file tool is a
    // connector delivery, not a direct call into the Telegram send pipeline.
    // The MCP surface is string-keyed (its `threadKey` arrives as text), so the
    // decode happens here; an unrecognised string never named a conversation
    // and falls through to the file service, which owns that error's wording.
    sendFilesToThread: (threadKeyString, request) => {
      const key = tryKeyFromString(threadKeyString);
      return key === null
        ? sendFilesToThread(threadKeyString, request)
        : getOutboundFor(key).deliverFile(key, request);
    },
    sendMessagesToThread,
    compactConversation: (threadKeyStr) => armDeferredCompaction(keyFromString(threadKeyStr)),
    listClaudeProfiles: listClaudeProfilesForAgent,
    // The accounts note (`limitNotes/`): the send tools' results carry it, and the two calls that mark a conversation as launching workers record it.
    takeLimitNoteForSend: (threadKeyStr) => {
      const key = tryKeyFromString(threadKeyStr);
      return key === null ? null : getLimitNotes().takeSendResultNote(key);
    },
    noteLimitProfilesCall: (threadKeyStr) => {
      const key = tryKeyFromString(threadKeyStr);
      if (key === null) return;
      // The agent looks now: a reminder still waiting in its inbox is stale before it is read — the hook runs after this tool's result —
      // so it is withdrawn (a file the hook already took is recorded first), then the look is recorded over it.
      withdrawAccountsInbox(key);
      getLimitNotes().noteProfilesCall(key);
    },
    noteLimitWorkerWatch: (threadKeyStr) => {
      const key = tryKeyFromString(threadKeyStr);
      if (key !== null) getLimitNotes().noteWorkerWatch(key);
    },
    // The request a job is armed under (`ScheduleRecord.requestId`): the one the agent works on — the request whose forward started the
    // running turn (the scheduler's request too, when its fire did); the scheduler's request is passed over only where no turn tells.
    getArmingRequestId: (threadKeyStr) => {
      const key = tryKeyFromString(threadKeyStr);
      if (key === null) return undefined;
      return requestWakeUpEngine?.getArmingRequestIdOf(key) ?? pickRequestToArmUnder(wiring.requestLedger.listOpenRequestsOf(key), []);
    },
    getRemoteRunRunnerLines: () => getRunnerSummaryLines(),
    // A refused tool call leaves one line in the bounded diagnostic log (agent-diag.log): the SDK refuses before the bot sees it.
    logDiagnostic: appendDiagLog,
    ...(jiraConnector
      ? {
        fetchJiraAttachment: (threadKeyStr: string, attachmentId: string) => jiraConnector.fetchAttachment(keyFromString(threadKeyStr), attachmentId),
        // Through the issue's outbound, like a topic's file send: the agent-facing tool is a connector delivery.
        sendJiraFiles: (threadKeyStr: string, request: OutboundFileRequest) => {
          const key = keyFromString(threadKeyStr);
          return getOutboundFor(key).deliverFile(key, request);
        },
      }
      : {}),
    // Read per request: General can turn the shared lists off, and the tools go with them.
    get todos() {
      return readTodoSettings().isEnabled
        ? {
          update: (threadKeyStr: string, args: TodoUpdateArgs) => getTodoTools().update(keyFromString(threadKeyStr), args),
          read: (threadKeyStr: string, args: TodoReadArgs) => getTodoTools().read(keyFromString(threadKeyStr), args),
        }
        : undefined;
    },
    answerRequest: (args) => answerRequest({
      ledger: wiring.requestLedger,
      answerSinks: wiring.answerSinks,
      onAnswerDelivered: (key, requestId, kind) => requestWakeUpEngine?.noteAnswerDelivered(key, requestId, kind),
      getFinalAnswerNote: (key, requestCreatedAt) => (readTodoSettings().isEnabled ? getTodoRegistry().getFinalAnswerNote(key, requestCreatedAt) : null),
    }, args),
    whenSessionsRestored: wiring.whenSessionsRestored,
    getSecret: () => state.getSchedulerMcpSecret(),
    // Reuse the port persisted from a prior boot (env override wins) so the
    // `charness` registrations injected into agent sessions keep pointing at
    // a live port across restarts instead of orphaning on a fresh ephemeral one.
    port: resolveSchedulerMcpPort(getSchedulerMcpPort(), state.getPersistedSchedulerMcpPort()),
  });
}

/**
 * @description Resolve the bot's admin rights in the paired group, or `null`
 * when it is not an administrator / the rights cannot be read. A bot can never
 * be a group `creator`, so only `administrator` carries the three permission
 * flags (mirrors the `/doctor` probe). Best-effort — any failure yields `null`,
 * which the readiness report treats as all three rights missing.
 */
async function resolveBotAdminRights(
  groupId: number,
  botUserId: number,
): Promise<BotAdminRights | null> {
  try {
    const member = await bot.telegram.getChatMember(groupId, botUserId);
    if (member.status !== 'administrator') return null;
    return {
      manageTopics: !!member.can_manage_topics,
      pin: !!member.can_pin_messages,
      delete: !!member.can_delete_messages,
    };
  } catch (e) {
    console.warn('[startup-status] getChatMember failed:', e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * @description The General topic the bot speaks to the operator in (the updater, the native-Windows notice): the paired group's
 * General when a group is paired, else the owner's DM General (`null` when neither exists — a Jira-only instance has no
 * Telegram to say anything in).
 */
function getOperatorGeneralKey(): SessionKey | null {
  const groupId = getAllowedGroupId();
  if (groupId !== null) return makeTelegramKey(groupId, GENERAL_THREAD_ID);
  const ownerUserId = getOwnerUserId();
  return Number.isFinite(ownerUserId) ? makeTelegramKey(ownerUserId, DM_GENERAL_THREAD_ID) : null;
}

/** How the bot is named to the operator: its `@username`, else the host it runs on. */
function getBotLabel(): string {
  return bot.botInfo?.username === undefined ? os.hostname() : `@${bot.botInfo.username}`;
}

/** The operator's private chat to message them in (`resolveOperatorPrivateChatKey`); `null` when none would do. */
function getOperatorPrivateChatKey(): SessionKey | null {
  return resolveOperatorPrivateChatKey({ isDmSurfaceActive: checkIsDmSurfaceActive(), ownerUserId: getOwnerUserId(), generalKey: getOperatorGeneralKey() });
}

/**
 * @description Say an update message in General, worded in that chat's language: pinned when it asks the operator to act, with
 * the install tap (the version printed on the button is the version it installs) when it offers one. A failed send or pin is
 * logged — the updater never fails because Telegram did.
 */
async function postUpdateMessageToGeneral(message: UpdateMessage): Promise<void> {
  if (!ENV.isTelegramServed) return;
  const generalKey = getOperatorGeneralKey();
  if (generalKey === null) {
    console.log(`[update] no General topic to post "${message.kind}" in`);
    return;
  }
  const rendered = withThreadLocale(generalKey, () => renderUpdateMessage(message, (code, vars) => t(code, vars)));
  const extra =
    rendered.buttons.length > 0
      ? Markup.inlineKeyboard(rendered.buttons.map((button) => [Markup.button.callback(button.label, button.callbackData)]))
      : {};
  const messageId = await replyToThread(generalKey, rendered.text, extra);
  if (messageId !== null && rendered.pin) await pinMessageQuiet(generalKey, messageId, { disableNotification: false });
}

/**
 * @description Whether the bot may be restarted now, from what it knows: no agent working in any bound topic (`checkIsWorking`, else
 * `checkIsBusy`), no input an adapter has not taken in, nothing held in the startup buffer, no sign-in, no in-memory wizard or pasted
 * key, and no human message within the quiet period. A sleeping or idle-but-alive session does not count: it survives the restart.
 */
function getUpdateIdleVerdict(isUserRequested: boolean): IdleVerdict {
  const keys = getServedBindings().map(({ key }) => key);
  const isAnyAgentWorking = keys.some((key) => {
    const adapter = getThreadAdapter(key);
    return adapter.checkIsWorking ? adapter.checkIsWorking(key) : adapter.checkIsBusy?.(key) === true;
  });
  return getIdleVerdict({
    isAnyAgentWorking,
    hasUnconsumedInput: keys.some((key) => getThreadAdapter(key).checkHasUnconsumedInput?.(key) === true),
    hasBufferedStartupPrompt: startupPromptBuffer.checkIsAnyPending(),
    isSignInRunning: checkIsAnyLoginInProgress(),
    isWizardOpen:
      reminderWizards.size > 0 ||
      awaitingFolderName.size > 0 ||
      awaitingModelSelection.size > 0 ||
      awaitingSessionSelection.size > 0 ||
      pendingProviderConnects.size > 0 ||
      checkIsAnySttInputAwaited(),
    lastHumanMessageAt: lastHumanInboundAt,
    now: Date.now(),
    quietMs: quietPeriodMs,
    isUserRequested,
  });
}

/**
 * @description Boot-time readiness status (plan 2026-07-12): on startup tell the
 * owner whether the bot can process messages, or list the setup steps still
 * missing. Delivery target depends on readiness (`resolveStartupTargets`): the
 * "✅ Ready" status is owner-DM-ONLY (`OWNER_USER_ID`) — it is pure noise in the
 * shared group, so it NEVER falls back to General; no owner DM ⇒ nothing is sent
 * (log only). The actionable NOT-READY checklist tries the owner DM first, then
 * falls back to the paired group's General topic. Cold start always sends; a hot
 * reload stays silent when fully ready (no spam on frequent rebuilds).
 * Best-effort: any send failure is logged, never thrown into the boot path.
 */
async function sendStartupStatus(isHotReload: boolean): Promise<void> {
  const groupId = getAllowedGroupId();
  const ownerUserId = getOwnerUserId();
  const ownerSet = Number.isFinite(ownerUserId);

  const botUserId = bot.botInfo?.id ?? (await bot.telegram.getMe()).id;
  const botRights =
    groupId !== null ? await resolveBotAdminRights(groupId, botUserId) : null;
  const hasBinding =
    groupId !== null &&
    getTelegramConversations(state.listBindings()).some(({ key }) => getTelegramChatId(key) === groupId);
  const availableAgents = (['claude', 'opencode'] as const).filter((name) =>
    checkIsInstalled(name),
  );

  // When the owner is unset we fall back to General up front; a SET-but-unopened
  // owner DM surfaces later as a 403 at send time. `usedGeneralFallback` only
  // feeds the `optional_owner` hint, which itself requires `ownerSet` false — so
  // the text is identical whether it lands in the owner DM or General.
  const facts: ReadinessFacts = {
    groupPaired: groupId !== null,
    botRights,
    hasBinding,
    availableAgents,
    hasSpeechEngine: getResolvedSttSettings().engines.length > 0,
    ownerSet,
    usedGeneralFallback: !ownerSet,
  };
  const report = buildReadinessReport(facts);

  if (!checkShouldSendStartupStatus({ isHotReload, isReady: report.isReady })) {
    console.log(`[startup-status] hot reload + ready → skipping status message`);
    return;
  }

  const ownerKey: SessionKey | null = ownerSet
    ? makeTelegramKey(ownerUserId, DM_GENERAL_THREAD_ID)
    : null;
  const generalKey: SessionKey | null =
    groupId !== null ? makeTelegramKey(groupId, GENERAL_THREAD_ID) : null;

  const trySend = async (key: SessionKey): Promise<boolean> => {
    const text = withThreadLocale(key, () =>
      buildStartupStatusText(report, (code, opts) => t(code, opts)),
    );
    try {
      await bot.telegram.sendMessage(getTelegramChatId(key), text);
      return true;
    } catch (e) {
      console.warn(
        `[startup-status] send to ${keyToString(key)} failed:`,
        e instanceof Error ? e.message : e,
      );
      return false;
    }
  };

  // Ready → owner DM only (never General); not-ready → owner then General.
  const targets = resolveStartupTargets(report.isReady, ownerKey !== null, generalKey !== null);
  if (targets.length === 0) {
    // Reachable two ways: a READY status with no owner DM (never goes to General),
    // or a NOT-READY status on a bot with neither an owner DM nor a paired group.
    console.log(
      report.isReady
        ? '[startup-status] ready + no owner DM → not delivered (log only)'
        : '[startup-status] not ready + no reachable surface → not delivered (log only)',
    );
    return;
  }

  const keyByTarget: Record<StartupTarget, SessionKey | null> = {
    owner: ownerKey,
    general: generalKey,
  };
  for (const target of targets) {
    const key = keyByTarget[target];
    if (!key) continue; // resolveStartupTargets already filtered to available surfaces
    if (target === 'owner') {
      console.log(`[startup-status] sending (ready=${report.isReady}) to owner DM ${ownerUserId}`);
    } else {
      console.log(`[startup-status] sending (ready=${report.isReady}) to group General ${groupId}`);
    }
    if (await trySend(key)) return;
    if (target === 'owner') console.log('[startup-status] owner DM unreachable');
  }
  console.warn('[startup-status] no reachable target — status not delivered');
}

/**
 * @description On native Windows, say once per cold start in General which features do not work there and point to WSL2,
 * worded in that chat's language. Best-effort like the readiness status: no General topic to speak in is not an error (the
 * console line already said it), and a failed send is logged by the send path.
 */
async function postNativeWindowsNoticeToGeneral(isHotReload: boolean): Promise<void> {
  const generalKey = getOperatorGeneralKey();
  if (generalKey === null) return;
  const text = withThreadLocale(generalKey, () => getNativeWindowsGeneralNotice({ platform: process.platform, isHotReload }, t));
  if (text === null) return;
  await replyToThread(generalKey, text);
}

/**
 * @description Load and prepare the Jira connector, or end the start: a broken
 * config, a token of another account or an unknown trigger status is fatal, with
 * every reason on its own line (values never printed).
 */
async function prepareJiraConnectorOrExit(): Promise<JiraConnector> {
  const { prepareJiraConnector, JiraConnectorStartError } = await import('./connectors/jira/connector');
  try {
    return await prepareJiraConnector({
      dataDir: path.dirname(state.stateFilePath),
      workRoot: ENV.workRoot,
      openCodeUrl: process.env.OPENCODE_URL,
      pollIntervalMsOverride: ENV.testTimings.jiraPollIntervalMs,
    });
  } catch (error) {
    const reasons = error instanceof JiraConnectorStartError ? error.reasons : [error instanceof Error ? error.message : String(error)];
    for (const reason of reasons) console.error(`[startup] Jira connector: ${reason}`);
    process.exit(1);
  }
}

/**
 * @description What the Jira connector opens and posts requests with (Jira plan
 * J5): the issue's binding, the request ledger, and the shared session post —
 * after which the wake-up engine watches the turn the request started.
 */
function createJiraSessionDeps(requestLedger: RequestLedger, slots: TaskAgentSlots, adapterName: string): Parameters<JiraConnector['start']>[0] {
  // D5: one conversation per issue — a session that sleeps between requests is resumed by the ensure (L-D4).
  const sessionPostDeps = createSessionPostDeps();
  return {
    slots,
    bindConversation: async (key, folder) => {
      if (state.getBinding(key)?.subdir !== folder) await state.setBinding(key, folder);
      // A fire that found no usable folder paused its job; a request that finds it usable resumes it, as `/bind` does in a topic.
      if (resolveBoundWorkDir(ENV.workRoot, state.getBinding(key)).kind === 'proceed') {
        await resumeTrackerSchedulesOnRebind(key).catch((e) => console.warn(`[scheduler] resume-on-rebind failed for ${keyToString(key)}:`, e));
      }
    },
    createRequest: (key, origin, createPrompt) => requestLedger.createRequest(key, origin, { createPrompt }),
    listOpenRequests: (key) => requestLedger.listOpenRequestsOf(key),
    listRequestWindows: (key) => requestLedger.listRequestWindowsOf(key),
    // A request is the issue's "user message" (L-D5): posting it restarts the idle countdown, like a topic's message does. An issue
    // update (a comment for an open hand-over request) opens no request: the turn it starts is that request's.
    ...createTrackerTurnPoster({
      post: (key, prompt, options) => postToSession(sessionPostDeps, keyToString(key), prompt, adapterName, options),
      notePersonActivity,
      getEngine: () => requestWakeUpEngine,
    }),
  };
}

export async function startBot(): Promise<void> {
  console.log('');
  console.log('=================================');
  console.log('  Charness Bot (multi-thread) starting...');
  console.log('=================================');
  console.log('Access:           forum-group admins/creator (live, cached)');
  console.log(`Work root:        ${ENV.workRoot}`);
  console.log(`Default Claude backend: ${getDefaultClaudeBackendName()}`);
  console.log(`Available agents: ${getAvailableAdapters().map(a => a.name).join(', ')}`);

  // 1. State store. The `[startup] DATA_DIR=` shape is load-bearing: the
  // docs/troubleshooting.md's two-instances section tells the operator to compare this
  // exact line across instances.
  state = await getStateStore({ saveDebounceMs: ENV.testTimings.stateSaveDebounceMs });
  // A watched worker created, ended or paused, a question set aside or closed: the topic's name follows, and the banner's worker part
  // with it (the banner skips an unchanged text).
  state.setStatusSourceChangeListener((key) => {
    topicIndicator.requestRefresh(key);
    if (ENV.isTelegramServed && checkIsTelegramKey(key)) {
      updatePinnedStatus(key).catch((error) => console.warn(`[pinned] refresh after a schedule change in ${keyToString(key)} failed:`, error));
    }
  });
  console.log(`[startup] DATA_DIR=${path.dirname(state.stateFilePath)}`);
  // R13: before anything reads, rewrites or acts on the state, it must hold only
  // conversations of the platforms this instance serves.
  const unservedStateError = getUnservedStateError(getPersistedConversations(state), ENV.servedPlatforms);
  if (unservedStateError) {
    console.error(`[startup] ${unservedStateError}`);
    process.exit(1);
  }

  // 1a. Apply the operator's timezone to the PROCESS, right after the store
  //     loads and before anything reads a clock. Assigning `process.env.TZ`
  //     re-bases `Date`/`Intl`, so every host-local render downstream (cron fire
  //     times, "missed at", `/timestamps`, schedule descriptions) speaks the
  //     operator's zone with no per-call-site threading. Nothing stored ⇒ the
  //     environment is left exactly as launched.
  applyProcessTimezone(state.getTimezone());
  console.log(`Timezone:         ${getEffectiveTimezone(state.getTimezone())} (host: ${getHostTimezone()})`);

  // 1a''. The voice settings (`stt.json`): the old env keys move into it once,
  //     before the first voice note or the readiness check reads the chain.
  sttRuntime.init();

  // 1a'. The Jira connector (Jira plan J5), loaded only when CONNECTORS lists it
  //     (R20: a Telegram-only instance never loads its code). Prepared BEFORE the
  //     answer sinks (its comments are the jira sink, J6) and the session boot
  //     phase: its launch defaults (R15) must apply to a session resumed during
  //     reattach, and a broken setup stops the start with every reason at once.
  //     It starts polling once the sessions are restored.
  // Every Claude spawn from here on reads the conversation's account profile (`/account`).
  registerClaudeConfigDirReader(resolveThreadClaudeConfigDir);
  registerOpenCodeProfileReader((key) => getOpenCodeProfile(resolveDataDir(), state.getAgent(key)?.openCodeProfileId));
  setOpenCodeAccountLabelReader((id) => getOpenCodeProfile(resolveDataDir(), id)?.label);
  // The «Bot skills» switch (`/bot_skills`): every agent start, the OpenCode server's start and the bot MCP's instructions read it.
  setBotSkillsReader(botSkillsReader);
  // A Claude launch of a conversation the bot compacts on idle holds back the CLI's own early compaction (`/compact_on_idle`).
  setIdleCompactionReader((key) => state.checkIsCompactOnIdleEnabled(key));
  // Every screen that names a Claude account shows its display name (`/accounts` ✏️), read live off the registry.
  setClaudeProfileLabelReader(() => state.getAllClaudeProfileInfos());
  // The flags the CLI's and OpenCode's own compactions read for `/compact_self_review` follow the saved settings from the start.
  syncAllCompactSelfReviewFlags();
  registerClaudeRateLimitSink(onClaudeRateLimitEvent);
  registerClaudeTurnCostSink(onClaudeTurnCost);
  if (ENV.testTimings.openCodeServerUpBudgetMs !== undefined) registerOpenCodeServerUpBudgetMs(ENV.testTimings.openCodeServerUpBudgetMs);
  // The usage cache: a first poll now (off the boot path), then the timer.
  claudeUsageRefresher.start();
  void claudeUsageRefresher.refreshAll();
  // The daily recheck of API accounts marked used up (`utils/claudeApiCreditRecheck.ts`): a pass now — a day may have passed while the bot was down — then the timer.
  startClaudeApiCreditRechecks(claudeApiCreditRecheckPorts, ENV.testTimings.creditRecheckPollMs ?? claudeApiCreditRecheckPollMs);

  const jiraConnector = ENV.servedPlatforms.has('jira') ? await prepareJiraConnectorOrExit() : null;
  todoJiraConversations = jiraConnector;
  // The operator issue plays General's part for the alerts only the operator can act on (a Claude account signed out).
  operatorAlertChannels = jiraConnector?.operatorChannel ? [jiraConnector.operatorChannel] : [];
  if (jiraConnector) {
    jiraFileSender = (key, request) => jiraConnector.sendFiles(key, request);
    const { launchDefaults } = jiraConnector;
    registerSessionLaunchDefaultsReader((key) => (key.platform === 'jira' ? launchDefaults : null));
  }

  // 1b. Request ledger: index the closed-request history and reconcile the open
  //     set BEFORE the bot MCP server starts serving (step 5). A session that
  //     survived the restart may call a tool the moment the server listens, and
  //     a request looked up in a not-yet-loaded history would be refused as an
  //     unknown id. An unreadable history file fails the boot loudly.
  //     The answer sinks are built here, once: `answer_request`, the wake-up
  //     alerts and the release of an alert when its request closes all share them.
  const answerSinks = createAnswerSinks(jiraConnector?.answerSink ?? null);
  connectorConversationHooks = createConnectorConversationHooks(jiraConnector);
  const requestLedger = new RequestLedger({
    store: state,
    releaseAlert: (alert) => releaseRequestAlert(answerSinks, alert),
    onRequestCreated: (key) => announceLimitWaitToNewRequest(key),
    // C4: a connector counts what a prompt carried as sent only once its agent took it in.
    onPromptSettled: (key, requestId, outcome) => connectorConversationHooks.get(key.platform)?.onPromptSettled(key, requestId, outcome),
    // D10: a closed hand-over may free a task-agent slot for a waiting issue.
    onRequestClosed: (record) => taskAgentSlots?.noteRequestClosed(record),
    // D10: a request the wake-up engine gave up on no longer holds a slot either.
    onRequestWakeStopped: (_key, request) => taskAgentSlots?.noteRequestWakeStopped(request),
  });
  await requestLedger.load();
  const slots = new TaskAgentSlots({
    getMaxConcurrent: () => readTaskAgentLimit(taskAgentLimitSources).maxConcurrent,
    ledger: requestLedger,
    store: state,
  });
  // A place held for a connector this process no longer serves could never start, and would hold up the others.
  slots.dropUnserved((key) => checkIsServedConversation(key, ENV.servedPlatforms));
  taskAgentSlots = slots;
  topicRequestLedger = requestLedger;
  // The wake-up engine (S4) watches the turns requests start. It is created now
  // but started only once the sessions are restored (its sweep reads them).
  requestWakeUpEngine = new RequestWakeUpEngine({
    ledger: requestLedger,
    probeTurn: probeThreadTurn,
    refreshProcessState: (key) => getThreadAdapter(key).refreshWorkingState?.(key),
    prepareWakeUpSession: (key, message) =>
      prepareRequestWakeUpSession(key, message, key.platform === 'jira' ? jiraConnector?.adapterName : undefined),
    forwardWakeUp: forwardRequestWakeUp,
    deliverAlert: async (key, request, reason) => {
      const lookup = getAnswerSink(answerSinks, key);
      const result = lookup.ok
        ? await lookup.sink.deliverAlert(key, { requestId: request.id, reason, origin: request.origin })
        : lookup;
      if (!result.ok) console.warn(`[requests] alert for ${request.id} not delivered: ${result.error}`);
      return result.ok ? (result.alertRef ?? null) : null;
    },
    backstopMs: getRequestBackstopMs(process.env.REQUEST_BACKSTOP_MINUTES),
    restartWakeStaggerMs: ENV.testTimings.requestRestartWakeStaggerMs,
    // The stamp of the lost-work cooldown: a conversation woken after a restart is not woken so again within it.
    noteRestartWakeDelivered: (key) => {
      void state.setLostWorkResumedAt(key, Date.now());
    },
    pollIntervalMs: ENV.testTimings.requestTurnPollMs,
    sweepIntervalMs: ENV.testTimings.requestSweepIntervalMs,
    firstPostRetryDelayMs: ENV.testTimings.requestFirstPostRetryDelayMs,
    progressFollowUpMs: ENV.testTimings.progressFollowUpMs,
    // A request waits for its schedule while a job armed under it counts (`requests/scheduleWait.ts`): read when a decision is made.
    getScheduleWait: (key, request) => getRequestScheduleWait(state.getThreadSchedules(key), request),
    // A tracker issue is never reminded on a clock: a progress note with nothing armed under it gets one nudge, the next stall the give-up.
    getWakeUpRules: (key) => (checkIsTelegramKey(key) ? 'topic' : 'tracker'),
    // Only a Telegram topic in the answers-only view hides the stream from someone who expects to see the work.
    checkIsAnswerTailWatched: (key) => checkIsTelegramKey(key) && !checkIsStreamShown(state.getDisplayPrefs(key).view),
    remindAnswerTail,
  });
  requestLimitWaitAnswerDeps = { ledger: requestLedger, engine: requestWakeUpEngine, answerSinks };
  // The todo list's staleness reminder (D10–D12) polls the same turns; started once the sessions are restored.
  todoReminderEngine = new TodoReminderEngine({
    registry: getTodoRegistry(),
    listConversations: () => state.listBindings().map(({ key }) => key),
    probeTurn: probeThreadTurn,
    getGate: (key) => ({
      hasOpenRequest: requestLedger.listOpenRequestsOf(key).length > 0,
      isStoppingAfterTurn: getThreadAdapter(key).name === claudePerTurnAdapterName,
      isAnswerTailFollowed: requestWakeUpEngine?.checkIsAnswerTailFollowed(key) ?? false,
      ...getConversationAccountState(key),
    }),
    getIntervalMs: getTodoReminderIntervalMsNow,
    checkIsEnabled: () => readTodoSettings().isEnabled,
    postReminder: postTodoReminder,
    midTurn: getTodoMidTurn(),
    pollIntervalMs: ENV.testTimings.todoReminderPollMs,
  });
  // The accounts note's mid-turn delivery polls the same turns, for Claude on the json-stream host only (`limitNotes/engine.ts`).
  limitNotesEngine = new LimitNotesEngine({
    listConversations: () => state.listBindings().map(({ key }) => key),
    getClaudeSessionId: (key) => {
      const adapterName = getThreadAdapterNameRaw(key) ?? state.getAgent(key)?.name;
      return adapterName !== undefined && checkIsJsonStreamBackend(adapterName) ? getResumableSessionId(key) : null;
    },
    probeTurn: probeThreadTurn,
    notes: getLimitNotes(),
    inbox: getMidTurnInbox(),
    pollIntervalMs: ENV.testTimings.limitNoteEnginePollMs,
  });
  getMidTurnInbox().clearAll();
  warmTodoProjects();

  // Snapshot the persisted transient status-frame ids (S2) NOW, before reattach
  // can run any frame-id setter. A reattached session's first frame lifecycle
  // call persists the FRESH (all-null) in-memory state and would otherwise
  // clobber this crash-recovery set to empty before `reconcileTransientFrames`
  // reads it. Captured into a local so the orphans survive that clobber.
  const orphanedTransientFrames = state.getTransientFrames();

  // Seed the output-trace toggle from persisted state so a `/trace` setting
  // survives a hot rebuild mid-debug (the writer state lives in outputTrace.ts).
  setTraceConfig(state.getTraceConfig());

  // 1.5. Boot classification — hot reload vs cold start. Read the gap to
  //      the last persisted heartbeat BEFORE we stamp a fresh one
  //      (otherwise the comparison would always be against ourselves and
  //      every boot would look like a hot reload). `null` means "no
  //      heartbeat ever recorded" → conservative cold-start default.
  const downtimeMs = state.getDowntimeMs();
  const bootMode = classifyBoot(downtimeMs);
  console.log(
    `Boot mode:        ${bootMode.isHotReload ? 'HOT RELOAD' : 'COLD START'} ` +
      `(downtime=${downtimeMs === null ? 'unknown' : `${downtimeMs}ms`})`,
  );
  const nativeWindowsConsoleLine = getNativeWindowsConsoleLine(process.platform, t);
  if (nativeWindowsConsoleLine) console.warn(nativeWindowsConsoleLine);
  console.log(`Chat mode:        ${getChatMode()}`);
  // In `both`, the DM surface only lights up when an OWNER_USER_ID is set;
  // otherwise the instance serves the group only. Surface that explicitly so an
  // operator who expected DM to work knows why it is silent (the default `both`).
  if (getChatMode() === 'both' && ENV.isDmSurfaceInert) {
    console.log(
      'DM surface:       INERT (no OWNER_USER_ID set — group-only; set OWNER_USER_ID to enable the owner DM)',
    );
  }

  // 1a. Adopt a previously auto-paired group id (unless env locks one).
  if (!isGroupLockedByEnv && effectiveGroupId === null) {
    effectiveGroupId = state.getPairedGroupId();
  }
  console.log(
    `Allowed group:    ${
      getAllowedGroupId() ??
        '(pairing mode — add the bot to your forum supergroup and send a message)'
    }`,
  );
  if (state.wasCorruptedOnLoad()) {
    console.warn(
      `[startup] previous state.json was corrupted; archived to ${state.getCorruptedArchivePath()}`,
    );
    // Best-effort notice into General once the bot is up — only if we
    // already know the group (skipped while still in pairing mode).
    const groupId = getAllowedGroupId();
    if (groupId !== null) {
      setImmediate(() => {
        const generalKey: SessionKey = makeTelegramKey(groupId, GENERAL_THREAD_ID);
        withThreadLocale(generalKey, () => replyToThread(generalKey, t('error.state.corrupted'))).catch(() => {});
      });
    }
  }
  const legacyBackup = state.getLegacyMigrationPath();
  if (legacyBackup) {
    console.log(`[startup] legacy message-ids file archived to ${legacyBackup}`);
  }

  // 2. Wire adapter events.
  // Every handler below is a Telegram one; `dispatchAdapterEvent` is the ONE gate
  // that gives a conversation of another platform only its request-side handling
  // (Jira connector plan J2b, R2 — the routing table is unit-tested per event).
  const noteTurnOutput = (key: SessionKey): void => {
    // Output means a turn is under way — the wake-up engine's busy-onset signal, and the todo reminder's.
    requestWakeUpEngine?.noteAgentOutput(key);
    todoReminderEngine?.noteAgentOutput(key);
    // …and the topic's name shows it: an agent that went wrong is no longer stuck once a turn runs.
    topicsStuckUntilNextTurn.delete(keyToString(key));
    topicIndicator.requestRefresh(key);
  };
  registerAdapterEventHandlers({
    onOutput: (key, output, meta) => dispatchAdapterEvent(key, 'output', () => {
      noteTurnOutput(key);
      // The agent's own text, counted in the tail after its final answer — not a sub-agent's, a
      // compaction summary, a block the bot made (resume context, retry notice), a spinner burst or an API error.
      if (checkIsAgentProseOutput(output, meta) && !checkIsProgressChunk(output) && classifyAgentApiError(output, Date.now()) === null) {
        requestWakeUpEngine?.noteAnswerTailOutput(key);
      }
      void withThreadLocale(key, () => handleAgentOutput(key, output, meta));
    }, () => {
      noteTurnOutput(key);
      // An issue's turn produced output: something to compress, and the idle countdown restarts (L3) —
      // the same two stamps the Telegram handler makes before it renders.
      markThreadTurnProducedOutput(key);
      noteThreadActivity(key);
    }),
    onStatus: (key, status) => dispatchAdapterEvent(key, 'status', () => {
      // A status frame (a tool call, thinking) is the first sign of a turn that produces no text yet.
      topicIndicator.requestRefresh(key);
      return withThreadLocale(key, () => handleAdapterStatus(key, status));
    }),
    onQuestion: (key, question) => dispatchAdapterEvent(key, 'question', () => withThreadLocale(key, () => handleAgentQuestion(key, question))),
    onThinking: (key, payload) => dispatchAdapterEvent(key, 'thinking', () => withThreadLocale(key, () => handleAgentThinking(key, payload))),
    onToolResult: (key, payload) => dispatchAdapterEvent(key, 'toolResult', () => withThreadLocale(key, () => handleAgentToolResult(key, payload))),
    onSubagentStatus: (key, payload) => dispatchAdapterEvent(key, 'subagentStatus', () => withThreadLocale(key, () => handleSubagentStatus(key, payload))),
    onApiError: (key, error) => dispatchAdapterEvent(key, 'apiError', () => withThreadLocale(key, () => handleApiError(key, error))),
    onNoResponse: (key) => dispatchAdapterEvent(key, 'noResponse', () => handleNoResponse(key)),
    onQuestionGone: (key) => dispatchAdapterEvent(key, 'questionGone', () => withThreadLocale(key, () => handleQuestionGone(key))),
    onClosed: (key) => dispatchAdapterEvent(key, 'closed', () => withThreadLocale(key, () => handleAgentClosed(key)), () => {
      const lostWork = takeLostWorkOf(key);
      clearForeignSessionState(key);
      scheduleLostWorkNote(key, lostWork, 'exited');
    }),
    // An issue's process gets the idle countdown and the lost-work note of a re-spawn: it has no banner.
    onStarted: (key) => dispatchAdapterEvent(key, 'started', () => withThreadLocale(key, () => handleAgentStarted(key)), () => {
      rearmThreadIdleTimer(key);
      if (!lostWorkFoldingKeys.has(keyToString(key))) scheduleLostWorkNote(key, takeLostWorkOf(key), 'restarted');
    }),
    onStopped: (key) => dispatchAdapterEvent(key, 'stopped', () => withThreadLocale(key, () => handleAgentStopped(key)), () => clearForeignSessionState(key)),
    onSuspended: (key) => dispatchAdapterEvent(key, 'suspended', () => withThreadLocale(key, () => handleAgentSuspended(key)), () => scheduleLostWorkNote(key, takeLostWorkOf(key), 'holdExpired')),
    onTurnEnded: (key, turnEnd) => dispatchAdapterEvent(key, 'turnEnded', () => {
      // Every platform's (the route is `all`): the todo reminder's turn end, which the per-turn stop below would
      // otherwise hide from its poll.
      void todoReminderEngine?.noteAdapterTurnEnd(key).catch((e) => console.warn(`[todos] the turn end of ${keyToString(key)} was not noted:`, e instanceof Error ? e.message : e));
      handleAgentTurnEnded(key, turnEnd);
    }),
    onMidTurnAnswerMissing: (key) => dispatchAdapterEvent(key, 'midTurnAnswerMissing', () => remindMidTurnAnswerMissing(key)),
    onContextCompacted: (key, trigger) => dispatchAdapterEvent(key, 'contextCompacted', () => {
      noteConversationContextReset(key, `compaction (${trigger ?? 'bot'})`);
      // The CLI's own overflow compaction: nobody else posts its self-review section (a bot-issued one is its caller's).
      void postOwnCompactionInstructionGaps(key).catch((e) => console.warn(`[compact] ${keyToString(key)} the self-review section of the CLI's own compaction was not posted:`, e instanceof Error ? e.message : e));
    }),
    onConversationLost: (key) => dispatchAdapterEvent(key, 'conversationLost', () => withThreadLocale(key, () => handleConversationLost(key)), () => { dropLostConversationWatermark(key); noteConversationContextReset(key, 'its transcript was lost'); }),
    onError: (key, error) => dispatchAdapterEvent(key, 'error', () => withThreadLocale(key, () => handleAgentError(key, error)), () => {
      console.error(`[Bot] adapter error ${keyToString(key)}:`, error.message);
    }),
  });
  // Both adapters branch on the per-thread display prefs while PRODUCING output
  // (OpenCode: child SSE parts on `subagent`; Claude: scrape-chunk relay routing
  // on `toolResults` + transcript tailing on `subagent`) — the prefs they cannot
  // resolve at render time. Same late-wiring idiom as the event handlers above;
  // before this line they fall back to all-fields-`minimal`.
  registerDisplayPrefsReader((key) => state.getDisplayPrefs(key));
  // Both adapters format user-facing strings on their own hot paths (Claude's
  // poll loop: question hints / tool-result status; OpenCode's SSE handler:
  // delegation status) OUTSIDE the bot's withThreadLocale wrapper. This reader
  // lets them resolve the thread's locale so those t(...) calls don't fall back
  // to en regardless of the chat's resolved locale.
  registerThreadLocaleReader((key) => getLocaleForKey(key));
  // Both adapters advance the per-thread seen-watermark at TURN END through this
  // writer (OpenCode on session.idle, Claude at the ready-prompt turn end) so a
  // later restart can recover output produced while the bot was down. Same
  // late-wiring idiom; inert (no-op) until this line runs.
  registerSeenWatermarkWriter((key, watermark) => {
    void state.setSeenWatermark(key, watermark);
  });
  // The json-stream tail poller persists its line-boundary stdout offset through
  // this writer (debounced save; the shutdown flush seals it) so the next boot
  // adopts the surviving external process and replays exactly the downtime gap.
  registerJsonStreamTailWriter((key, tail) => {
    void state.setJsonStreamTail(key, tail);
  });
  // The output path is selected ONCE here from CHAT_MODE (mirrors the adapter /
  // display-prefs wiring above) instead of a per-call surface branch at each
  // output site. Group is thin (queueOutput); DM owns the draft-cursor manager;
  // `both` dispatches per key via `checkIsDmKey`.
  registerOutputTransport(
    createOutputTransport(getChatMode(), {
      queueOutput,
      sendAgentChunks,
      getThreadMessageState,
      checkSupportsDraft: checkAdapterSupportsDraftStreaming,
      checkOutputsDeltas: checkAdapterOutputsDeltas,
      checkIsGeneral,
      checkIsDmKey,
      callSendMessageDraft,
      splitMessage,
      renderAgentHtml,
      maxMessageLength: MAX_MESSAGE_LEN,
      finalizeGroupOutput,
    }),
  );

  // 3. Connect to Telegram and register commands menu before starting local
  // daemons. If getMe fails, we should not leave an orphan opencode server.
  //    An instance without the telegram connector skips it (Jira plan J3, D9).
  if (ENV.isTelegramServed) {
    console.log('Testing Telegram API connection...');
    try {
      const botInfo = await bot.telegram.getMe();
      console.log(`Bot info: @${botInfo.username} (${botInfo.id})`);
      await bot.telegram.setMyCommands(COMMANDS_MENU);
      console.log('Bot commands menu set');
    } catch (err) {
      console.error('Failed to connect to Telegram API:', err);
      throw err;
    }
  } else {
    console.log('[boot] telegram connector off: no Telegram connection, commands, banners, status or polling');
  }

  // 4. Pre-start OpenCode server if available so first request is fast. OpenCode
  //    serves Telegram topics only: without Telegram no server is started — nor a
  //    stale one found on the port stopped, which could be another bot's.
  if (ENV.isTelegramServed && getAvailableAdapters().some(a => a.name === 'opencode')) {
    try {
      console.log('[boot] pre-starting OpenCode server...');
      await ensureOpenCodeServer();
    } catch (e) {
      stopOpenCodeServer();
      console.log('[boot] OpenCode pre-start failed:', e instanceof Error ? e.message : e);
    }
  }

  // 5. Session phase (order owned by `runSessionBootPhase`, see
  //    `scheduler/mcpBoot.ts`). The bot MCP server (S8 scheduler wiring: run
  //    ledger → delivery → timer engine → MCP server) is bound and injection is
  //    configured FIRST, so every session re-attached or resumed below is born
  //    WITH the bot's server — a session spawned while injection was still inert
  //    never gets it, and the Claude heal path cannot add an absent server. A
  //    bind failure (port busy) keeps booting: injection stays inert, sessions
  //    spawned this run lack the agent-facing tools, engine timers still fire.
  let markSessionsRestored: () => void = () => {};
  const sessionsRestored = new Promise<void>((resolve) => {
    markSessionsRestored = resolve;
  });
  const schedulerMcpHandle = wireScheduler({
    requestLedger,
    answerSinks,
    jiraConnector,
    whenSessionsRestored: () => sessionsRestored,
  });
  // Known before any session starts or is adopted: every json-stream start persists the digest of the
  // tools it connected to, and the reattach compares an adopted process's against it (L4).
  botMcpToolDigestReader = (key) => schedulerMcpHandle.getToolDigest(key.platform, checkIsBotSkillsEnabled(key));
  const isSchedulerMcpStarted = await runSessionBootPhase({
    startBotMcp: () =>
      startSchedulerMcpForBoot({
        handle: schedulerMcpHandle,
        envPort: getSchedulerMcpPort(),
        getPersistedPort: () => state.getPersistedSchedulerMcpPort(),
        persistPort: (port) => state.setSchedulerMcpPort(port),
        getSecret: () => state.getSchedulerMcpSecret(),
      }),
    // A successful re-adopt is silent; `quietReattach` only suppresses the
    // reattach ERROR notice (workDir vanished) during a hot reload, surfaced on
    // a real cold start.
    reattachSessions: () => {
      restoreFiredLimitProbesAtBoot();
      return reattachExistingSessions({ quietReattach: bootMode.isHotReload });
    },
    restoreAfterReattach: () => {
      // Re-arm pending interactive questions that survived the restart, so the
      // existing option buttons keep working. A question is restored only for a
      // thread whose session came back; otherwise it is unreachable, dropped.
      restorePendingQuestions();
      // The questions the idle compaction re-asked: their buttons come back while the conversation can be resumed,
      // else the message is closed.
      restoreReAskedQuestions();
      // The questions the bot set aside: their buttons stay while the conversation can be resumed, else they are closed.
      restoreSetAsideQuestions();
      // Re-arm persisted API-error retries (S6) so a pending kick survives the
      // restart. AFTER restorePendingQuestions so the kick lands in a live
      // session; a past fireAt fires one delayed catch-up.
      restoreApiRetries();
      // Recover a limit episode that ENDED before this boot and left nothing
      // persisted (an unrecognised wording at the time): the json-stream
      // backend's stdout tail still holds its terminal error frame. AFTER
      // restoreApiRetries so an already-armed thread is skipped.
      recoverLimitEpisodesFromDisk();
      // Delete transient status frames orphaned by an UNGRACEFUL exit (S2). Each
      // leftover frame is provably stale now (the session is idle / will
      // repaint). A graceful exit already cleared the set in its sweep, so this
      // is normally a no-op. Uses the pre-reattach snapshot (the setters clobber
      // the live persisted set during reattach).
      void reconcileTransientFrames(orphanedTransientFrames).catch((error) => console.error('[reattach] transient frame cleanup failed:', error));
    },
    // Only now is an adopted json-stream session's output read: its downtime replay is handled against the state restored
    // above — the limit episode the recovery took over stays the recovery's, an armed retry is not armed twice.
    releaseAdoptedSessions: () => {
      for (const name of [claudeJsonStreamAdapterName, claudePerTurnAdapterName]) {
        const adapter = getAdapter(name);
        if (adapter instanceof ClaudeJsonStreamAdapter) adapter.releaseAdoptedTails(ENV.testTimings.adoptedTailFirstReadMs);
      }
    },
    // The bot MCP tools that read session state (compact_conversation) wait
    // for this: until now a surviving session would read as not running.
    onSessionsRestored: () => {
      markSessionsRestored();
      // From here the engine can tell a live turn from a dead session.
      requestWakeUpEngine?.start();
      // A tracker conversation whose process did not survive the downtime resumes its open request now, not at the backstop.
      scheduleRestartWakesAtBoot(requestLedger);
      todoReminderEngine?.start();
      limitNotesEngine?.start();
      jiraConnector?.start(createJiraSessionDeps(requestLedger, slots, jiraConnector.adapterName));
      // The accounts' changes found while booting are told now, and the conversations waiting for an account may go on.
      openOperatorAlerts();
    },
    healActiveSessions: () => {
      // When this boot ADOPTED an already-running opencode, that server may
      // still hold a `charness` registration from the previous bot
      // generation pointing at a now-dead port. Reconcile against the live MCP
      // status and force-refresh any directory that is not `connected`.
      // Fire-and-forget: boot must not block on opencode HTTP round-trips
      // before `bot.launch()`. The launch step (a server started without the
      // bot's skills folder or without a password is replaced) and the compaction-plugin step go FIRST:
      // a replaced server or a recreated directory instance drops the MCP
      // registration, which this same reconcile then restores.
      // The same three steps for every named login's own server a topic runs on: each is a server of its own (an older OpenCode, another
      // skills setting, a stale registration); one at a time, each never rejects.
      void (async () => {
        for (const openCodeAdapter of listOpenCodeAdaptersWithTopics()) {
          await openCodeAdapter.replaceMislaunchedServer?.();
          await openCodeAdapter.activateCompactionPluginForActiveSessions?.();
          await openCodeAdapter.reconcileSchedulerMcpForActiveSessions?.();
        }
      })().catch((e) =>
        console.warn('[scheduler] MCP reconcile failed:', e instanceof Error ? e.message : e),
      );
      // Same class of self-heal on the Claude side: a json-stream session that
      // SURVIVED this restart can hold a `charness` entry latched `failed`,
      // and the CLI never retries a failed MCP server. Fire-and-forget.
      healSchedulerMcpForActiveSessions();
    },
    // Boot catch-up replay: arm every persisted job, START one catch-up per
    // missed run. Independent of the MCP server (delivery does not need it).
    // It never waits for a delivery — one waits for its agent, which may wait for
    // an answer that only polling (started after this phase) can bring.
    rearmSchedules: () => schedulerEngine!.rearmAll(),
  });

  // 5a. Refresh pinned banners for every binding. Threads that have a
  //     stored `pinnedStatusMessageId` get their banner edited in place;
  //     threads that don't (older state.json from before this feature, or
  //     bindings created while `can_pin_messages` was missing) get one
  //     freshly pinned. Failures are best-effort — `updatePinnedStatus`
  //     logs them itself.
  if (ENV.isTelegramServed) {
    setImmediate(() => {
      Promise.all(
        state.listBindings().map(({ key }) => updatePinnedStatus(key).catch(() => {})),
      ).catch(() => {});
    });
  }

  // 5b. Audit S13 / #18: periodically GC in-memory per-thread maps
  //     against state.json. Topics deleted via Telegram's UI don't
  //     produce a reliable service event; without this sweep their
  //     entries in `threadMessageStates` / `outputQueues` / etc. linger
  //     until the next failed send.
  const inMemoryGcInterval = setInterval(() => {
    try {
      const live = new Set(state.listBindings().map(({ key }) => keyToString(key)));
      // General-topic key always counts as live: in-memory state for
      // /status, /ls etc. is rooted there even without a binding row.
      const groupId = getAllowedGroupId();
      if (groupId !== null) live.add(`${groupId}:${GENERAL_THREAD_ID}`);
      let removed = 0;
      for (const m of [
        threadMessageStates as Map<string, unknown>,
        outputQueues as Map<string, unknown>,
        pendingQuestions as Map<string, unknown>,
        threadModelLists as Map<string, unknown>,
        threadSessionLists as Map<string, unknown>,
      ]) {
        for (const k of m.keys()) {
          if (!live.has(k)) { m.delete(k); removed += 1; }
        }
      }
      for (const k of awaitingModelSelection) {
        if (!live.has(k)) { awaitingModelSelection.delete(k); removed += 1; }
      }
      for (const k of awaitingSessionSelection) {
        if (!live.has(k)) { awaitingSessionSelection.delete(k); removed += 1; }
      }
      // NOTE: `awaitingFolderName` is intentionally NOT swept here. It arms an
      // UNBOUND thread (folder doesn't exist yet), so its key is never in
      // `live` — sweeping would clear a user who tapped "create folder" but is
      // still typing the name. The flag self-clears on the next message or any
      // command; an abandoned attempt costs one stray Set entry.
      // `reminderWizards` is excluded for the SAME reason and more strongly: a
      // reminder needs no binding at all, so a wizard legitimately lives in an
      // unbound topic and in General. It self-clears on finish, on any command,
      // and on the step-4 timeout.
      // Per-topic-name cache also benefits from the same sweep — entries
      // for live keys are valid until TTL; for dead keys, drop now.
      for (const k of pendingTopicNames.keys()) {
        if (!live.has(k)) { pendingTopicNames.delete(k); removed += 1; }
      }
      if (removed > 0) console.log(`[gc] removed ${removed} orphan in-memory entries`);
    } catch (e) {
      console.warn('[gc] sweep failed:', e);
    }
  }, 60_000);
  // Keep the interval handle so shutdown can clear it (so test-time
  // shutdowns don't leak timers).
  (globalThis as { __charnessGcInterval?: NodeJS.Timeout }).__charnessGcInterval = inMemoryGcInterval;

  // 5c. Heartbeat. Stamps `state.lastHeartbeatAt = Date.now()` every
  //     `HEARTBEAT_INTERVAL_MS`; the next boot reads the stamp to
  //     distinguish a nodemon hot-reload swap (sub-threshold gap) from
  //     the operator stopping/restarting the bot (large gap, or no stamp
  //     after a fresh state.json wipe). `touchHeartbeat()` is debounced
  //     via the existing 500ms save coalescer so this loop is cheap.
  const HEARTBEAT_INTERVAL_MS = 10_000;
  const heartbeatInterval = setInterval(() => {
    try {
      state.touchHeartbeat();
    } catch (e) {
      console.warn('[heartbeat] touchHeartbeat failed:', e);
    }
  }, HEARTBEAT_INTERVAL_MS);
  // Stamp once immediately so a very short-lived first boot still leaves
  // a marker for the next start to read.
  state.touchHeartbeat();

  // 5d. File-intake age sweep. Logrotate-style: delete intake files older
  //     than the retention window and prune now-empty thread dirs. Runs once
  //     at boot (catches files orphaned while the bot was down) and then once
  //     a day. The interval is `unref`'d so it never keeps the process alive.
  //     The same tick also prunes the observability buckets (trace + the
  //     bot-console tee) past the shared 6h retention — whole-bucket deletes,
  //     never the live bucket the writer is appending to.
  const runFileSweep = (): void => {
    const nowMs = Date.now();
    void sweepExpiredThreadFiles(resolveFilesRoot(getDataDir()), fileRetentionMs, nowMs)
      .then((result) => {
        if (result.removedFiles > 0 || result.removedDirs > 0) {
          console.log(
            `[fileSweep] removed ${result.removedFiles} expired files, ${result.removedDirs} empty dirs`,
          );
        }
      })
      .catch((e) => console.warn('[fileSweep] sweep failed:', e));
    // Orphan json-stream host dirs: a crash can leave a host dir behind for a
    // thread that no longer owns a json-stream session (the normal stop /
    // release paths delete the dir themselves; reattach's adopt/orphan-kill
    // covers live tmux sessions — this covers their dirs).
    void sweepOrphanJsonStreamDirs(resolveJsonStreamRoot(getDataDir()), (key) => checkIsJsonStreamHostOwned({
      isSessionActive: [claudeJsonStreamAdapterName, claudePerTurnAdapterName].some((name) => getAdapter(name).checkIsActive(key)),
      agent: state.getAgent(key),
    }))
      .then((removedCount) => {
        if (removedCount > 0) console.log(`[fileSweep] removed ${removedCount} orphan jsonstream dirs`);
      })
      .catch((e) => console.warn('[fileSweep] jsonstream sweep failed:', e));
    // Best-effort already (pruneExpiredBuckets never throws) — the .catch is
    // belt-and-braces against an unexpected rejection from the shared helper.
    void pruneTraceBuckets(nowMs).catch((e) => console.warn('[fileSweep] trace prune failed:', e));
    void pruneExpiredBuckets(getDataDir(), consoleFileBase, consoleFileExt, logBucketRetentionMs, nowMs).catch(
      (e) => console.warn('[fileSweep] console prune failed:', e),
    );
  };
  runFileSweep();
  const fileSweepInterval = setInterval(runFileSweep, fileSweepIntervalMs);
  fileSweepInterval.unref();

  // 5e. Periodic per-chat outbound-rate summary (always-on instrumentation,
  //     plan 2026-06-24-rate-limit-429-metrics). Every ~5 min, log a
  //     `[RateLimit] rate chat=… sent/min=… peak10s=…` line for each chat with
  //     activity in the rolling minute (silent chats skipped) into bot-console.
  //     Lets us see how close normal operation runs to the per-chat ceiling
  //     WITHOUT needing a 429. Separate from the daily file sweep because the
  //     cadence differs; `unref`'d so it never keeps the process alive.
  const rateSummaryIntervalMs = 5 * 60 * 1000;
  const runRateSummary = (): void => {
    try {
      for (const summary of getActiveChatRateSummaries()) {
        console.log(formatRateSummaryLine(summary.chatId, summary.sentPerMin, summary.peak10s));
      }
    } catch (e) {
      console.warn('[RateLimit] rate summary failed:', e);
    }
  };
  const rateSummaryInterval = setInterval(runRateSummary, rateSummaryIntervalMs);
  rateSummaryInterval.unref();

  // 6. Global catch — Telegraf swallows handler errors otherwise.
  bot.catch((err, ctx) => {
    if (checkIsStaleAnswerCallbackQueryError(err)) {
      console.debug('[bot.catch] stale answerCallbackQuery ignored:', ctx.updateType);
      return;
    }
    console.error('[bot.catch] unhandled error:', err, 'update:', ctx.updateType);
  });

  // 7. Shutdown — preserve active agents for restart/reattach. Use /quit
  //    (or /quitall) for an intentional agent stop; process signals only
  //    stop the bot itself. Ordering (bot.stop → state.flush →
  //    releaseLock → exit) is enforced by `gracefulShutdown` so the
  //    previous race against `lock.ts`'s synchronous `process.exit(0)`
  //    can't reappear. D5 (plan): we deliberately do NOT call
  //    `stopOpenCodeServer()` or `adapter.stopSession()` here — tmux and
  //    opencode survive the bot process by design and are picked back up
  //    by `reattachExistingSessions` on the next boot.
  // The ordered sequence is the same for a signal and for an update's restart; only what happens AFTER it differs
  // (`exit` ends the process, the restart replaces it with a fresh image of the same install). A restart in place keeps the
  // instance lock (`isLockKept`): the new image, the same pid, replaces it, so the data dir is never without a holder; if
  // `execve` fails the process exits and the exit handler releases it. Only the forward update keeps it: its new image is this
  // release or a later one, which knows a kept lock; a boot rollback restarts onto older code and releases it first.
  const keepLockAcrossRestart = (): void => {};
  const runShutdown = (signal: string, exit: (code: number) => void, isLockKept = false): Promise<void> =>
    gracefulShutdown({
      signal,
      // Without Telegram there is no polling to stop, and `bot.stop` throws when it never launched.
      bot: ENV.isTelegramServed ? bot : { stop: () => {} },
      state,
      releaseLock: isLockKept ? keepLockAcrossRestart : releaseLock,
      exit,
      drainPendingUpdates: () => updateDispatcher.drainIdle(updateDrainTimeoutMs),
      finalizePendingOutput: () => finalizePendingOutputOnShutdown(),
      // The agents' tool calls already running (an answer being posted and pinned) finish before the server goes: cut, the agent
      // would be told the call failed although the requester already sees its answer.
      stopBotMcp: isSchedulerMcpStarted ? () => schedulerMcpHandle.stop({ drainMs: schedulerMcpShutdownDrainMs }) : undefined,
      clearTransientFrames: () => sweepTransientFramesOnShutdown(),
      // A hot worker's reload keeps the sidecar for the next worker to adopt; the supervisor stops it for good.
      stopSidecars: checkIsOpenCodeExternalHost() ? undefined : () => sttOwner.stop(),
      cleanupTimers: () => {
        // Voice notes that have not posted yet stop NOW (timers cleared, unstarted sends cancelled); the cleanup of the ones on
        // screen or in flight runs on, and the sweep waits for it.
        void voiceProgressNotes.shutDown();
        clearInterval(inMemoryGcInterval);
        clearInterval(heartbeatInterval);
        clearInterval(fileSweepInterval);
        clearInterval(rateSummaryInterval);
        // Scheduler (S8): clear every armed job timer; persisted nextRunAt
        // means the next boot's rearmAll picks them back up (catch-up replay).
        schedulerEngine?.shutdown();
        requestWakeUpEngine?.stop();
        todoReminderEngine?.stop();
        limitNotesEngine?.stop();
        topicIndicator.stop();
        jiraConnector?.stop();
        updateEngine?.stop();
      },
    });
  const shutdown = (signal: string): void => {
    void runShutdown(signal, (code) => process.exit(code));
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  // 7b. Automatic updates (`src/selfUpdate/`): the engine finds a new version, installs it when nobody is using the bot and
  //     restarts it in place — the same sequence as a signal, then `process.execve` with the launch environment.
  const updateRuntime = await createUpdateRuntime({
    dataDir: path.dirname(state.stateFilePath),
    packageRoot: path.resolve(__dirname, '..'),
    execPath: process.execPath,
    platform: process.platform,
    nodeVersion: process.versions.node,
    argv: process.argv,
    isHotMode: checkIsOpenCodeExternalHost(),
  });
  const readUpdateSettings = createUpdateSettingsReader(() => getInstanceSettingsPath(), (line) => console.error(line));
  updateEngine = createUpdateEngine({
    ...updateRuntime,
    now: () => Date.now(),
    setTimer: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return timer;
    },
    clearTimer: (handle) => clearTimeout(handle),
    log: (line) => console.log(line),
    getSettings: readUpdateSettings,
    state: {
      getRecord: () => state.getSelfUpdateRecord(),
      setRecord: (record) => state.setSelfUpdateRecord(record),
      getLastRun: () => state.getLastRunVersion(),
      setLastRun: (lastRun) => state.setLastRunVersion(lastRun),
    },
    getIdleVerdict: getUpdateIdleVerdict,
    postToGeneral: postUpdateMessageToGeneral,
    restartInPlace: () => runShutdown('update', () => reexecProcess(updateRuntime.reexecTarget, getLaunchEnvironment(), createDefaultReexecDeps()), true),
  });
  const startUpdates = async (): Promise<void> => {
    try {
      await updateEngine?.runBootStep();
    } catch (e) {
      console.warn('[update] boot step failed:', e instanceof Error ? e.message : e);
    }
    updateEngine?.start();
  };

  // 8. Launch. `dropPendingUpdates` follows the boot classifier: on a hot
  //    reload we KEEP the buffered backlog so a message typed during the
  //    ~1s reload window still routes to its live agent; on a cold start
  //    we drop stale updates that piled up while the bot was actually
  //    down (otherwise the user gets a flood of replies to old messages).
  // 9. Readiness status (plan 2026-07-12): tell the owner whether the bot can
  //    work, or what setup is still missing. Sent BEFORE bot.launch() on
  //    purpose: Telegraf v4's long-poll `launch()` awaits the polling loop and
  //    does NOT resolve until the bot STOPS, so anything after `await
  //    bot.launch()` runs only on shutdown (the "Bot is running!" logs below
  //    share that fate). Everything this needs — the paired group and botInfo
  //    (via a getMe fallback) — is already known, and sending is a direct Bot
  //    API call independent of polling. Best-effort so it can never fail boot.
  if (!ENV.isTelegramServed) {
    // No polling: the MCP server and the connector timers keep the process alive.
    console.log('[boot] running without Telegram (connectors: ' + [...ENV.servedPlatforms].join(', ') + ')');
    await startUpdates();
    return;
  }
  try {
    await sendStartupStatus(bootMode.isHotReload);
  } catch (e) {
    console.warn('[startup-status] failed:', e instanceof Error ? e.message : e);
  }
  try {
    await postNativeWindowsNoticeToGeneral(bootMode.isHotReload);
  } catch (e) {
    console.warn('[platform] native Windows notice failed:', e instanceof Error ? e.message : e);
  }
  await startUpdates();
  // Pairing messages of `/runners` turn into «paired» / «expired» (and survive this restart through the registry's notes).
  if (ENV.servedPlatforms.has('telegram')) startRunnersWatcher();
  // The local speech engine: clean up after an earlier run, re-attach to / start its install. Starts no process.
  void bootSttLocalEngine().catch((e) => console.warn('[STT] boot step failed:', e instanceof Error ? e.message : e));

  console.log(`Launching Telegraf bot (long polling, dropPendingUpdates=${bootMode.dropPendingUpdates})...`);
  // The marks of the topic names are written once the updates that waited are handled — an owner's rename made while the bot was down is
  // learned first (on a COLD start, which drops the waiting updates, it is read before the drop) — and looked at again every few minutes.
  // `launch` below returns only when the bot stops.
  if (bootMode.dropPendingUpdates) {
    try {
      await applyRenamesThatWaitedForColdStart();
    } catch (error) {
      console.warn('[boot] applying the topic renames that waited failed:', error instanceof Error ? error.message : error);
    }
  }
  topicIndicator.start();
  try {
    await bot.launch({
      dropPendingUpdates: bootMode.dropPendingUpdates,
      allowedUpdates: botAllowedUpdates,
    });
    console.log('');
    console.log('Bot is running! Waiting for messages...');
    console.log('Press Ctrl+C to stop');
    console.log('');
  } catch (err) {
    console.error('Failed to launch bot:', err);
    stopOpenCodeServer();
    throw err;
  }
}
