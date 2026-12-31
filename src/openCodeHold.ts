/**
 * @description The messages of a topic are kept while the bot changes its OpenCode version and OpenCode is not ready to take them, and
 * go to the agent by themselves once it is. Nothing a person wrote, no scheduled run and no wait for a limit is lost to a switch, and
 * nothing is sent twice.
 *
 * Main scenarios:
 *  - A person writes while the bot switches: the message waits in `state.json`, survives the restart and arrives afterwards, behind what
 *    was kept before it.
 *  - The switch or the server fails: the topic is told why, and that the message is kept. It goes on the next try.
 *  - The program file of OpenCode is gone and is downloaded again: the topics with something waiting hear one line when that begins and
 *    one when it ends badly. A server that stays down is tried again every few minutes, without a word more.
 *  - The start of the bot left the conversations unopened ({@link OpenCodeHoldPorts.listKeysLeftUnopened}): they are opened by themselves.
 *  - The person has the topic taken over by Claude meanwhile: what was kept goes there.
 *  - A command that would start, move or end the conversation is answered with the reason instead ({@link OpenCodeHold.getCommandRefusal}).
 *
 * What is kept lies in the queue of the held prompts (`utils/limitHeldPromptQueue.ts`); only {@link OpenCodeHold.open} takes it out, one
 * at a time and in order. An instance that never switched has nothing kept and nothing to tell, so nobody is held there.
 */

import { AgentBackendNoticeError, AgentBackendUnavailableError } from './adapters/backendUnavailableError';
import { checkIsTelegramKey } from './connectors/telegram/sessionKeyCodec';
import { t } from './i18n';
import type { KeyRef } from './opencodeProvision/carryKeys';
import { keyToString, type SessionKey } from './sessionKey';
import { getErrorText } from './utils/errorText';
import type { LimitHeldPromptQueue } from './utils/limitHeldPromptQueue';
import type { OpenCodeHeldPrompt } from './utils/limitHeldPrompts';

/** Where the switch stands, as far as it concerns the topics. Handed over at every change of it. */
export interface OpenCodeHoldView {
  isSwitching: boolean;
  /** Why the version that is to run cannot, in the words the topic is told. */
  failure: string | null;
  /** Sign-ins that were brought along and not tried yet. */
  untriedKeys: readonly KeyRef[];
}

export type OpenCodeHoldReason =
  | { kind: 'switching' }
  | { kind: 'failed'; reason: string }
  | { kind: 'keyNotTried' }
  /** The account's server has not answered since the bot started, cannot be started now, or the conversation is not open yet. A command may start it all the same. */
  | { kind: 'serverSilent' };

/** Whether a kept prompt is done with, or stays and what the topic is told of that; no `getText`: whoever has it wait now hands it on. */
export type KeptPromptDelivery = { isOver: true } | { isOver: false; getText?: () => string };

export interface OpenCodeHoldPorts {
  queue: Pick<LimitHeldPromptQueue, 'addOpenCodePrompt' | 'listOpenCodePrompts' | 'removeOpenCodePrompt'>;
  listKeysWithHeldPrompts: () => SessionKey[];
  listKeysWithOpenRequest: () => SessionKey[];
  checkIsOnOpenCode: (key: SessionKey) => boolean;
  /** A shell has the agent's place: what is typed there goes ahead of anything kept for an agent. */
  checkIsTerminal: (key: SessionKey) => boolean;
  /** The sign-in `key`'s conversation runs on; `provider: null`: not known. */
  getSignInOf: (key: SessionKey) => { account: string | null; provider: string | null };
  /** Whether the conversation goes on from one the running version cannot see. */
  checkIsHandoverPending: (key: SessionKey) => boolean;
  checkHasServerAnswered: (key: SessionKey) => boolean;
  /** Resolves once the server of `key`'s account is up and its conversations left unopened are open; rejects when it stays down. */
  bringServerUp: (key: SessionKey) => Promise<void>;
  /** The conversations the start of the bot did not open, as it waits for no server. */
  listKeysLeftUnopened: () => SessionKey[];
  /** The server of `key`'s account does not run, and its program file is not there to start it from. */
  checkIsProgramMissing: (key: SessionKey) => boolean;
  checkIsProgramDownloading: () => boolean;
  /** A download that failed a moment ago is not begun again; from here on it may be, but not over a full disk. */
  forgetDownloadFailure: () => void;
  /** Between a start of a server that failed and the next one, as long as something waits for it. */
  retryDelayMs?: number;
  /** Resolves once no command ends or moves the conversation. */
  waitForConversationChange: (key: SessionKey) => Promise<void>;
  /** Something else has the conversation wait: a usage limit, a pause. Whoever ends that calls {@link OpenCodeHold.open}. */
  checkIsDeliveryBlocked: (key: SessionKey) => boolean;
  /** Hand one kept prompt to the agent, and call `onDelivered` in the tick it landed, ahead of any save: it is kept no more from there on. */
  deliver: (key: SessionKey, prompt: OpenCodeHeldPrompt, onDelivered: () => void) => Promise<KeptPromptDelivery>;
  /** The hold of a topic with an open request is over: have its agent, which may be down, reminded of it. */
  resumeOpenRequests: (key: SessionKey) => void;
  /** Save `state.json` now. */
  save: () => Promise<void>;
  tellTopic: (key: SessionKey, getText: () => string) => void;
  /** The OpenCode version the bot runs. */
  getVersion: () => string;
}

