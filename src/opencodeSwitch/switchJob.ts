/**
 * @description The switch to OpenCode 2 in the running bot, up to its restart: OpenCode 2 is fetched and started beside the version in
 * use, the agents are let finish, their conversations are read, and one renamed file makes the next start run OpenCode 2. Nothing of
 * OpenCode 1 is touched, so every failure, and a cancel, ends with the bot as it was. A kill in between is taken back by the next start
 * (`startStep.ts`).
 */

import { OpenCodeInstallError } from '../opencodeProvision/installBinary';
import type { OwnServer } from '../opencodeProvision/ownServers';
import { keyToString } from '../sessionKey';
import { checkIsNoSpaceError } from './setupFailure';
import { nothingOpen, type OpenCodeSwitchMessage } from './switchFile';
import type { SwitchFileKeeper } from './switchFileKeeper';
import { createOpenCodeSwitchId } from './switchId';
import { openCodeSwitchHotRestartLimitMs, openCodeSwitchIdleLimitMs, openCodeSwitchIdlePollMs, openCodeSwitchLastRedrawLimitMs } from './switchTiming';
import type { OpenCodeSwitchFailure, OpenCodeSwitchLosses, OpenCodeSwitchPorts, OpenCodeSwitchStart, OpenCodeSwitchStatus, OpenCodeSwitchStep } from './switchTypes';

/** Ends the job; the bot goes on as it was. */
class SwitchStoppedError extends Error {
  constructor(readonly failure: OpenCodeSwitchFailure) {
    super(`the switch to OpenCode 2 ended: ${failure.kind}`);
  }
}

export interface OpenCodeSwitchJob {
  /** Resolves once the job is over, or its restart asked for; `null`: one is under way already, and this one is not begun. */
  start: (request: OpenCodeSwitchStart) => Promise<void> | null;
  /** `false`: there is nothing to cancel, or not any more. */
  cancel: () => boolean;
  getStatus: () => Pick<OpenCodeSwitchStatus, 'job' | 'lastFailure'>;
  checkIsRunning: () => boolean;
  /** Whether the topics are held: their conversations are being read, or have been. */
  checkIsHolding: () => boolean;
  /** The next start runs OpenCode 2 although the switch failed, and that could not be taken back: only a restart helps. */
  checkIsStuck: () => boolean;
  /** The process ends: no further step begins, and nothing is taken back. The next start does that, or goes on. */
  stop: () => void;
}

interface RunningJob {
  request: OpenCodeSwitchStart;
  step: OpenCodeSwitchStep;
  isWithDownload: boolean;
  cancellation: AbortController;
  /** The accounts whose servers do not start, once that was looked at. */
  deadAccounts: ReadonlyArray<string | null>;
  isPastCancel: boolean;
  busy: NonNullable<OpenCodeSwitchStatus['job']>['busy'];
}

/** What there is to take back. */
interface Traces {
  id: string;
  trialServer: OwnServer | null;
  /** The file that makes the next start run OpenCode 2 may be there. */
  isActivated: boolean;
}

