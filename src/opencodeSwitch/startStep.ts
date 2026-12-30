/**
 * @description What every start of the bot does about the switch to OpenCode 2 (the table of `README.md`). Before any session is taken
 * up: {@link OpenCodeSwitchSetup.carryOver} looks at what it finds, brings the accounts and the topics over (local writes only: a bot
 * that is away for more than a minute drops what was sent meanwhile). With the polling on: {@link OpenCodeSwitchSetup.finish} stores the
 * keys and stops the OpenCode 1 servers. Whatever is done is taken off `switch.json`, so a start after a kill goes on with the rest.
 *
 * A key is tried once its account's server answers, and before the topics of the account go on: a topic is held for the first attempt
 * only ({@link KeyStand} `first`), and afterwards for as long as the server is silent.
 */

import { t } from '../i18n';
import { getOpenCodeFailureReason } from '../openCodeHold';
import type { OpenCodeV2ActivationInput } from '../opencodeProvision/activationFile';
import type { CarriedKeyOutcome, KeyRef } from '../opencodeProvision/carryKeys';
import type { OpenCodeVersion } from '../opencodeProvision/ownServers';
import type { OpenCodeSwitchRecord } from '../utils/openCodeCarryOver';
import { getOpenCodeSetupFailureReason } from './setupFailure';
import { checkIsAnythingOpen, type OpenCodeSwitchFile } from './switchFile';
import type { SwitchFileKeeper } from './switchFileKeeper';
import { openCodeSwitchHotRestartLimitMs, openCodeSwitchLastRedrawLimitMs } from './switchTiming';
import type { OpenCodeSwitchPorts, OpenCodeSwitchStatus, SilentOpenCodeAccount } from './switchTypes';

/** How often a server that did not come up is looked at again, in memory: something else may have started it. */
const silentServerPollMs = 1000;

/**
 * `first`: not tried since this start, its topics wait. `serverSilent`: the attempt could not be made; it is as soon as the server
 * answers. `failed`: tried and refused for now; the next start or «Try again» does it once more.
 */
type KeyStand = 'first' | 'serverSilent' | 'failed';

function checkIsSameKey(left: KeyRef, right: KeyRef): boolean {
  return left.account === right.account && left.provider === right.provider;
}

export interface OpenCodeSwitchSetup {
  carryOver: () => Promise<void>;
  finish: () => Promise<void>;
  /** Everything that is still open once more; `false`: there is nothing this process can do. */
  retry: () => Promise<boolean>;
  /** The account's server up, and the keys that waited for it tried. */
  bringServerUp: (account: string | null) => Promise<void>;
  /** Whether the account's server answers and no key waits for it: its topics may go on. */
  checkIsAccountReady: (account: string | null) => boolean;
  /** The person has signed in: a key brought along for it is not needed. */
  noteSignedIn: (key: KeyRef) => void;
  /** Have the keys that wait for the account stored first: the sign-in that follows goes in front of them, and is the one in use. */
  waitForKeys: (account: string | null) => Promise<void>;
  checkIsRunning: () => boolean;
  /** Resolves once {@link finish} is over. */
  waitUntilFinished: () => Promise<void>;
  /** The topics are being taken over. */
  checkIsCarrying: () => boolean;
  getFailure: () => string | null;
  listUntriedKeys: () => KeyRef[];
  getStatus: () => { setup: Omit<OpenCodeSwitchStatus['setup'], 'failure' | 'isRestartNeeded'>; leftover: OpenCodeSwitchStatus['leftover'] };
  /** This start found a switch that had begun, and took it back. */
  checkIsInterrupted: () => boolean;
  /** Only a restart by hand helps. */
  checkIsRestartNeeded: () => boolean;
  /** Where the file this start found says the switch is shown. */
  getFoundScreen: () => Pick<OpenCodeSwitchFile, 'message' | 'isEndShown'>;
  stop: () => void;
}

