/**
 * @description An instance moves from OpenCode 1 to OpenCode 2, once and for good, and its topics go on there.
 *
 * Main scenarios (`README.md`):
 *  - An admin starts it in General: {@link OpenCodeSwitch.start}. It goes through on a restart, or ends with the bot as it was.
 *  - The start of the bot after that takes accounts and topics over, then stores the API keys and stops the OpenCode 1 servers:
 *    {@link OpenCodeSwitch.carryOver} and {@link OpenCodeSwitch.finish}, at every start.
 *  - Something fails there: the topics keep their messages and say why, and {@link OpenCodeSwitch.retry} does the rest.
 */

import { t } from '../i18n';
import { openCodeNotSwitching, type OpenCodeHoldView } from '../openCodeHold';
import type { KeyRef } from '../opencodeProvision/carryKeys';
import { createOpenCodeSwitchSetup } from './startStep';
import type { OpenCodeSwitchMessage } from './switchFile';
import { createSwitchFileKeeper } from './switchFileKeeper';
import { getOpenCodeSwitchTime } from './switchId';
import { createOpenCodeSwitchJob } from './switchJob';
import type { OpenCodeSwitchPorts, OpenCodeSwitchProblem, OpenCodeSwitchStart, OpenCodeSwitchStatus } from './switchTypes';

export interface OpenCodeSwitch {
  getStatus: () => OpenCodeSwitchStatus;
  /** Why {@link start} would refuse now; none: it would begin. Changes nothing. */
  listProblems: () => Promise<OpenCodeSwitchProblem[]>;
  /**
   * Begin the switch. Resolves once it has ended without one (`getStatus().lastFailure` says how), or its restart is asked for; `null`:
   * one is under way or done, and nothing was begun.
   */
  start: (request: OpenCodeSwitchStart) => Promise<void> | null;
  /** Take the switch under way back; `false`: there is none, or its restart has begun. */
  cancel: () => boolean;
  /** Do what this start could not (`getStatus().setup`); `false`: it is being done, or only a restart helps. May restart the bot. */
  retry: () => Promise<boolean>;
  /** Where the switch is shown; `null`: nowhere yet. */
  getMessage: () => OpenCodeSwitchMessage | null;
  /** The screen is this message from now on. */
  showIn: (message: OpenCodeSwitchMessage) => void;
  /** Whether the person has seen how the last attempt ended, in this run of the bot or an earlier one. */
  checkIsEndShown: () => boolean;
  noteEndShown: () => void;

  /** At every start, once the state is loaded and before any session is taken up. Local writes only. */
  carryOver: () => Promise<void>;
  /** At every start, with the polling on. */
  finish: () => Promise<void>;
  /** The switch is being prepared or set up: the bot must not be updated now. */
  checkIsUnderWay: () => boolean;
  /** Like the ports of the same name, with the keys brought along stored before the account counts as ready. */
  bringServerUp: (account: string | null) => Promise<void>;
  checkHasServerAnswered: (account: string | null) => boolean;
  /** Awaited ahead of storing a person's own API key: the ones brought along go in first, and theirs in front of them. */
  waitForKeys: (account: string | null) => Promise<void>;
  /** The person has signed in: a key brought along for it is not needed, and the screen does not name the account any more. */
  noteSignedIn: (key: KeyRef) => void;
  stop: () => void;
}

