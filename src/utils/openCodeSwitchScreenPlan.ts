/**
 * @description The screen of `/opencode2` as plain data: its text and buttons for every state of the instance's move to OpenCode 2
 * (`opencodeSwitch/README.md`). It is made once and for good, so whatever offers it says first what becomes of the topics, which
 * accounts have to be signed in again, and that there is no way back.
 */

import { formatOpenCodeAccountTitle, type OpenCodeAccountTitle } from '../agentLogin/agentLogin';
import { t } from '../i18n';
import type { KeyRef } from '../opencodeProvision/carryKeys';
import type { OpenCodeInstallFailure } from '../opencodeProvision/installBinary';
import type { OpenCodeSwitchBusy, OpenCodeSwitchFailure, OpenCodeSwitchProblem, OpenCodeSwitchStatus, OpenCodeSwitchStep } from '../opencodeSwitch/switchTypes';
import { compareVersionTexts } from '../selfUpdate/semver';
import type { SessionKey } from '../sessionKey';

export const openCodeSwitchCallbacks = {
  start: 'oc2_start',
  /** Although conversations cannot be read. */
  startAnyway: 'oc2_anyway',
  /** Not that way: back to the offer. */
  dismiss: 'oc2_dismiss',
  cancel: 'oc2_cancel',
  retry: 'oc2_retry',
} as const;

/** The first Node with `process.execve`, by which a plain bot restarts itself. */
const plainRestartNodeVersion = '22.15';
const bytesPerGigabyte = 1024 ** 3;
/** More would outgrow the message, and nobody reads them. */
const maxNamedTopics = 10;

export interface OpenCodeSwitchScreenButton {
  label: string;
  data: string;
}

export interface OpenCodeSwitchScreen {
  text: string;
  rows: OpenCodeSwitchScreenButton[][];
  /** The accounts whose conversations it says cannot be read (`null`: the login that is no account): what «Switch anyway» agrees to. */
  withoutSummaries?: ReadonlyArray<string | null>;
}

/** What an instance on OpenCode 1 can be told before it switches. */
export interface OpenCodeSwitchOffer {
  /** Why it cannot begin now. */
  problems: readonly OpenCodeSwitchProblem[];
  /** The accounts whose sign-in stays behind. */
  signInAgain: readonly OpenCodeAccountTitle[];
  /** OpenCode 2 is not on the disk yet. */
  isDownloadNeeded: boolean;
}

export interface OpenCodeSwitchScreenInput {
  status: OpenCodeSwitchStatus;
  offer: OpenCodeSwitchOffer;
  /** On OpenCode 2: the accounts nobody has signed in yet. */
  notSignedIn: readonly OpenCodeAccountTitle[];
  /** The person has seen how the last try ended, and wants the offer again. */
  isFailureDismissed: boolean;
  getTopicName: (key: SessionKey) => string;
  getAccountName: (account: string) => string;
  getKeyTitle: (key: KeyRef) => OpenCodeAccountTitle;
  nodeVersion: string;
  /** The OpenCode 2 release in use. */
  version: string;
  formatTime: (epochMs: number) => string;
}

function quoteName(name: string): string {
  return `«${name}»`;
}

function formatTitles(titles: readonly OpenCodeAccountTitle[]): string {
  return titles.map(formatOpenCodeAccountTitle).join(', ');
}

function formatTopics({ topics }: OpenCodeSwitchBusy, getTopicName: OpenCodeSwitchScreenInput['getTopicName']): string {
  const names = topics.slice(0, maxNamedTopics).map((key) => quoteName(getTopicName(key))).join(', ');
  return topics.length > maxNamedTopics ? `${names} +${topics.length - maxNamedTopics}` : names;
}

function createButton(label: string, data: string): OpenCodeSwitchScreenButton {
  return { label, data };
}

function getRetryRows(): OpenCodeSwitchScreenButton[][] {
  return [[createButton(t('openCodeSwitch.screen.tryAgainButtonLabel'), openCodeSwitchCallbacks.retry)]];
}

// — Before the switch —