/** @param onChange Resolves once the screen shows the change. */
export function createOpenCodeSwitchSetup(ports: OpenCodeSwitchPorts, files: SwitchFileKeeper, onChange: () => Promise<void>): OpenCodeSwitchSetup {
  const { hotRestartLimitMs = openCodeSwitchHotRestartLimitMs } = ports.timings ?? {};
  let failure: string | null = null;
  let isCarrying = false;
  let isFinishing = false;
  let isRetrying = false;
  let finishing: Promise<void> = Promise.resolve();
  /** What is being done names the failure: the accounts of OpenCode 1 are read. */
  let isReadingAccounts = false;
  /** All is written, and the bot cannot restart itself. */
  let isRestartNeeded = false;
  let isStopped = false;
  let isWatchingServers = false;
  /** A file this start found that is not a switch to finish: its trial server is stopped, and it goes. */
  let abandoned: { file: OpenCodeSwitchFile | null } | null = null;
  let isInterrupted = false;
  let foundScreen: Pick<OpenCodeSwitchFile, 'message' | 'isEndShown'> = { message: null };
  let leftover: OpenCodeSwitchStatus['leftover'] = { unprovenEndpoint: null, unreadRecords: [], failedPids: [] };
  let keys: Array<KeyRef & { stand: KeyStand }> = [];
  const silentAccounts = new Map<string | null, SilentOpenCodeAccount>();
  /** The attempts under way, by account: the opener and the first round share one. */
  const attempts = new Map<string | null, Promise<void>>();

  // — The table —

  /** Take what was found: a switch to finish, or one that did not happen. */
  function takeFile(runs: OpenCodeVersion): void {
    const found = ports.readFile();
    if (found === null) return;
    if (found !== 'unreadable') foundScreen = found;
    if (runs === 2 && found !== 'unreadable' && found.phase === 'committed') {
      files.take(found);
      return;
    }
    console.log(`[OpenCode switch] a switch was not finished (${found === 'unreadable' ? 'its file cannot be read' : found.phase}): nothing is changed`);
    abandoned = { file: found === 'unreadable' ? null : found };
    // A process on OpenCode 2 has switched: what it finds then is only a leftover.
    isInterrupted = runs === 1;
  }

  /** Damaged or lost it changes nothing for this version, which goes by `state.json`; an update of the bot may go by the file. */
  function mendActivation({ id, signInFirst }: OpenCodeSwitchRecord): void {
    try {
      ports.mendActivation({ switchId: id, signInFirst });
    } catch (error) {
      console.warn('[OpenCode switch] ACTIVE.json could not be written anew, the next start tries it again:', error);
    }
  }

  /** `switch.json` was lost right after the commit: everything is still to be brought over. What was read is found by the id. */
  function beginWithoutFile({ switchId, signInFirst }: OpenCodeV2ActivationInput): void {
    console.log('[OpenCode switch] the file of the switch is lost and nothing was brought over yet: all of it is now');
    isReadingAccounts = true;
    const keysToCarry = ports.listKeysToCarry();
    isReadingAccounts = false;
    files.save({
      id: switchId,
      phase: 'committed',
      signInFirst: [...signInFirst],
      message: null,
      trialServer: null,
      oldServers: [],
      open: { accounts: true, state: true, keys: keysToCarry, servers: true },
    });
  }

  /** Steps a and b. As long as b is open a is done again: it changes nothing the second time. */
  async function carryTopicsOver(file: OpenCodeSwitchFile): Promise<void> {
    // Killed between the save of the state and that of the file: a second time would find no conversation, and lose the handovers.
    if (ports.getSwitchRecord() === null) {
      isReadingAccounts = true;
      ports.carryAccounts();
      isReadingAccounts = false;
      files.update({ open: { ...file.open, accounts: false } });
      await ports.carryConversations({ id: file.id, signInFirst: file.signInFirst });
    }
    files.update({ open: { ...file.open, accounts: false, state: false } });
  }

  async function carryOver(): Promise<void> {
    const runs = ports.getRunningVersion();
    if (runs === null) {
      failure = t('openCodeSwitch.activationUnreadableReason');
      const found = ports.readFile();
      if (found === null || found === 'unreadable' || found.phase !== 'committed') return;
      files.take(found);
      foundScreen = found;
      return;
    }
    isCarrying = true;
    isReadingAccounts = false;
    try {
      if (files.get() === null && abandoned === null) takeFile(runs);
      const record = ports.getSwitchRecord();
      const activation = ports.getSwitchActivation();
      if (record !== null) mendActivation(record);
      else if (activation !== null && files.get() === null) beginWithoutFile(activation);
      const file = files.get();
      if (file?.open.state) await carryTopicsOver(file);
      failure = null;
    } catch (error) {
      console.error('[OpenCode switch] the topics could not be taken over, OpenCode waits:', error);
      failure = getOpenCodeSetupFailureReason(error, { isReadingAccounts });
    } finally {
      isCarrying = false;
    }
    keys = (files.get()?.open.keys ?? []).map((key) => ({ ...key, stand: 'first' }));
  }

  // — Keys —

  function listKeysOf(account: string | null, stands: readonly KeyStand[]): Array<KeyRef & { stand: KeyStand }> {
    return keys.filter((key) => key.account === account && stands.includes(key.stand));
  }

  function setStand(changed: readonly KeyRef[], stand: KeyStand): void {
    keys = keys.map((key) => (changed.some((other) => checkIsSameKey(key, other)) ? { ...key, stand } : key));
  }

  function dropKey(key: KeyRef): void {
    if (!keys.some((other) => checkIsSameKey(key, other))) return;
    keys = keys.filter((other) => !checkIsSameKey(key, other));
    const file = files.get();
    if (file === null) return;
    try {
      files.update({ open: { ...file.open, keys: file.open.keys.filter((other) => !checkIsSameKey(key, other)) } });
      settleFile();
    } catch (error) {
      // Tried once more by the next start, which finds the sign-in there.
      console.warn('[OpenCode switch] that a key is done with could not be saved:', error);
    }
  }

  async function tryKey(key: KeyRef): Promise<void> {
    if (ports.checkIsSignInUnderWay(key)) {
      setStand([key], 'failed');
      return;
    }
    const name = `the key of ${key.provider} (${key.account ?? 'the default login'})`;
    let outcome: CarriedKeyOutcome;
    try {
      outcome = await ports.storeKey(key);
    } catch (error) {
      console.warn(`[OpenCode switch] ${name} could not be stored:`, error instanceof Error ? error.message : error);
      setStand([key], 'failed');
      return;
    }
    console.log(`[OpenCode switch] ${name}: ${outcome}`);
    dropKey(key);
    if (outcome === 'stored') ports.onKeyStored(key);
  }

  async function bringUpAndTryKeys(account: string | null): Promise<void> {
    try {
      await ports.bringServerUp(account);
    } catch (error) {
      setStand(listKeysOf(account, ['first']), 'serverSilent');
      silentAccounts.set(account, { account, reason: getOpenCodeFailureReason(error) });
      void onChange();
      throw error;
    }
    const wasSilent = silentAccounts.delete(account);
    const waiting = listKeysOf(account, ['first', 'serverSilent']);
    // One after another: each new key of a store goes in front of the last.
    for (const { provider } of waiting) await tryKey({ account, provider });
    if (wasSilent || waiting.length > 0) void onChange();
  }

  function bringServerUp(account: string | null): Promise<void> {
    let attempt = attempts.get(account);
    if (attempt === undefined) {
      const begun = bringUpAndTryKeys(account);
      attempt = begun;
      attempts.set(account, begun);
      // A moment later: the topics that a failure lets go join it, and are told now, instead of waiting for one more.
      const end = (): void => { setImmediate(() => { attempts.delete(account); }); };
      begun.then(end, end);
    }
    return attempt;
  }

  /** A server that came up some other way, by a command: its keys are tried now. */
  async function watchSilentServers(): Promise<void> {
    if (isWatchingServers) return;
    isWatchingServers = true;
    const listWaiting = (): Array<string | null> => [...new Set(keys.filter(({ stand }) => stand === 'serverSilent').map(({ account }) => account))];
    while (!isStopped && listWaiting().length > 0) {
      await ports.sleep(silentServerPollMs);
      await Promise.all(listWaiting().filter(ports.checkHasServerAnswered).map((account) => bringServerUp(account).catch(() => undefined)));
    }
    isWatchingServers = false;
  }

  /** Step c: each account by itself, so one whose server is down stops no other. */
  async function tryAllKeys(): Promise<void> {
    const accounts = [...new Set(keys.filter(({ stand }) => stand === 'first').map(({ account }) => account))];
    await Promise.all(accounts.map((account) => bringServerUp(account).catch(() => undefined)));
    void watchSilentServers();
  }

  // — Servers —

  /** Step d. Also at a start with nothing open, once the bot has switched: a server may have outlived its stop. */
  async function stopLeftoverServers(runs: OpenCodeVersion): Promise<void> {
    const file = files.get();
    if (file === null && abandoned === null && ports.getSwitchRecord() === null) return;
    const trialServer = runs === 1 ? abandoned?.file?.trialServer ?? null : null;
    const recorded = [...(file?.oldServers ?? []), ...(trialServer === null ? [] : [trialServer])];
    const { stopped, failed, unprovenEndpoint, unreadRecords } = await ports.stopLeftoverServers(runs, recorded);
    if (stopped.length > 0) console.log(`[OpenCode switch] stopped ${stopped.length} servers of the version not in use`);
    leftover = { unprovenEndpoint, unreadRecords, failedPids: failed.map(({ pid }) => pid) };
    // Read again: keys may have been stored meanwhile.
    const current = files.get();
    if (current !== null && failed.length === 0) files.update({ open: { ...current.open, servers: false } });
  }

  /** The file goes with the last thing it lists, once the screen shows the end: killed before that, the next start shows it. */
  function settleFile(): void {
    const file = files.get();
    if (file === null || file.phase !== 'committed' || checkIsAnythingOpen(file.open)) return;
    onChange()
      .then(() => { if (files.get()?.id === file.id && files.get()?.phase === 'committed') files.remove(); })
      .catch((error) => console.warn('[OpenCode switch] the file of the switch could not be removed, the next start does it:', error));
  }

  /** What a switch that did not happen left: the people's words it had read, and its file. */
  function removeAbandoned(): void {
    if (abandoned === null) return;
    if (abandoned.file !== null) ports.discardCollected(abandoned.file.id);
    if (files.get() === null) ports.deleteFile();
    abandoned = null;
  }

  async function finishSetup(): Promise<void> {
    const runs = ports.getRunningVersion();
    if (isFinishing) return;
    isFinishing = runs !== null;
    // The message still says that the bot restarts, and a server may take minutes.
    void onChange();
    if (runs === null) return;
    try {
      if (failure === null) {
        await tryAllKeys();
        await stopLeftoverServers(runs);
      }
      // The screen first, as in {@link settleFile}.
      if (abandoned !== null) await onChange();
      removeAbandoned();
    } catch (error) {
      console.error('[OpenCode switch] setting the version up broke off, the next start goes on with it:', error);
    } finally {
      isFinishing = false;
      void onChange();
      settleFile();
    }
  }

  function finish(): Promise<void> {
    if (!isFinishing) finishing = finishSetup();
    return finishing;
  }

  /** `ACTIVE.json` could not be read, and what was to be in it is known: the version runs from the next start on, by hand if need be. */
  async function mendAndRestart({ id, signInFirst }: OpenCodeSwitchFile): Promise<void> {
    isRetrying = true;
    const shown = onChange();
    try {
      ports.activate({ switchId: id, signInFirst });
      const problems = await ports.listProblems();
      if (problems.some(({ kind }) => kind === 'restart')) {
        failure = t('openCodeSwitch.restartNeededReason');
        isRestartNeeded = true;
      } else {
        await Promise.race([shown, ports.sleep(openCodeSwitchLastRedrawLimitMs)]);
        await ports.restart();
        await ports.sleep(hotRestartLimitMs);
        failure = t('openCodeSwitch.screen.notRestartedReason');
      }
    } catch (error) {
      console.error('[OpenCode switch] ACTIVE.json could not be written anew:', error);
      failure = getOpenCodeSetupFailureReason(error, { isReadingAccounts: false });
    }
    isRetrying = false;
    if (!isStopped) void onChange();
  }

  function checkIsRunning(): boolean {
    return isCarrying || isFinishing || isRetrying;
  }

  /** What failed may be mended by now, and an attempt from before that would answer for the next one. */
  async function waitForAttempts(): Promise<void> {
    await Promise.allSettled(attempts.values());
    // Each is taken off the list a moment after its end.
    await new Promise((resolve) => { setImmediate(resolve); });
  }

  async function retry(): Promise<boolean> {
    if (checkIsRunning() || isRestartNeeded) return false;
    const runs = ports.getRunningVersion();
    const file = files.get();
    if (runs === null && file !== null) {
      await mendAndRestart(file);
      return true;
    }
    if (runs !== 2) return false;
    ports.forgetInstallFailure();
    if (failure !== null) {
      isCarrying = true;
      void onChange();
      await carryOver();
    } else {
      isRetrying = true;
      void onChange();
      await waitForAttempts();
      keys = keys.map((key) => ({ ...key, stand: 'first' }));
      isRetrying = false;
    }
    void onChange();
    // Not told by a key: an account with none may be silent too, and its topics wait as well.
    await Promise.all([finish(), ...[...silentAccounts.keys()].map((account) => bringServerUp(account).catch(() => undefined))]);
    return true;
  }

  return {
    carryOver,
    finish,
    retry,
    bringServerUp,
    checkIsAccountReady: (account) => ports.checkHasServerAnswered(account) && listKeysOf(account, ['first', 'serverSilent']).length === 0,
    noteSignedIn: (key) => {
      dropKey(key);
      // Also with no key brought along for it: the screen names the accounts that nobody has signed in.
      if (ports.getRunningVersion() === 2) void onChange();
    },
    waitForKeys: async (account) => {
      if (listKeysOf(account, ['first', 'serverSilent']).length > 0) await bringServerUp(account).catch(() => undefined);
    },
    checkIsRunning,
    waitUntilFinished: () => finishing,
    checkIsCarrying: () => isCarrying,
    getFailure: () => failure,
    checkIsRestartNeeded: () => isRestartNeeded || (ports.getRunningVersion() === null && files.get() === null),
    listUntriedKeys: () => keys.filter(({ stand }) => stand === 'first').map(({ account, provider }) => ({ account, provider })),
    getStatus: () => ({
      setup: {
        isRunning: checkIsRunning(),
        silentAccounts: [...silentAccounts.values()],
        openKeys: keys.map(({ account, provider }) => ({ account, provider })),
      },
      leftover,
    }),
    checkIsInterrupted: () => isInterrupted,
    getFoundScreen: () => foundScreen,
    stop: () => { isStopped = true; },
  };
}
