/**
 * A bot with its disk, for the tests of the switch to OpenCode 2: what is saved outlives a kill, what is in memory does not.
 * Every effect of the switch goes through a port, and the bot can be killed right before or after any of them, or have it fail.
 */

import type { UnreadOpenCodeConversation } from '../openCodeHandover';
import type { OpenCodeHoldView } from '../openCodeHold';
import type { OpenCodeV2ActivationInput } from '../opencodeProvision/activationFile';
import type { CarriedKeyOutcome, KeyRef } from '../opencodeProvision/carryKeys';
import type { OpenCodeVersion, OwnServer } from '../opencodeProvision/ownServers';
import { createOpenCodeSwitch, type OpenCodeSwitch } from '../opencodeSwitch/openCodeSwitch';
import type { OpenCodeSwitchFile, OpenCodeSwitchMessage } from '../opencodeSwitch/switchFile';
import type { OpenCodeSwitchBusy, OpenCodeSwitchPorts, OpenCodeSwitchProblem, OpenCodeSwitchStatus } from '../opencodeSwitch/switchTypes';
import type { OpenCodeSwitchRecord } from '../utils/openCodeCarryOver';

const day = Date.UTC(2027, 0, 4);

/** Never settles: what a killed process waited for. */
const never = new Promise<never>(() => {});

export type PortName = Exclude<keyof OpenCodeSwitchPorts, 'timings' | 'now' | 'sleep' | 'getRunningVersion' | 'getSwitchActivation' | 'getSwitchRecord' | 'checkHasServerAnswered' | 'checkIsSignInUnderWay' | 'readBusy' | 'setHoldView' | 'redraw'>;

/** What stays when the bot dies. */
export interface SavedWorld {
  /** `ACTIVE.json`; `byHand`: the older `{ pin }` one. */
  active: OpenCodeV2ActivationInput | 'byHand' | 'unreadable' | null;
  file: OpenCodeSwitchFile | 'unreadable' | null;
  record: OpenCodeSwitchRecord | null;
  carriedAccounts: string[];
  /** Every time the topics' conversations were taken over. */
  carried: OpenCodeSwitchRecord[];
  collected: string[];
  servers: Array<OwnServer & { version: OpenCodeVersion }>;
  /** Keys OpenCode 1 has, and those stored on OpenCode 2, once per time. */
  formerKeys: KeyRef[];
  storedKeys: KeyRef[];
  screen: { message: OpenCodeSwitchMessage; status: OpenCodeSwitchStatus } | null;
}

export interface Fault {
  port: PortName;
  /** `kill…`: the process is gone; `fail…`: the port throws, every time until {@link World.mend}, `failAfter` once it has done its work. */
  kind: 'killBefore' | 'killAfter' | 'fail' | 'failAfter';
  error?: Error;
}

export interface World {
  saved: SavedWorld;
  /** The ports called since the last start, in order. */
  calls: PortName[];
  views: Array<{ view: OpenCodeHoldView; isAtStart: boolean }>;
  busy: { value: OpenCodeSwitchBusy | null };
  problems: OpenCodeSwitchProblem[];
  deadAccounts: Array<string | null>;
  downAccounts: Set<string | null>;
  /** The conversations nobody can read. */
  unread: UnreadOpenCodeConversation[];
  /** Whether OpenCode 2 is on the disk. */
  isBinaryHere: { value: boolean };
  /** How often the bot was told to forget that the last download of it failed. */
  forgottenFailures: { count: number };
  /** A port here does nothing until its promise resolves. */
  gates: Map<PortName, Promise<void>>;
  signingIn: KeyRef[];
  announcedKeys: KeyRef[];
  /** Resolves when the bot restarted, was killed, or neither (`quiet`) after its work was done. */
  start: (fault?: Fault) => Promise<OpenCodeSwitch>;
  /** Let the clock run and everything that waits go on. */
  settle: (steps?: number) => Promise<void>;
  isGone: () => boolean;
  mend: () => void;
  isWorkerReplaced: { value: boolean };
  now: { value: number };
  /** The screen under test; {@link SavedWorld.screen} is kept either way. */
  redraw: { value: (message: OpenCodeSwitchMessage) => Promise<void> };
}