export interface OpenCodeHold {
  setView: (view: OpenCodeHoldView) => void;
  /** The view a start of the bot begins with. Nothing is handed on: no session is restored yet, and {@link openAll} follows. */
  startWith: (view: OpenCodeHoldView) => void;
  /** Why the topic's messages are kept now; `null`: they are not. Only reads. */
  checkIsHeld: (key: SessionKey) => OpenCodeHoldReason | null;
  /** Whether a message for the topic has to be kept: it is held, or something kept earlier goes first. */
  checkIsLineNeeded: (key: SessionKey) => boolean;
  /** The requests with a prompt that is kept: nobody else posts it. */
  listKeptRequestIds: (key: SessionKey) => string[];
  /** Keep `prompt` (in this tick) and save. The topic is told when that is not for sure, or when OpenCode has failed. */
  keep: (key: SessionKey, prompt: Omit<OpenCodeHeldPrompt, 'id'>) => Promise<void>;
  /**
   * Hand on what is kept for the topic, as far as nothing holds it. Starts the account's server when only that is missing; with
   * nothing kept it does nothing, so whoever ends a wait of any kind may call it.
   */
  open: (key: SessionKey) => Promise<void>;
  /** {@link open} for every topic that has something kept, or an open request or a retry that waits. At a start, and for «Try again». */
  openAll: () => Promise<void>;
  /** Something has changed that may have ended a hold: open what is held no more. */
  review: () => void;
  /** The download of the program file has begun. */
  noteDownloadBegun: () => void;
  /** Resolves once the topic is not held. Has the account's server started when only that is missing. */
  waitUntilOpen: (key: SessionKey) => Promise<void>;
  /** What a command or button that starts, moves or ends the topic's conversation is answered with; `null`: it works as always. */
  getCommandRefusal: (key: SessionKey) => string | null;
  /** What a button of a tool server's request is answered with while its conversation is not open. */
  getNotOpenText: () => string;
  /** {@link getCommandRefusal} of a command for all topics. */
  getCommandRefusalForAll: () => string | null;
  /** The conversation ends, and its people's messages with it: they are kept no more. Whether there were any. */
  dropPersonPrompts: (key: SessionKey) => boolean;
}

export const openCodeNotSwitching: OpenCodeHoldView = { isSwitching: false, failure: null, untriedKeys: [] };

/** The production wait between two tries to start a server that something waits for. */
export const openCodeServerRetryDelayMs = 5 * 60_000;

const noSpaceErrorCode = 'ENOSPC';

/** @description What a failure is called in a line of the topic, without a full stop. How a server failed to start stays in the log. */
export function getOpenCodeFailureReason(error: unknown): string {
  const message = getErrorText(error);
  // Also as the cause of a server that does not start.
  if ((error instanceof Error && 'code' in error && error.code === noSpaceErrorCode) || message.includes(noSpaceErrorCode)) return t('openCodeSwitch.noSpaceReason');
  if (error instanceof AgentBackendUnavailableError && !(error instanceof AgentBackendNoticeError)) return t('openCodeSwitch.serverDownReason');
  return (error instanceof AgentBackendNoticeError ? error.notice : message).replace(/\.\s*$/, '');
}

