import * as path from 'path';
import { resolveThreadFilesDir } from '../../botFileStorage';
import { createJiraClient, JiraAuthError, JiraHttpError, type JiraClient, type JiraFieldDefinition } from './client';
import { createJiraAnswerSink, getOriginThreadRootId, type JiraAnswerSink } from './answerSink';
import { attachFilesToIssue, type JiraFilesAttachResult } from './outgoingFiles';
import { getJiraIssueProjectKey } from './sessionKeyCodec';
import { resolveBoundWorkDir } from '../../validation';
import type { OutboundFileRequest, OutboundFileResult } from '../../platform/outbound';
import { loadJiraConfig, resolveExtraFields, resolveTriggerStatusIds, type JiraConfig } from './config';
import { buildJiraTriggerJql, getJiraIssueUpdateCaps, getJiraMentionWindowMs, getJiraRetryDelayMs, JiraInbound, type JiraInboundDeps, type JiraIssueUpdateCaps, type JiraProjectTrigger } from './inbound';
import { JiraTriggerLog, jiraTriggerLogFileName } from './triggerLog';
import { createJiraOperatorChannel, hideJiraOperatorIssue } from './operatorIssue';
import type { OperatorAlertChannel } from '../../platform/operatorAlert';
import { JiraContextLedger } from './contextLedger';
import { createJiraTrust, readJiraTrustedGroup, type JiraTrust, type JiraTrustedGroupSnapshot } from './trustedGroup';
import { fetchIssueAttachment, type JiraAttachmentToolResult } from './attachmentTool';
import { linkAgentBinaries } from './agentBinaries';
import { registerAgentBinDir } from '../../utils/agentEnvironment';
import type { SessionKey } from '../../sessionKey';
import type { RequestPromptOutcome } from '../../requests/types';
import { JiraUnconfirmedPosts, jiraUnconfirmedPostsFileName } from './unconfirmedPosts';
import { JiraUploadedFiles, jiraUploadedFilesFileName } from './uploadedFiles';
import { JiraAnswerThreads, jiraAnswerThreadsFileName } from './answerThreads';
import { JiraProgressComments, jiraProgressCommentsFileName } from './progressComments';
import { JiraPriorityOrder } from './priorityOrder';
import { sleep } from '../../utils';
import { createJiraIssueUpdateCapsReader, getInstanceSettingsPath } from '../../instanceSettings';

/**
 * @description The Jira connector's entry point, loaded by `bot.ts` through a
 * dynamic `import()` only when `CONNECTORS` lists `jira` (R20). Preparing it
 * reads and checks everything a poll depends on BEFORE the boot goes on — the
 * config, that the API token belongs to the configured AI account, each
 * project's trigger status ids, the trigger log — so a broken setup stops the
 * start with every reason at once instead of failing on the first poll.
 */

export class JiraConnectorStartError extends Error {
  constructor(readonly reasons: string[]) {
    super(`the Jira connector cannot start: ${reasons.join('; ')}`);
    this.name = 'JiraConnectorStartError';
  }
}

/** What the connector needs from the core to open and post requests. */
export type JiraConnectorSessionDeps = Pick<
  JiraInboundDeps,
  'bindConversation' | 'createRequest' | 'postRequest' | 'postUpdate' | 'listOpenRequests' | 'listRequestWindows' | 'slots' | 'liftPauseBeforeRequest' | 'resumePausedConversation' | 'retryPausedNotices'
  | 'postQueueRequest' | 'cancelRequest'
>;