export function createWorld(saved: Partial<SavedWorld> = {}): World {
  const world: SavedWorld = {
    active: null, file: null, record: null, carriedAccounts: [], carried: [], collected: [], servers: [{ pid: 11, startToken: 'v1', version: 1 }],
    formerKeys: [], storedKeys: [], screen: null, ...saved,
  };
  let generation = 0;
  let isGone = false;
  let nextPid = 100;
  let fault: Fault | null = null;
  const now = { value: day };
  const result: World = {
    saved: world,
    calls: [],
    views: [],
    busy: { value: null },
    problems: [],
    deadAccounts: [],
    downAccounts: new Set(),
    unread: [],
    isBinaryHere: { value: false },
    forgottenFailures: { count: 0 },
    gates: new Map(),
    signingIn: [],
    announcedKeys: [],
    isGone: () => isGone,
    mend: () => { fault = null; },
    isWorkerReplaced: { value: true },
    now,
    redraw: { value: async () => {} },
    settle: async (steps = 40) => {
      for (let step = 0; step < steps; step += 1) await new Promise((resolve) => { setImmediate(resolve); });
    },
    start: async (nextFault) => {
      generation += 1;
      isGone = false;
      fault = nextFault ?? null;
      result.calls.length = 0;
      result.views.length = 0;
      const mine = generation;
      const runs = getChosenVersion(world);
      const { active } = world;
      if (runs !== null && !world.servers.some(({ version }) => version === runs)) addServer(runs);
      const checkIsAlive = (): boolean => mine === generation && !isGone;

      function die(): void { isGone = true; }

      /** An effect: nothing of a process that is gone, and the fault where it is due. */
      function wrap<TArguments extends unknown[], TResult>(port: PortName, effect: (...values: TArguments) => TResult): (...values: TArguments) => TResult {
        return (...values) => {
          if (!checkIsAlive()) throw new KilledError();
          result.calls.push(port);
          const due = fault?.port === port ? fault : null;
          if (due?.kind === 'fail') throw due.error ?? new Error(`${port} fails`);
          if (due?.kind === 'killBefore') {
            die();
            throw new KilledError();
          }
          const value = effect(...values);
          if (due?.kind === 'failAfter') throw due.error ?? new Error(`${port} fails`);
          if (due?.kind === 'killAfter') {
            die();
            throw new KilledError();
          }
          return value;
        };
      }
      const wrapAsync = <TArguments extends unknown[], TResult>(port: PortName, effect: (...values: TArguments) => TResult): (...values: TArguments) => Promise<TResult> => {
        const wrapped = wrap(port, effect);
        return async (...values) => {
          const gate = result.gates.get(port);
          if (gate !== undefined) await gate;
          let value: TResult;
          try {
            value = wrapped(...values);
          } catch (error) {
            return error instanceof KilledError ? never : Promise.reject(error);
          }
          await new Promise((resolve) => { setImmediate(resolve); });
          return checkIsAlive() ? value : never;
        };
      };

      const ports: OpenCodeSwitchPorts = {
        getRunningVersion: () => runs,
        getSwitchActivation: () => (active === null || active === 'byHand' || active === 'unreadable' ? null : active),
        readFile: wrap('readFile', () => world.file),
        writeFile: wrap('writeFile', (file) => { world.file = structuredClone(file); }),
        deleteFile: wrap('deleteFile', () => { world.file = null; }),
        listProblems: wrapAsync('listProblems', () => result.problems),
        listDeadAccounts: wrapAsync('listDeadAccounts', () => [...result.deadAccounts]),
        installBinary: wrapAsync('installBinary', (_signal, onDownload) => {
          if (!result.isBinaryHere.value) onDownload();
          result.isBinaryHere.value = true;
        }),
        forgetInstallFailure: wrap('forgetInstallFailure', () => { result.forgottenFailures.count += 1; }),
        listSignInFirst: wrap('listSignInFirst', () => [...new Set(world.formerKeys.map(({ provider }) => provider))]),
        startTrialServer: wrapAsync('startTrialServer', () => addServer(2)),
        readBusy: () => result.busy.value,
        collectConversations: wrapAsync('collectConversations', (id) => {
          world.collected.push(id);
          return result.unread;
        }),
        discardCollected: wrap('discardCollected', (id) => { world.collected = world.collected.filter((other) => other !== id); }),
        listKeysToCarry: wrap('listKeysToCarry', () => world.formerKeys),
        listFormerServers: wrapAsync('listFormerServers', () => world.servers.filter(({ version }) => version === 1).map(({ pid, startToken }) => ({ pid, startToken }))),
        activate: wrap('activate', (activation) => { world.active = structuredClone(activation); }),
        undoActivation: wrap('undoActivation', () => { world.active = null; }),
        mendActivation: wrap('mendActivation', (activation) => {
          if (world.active === null || world.active === 'unreadable') world.active = structuredClone(activation);
        }),
        restart: wrapAsync('restart', () => { if (result.isWorkerReplaced.value) die(); }),
        getSwitchRecord: () => world.record,
        carryAccounts: wrap('carryAccounts', () => { world.carriedAccounts = world.formerKeys.flatMap(({ account }) => account ?? []); }),
        carryConversations: wrapAsync('carryConversations', (record) => {
          world.record = record;
          world.carried.push(record);
        }),
        bringServerUp: wrapAsync('bringServerUp', (account) => { if (result.downAccounts.has(account)) throw new Error('the port is taken'); }),
        checkHasServerAnswered: (account) => !result.downAccounts.has(account),
        checkIsSignInUnderWay: (key) => result.signingIn.some((other) => other.account === key.account && other.provider === key.provider),
        storeKey: wrapAsync('storeKey', (key): CarriedKeyOutcome => {
          if (world.storedKeys.some((other) => other.account === key.account && other.provider === key.provider)) return 'hasLogin';
          world.storedKeys.push({ account: key.account, provider: key.provider });
          return 'stored';
        }),
        onKeyStored: wrap('onKeyStored', (key) => { result.announcedKeys.push(key); }),
        stopLeftoverServers: wrapAsync('stopLeftoverServers', (runningVersion, recorded) => {
          const stopped = world.servers.filter(({ version, pid }) => version !== runningVersion || recorded.some((server) => server.pid === pid));
          world.servers = world.servers.filter((server) => !stopped.includes(server));
          return { stopped, failed: [], unprovenEndpoint: null, unreadRecords: [] };
        }),
        setHoldView: (view, { isAtStart }) => { result.views.push({ view, isAtStart }); },
        redraw: async (message) => {
          if (!checkIsAlive()) return;
          world.screen = { message, status: bot.getStatus() };
          await result.redraw.value(message);
        },
        now: () => now.value,
        sleep: async (ms) => {
          await new Promise((resolve) => { setImmediate(resolve); });
          if (!checkIsAlive()) return never;
          now.value += ms;
        },
      };
      const bot = createOpenCodeSwitch(ports);
      await Promise.race([bot.carryOver(), waitUntilGone()]);
      return bot;
    },
  };

  async function waitUntilGone(): Promise<void> {
    for (let look = 0; look < 1000 && !isGone; look += 1) await new Promise((resolve) => { setImmediate(resolve); });
  }

  function addServer(version: OpenCodeVersion): OwnServer {
    nextPid += 1;
    const server = { pid: nextPid, startToken: `v${version}` };
    world.servers.push({ ...server, version });
    return server;
  }
  return result;
}

/** The version a start runs (`selectOpenCodeVersion.ts`). */
export function getChosenVersion({ active, record }: Pick<SavedWorld, 'active' | 'record'>): OpenCodeVersion | null {
  if (record !== null) return 2;
  if (active === 'unreadable') return null;
  return active === null ? 1 : 2;
}

class KilledError extends Error {
  constructor() {
    super('the process is gone');
  }
}