export function createOpenCodeHold(ports: OpenCodeHoldPorts): OpenCodeHold {
  let view = openCodeNotSwitching;
  /** The topics whose kept prompts are being handed on. */
  const opening = new Map<string, Promise<void>>();
  /** The attempts to bring a server up, by account: topics of one account wait for the same one. */
  const serverStarts = new Map<string | null, Promise<void>>();
  const waiting = new Map<string, { key: SessionKey; resolves: Array<() => void> }>();
  /** The next tries of the servers that did not start, by account. */
  const retries = new Map<string | null, NodeJS.Timeout>();
  /** What the topics were told last of why their messages are kept, until that changes. */
  const told = new Map<string, 'download' | 'failure'>();

  const checkHasKept = (key: SessionKey): boolean => ports.queue.listOpenCodePrompts(key).length > 0;
  const checkIsIn = (list: SessionKey[], key: SessionKey): boolean => list.some((other) => keyToString(other) === keyToString(key));
  const checkIsLeftUnopened = (key: SessionKey): boolean => checkIsIn(ports.listKeysLeftUnopened(), key);
  /** Whether anybody misses the topic's agent now. */
  const checkIsAwaited = (key: SessionKey): boolean => checkHasKept(key) || waiting.has(keyToString(key)) || checkIsIn(ports.listKeysWithOpenRequest(), key);

  function checkIsOnUntriedKey(key: SessionKey): boolean {
    if (view.untriedKeys.length === 0) return false;
    const signIn = ports.getSignInOf(key);
    // The login that is no account holds a key of every provider: only the topic's own counts.
    return view.untriedKeys.some(({ account, provider }) => account === signIn.account && (account !== null || signIn.provider === null || signIn.provider === provider));
  }

  function checkIsHeld(key: SessionKey): OpenCodeHoldReason | null {
    if (!ports.checkIsOnOpenCode(key)) return null;
    if (view.isSwitching) return { kind: 'switching' };
    if (view.failure !== null) return { kind: 'failed', reason: view.failure };
    if (checkIsOnUntriedKey(key)) return { kind: 'keyNotTried' };
    if (checkIsLeftUnopened(key) || ports.checkIsProgramMissing(key)) return { kind: 'serverSilent' };
    const isServerNeeded = checkHasKept(key) || ports.checkIsHandoverPending(key);
    return isServerNeeded && !ports.checkHasServerAnswered(key) ? { kind: 'serverSilent' } : null;
  }

  /** Whether the hold leaves the topic no way to go on by itself: a silent server is only to be started. */
  function checkIsShut(key: SessionKey): boolean {
    const reason = checkIsHeld(key);
    return reason !== null && reason.kind !== 'serverSilent';
  }

  function tellWhyKept(key: SessionKey, getText: () => string): void {
    const topic = keyToString(key);
    // A tracker's issue is told nothing of the bot's own state.
    if (told.get(topic) === 'failure' || !checkIsTelegramKey(key)) return;
    told.set(topic, 'failure');
    ports.tellTopic(key, getText);
  }

  /** The line of a download that runs; one that begins after a failure was told is the bot's own next try. */
  function tellOfDownload(key: SessionKey): void {
    const topic = keyToString(key);
    if (!ports.checkIsProgramDownloading() || told.has(topic) || !checkIsTelegramKey(key) || !checkIsAwaited(key)) return;
    told.set(topic, 'download');
    ports.tellTopic(key, getNotReadyText(key, () => t('openCodeSwitch.binaryDownloadingReason')));
  }

  function getNotReadyText(key: SessionKey, getReason: () => string): () => string {
    const hasMessage = ports.queue.listOpenCodePrompts(key).some(({ kind }) => kind === 'person');
    return () => t(hasMessage ? 'openCodeSwitch.notReadyMessageKept' : 'openCodeSwitch.notReady', { version: ports.getVersion(), reason: getReason() });
  }

  function resolveWaiting(): void {
    for (const [topic, { key, resolves }] of waiting) {
      if (checkIsHeld(key) !== null) continue;
      waiting.delete(topic);
      for (const resolve of resolves) resolve();
    }
  }

  async function startServer(key: SessionKey): Promise<boolean> {
    const { account } = ports.getSignInOf(key);
    let start = serverStarts.get(account);
    if (start === undefined) {
      start = ports.bringServerUp(key).finally(() => { serverStarts.delete(account); });
      serverStarts.set(account, start);
      // The other topics of the account waited for it as well.
      void start.then(review, () => scheduleRetry(account));
    }
    tellOfDownload(key);
    try {
      await start;
      return true;
    } catch (error) {
      console.warn(`[openCodeHold] ${keyToString(key)}: the server does not answer, what is kept stays:`, getErrorText(error));
      if (checkIsAwaited(key)) tellWhyKept(key, getNotReadyText(key, () => getOpenCodeFailureReason(error)));
      return false;
    }
  }

  /** Nobody else may come to start the server again: what waits for it would lie there. */
  function scheduleRetry(account: string | null): void {
    if (retries.has(account)) return;
    const timer = setTimeout(() => {
      retries.delete(account);
      ports.forgetDownloadFailure();
      void openHeld((key) => ports.getSignInOf(key).account === account);
    }, ports.retryDelayMs ?? openCodeServerRetryDelayMs);
    timer.unref();
    retries.set(account, timer);
  }

  /** Hand `prompt` on and take it out of the queue; `false`: it stays. */
  async function handOn(key: SessionKey, prompt: OpenCodeHeldPrompt): Promise<boolean> {
    const remove = (): void => ports.queue.removeOpenCodePrompt(key, prompt.id);
    const delivery = await ports.deliver(key, prompt, remove);
    if (!delivery.isOver) {
      // One that `/new` dropped meanwhile is kept no more, and the topic was told so.
      const isStillKept = ports.queue.listOpenCodePrompts(key).some(({ id }) => id === prompt.id);
      if (isStillKept && delivery.getText !== undefined) tellWhyKept(key, delivery.getText);
      return false;
    }
    remove();
    told.delete(keyToString(key));
    // A kill from here on must not send it again. What could not be saved now goes with the next save.
    await ports.save().catch((error) => console.error(`[openCodeHold] ${keyToString(key)}: what was handed on could not be saved as such:`, error));
    return true;
  }

  /** `true`: nothing holds the topic, and nothing is kept for it any more. */
  async function handOnKept(key: SessionKey): Promise<boolean> {
    while (checkHasKept(key) || checkIsHeld(key) !== null) {
      await ports.waitForConversationChange(key);
      if (checkIsShut(key)) return false;
      if (checkIsHeld(key) !== null) {
        // A server that is up and still does not count as such would be asked for ever.
        if (!(await startServer(key)) || checkIsHeld(key)?.kind === 'serverSilent') return false;
        continue;
      }
      resolveWaiting();
      const prompt = ports.queue.listOpenCodePrompts(key).at(0);
      if (prompt === undefined) continue;
      if (ports.checkIsTerminal(key) || ports.checkIsDeliveryBlocked(key) || !(await handOn(key, prompt))) return false;
    }
    resolveWaiting();
    return true;
  }

  function open(key: SessionKey): Promise<void> {
    const topic = keyToString(key);
    const underWay = opening.get(topic);
    // It reads the queue before each prompt, so what has come meanwhile is handed on by it.
    if (underWay !== undefined) return underWay;
    const run = handOnKept(key)
      .catch((error) => {
        console.error(`[openCodeHold] ${topic}: handing on what is kept broke off, it stays:`, error);
        return false;
      })
      .then((isAllHandedOn) => {
        opening.delete(topic);
        // Kept after the last look at the queue.
        return isAllHandedOn && checkHasKept(key) ? open(key) : undefined;
      });
    opening.set(topic, run);
    return run;
  }

  /** {@link open} for a topic with an open request: its agent was at work when the bot restarted, and only one that is up is reminded. */
  async function openForRequest(key: SessionKey): Promise<void> {
    await open(key);
    if (checkIsHeld(key) === null) ports.resumeOpenRequests(key);
  }

  /** The topics with something kept, a retry that waits, or a conversation the start left unopened. */
  function listKeysToOpen(): SessionKey[] {
    const keys = [...ports.listKeysWithHeldPrompts().filter(checkHasKept), ...[...waiting.values()].map(({ key }) => key), ...ports.listKeysLeftUnopened()];
    return [...new Map(keys.map((key) => [keyToString(key), key])).values()];
  }

  /** Tell a topic whose messages wait for a version that cannot run; whether it is one. */
  function tellOfFailedVersion(key: SessionKey): boolean {
    const reason = checkIsHeld(key);
    if (reason?.kind !== 'failed') return false;
    if (checkHasKept(key)) tellWhyKept(key, getNotReadyText(key, () => reason.reason));
    return true;
  }

  /** Open the topics that wait, those of `checkIsMeant`; the ones with an open request for that too. */
  async function openHeld(checkIsMeant: (key: SessionKey) => boolean): Promise<void> {
    const heldWithRequest = ports.listKeysWithOpenRequest().filter((key) => checkIsMeant(key) && checkIsHeld(key) !== null);
    await Promise.all([...listKeysToOpen().filter(checkIsMeant).map(open), ...heldWithRequest.map(openForRequest)]);
  }

  async function openAll(): Promise<void> {
    told.clear();
    for (const key of listKeysToOpen()) tellOfFailedVersion(key);
    await openHeld(() => true);
  }

  function review(): void {
    resolveWaiting();
    for (const key of ports.listKeysWithHeldPrompts()) if (checkHasKept(key) && checkIsHeld(key) === null) void open(key);
    for (const key of ports.listKeysLeftUnopened()) if (ports.checkHasServerAnswered(key) && !checkIsShut(key)) void open(key);
  }

  function setView(next: OpenCodeHoldView): void {
    const shutWithRequest = ports.listKeysWithOpenRequest().filter(checkIsShut);
    view = next;
    told.clear();
    resolveWaiting();
    for (const key of listKeysToOpen()) if (!tellOfFailedVersion(key) && !checkIsShut(key)) void open(key);
    for (const key of shutWithRequest) if (!checkIsShut(key)) void openForRequest(key);
  }

  async function keep(key: SessionKey, prompt: Omit<OpenCodeHeldPrompt, 'id'>): Promise<void> {
    const topic = keyToString(key);
    const isPerson = prompt.kind === 'person';
    // A person who writes again is answered again.
    if (isPerson && told.get(topic) === 'failure') told.delete(topic);
    if (!ports.queue.addOpenCodePrompt(key, prompt)) console.log(`[openCodeHold] ${topic}: this ${prompt.kind} is kept already`);
    else console.log(`[openCodeHold] ${topic}: a prompt (${prompt.kind}) is kept until OpenCode is ready`);
    try {
      await ports.save();
      tellOfFailedVersion(key);
      if (!checkIsShut(key)) tellOfDownload(key);
    } catch (error) {
      console.error(`[openCodeHold] ${topic}: what is kept could not be saved:`, error);
      if (isPerson && checkIsTelegramKey(key)) {
        ports.tellTopic(key, () => t('openCodeSwitch.notReadyMessageKeptUntilRestart', { version: ports.getVersion(), reason: getOpenCodeFailureReason(error) }));
      }
    }
    if (!checkIsShut(key)) void open(key);
  }

  function getRefusalOf(reason: OpenCodeHoldReason | null): string | null {
    if (reason === null || reason.kind === 'serverSilent') return null;
    if (reason.kind === 'failed') return t('openCodeSwitch.commandNotReady', { version: ports.getVersion(), reason: reason.reason });
    return t('openCodeSwitch.commandTryAgainSoon');
  }

  return {
    setView,
    startWith: (next) => { view = next; },
    checkIsHeld,
    checkIsLineNeeded: (key) => !ports.checkIsTerminal(key) && (checkIsHeld(key) !== null || checkHasKept(key)),
    listKeptRequestIds: (key) => ports.queue.listOpenCodePrompts(key).flatMap(({ requestId }) => requestId ?? []),
    keep,
    open: (key) => (checkHasKept(key) ? open(key) : Promise.resolve()),
    openAll,
    review,
    noteDownloadBegun: () => {
      for (const key of [...listKeysToOpen(), ...ports.listKeysWithOpenRequest()]) if (checkIsHeld(key)?.kind === 'serverSilent') tellOfDownload(key);
    },
    waitUntilOpen: async (key) => {
      if (checkIsHeld(key) === null) return;
      const topic = keyToString(key);
      const opened = new Promise<void>((resolve) => {
        const entry = waiting.get(topic) ?? { key, resolves: [] };
        entry.resolves.push(resolve);
        waiting.set(topic, entry);
      });
      if (!checkIsShut(key)) void open(key);
      await opened;
    },
    getCommandRefusal: (key) => getRefusalOf(checkIsHeld(key)),
    getNotOpenText: () => t('openCodeSwitch.notReady', {
      version: ports.getVersion(),
      reason: t(ports.checkIsProgramDownloading() ? 'openCodeSwitch.binaryDownloadingReason' : 'openCodeSwitch.serverDownReason'),
    }),
    getCommandRefusalForAll: () => {
      if (view.isSwitching) return getRefusalOf({ kind: 'switching' });
      return getRefusalOf(view.failure === null ? null : { kind: 'failed', reason: view.failure });
    },
    dropPersonPrompts: (key) => {
      const dropped = ports.queue.listOpenCodePrompts(key).filter(({ kind }) => kind === 'person');
      for (const { id } of dropped) ports.queue.removeOpenCodePrompt(key, id);
      return dropped.length > 0;
    },
  };
}