export interface JiraConnector {
  /** The backend Jira sessions run on (D16, R14). */
  adapterName: JiraConfig['adapter'];
  /** `jira.json`'s model and effort for new sessions (R15). */
  launchDefaults: { model: string; effort: string };
  /** Where answers, alerts and park notices go: comments on the issue (J6). */
  answerSink: JiraAnswerSink;
  /**
   * What became of a request's prompt (the request ledger's event, C4): taken in → what it carried counts as
   * sent to the issue's conversation; dropped → it never does.
   */
  onPromptSettled(key: SessionKey, requestId: string, outcome: RequestPromptOutcome): void;
  /** The issue's agent lost what it was told (a fresh session, a completed compaction): the next prompt is whole (C6). */
  onContextReset(key: SessionKey, reason: string): void;
  /**
   * `jira_get_attachment` (C10): download attachment `attachmentId` of the issue `key` names — and no other
   * issue's — into the conversation's files dir. The key comes from the session's scoped token, never from the agent.
   * With `trustedGroup`, a file whose uploader is not trusted is refused, and so is every file until the group is read.
   */
  fetchAttachment(key: SessionKey, attachmentId: string): Promise<JiraAttachmentToolResult>;
  /**
   * Where the agent of conversation `key` is, for the header of a scheduled run's prompt: `Jira issue PROJ-12 (<link>)` — a
   * session a failed resume started fresh learns the issue from it.
   */
  describeConversation(key: SessionKey): string;
  /**
   * The shared todo boards (D57): the repository names `jira.json` lists for the project of conversation `key`
   * (`repos`); `null` when it lists none — then its conversations share the instance's one Jira board.
   */
  getConversationRepositoryNames(key: SessionKey): readonly string[] | null;
  /**
   * The issue's summary as the connector last showed it to the agent (D55): `null` when no request of this process
   * fetched the issue yet, or when the trusted group rule withholds it (someone outside the group wrote it).
   */
  getConversationTitle(key: SessionKey): string | null;
  /**
   * `send_file_to_user` on the issue `key` names (its outbound's `deliverFile`): the files attached and ONE comment that
   * shows them, in the thread the conversation's newest open request answers in (top-level when none is open).
   */
  sendFiles(key: SessionKey, request: OutboundFileRequest): Promise<OutboundFileResult>;
  /**
   * The operator issue (`jira.json` `operatorIssue`, `operatorIssue.ts`): where the bot tells its operator what only they can fix,
   * as comments; `null` without one — the alerts then reach only the bot's log.
   */
  operatorChannel: OperatorAlertChannel | null;
  /** Start polling (the session side is ready: the boot restored the sessions). */
  start(deps: JiraConnectorSessionDeps): void;
  stop(): void;
}

/**
 * @description R22: a failure that says nothing about the setup — no answer, a
 * 5xx, a 429 after the client's own retries. A refused token (401/403) or any
 * other 4xx (an unknown project) is the setup's fault.
 */
export function checkIsTransientJiraFailure(error: Error): boolean {
  if (error instanceof JiraAuthError) return false;
  if (error instanceof JiraHttpError) return error.status === 0 || error.status === 429 || error.status >= 500;
  return true;
}

/**
 * @name JiraSetupCheck
 * @description `ready` — every project resolved (`unknownExtraFieldIds`: per
 * project, the `extraFields` ids the site does not list; `trustedGroup`: the
 * group as read, `null` without `trustedGroup` in the config); `refused` — the
 * setup itself is wrong (every reason); `unreachable` — Jira did not answer well
 * enough to tell.
 */
type JiraSetupCheck =
  | {
    kind: 'ready';
    projects: ReadonlyMap<string, JiraProjectTrigger>;
    unknownExtraFieldIds: ReadonlyMap<string, string[]>;
    trustedGroup: JiraTrustedGroupSnapshot | null;
  }
  | { kind: 'refused'; reasons: string[] }
  | { kind: 'unreachable'; detail: string };

type SettledLookup<T> = { ok: true; value: T } | { ok: false; error: Error };