function getProblemReason(problem: OpenCodeSwitchProblem, nodeVersion: string): string {
  const getNodeReason = (required: string): string => t('openCodeSwitch.screen.nodeReason', { required, version: nodeVersion });
  switch (problem.kind) {
    case 'restart':
      return (compareVersionTexts(nodeVersion, `${plainRestartNodeVersion}.0`) ?? 0) < 0
        ? getNodeReason(plainRestartNodeVersion)
        : t('openCodeSwitch.screen.noRestartReason');
    case 'node':
      return getNodeReason(problem.required);
    case 'noBuild':
      return t('openCodeSwitch.screen.noBuildReason');
    case 'noSpace':
      return t('openCodeSwitch.screen.spaceReason', { size: Math.ceil(problem.requiredBytes / bytesPerGigabyte).toString() });
    case 'remoteServer':
      return t('openCodeSwitch.screen.remoteServerReason');
    case 'update':
      return t('openCodeSwitch.screen.updateReason');
    case 'accountsUnreadable':
      return t('openCodeSwitch.accountsUnreadableReason');
    case 'activationUnreadable':
      return t('openCodeSwitch.activationUnreadableReason');
  }
}

function getProblemReasons(problems: readonly OpenCodeSwitchProblem[], nodeVersion: string): string {
  return problems.map((problem) => getProblemReason(problem, nodeVersion)).join('; ');
}

function getInstallReason(cause: Exclude<OpenCodeInstallFailure, 'cancelled'>): string {
  switch (cause) {
    case 'download':
      return t('openCodeSwitch.screen.downloadReason');
    case 'checksum':
      return t('openCodeSwitch.screen.checksumReason');
    case 'unpack':
      return t('openCodeSwitch.screen.unpackReason');
    case 'version':
      return t('openCodeSwitch.screen.binaryReason');
    case 'disk':
      return t('openCodeSwitch.screen.saveReason');
  }
}

function getFormerServerDownText(accounts: ReadonlyArray<string | null>, getAccountName: OpenCodeSwitchScreenInput['getAccountName']): string {
  const names = accounts.flatMap((account) => (account === null ? [] : [quoteName(getAccountName(account))]));
  // The default login has no name a person knows it by: its topics are named instead.
  if (names.length === 0) return t('openCodeSwitch.screen.formerServerDown');
  if (accounts.includes(null)) return t('openCodeSwitch.screen.formerServersDown', { accounts: names.join(', ') });
  if (names.length === 1) return t('openCodeSwitch.screen.formerAccountDown', { account: names[0] });
  return t('openCodeSwitch.screen.formerAccountsDown', { accounts: names.join(', ') });
}

/** How the last try ended, in place of the heading. */
function getFailureText(failure: OpenCodeSwitchFailure, { getTopicName, getAccountName, nodeVersion }: OpenCodeSwitchScreenInput): string {
  const getText = (reason: string): string => t('openCodeSwitch.screen.failed', { reason });
  switch (failure.kind) {
    case 'cancelled':
      return t('openCodeSwitch.screen.cancelled');
    case 'refused':
      return getText(getProblemReasons(failure.problems, nodeVersion));
    case 'formerServerDown':
      return getFormerServerDownText(failure.accounts, getAccountName);
    case 'binary':
      return failure.cause === 'cancelled' ? t('openCodeSwitch.screen.cancelled') : getText(getInstallReason(failure.cause));
    case 'trial':
      return getText(t('openCodeSwitch.screen.trialReason'));
    case 'busy':
      return getText(failure.busy.topics.length === 0
        ? t('openCodeSwitch.screen.busyReason')
        : t('openCodeSwitch.screen.busyTopicsReason', { topics: formatTopics(failure.busy, getTopicName) }));
    case 'noSpace':
      return getText(t('openCodeSwitch.noSpaceReason'));
    case 'restart':
      return getText(t('openCodeSwitch.screen.notRestartedReason'));
    case 'interrupted':
      return getText(t('openCodeSwitch.screen.interruptedReason'));
    case 'unexpected':
      return getText(t('openCodeSwitch.setupFailedReason'));
  }
}