export function createOpenCodeSwitch(ports: OpenCodeSwitchPorts): OpenCodeSwitch {
  const files = createSwitchFileKeeper(ports);
  let message: OpenCodeSwitchMessage | null = null;
  let isEndShown = false;
  let shownView = JSON.stringify(openCodeNotSwitching);
  let isAtStart = true;
  /** Begun since this start: how one before it ended is not shown any more. */
  let isTried = false;
  /** The redraw under way, and the one that waits for it: it shows whatever has changed until it begins. */
  let redrawing: Promise<void> = Promise.resolve();
  let isRedrawWaiting = false;

  const setup = createOpenCodeSwitchSetup(ports, files, noteChange);
  const job = createOpenCodeSwitchJob(ports, files, { waitForStart: setup.waitUntilFinished, listProblems, getMessage: () => message, onChange: noteChange });

  function getHoldView(): OpenCodeHoldView {
    return {
      isSwitching: job.checkIsHolding() || setup.checkIsCarrying(),
      failure: job.checkIsStuck() ? t('openCodeSwitch.restartNeededReason') : setup.getFailure(),
      untriedKeys: setup.listUntriedKeys(),
    };
  }

  /** In the same tick: a hold that closes late lets a message through to a conversation that was read already. */
  function applyHoldView(): void {
    const view = getHoldView();
    const serialised = JSON.stringify(view);
    if (serialised === shownView) return;
    shownView = serialised;
    ports.setHoldView(view, { isAtStart });
  }

  function redraw(): Promise<void> {
    if (isRedrawWaiting) return redrawing;
    isRedrawWaiting = true;
    redrawing = redrawing.then(async () => {
      isRedrawWaiting = false;
      if (message === null) return;
      try {
        await ports.redraw(message);
      } catch (error) {
        console.warn('[OpenCode switch] the screen could not be redrawn:', error instanceof Error ? error.message : error);
      }
    });
    return redrawing;
  }

  function noteChange(): Promise<void> {
    applyHoldView();
    return redraw();
  }

  function saveScreen(): void {
    try {
      files.update({ message, isEndShown });
    } catch (error) {
      console.warn('[OpenCode switch] where the screen is could not be saved:', error instanceof Error ? error.message : error);
    }
  }

  async function listProblems(): Promise<OpenCodeSwitchProblem[]> {
    return ports.getRunningVersion() === null ? [{ kind: 'activationUnreadable' }] : ports.listProblems();
  }

  function getStatus(): OpenCodeSwitchStatus {
    const { job: running, lastFailure } = job.getStatus();
    const { setup: setupStatus, leftover } = setup.getStatus();
    const record = ports.getSwitchRecord();
    return {
      runs: ports.getRunningVersion(),
      switchedAtMs: record === null ? null : getOpenCodeSwitchTime(record.id),
      job: running,
      lastFailure: lastFailure ?? (isTried || !setup.checkIsInterrupted() ? null : { kind: 'interrupted' }),
      setup: {
        ...setupStatus,
        failure: getHoldView().failure,
        isRestartNeeded: job.checkIsStuck() || (ports.getRunningVersion() === null && files.get() === null),
      },
      leftover,
    };
  }

  return {
    getStatus,
    listProblems,
    start: (request) => {
      if (job.checkIsRunning() || job.checkIsStuck() || ports.getRunningVersion() === 2) return null;
      message = request.message;
      isEndShown = false;
      isTried = true;
      return job.start(request);
    },
    cancel: job.cancel,
    retry: async () => {
      if (job.checkIsRunning() || job.checkIsStuck()) return false;
      isEndShown = false;
      saveScreen();
      return setup.retry();
    },
    getMessage: () => message,
    showIn: (next) => {
      message = next;
      saveScreen();
    },
    checkIsEndShown: () => isEndShown,
    noteEndShown: () => {
      if (isEndShown) return;
      isEndShown = true;
      saveScreen();
    },
    carryOver: async () => {
      await setup.carryOver();
      ({ message, isEndShown = false } = setup.getFoundScreen());
      applyHoldView();
    },
    finish: async () => {
      isAtStart = false;
      await setup.finish();
    },
    checkIsUnderWay: () => job.checkIsRunning() || setup.checkIsRunning(),
    bringServerUp: setup.bringServerUp,
    checkHasServerAnswered: setup.checkIsAccountReady,
    waitForKeys: setup.waitForKeys,
    noteSignedIn: setup.noteSignedIn,
    stop: () => {
      job.stop();
      setup.stop();
    },
  };
}