/** A lookup's result or its failure, so independent lookups can run together and all be reported. */
async function settle<T>(lookup: Promise<T>): Promise<SettledLookup<T>> {
  try {
    return { ok: true, value: await lookup };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** The status Jira answers with when the account lacks the permission a call needs. */
const permissionRefusedStatus = 403;
/** The status Jira answers with for an issue that does not exist — or that the account may not browse. */
const notFoundStatus = 404;

/** The refusal of an `operatorIssue` the AI account cannot see. */
export const jiraOperatorIssueUnseenError = 'jira.json operatorIssue: the AI account cannot see that issue (no such issue, or no permission to browse it)';

/**
 * What the setup check reads from Jira: the token's account, every project's statuses, the site's fields when
 * any project names extra ones, and the trusted group with its members when the config names one. It also reads the site's
 * priority list into `priorityOrder`, which never refuses or delays the start: a list that cannot be read is one warning.
 */
async function checkJiraSetup(client: JiraClient, config: JiraConfig, now: () => number, priorityOrder: JiraPriorityOrder): Promise<JiraSetupCheck> {
  const projectEntries = [...config.projects];
  const hasExtraFields = projectEntries.some(([, project]) => project.extraFieldIds.length > 0);
  const { trustedGroupName } = config;
  // Independent lookups, made together; one project's failure does not hide the others' problems.
  const [myself, statusLookups, fieldsLookup, groupLookup, operatorIssueLookup] = await Promise.all([
    settle(client.getMyself()),
    Promise.all(projectEntries.map(([projectKey]) => settle(client.getProjectStatuses(projectKey)))),
    hasExtraFields ? settle(client.getFields()) : null,
    trustedGroupName === null ? null : settle(readJiraTrustedGroup(client, trustedGroupName, now)),
    // The operator issue must be one the AI account can see — it posts the alerts there.
    config.operatorIssueKey === null ? null : settle(client.getIssue(config.operatorIssueKey, ['summary'])),
    priorityOrder.read(),
  ]);
  const reasons: string[] = [];
  const transientDetails: string[] = [];
  const noteFailure = (error: Error): void => {
    (checkIsTransientJiraFailure(error) ? transientDetails : reasons).push(error.message);
  };
  if (!myself.ok) noteFailure(myself.error);
  else if (myself.value.accountId !== config.accountId) reasons.push('jira.json accountId is not the account its apiToken belongs to');
  if (fieldsLookup && !fieldsLookup.ok) noteFailure(fieldsLookup.error);
  const fieldDefinitions: readonly JiraFieldDefinition[] = fieldsLookup?.ok ? fieldsLookup.value : [];
  if (groupLookup && !groupLookup.ok) {
    const { error } = groupLookup;
    if (error instanceof JiraAuthError && error.status === permissionRefusedStatus) {
      reasons.push('jira.json trustedGroup: the AI account needs the Browse users and groups global permission to read the trusted group');
    } else {
      noteFailure(error);
    }
  } else if (groupLookup && groupLookup.value === null) {
    reasons.push(`jira.json trustedGroup: the site has no group named "${trustedGroupName}"`);
  }
  if (operatorIssueLookup && !operatorIssueLookup.ok) {
    const { error } = operatorIssueLookup;
    if (error instanceof JiraHttpError && error.status === notFoundStatus) reasons.push(jiraOperatorIssueUnseenError);
    else noteFailure(error);
  }
  const trustedGroup = groupLookup?.ok ? groupLookup.value : null;
  const projects = new Map<string, JiraProjectTrigger>();
  const unknownExtraFieldIds = new Map<string, string[]>();
  projectEntries.forEach(([projectKey, project], index) => {
    const lookup = statusLookups[index];
    if (!lookup.ok) {
      noteFailure(lookup.error);
      return;
    }
    const resolved = resolveTriggerStatusIds(projectKey, project.triggerStatusNames, lookup.value);
    if (!resolved.ok) {
      reasons.push(resolved.error);
      return;
    }
    const { extraFields, unknownFieldIds } = resolveExtraFields(project.extraFieldIds, fieldDefinitions);
    if (unknownFieldIds.length > 0) unknownExtraFieldIds.set(projectKey, unknownFieldIds);
    projects.set(projectKey, {
      folder: project.folder,
      triggerStatusIds: new Set(resolved.statusIds),
      triggerStatusNames: project.triggerStatusNames,
      extraFields,
    });
  });
  if (reasons.length > 0) return { kind: 'refused', reasons };
  if (transientDetails.length > 0) return { kind: 'unreachable', detail: transientDetails.join('; ') };
  return { kind: 'ready', projects, unknownExtraFieldIds, trustedGroup };
}

/** The connector's own folders inside a conversation's files dir: its downloads, and under them the text too long for a prompt. */
export const jiraFilesDirName = 'jira';
export const jiraSpillDirName = 'text';

/** Logged at boot when `jira.json` has no `trustedGroup`: nothing filters whose text reaches the agents. */
export const jiraNoTrustedGroupLogLine = '[jira] no trustedGroup: the text of everyone who can edit or comment reaches the agents';

/** Warned at boot when `jira.json` has a `trustedGroup` but no `trustedApps`: every app and automation account is trusted. */
export const jiraNoTrustedAppsWarning =
  '[jira] no trustedApps: every app and automation account is trusted, so text an app relays into an issue reaches the agent and an app\'s hand-over starts it; '
  + 'list the account ids of the apps to trust in jira.json trustedApps (an empty list trusts none)';

/**
 * @description The boot warning about apps, or `null` when there is nothing to say: `trustedApps` is set, or there is no
 * `trustedGroup` (then nothing filters anyone, the no-group line says so, and `trustedApps` is refused without a group).
 */
export function getJiraTrustedAppsWarning(config: Pick<JiraConfig, 'trustedGroupName' | 'trustedAppAccountIds'>): string | null {
  return config.trustedGroupName !== null && config.trustedAppAccountIds === null ? jiraNoTrustedAppsWarning : null;
}

/** Logged at boot: what an @-mention of the AI account does on this instance. */
export const jiraMentionWakeOnLogLine = '[jira] mentions of the AI account in a comment wake it (answer only)';
export const jiraMentionWakeActLogLine = '[jira] mentions of the AI account in a comment wake it (act on explicit asks)';
export const jiraMentionWakeNoGroupLogLine = '[jira] no trustedGroup: mentions of the AI account do not wake it';
export const jiraMentionWakeOffLogLine = '[jira] wakeOnMention is off: mentions of the AI account do not wake it';

/** @description The boot line that says whether mentions wake the AI on this instance (and what they ask of it), and why not when they do not. */
export function getJiraMentionWakeLogLine(config: Pick<JiraConfig, 'isMentionWakeOn' | 'trustedGroupName' | 'wakeOnMentionSetting' | 'mentionMode'>): string {
  if (config.isMentionWakeOn) return config.mentionMode === 'act' ? jiraMentionWakeActLogLine : jiraMentionWakeOnLogLine;
  if (config.wakeOnMentionSetting === false) return jiraMentionWakeOffLogLine;
  return config.trustedGroupName === null ? jiraMentionWakeNoGroupLogLine : jiraMentionWakeOffLogLine;
}

/** Logged at boot: whether a comment on an issue handed to the AI account reaches its agent on this instance. */
export const jiraCommentWakeOnLogLine = '[jira] a trusted person\'s comment on an issue handed to the AI account reaches its agent';
export const jiraCommentWakeNoGroupLogLine = '[jira] no trustedGroup: a comment on an issue handed to the AI account does not wake it';
export const jiraCommentWakeOffLogLine = '[jira] wakeOnComment is off: a comment on an issue handed to the AI account waits for its next request';

/** @description The boot line that says whether comments on a handed issue reach its agent, and why not when they do not. */
export function getJiraCommentWakeLogLine(config: Pick<JiraConfig, 'isCommentWakeOn' | 'trustedGroupName' | 'wakeOnCommentSetting'>): string {
  if (config.isCommentWakeOn) return jiraCommentWakeOnLogLine;
  if (config.wakeOnCommentSetting === false) return jiraCommentWakeOffLogLine;
  return config.trustedGroupName === null ? jiraCommentWakeNoGroupLogLine : jiraCommentWakeOffLogLine;
}

/** The start-of-polling log line that carries the poll's JQL. */
export const jiraPollJqlLogPrefix = '[jira] poll JQL: ';

export async function prepareJiraConnector(context: {
  dataDir: string;
  workRoot: string;
  openCodeUrl: string | undefined;
  /** Tests only: a shorter base for the setup re-check's backoff (default: the poll interval) and the client's retry sleep. */
  testTiming?: { setupRetryBaseMs: number; sleep: (ms: number) => Promise<void> };
  /** A test instance's poll interval (`CHARNESS_TEST_TIMINGS`), below the 10 s floor `jira.json` allows; absent: the config's. */
  pollIntervalMsOverride?: number;
}): Promise<JiraConnector> {
  const loaded = loadJiraConfig(context);
  if (!loaded.ok) throw new JiraConnectorStartError(loaded.errors);
  const { config } = loaded;
  const pollIntervalMs = context.pollIntervalMsOverride ?? config.pollIntervalMs;
  const client = createJiraClient({
    baseUrl: config.baseUrl,
    email: config.email,
    apiToken: config.apiToken,
    ...(context.testTiming ? { sleepImpl: context.testTiming.sleep } : {}),
  });

  const now = (): number => Date.now();
  const readIssueUpdateCapsFile = createJiraIssueUpdateCapsReader(() => getInstanceSettingsPath(), (line) => console.error(line));
  /** The caps on one issue's updates: `settings.json`'s, the built-in ones where it names none (or is invalid). */
  const readIssueUpdateCaps = (): JiraIssueUpdateCaps => getJiraIssueUpdateCaps(readIssueUpdateCapsFile());
  const priorityOrder = new JiraPriorityOrder({ client, now });
  // R22: a wrong setup refuses the start; a Jira that does not answer does not —
  // the connector starts and checks again before its first poll.
  const firstCheck = await checkJiraSetup(client, config, now, priorityOrder);
  if (firstCheck.kind === 'refused') throw new JiraConnectorStartError(firstCheck.reasons);
  if (firstCheck.kind === 'unreachable') console.warn(`[jira] Jira unreachable at start (${firstCheck.detail}); polling starts once it answers`);
  if (config.trustedGroupName === null) console.log(jiraNoTrustedGroupLogLine);
  const trustedAppsWarning = getJiraTrustedAppsWarning(config);
  if (trustedAppsWarning !== null) console.warn(trustedAppsWarning);
  console.log(getJiraMentionWakeLogLine(config));
  console.log(getJiraCommentWakeLogLine(config));

  const triggerLog = JiraTriggerLog.createForDataDir(path.join(context.dataDir, jiraTriggerLogFileName));
  await triggerLog.load();
  const unconfirmedPosts = JiraUnconfirmedPosts.createForDataDir(path.join(context.dataDir, jiraUnconfirmedPostsFileName), now);
  await unconfirmedPosts.load();
  const uploadedFiles = JiraUploadedFiles.createForDataDir(path.join(context.dataDir, jiraUploadedFilesFileName), now);
  await uploadedFiles.load();
  const answerThreads = JiraAnswerThreads.createForDataDir(path.join(context.dataDir, jiraAnswerThreadsFileName), now);
  await answerThreads.load();
  const progressComments = JiraProgressComments.createForDataDir(path.join(context.dataDir, jiraProgressCommentsFileName), now);
  await progressComments.load();

  /** The connector's own folder inside a conversation's files dir. */
  const getJiraFilesDir = (key: SessionKey): string => path.join(resolveThreadFilesDir(context.dataDir, key), jiraFilesDirName);
  const contextLedger = JiraContextLedger.createForDataDir(context.dataDir);
  // C11: the tools the agents should find on their PATH, linked once per boot; a name dropped from the config is unlinked.
  registerAgentBinDir(linkAgentBinaries(context.dataDir, config.agentBinaries));
  /** Built from the first setup check that came out ready; `null` before that, and for good without `trustedGroup`. */
  let trust: JiraTrust | null = null;
  /** The core's side, handed over at `start`: the open requests a file comment takes its thread from. */
  let sessionDeps: JiraConnectorSessionDeps | null = null;
  /** The files an agent shows on its issue come from the issue's project folder, the one its conversation is bound to. */
  const attachFiles = async (issueKey: string, paths: readonly string[], options: { isShownInline: boolean }): Promise<JiraFilesAttachResult> => {
    const projectKey = getJiraIssueProjectKey(issueKey);
    const project = projectKey === null ? undefined : config.projects.get(projectKey);
    const decision = project ? resolveBoundWorkDir(context.workRoot, { subdir: project.folder }) : null;
    if (decision?.kind !== 'proceed') return { ok: false, error: `the folder of ${issueKey}'s project cannot be used, so no file can be attached; nothing was posted` };
    return attachFilesToIssue({ client, aiAccountId: config.accountId, siteUrl: config.baseUrl, uploads: uploadedFiles }, issueKey, decision.workDir, paths, options);
  };
  const answerSink = createJiraAnswerSink({
    client,
    aiAccountId: config.accountId,
    contextLedger,
    getTrust: () => trust,
    runBudgetPer24h: config.runBudgetPer24h,
    now,
    wait: sleep,
    unconfirmedPosts,
    answerThreads,
    progressComments,
    attachFiles,
    // The balancer's offer comment landed (S4c): the poller reads a queue reply against it.
    onQueueOfferPosted: (issueKey, requestId, commentId) => inbound?.noteOfferPosted(issueKey, requestId, commentId),
  });
  let inbound: JiraInbound | null = null;
  /** Issue key → the summary its last fetched context showed the agent (trust-filtered); memory only. */
  const shownSummaries = new Map<string, string | null>();
  const adoptTrustedGroup = (ready: Extract<JiraSetupCheck, { kind: 'ready' }>): void => {
    const { trustedGroup } = ready;
    trust = trustedGroup
      ? createJiraTrust({ client, snapshot: trustedGroup, aiAccountId: config.accountId, trustedAppAccountIds: config.trustedAppAccountIds, now })
      : null;
  };
  if (firstCheck.kind === 'ready') adoptTrustedGroup(firstCheck);
  /** Why the setup check that retried after an unreachable start came out refused — polling never began; `null` while none did. */
  let lateSetupRefusalReasons: readonly string[] | null = null;
  let setupRetryTimer: NodeJS.Timeout | null = null;
  let isStarted = false;

  const startPolling = (deps: JiraConnectorSessionDeps, ready: Extract<JiraSetupCheck, { kind: 'ready' }>): void => {
    const { projects, unknownExtraFieldIds, trustedGroup } = ready;
    // Once per start: this runs only for the check that came out ready.
    for (const [projectKey, fieldIds] of unknownExtraFieldIds) {
      console.warn(`[jira] ${projectKey}: extraFields the site does not list are left out of every prompt: ${fieldIds.join(', ')}`);
    }
    if (trustedGroup && trustedGroup.memberAccountIds.size === 0) {
      const handOverAccounts = config.trustedAppAccountIds === null ? 'apps and automations' : 'the apps listed in trustedApps';
      console.warn(`[jira] the trusted group "${trustedGroup.groupName}" has no members: only ${handOverAccounts} can hand the AI work`);
    }
    inbound = new JiraInbound({
      ...deps,
      // The operator issue is the bot's own channel, never a request source: the search never shows it to the poller.
      client: hideJiraOperatorIssue(client, config.operatorIssueKey),
      aiAccountId: config.accountId,
      siteUrl: config.baseUrl,
      projects,
      runBudgetPer24h: config.runBudgetPer24h,
      pollIntervalMs,
      contextLedger,
      getSpillDir: (key) => path.join(getJiraFilesDir(key), jiraSpillDirName),
      triggerLog,
      trust,
      isMentionWakeOn: config.isMentionWakeOn,
      mentionMode: config.mentionMode,
      isCommentWakeOn: config.isCommentWakeOn,
      now,
      parkIssue: (issueKey, requester, threadRootId) => answerSink.parkIssue(issueKey, requester, threadRootId),
      refuseUntrusted: (issueKey, requester, groupName) => answerSink.refuseUntrusted(issueKey, requester, groupName),
      parkMention: (issueKey, threadRootId) => answerSink.parkMention(issueKey, threadRootId),
      postUpdatesPausedNotice: (issueKey, hit, untilMs) => answerSink.postUpdatesPausedNotice(issueKey, hit, untilMs),
      getIssueUpdateCaps: readIssueUpdateCaps,
      postQueuedNotice: (issueKey, queue, threadRootId) => answerSink.postQueuedNotice(issueKey, queue, threadRootId),
      priorities: priorityOrder,
      noteAnswerThread: (requestId, threadRootId) => answerSink.noteIssueUpdate(requestId, threadRootId),
      noteShownSummary: (issueKey, summary) => shownSummaries.set(issueKey, summary),
    });
    inbound.start();
    console.log(`[jira] polling ${[...projects.keys()].join(', ')} every ${pollIntervalMs / 1000} s`);
    // The allowlist as Jira receives it — what an operator reads to see which projects the AI account may act in.
    const mentionWindowMs = config.isMentionWakeOn && trust !== null ? getJiraMentionWindowMs(pollIntervalMs) : null;
    console.log(`${jiraPollJqlLogPrefix}${buildJiraTriggerJql(projects, mentionWindowMs)}`);
  };

  /** Check the setup again, with backoff, until Jira answers; then poll — or, if the setup turns out wrong, stop loudly (the process stays up). */
  const retrySetupCheck = (deps: JiraConnectorSessionDeps, failureCount: number): void => {
    // Not unref'd: in a Jira-only instance this timer keeps the process alive (D9).
    setupRetryTimer = setTimeout(() => {
      void checkJiraSetup(client, config, now, priorityOrder).then((check) => {
        if (!isStarted) return;
        if (check.kind === 'refused') {
          lateSetupRefusalReasons = check.reasons;
          for (const reason of check.reasons) console.error(`[jira] polling NOT started: ${reason}`);
        } else if (check.kind === 'unreachable') {
          retrySetupCheck(deps, failureCount + 1);
        } else {
          adoptTrustedGroup(check);
          startPolling(deps, check);
        }
      });
    }, getJiraRetryDelayMs(context.testTiming?.setupRetryBaseMs ?? pollIntervalMs, failureCount));
  };

  if (config.operatorIssueKey !== null) {
    const mention = config.operatorAccountIds.length === 0 ? 'mentioning nobody' : `mentioning ${config.operatorAccountIds.length} operator account(s)`;
    console.log(`[jira] operator alerts go to ${config.operatorIssueKey} as comments, ${mention}; the poller skips that issue`);
  } else {
    console.log('[jira] no operatorIssue: operator alerts (a Claude account signed out, nothing usable) reach only this log');
  }
  return {
    adapterName: config.adapter,
    launchDefaults: { model: config.model, effort: config.effort },
    answerSink,
    operatorChannel: config.operatorIssueKey === null
      ? null
      : createJiraOperatorChannel({ client, issueKey: config.operatorIssueKey, operatorAccountIds: config.operatorAccountIds }),
    onPromptSettled: (key, requestId, outcome) => {
      // A Jira conversation's thread IS its issue key.
      if (outcome === 'takenIn') contextLedger.commit(key.thread, requestId);
      else contextLedger.drop(key.thread, requestId);
    },
    fetchAttachment: async (key, attachmentId) => {
      // A group is configured but was never read: who uploaded what is unknown, so nothing is served. Either Jira did
      // not answer yet (its check is retried), or the retried check was refused and polling never began.
      if (config.trustedGroupName !== null && trust === null) {
        const reason = lateSetupRefusalReasons === null
          ? 'the trusted group has not been read yet; try again shortly'
          : `the setup was refused after the start (${lateSetupRefusalReasons.join('; ')}), so the trusted group is not read and polling never began; an operator has to fix the setup`;
        return { ok: false, error: `Attachment ${attachmentId} could not be fetched: ${reason}` };
      }
      return fetchIssueAttachment({ client, getDownloadDir: getJiraFilesDir, trust }, key, attachmentId);
    },
    // A Jira conversation's thread IS its issue key.
    describeConversation: (key) => `Jira issue ${key.thread} (${config.baseUrl.replace(/\/+$/, '')}/browse/${key.thread})`,
    getConversationRepositoryNames: (key) => config.projects.get(key.space)?.repositoryNames ?? null,
    // A Jira conversation's thread IS its issue key.
    getConversationTitle: (key) => shownSummaries.get(key.thread) ?? null,
    onContextReset: (key, reason) => {
      contextLedger.reset(key.thread);
      console.log(`[jira] ${key.thread}: its context was reset (${reason}); the next prompt carries the whole issue`);
    },
    sendFiles: (key, request) => {
      // A Jira conversation's thread IS its issue key; its newest open request decides the comment's thread.
      const newest = sessionDeps?.listOpenRequests(key).filter((open) => !open.isWakeStopped).at(-1);
      const threadRootId = newest ? getOriginThreadRootId(newest.origin) : null;
      return answerSink.postFiles(key.thread, { paths: request.paths, caption: request.caption, isAsLinks: request.asFile === true }, threadRootId);
    },
    start: (deps) => {
      if (isStarted) return;
      isStarted = true;
      sessionDeps = deps;
      if (firstCheck.kind === 'ready') startPolling(deps, firstCheck);
      else retrySetupCheck(deps, 0);
    },
    stop: () => {
      isStarted = false;
      if (setupRetryTimer) clearTimeout(setupRetryTimer);
      setupRetryTimer = null;
      inbound?.stop();
      inbound = null;
    },
  };
}