function getOfferRows(failure: OpenCodeSwitchFailure | null): OpenCodeSwitchScreenButton[][] {
  if (failure?.kind === 'formerServerDown') {
    return [
      [createButton(t('openCodeSwitch.screen.switchAnywayButtonLabel'), openCodeSwitchCallbacks.startAnyway)],
      [createButton(t('openCodeSwitch.screen.cancelButtonLabel'), openCodeSwitchCallbacks.dismiss)],
    ];
  }
  const isFirstTry = failure === null || failure.kind === 'cancelled' || (failure.kind === 'binary' && failure.cause === 'cancelled');
  const label = isFirstTry ? t('openCodeSwitch.screen.switchButtonLabel') : t('openCodeSwitch.screen.tryAgainButtonLabel');
  return [[createButton(label, openCodeSwitchCallbacks.start)]];
}

function buildOfferScreen(input: OpenCodeSwitchScreenInput): OpenCodeSwitchScreen {
  const { status: { lastFailure }, offer: { problems, signInAgain, isDownloadNeeded }, isFailureDismissed, nodeVersion } = input;
  // A refusal whose reasons are still there is said below, once.
  const failure = isFailureDismissed || (lastFailure?.kind === 'refused' && problems.length > 0) ? null : lastFailure;
  const signInLines = signInAgain.map((title) => `• ${formatOpenCodeAccountTitle(title)}`);
  const paragraphs = [
    failure === null ? t('openCodeSwitch.screen.offHeading') : getFailureText(failure, input),
    // It has just said that some begin without a summary.
    t(failure?.kind === 'formerServerDown' ? 'openCodeSwitch.screen.otherTopicsLine' : 'openCodeSwitch.screen.topicsLine'),
    ...(signInLines.length === 0 ? [] : [[t('openCodeSwitch.screen.signInAgainHeading'), ...signInLines].join('\n')]),
    t(isDownloadNeeded ? 'openCodeSwitch.screen.durationLine' : 'openCodeSwitch.screen.durationWithoutDownloadLine'),
    `⚠️ ${t('openCodeSwitch.screen.noWayBackLine')}`,
    ...(problems.length === 0 ? [] : [t('openCodeSwitch.screen.notPossible', { reason: getProblemReasons(problems, nodeVersion) })]),
  ];
  return {
    text: paragraphs.join('\n\n'),
    rows: problems.length === 0 ? getOfferRows(failure) : [],
    ...(failure?.kind === 'formerServerDown' ? { withoutSummaries: failure.accounts } : {}),
  };
}

// — While it is prepared —

/** The steps a person can follow; `commit` is a moment of the restart. */
const shownSteps = ['checks', 'binary', 'trial', 'idle', 'collect', 'restart'] as const satisfies readonly OpenCodeSwitchStep[];

function getStepLines({ step, isWithDownload, busy }: NonNullable<OpenCodeSwitchStatus['job']>, getTopicName: OpenCodeSwitchScreenInput['getTopicName']): string[] {
  const waiting = t('openCodeSwitch.screen.idleStep');
  const texts: Record<(typeof shownSteps)[number], { now: string; done: string | null }> = {
    // That it can work here is worth no line once it is known.
    checks: { now: t('openCodeSwitch.screen.checksStep'), done: null },
    // With OpenCode 2 on the disk this step only looks at it.
    binary: isWithDownload
      ? { now: t('openCodeSwitch.screen.binaryStep'), done: t('openCodeSwitch.screen.binaryDone') }
      : { now: t('openCodeSwitch.screen.checksStep'), done: null },
    trial: { now: t('openCodeSwitch.screen.trialStep'), done: t('openCodeSwitch.screen.trialDone') },
    idle: { now: busy === null || busy.topics.length === 0 ? waiting : `${waiting}: ${formatTopics(busy, getTopicName)}`, done: t('openCodeSwitch.screen.idleDone') },
    collect: { now: t('openCodeSwitch.screen.collectStep'), done: t('openCodeSwitch.screen.collectDone') },
    restart: { now: t('openCodeSwitch.screen.restartStep'), done: null },
  };
  const current = step === 'commit' ? 'restart' : step;
  const done = shownSteps.slice(0, shownSteps.indexOf(current)).flatMap((earlier) => texts[earlier].done ?? []);
  return [...done.map((text) => `✓ ${text}`), `⏳ ${texts[current].now}`];
}