export function createOpenCodeSwitchJob(
  ports: OpenCodeSwitchPorts,
  files: SwitchFileKeeper,
  /**
   * `waitForStart`: the start of the bot may still remove what a former try left. `getMessage`: where the switch is shown now, which may
   * be another message than the one it was begun in. `onChange` resolves once the screen shows the change.
   */
  { waitForStart, listProblems, getMessage, onChange }: {
    waitForStart: () => Promise<void>;
    listProblems: OpenCodeSwitchPorts['listProblems'];
    getMessage: () => OpenCodeSwitchMessage | null;
    onChange: () => Promise<void>;
  },
): OpenCodeSwitchJob {
  const {
    idlePollMs = openCodeSwitchIdlePollMs,
    idleLimitMs = openCodeSwitchIdleLimitMs,
    hotRestartLimitMs = openCodeSwitchHotRestartLimitMs,
  } = ports.timings ?? {};
  let job: RunningJob | null = null;
  let lastFailure: OpenCodeSwitchStatus['lastFailure'] = null;
  let isStuck = false;
  let isStopped = false;

  /** @returns Resolves once the screen shows the step. */
  function enter(running: RunningJob, step: OpenCodeSwitchStep): Promise<void> {
    assertGoesOn(running);
    running.step = step;
    console.log(`[OpenCode switch] ${step}`);
    return onChange();
  }

  function assertGoesOn({ cancellation }: RunningJob): void {
    if (isStopped) throw new Error('the bot is ending');
    if (cancellation.signal.aborted) throw new SwitchStoppedError({ kind: 'cancelled' });
  }

  /** What is lost beyond that would be lost with nobody told: also what came up only after the person agreed. */
  function assertAgreed({ request: { withoutSummaries: agreed } }: RunningJob, losses: OpenCodeSwitchLosses): void {
    const agreedTopics = new Set(agreed?.topics.map(keyToString));
    const isAgreed = losses.accounts.every((account) => agreed?.accounts.includes(account)) && losses.topics.every((key) => agreedTopics.has(keyToString(key)));
    if (!isAgreed) throw new SwitchStoppedError({ kind: 'withoutSummaries', ...losses });
  }

  async function check(running: RunningJob): Promise<void> {
    await waitForStart();
    const problems = await listProblems();
    if (problems.length > 0) throw new SwitchStoppedError({ kind: 'refused', problems });
    running.deadAccounts = await ports.listDeadAccounts();
    // The topics agreed to stay in the question, or their own reading would ask for them again.
    assertAgreed(running, { accounts: running.deadAccounts, topics: running.request.withoutSummaries?.topics ?? [] });
  }

  async function collect(running: RunningJob, id: string): Promise<void> {
    const { deadAccounts, cancellation: { signal } } = running;
    const unread = await ports.collectConversations(id, { deadAccounts, signal });
    assertGoesOn(running);
    const topics = unread.filter(({ account }) => !deadAccounts.includes(account)).map(({ key }) => key);
    assertAgreed(running, { accounts: deadAccounts, topics });
  }

  async function installBinary(running: RunningJob): Promise<void> {
    const { cancellation } = running;
    try {
      await ports.installBinary(cancellation.signal, () => {
        running.isWithDownload = true;
        void onChange();
      });
    } catch (error) {
      if (cancellation.signal.aborted) throw new SwitchStoppedError({ kind: 'cancelled' });
      if (error instanceof OpenCodeInstallError) {
        console.warn('[OpenCode switch] OpenCode 2 could not be installed:', error.message);
        throw new SwitchStoppedError({ kind: 'binary', cause: error.kind });
      }
      throw error;
    }
  }

  async function startTrialServer(signInFirst: readonly string[]): Promise<OwnServer | null> {
    try {
      return await ports.startTrialServer(signInFirst);
    } catch (error) {
      if (checkIsNoSpaceError(error)) throw error;
      console.warn('[OpenCode switch] OpenCode 2 does not start here:', error instanceof Error ? error.message : error);
      throw new SwitchStoppedError({ kind: 'trial' });
    }
  }

  /** Wait until nothing keeps the bot from restarting, and close the hold in the very tick that finds it so. */
  async function waitForIdle(running: RunningJob): Promise<void> {
    const { signal } = running.cancellation;
    const cancelled = new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    const giveUpAt = ports.now() + idleLimitMs;
    let shownTopics = '';
    running.busy = ports.readBusy();
    while (running.busy !== null) {
      if (ports.now() >= giveUpAt) throw new SwitchStoppedError({ kind: 'busy', busy: running.busy });
      const topics = JSON.stringify(running.busy.topics);
      if (topics !== shownTopics) void onChange();
      shownTopics = topics;
      await Promise.race([ports.sleep(idlePollMs), cancelled]);
      assertGoesOn(running);
      running.busy = ports.readBusy();
    }
    void enter(running, 'collect');
  }

  async function run(running: RunningJob, traces: Traces): Promise<void> {
    const { id } = traces;
    const signInFirst = ports.listSignInFirst();
    files.save({ id, phase: 'preparing', signInFirst, message: getMessage(), trialServer: null, oldServers: [], open: nothingOpen });

    void enter(running, 'binary');
    await installBinary(running);
    void enter(running, 'trial');
    traces.trialServer = await startTrialServer(signInFirst);
    files.update({ trialServer: traces.trialServer });

    void enter(running, 'idle');
    await waitForIdle(running);
    await collect(running, id);
    const keys = ports.listKeysToCarry();
    // Now, while this process can still prove them its own.
    const oldServers = await ports.listFormerServers();

    void enter(running, 'commit');
    running.isPastCancel = true;
    files.save({ id, phase: 'committed', signInFirst, message: getMessage(), trialServer: traces.trialServer, oldServers, open: { accounts: true, state: true, keys, servers: true } });
    // Ahead of it: a write may fail once the file is there.
    traces.isActivated = true;
    ports.activate({ switchId: id, signInFirst });

    const shown = enter(running, 'restart');
    // Until the bot is back the screen says what it says now: no step that is over, and no button that does nothing any more.
    await Promise.race([shown, ports.sleep(openCodeSwitchLastRedrawLimitMs)]);
    assertGoesOn(running);
    await ports.restart();
    await ports.sleep(hotRestartLimitMs);
    assertGoesOn(running);
    throw new SwitchStoppedError({ kind: 'restart' });
  }

  /** Everything as before the job. A step that fails leaves something the next start takes back; only {@link Traces.isActivated} does not. */
  async function takeBack({ id, trialServer, isActivated }: Traces): Promise<void> {
    if (isActivated) {
      try {
        ports.undoActivation();
      } catch (error) {
        console.error('[OpenCode switch] the next start runs OpenCode 2 all the same, that could not be undone:', error);
        isStuck = true;
        return;
      }
    }
    try {
      await ports.stopLeftoverServers(1, trialServer === null ? [] : [trialServer]);
    } catch (error) {
      console.warn('[OpenCode switch] OpenCode 2 could not be stopped:', error);
    }
    try {
      ports.discardCollected(id);
      files.remove();
    } catch (error) {
      console.warn('[OpenCode switch] the files of the switch could not be removed, the next start does it:', error);
    }
  }

  function getFailure(error: unknown): OpenCodeSwitchFailure {
    if (error instanceof SwitchStoppedError) return error.failure;
    console.error('[OpenCode switch] broke off:', error);
    return { kind: checkIsNoSpaceError(error) ? 'noSpace' : 'unexpected' };
  }

  async function runToEnd(running: RunningJob): Promise<void> {
    let traces: Traces | null = null;
    try {
      await check(running);
      assertGoesOn(running);
      traces = { id: createOpenCodeSwitchId(ports.now()), trialServer: null, isActivated: false };
      await run(running, traces);
    } catch (error) {
      // The job stays where it is, and the topics held: what were let go now would go to a bot that ends.
      if (isStopped) return;
      const failure = getFailure(error);
      if (traces !== null) await takeBack(traces);
      if (isStopped) return;
      console.log(`[OpenCode switch] not done (${failure.kind})`);
      lastFailure = failure;
      job = null;
      void onChange();
    }
  }

  return {
    start: (request) => {
      if (job !== null || isStuck) return null;
      lastFailure = null;
      job = { request, step: 'checks', isWithDownload: false, cancellation: new AbortController(), deadAccounts: [], isPastCancel: false, busy: null };
      void onChange();
      return runToEnd(job);
    },
    cancel: () => {
      if (job === null || job.isPastCancel || job.cancellation.signal.aborted) return false;
      job.cancellation.abort();
      void onChange();
      return true;
    },
    getStatus: () => ({
      job: job === null ? null : {
        step: job.step,
        isWithDownload: job.isWithDownload,
        isCancellable: !job.isPastCancel && !job.cancellation.signal.aborted,
        isCancelling: job.cancellation.signal.aborted,
        busy: job.step === 'idle' ? job.busy : null,
      },
      lastFailure,
    }),
    checkIsRunning: () => job !== null,
    checkIsHolding: () => job !== null && (job.step === 'collect' || job.step === 'commit' || job.step === 'restart'),
    checkIsStuck: () => isStuck,
    stop: () => { isStopped = true; },
  };
}