function buildJobScreen(job: NonNullable<OpenCodeSwitchStatus['job']>, getTopicName: OpenCodeSwitchScreenInput['getTopicName']): OpenCodeSwitchScreen {
  if (job.isCancelling) return { text: t('openCodeSwitch.screen.cancelling'), rows: [] };
  return {
    text: [t('openCodeSwitch.screen.switching'), ...getStepLines(job, getTopicName)].join('\n'),
    rows: job.isCancellable ? [[createButton(t('openCodeSwitch.screen.cancelButtonLabel'), openCodeSwitchCallbacks.cancel)]] : [],
  };
}

// — After it —

function buildNotReadyScreen({ runs, setup: { failure, isRestartNeeded } }: OpenCodeSwitchStatus, reason = failure ?? ''): OpenCodeSwitchScreen {
  const text = t(runs === 2 ? 'openCodeSwitch.screen.onNotReady' : 'openCodeSwitch.screen.notReady', { reason });
  if (!isRestartNeeded) return { text, rows: getRetryRows() };
  // The bot does not know what the damaged file said, so it cannot write it anew.
  return { text: runs === null ? `${text}\n\n${t('openCodeSwitch.screen.deleteActivation')}` : text, rows: [] };
}

function buildOnScreen({ status: { switchedAtMs, setup, leftover }, notSignedIn, getAccountName, getKeyTitle, version, formatTime }: OpenCodeSwitchScreenInput): OpenCodeSwitchScreen {
  const heading = [
    switchedAtMs === null ? t('openCodeSwitch.screen.onHeading') : t('openCodeSwitch.screen.onSinceHeading', { time: formatTime(switchedAtMs) }),
    t('openCodeSwitch.screen.version', { version }),
  ].join('\n');
  if (setup.isRunning) return { text: `${heading}\n\n⏳ ${t('openCodeSwitch.screen.settingUp')}`, rows: [] };
  const paragraphs = [
    ...setup.silentAccounts.map(({ account, reason }) => (account === null
      ? t('openCodeSwitch.screen.defaultLoginSilent', { reason })
      : t('openCodeSwitch.screen.accountSilent', { account: quoteName(getAccountName(account)), reason }))),
    ...(notSignedIn.length === 0 ? [] : [t('openCodeSwitch.screen.notSignedIn', { accounts: formatTitles(notSignedIn) })]),
    ...(setup.openKeys.length === 0 ? [] : [t('openCodeSwitch.screen.openKeys', {
      accounts: formatTitles(setup.openKeys.map(getKeyTitle)),
      button: t('openCodeSwitch.screen.tryAgainButtonLabel'),
    })]),
    ...(leftover.unprovenEndpoint === null ? [] : [t('openCodeSwitch.screen.unprovenServer', { url: leftover.unprovenEndpoint })]),
    ...(leftover.failedPids.length === 0 ? [] : [t('openCodeSwitch.screen.unstoppedServers', { pids: leftover.failedPids.join(', ') })]),
    ...(leftover.unreadRecords.length === 0 ? [] : [t('openCodeSwitch.screen.unreadRecords', { files: leftover.unreadRecords.join(', ') })]),
  ];
  return {
    text: [heading, ...paragraphs].join('\n\n'),
    rows: setup.silentAccounts.length > 0 || setup.openKeys.length > 0 ? getRetryRows() : [],
  };
}

export function buildOpenCodeSwitchScreen(input: OpenCodeSwitchScreenInput): OpenCodeSwitchScreen {
  const { status, getTopicName } = input;
  if (status.job !== null) return buildJobScreen(status.job, getTopicName);
  // «Try again» has written the damaged file anew.
  if (status.runs === null && status.setup.isRunning) return { text: `${t('openCodeSwitch.screen.switching')}\n⏳ ${t('openCodeSwitch.screen.restartStep')}`, rows: [] };
  // Whatever failed is being tried again.
  if (status.setup.failure !== null && !(status.runs === 2 && status.setup.isRunning)) return buildNotReadyScreen(status);
  // Right at the start, before the file was looked at.
  if (status.runs === null) return buildNotReadyScreen(status, t('openCodeSwitch.activationUnreadableReason'));
  return status.runs === 2 ? buildOnScreen(input) : buildOfferScreen(input);
}

/** @description What becomes of the message the progress was shown in, once another one shows it. */
export function getOpenCodeSwitchMovedText(): string {
  return t('openCodeSwitch.screen.movedToAnotherMessage');
}
