/**
 * @description Ordered, deterministic graceful-shutdown sequence shared by
 * every signal-driven exit path (`SIGINT`, `SIGTERM`) of the bot.
 *
 * **Why a dedicated module:**
 *
 *   - **Single owner of exit ordering.** The previous code had two SIGTERM
 *     handlers: `installLockCleanupHandlers()` (in `instanceLock.ts`) was
 *     registered first and called `releaseLock(); process.exit(0)` *synchronously*,
 *     pre-empting the bot's own async `state.flush()`. Frequent reloads
 *     under nodemon could therefore lose the last <500ms of state (one
 *     debounce window). The fix is to remove the lock module's signal
 *     handlers entirely and route every signal through this orchestrator,
 *     which awaits the flush before releasing the lock.
 *
 *   - **Bounded by a watchdog.** If `state.flush()` hangs (disk full,
 *     network FS that lost its mount), the sequence still terminates
 *     within {@link DEFAULT_WATCHDOG_MS} so the next nodemon respawn can
 *     reclaim the lock instead of waiting forever.
 *
 *   - **Testable.** Dependencies are injected, so a unit test can assert
 *     ordering (`state.flush()` resolves before `releaseLock()`) and
 *     watchdog behaviour without spinning up Telegram or the lockfile.
 *
 * **What it deliberately does NOT do:** stop tmux sessions or kill the
 * OpenCode HTTP server. Both run in external process groups and survive
 * the bot process by design — the reattach path on the next boot picks
 * them up. Killing them here would defeat the whole "hot reload keeps
 * agents alive" property the surrounding plan rests on.
 *
 * **What it does stop, when given the dep:** the local speech engine's
 * sidecar (`stopSidecars`). Unlike an agent it is a pure helper with nothing
 * to resume, so it must not outlive the bot (the plain bot passes the dep; in
 * hot mode the SUPERVISOR stops it when it shuts down, and a reload of the
 * worker keeps it running for the next worker to adopt).
 */

import type { ShutdownDrainVerdict } from './rateLimiter';

/**
 * @description Upper bound (ms) on the whole graceful-shutdown sequence — the
 * watchdog forces `releaseLock(); exit(0)` when it elapses first. Raised from
 * 3s when the sequence gained the bounded (≤~7s) output flush. Exported because
 * the lock module's same-token handoff wait must OUT-WAIT this window (the
 * incoming nodemon respawn polls the lock while the predecessor finishes
 * shutting down); an undersized wait aborts the new process and leaves the bot
 * down until the next file change.
 */
export const DEFAULT_WATCHDOG_MS = 10000;

/**
 * @description Upper bound (ms) on what a fired watchdog still does: the save of what {@link ShutdownDeps.noteLostInput} takes down, which is
 * in this process only, and beside it the wait for the last sends ({@link ShutdownDeps.waitForLastSends}). The steps ahead of both may take
 * the whole window.
 */
export const watchdogSaveMaxMs = 1000;

/** @description The most a stop waits for the lines that began to go out late in it ({@link waitAndSaveLastSends}). */
export const lastSendsWaitMaxMs = 1000;

/** So long before the end of that wait what became of the lines is saved: a fired watchdog leaves no time behind it. */
const lastSaveReserveMs = 200;

/**
 * @description Wait for the last sends of a stop (`drain`, up to {@link lastSendsWaitMaxMs}) and save what became of them. One that hangs all
 * the time does not cost the save of the others: a person whose line landed would be asked again by the next bot (TGC-155).
 */
export async function waitAndSaveLastSends({ drain, save }: { drain: (maxWaitMs: number) => Promise<ShutdownDrainVerdict>; save: () => Promise<void> }): Promise<ShutdownDrainVerdict> {
  const verdict = await drain(lastSendsWaitMaxMs - lastSaveReserveMs);
  if (verdict === 'drained') {
    await save();
    return verdict;
  }
  // One that fails is made good by the save at the end.
  await save().catch((e) => console.error('[shutdown] the save ahead of the end of the last sends failed:', e));
  const lateVerdict = await drain(lastSaveReserveMs);
  await save();
  return lateVerdict;
}

/** @description The longest a stop of the bot takes, lock and ports held: the next process waits it out. */
export const longestShutdownMs = DEFAULT_WATCHDOG_MS + watchdogSaveMaxMs;

export interface ShutdownDeps {
  /** Name of the triggering signal (`SIGINT` / `SIGTERM` / etc.), for logs. */
  signal: string;
  /** Telegraf bot; only `.stop(signal)` is called. */
  bot: { stop: (signal?: string) => void };
  /** State store; only `.flush()` is awaited. */
  state: { flush: () => Promise<void> };
  /**
   * Optional: drain the off-loop update dispatcher's per-thread queues so
   * updates enqueued during the ~1s hot-reload window still finish routing to
   * their live agent (the `dropPendingUpdates:false` guarantee). Runs AFTER
   * `bot.stop()` (polling halted → no new enqueue) and BEFORE `state.flush()`
   * (so the drained handlers' state writes land in the flush). MUST self-bound
   * (the dispatcher races its own timeout) so it can't eat the flush's watchdog
   * budget; the outer watchdog is the backstop.
   */
  drainPendingUpdates?: () => Promise<void>;
  /**
   * Optional: flush every thread's not-yet-delivered agent output (the
   * coalesce buffers / DM drafts, then the paced send FIFOs) so a hot-reload
   * restart can't swallow answer chunks that were already emitted but not yet
   * sent. Runs AFTER {@link cleanupTimers} and BEFORE {@link clearTransientFrames}
   * (content lands first, then the transient frames are deleted) — both before
   * `bot.stop()`, while the Telegram client is fully alive. MUST self-bound
   * (the bot-side flush races its own timeout) so a hung Telegram API can't
   * eat the whole watchdog budget; the outer watchdog is the backstop.
   */
  finalizePendingOutput?: () => Promise<void>;
  /**
   * Optional: stop the bot MCP server, letting the agents' tool calls already running finish first (an answer being posted and
   * pinned) so their agents get the results instead of an error for something the requester already sees. Starts right after
   * {@link cleanupTimers}, runs ALONGSIDE {@link finalizePendingOutput} and {@link clearTransientFrames} (each of those budgets is
   * its own, and the watchdog covers them all), and is awaited before `bot.stop()` — a running call may still post to Telegram —
   * and before `state.flush()`, which then saves what the calls changed. MUST self-bound (the server's drain is bounded); the
   * outer watchdog is the backstop.
   */
  stopBotMcp?: () => Promise<void>;
  /**
   * Optional: take down which messages of people only this process held and did not hand over to the agent (a file still downloading, what
   * waits in line behind it): from here on none of them is handed over any more. Runs AFTER {@link drainPendingUpdates}, when what could
   * still arrive has arrived, and right BEFORE `state.flush()`, which saves the list; also when the watchdog fires ahead of it
   * ({@link watchdogSaveMaxMs}). What was taken down is told by {@link tellLostInput} or, in what is left of it, by the next bot.
   */
  noteLostInput?: () => Promise<void>;
  /**
   * Optional: tell the people whose messages {@link noteLostInput} took down to send them again. Runs after `state.flush()`: the list is
   * saved, so nobody is forgotten when the time is up; the Telegram client still sends after `bot.stop()`. MUST self-bound; the outer
   * watchdog is the backstop.
   */
  tellLostInput?: () => Promise<void>;
  /**
   * Optional: let the messages that began to go out after {@link finalizePendingOutput} land, whether or not anybody was left for
   * {@link tellLostInput}: a voice note that fails late in the stop is on no list any more, so its line is all its sender hears. Runs last
   * of all that talks to Telegram; when the watchdog fires ahead of it, beside the save it still makes. MUST self-bound; the outer
   * watchdog is the backstop.
   */
  waitForLastSends?: () => Promise<void>;
  /** Release the single-instance lockfile (idempotent — owner-checked inside). */
  releaseLock: () => void;
  /** Terminate the process. Real prod value: `(code) => process.exit(code)`. */
  exit: (code: number) => void;
  /** Optional: clear any setInterval handles the bot kept (GC sweep, etc.). */
  cleanupTimers?: () => void;
  /**
   * Optional: best-effort delete of any TRANSIENT status frames (the
   * "✽ working…" liveness frame, the live thinking indicator, the dedicated
   * sub-agent status) still on screen, so a graceful exit doesn't leave them
   * orphaned in a topic forever (their ids live only in volatile in-memory
   * state). Runs AFTER {@link cleanupTimers} (so no tick re-creates a frame
   * mid-sweep) and BEFORE `bot.stop()` (the Telegram client must still send the
   * deletes). MUST self-bound (see the bot-side sweep) so a slow API can't eat
   * into `state.flush()`'s watchdog budget; the outer watchdog is the backstop.
   */
  clearTransientFrames?: () => Promise<void>;
  /**
   * Optional: stop the processes this bot owns and that must not outlive it (the local speech engine's
   * sidecar). Runs AFTER `state.flush()` so the state is safe first. MUST self-bound (the sidecar owner's stop is
   * bounded at ~3 s); the outer watchdog is the backstop.
   */
  stopSidecars?: () => Promise<void>;
  /** Logger; defaults to `console.log`. Tests pass a sink to silence output. */
  log?: (msg: string) => void;
  /** Override the watchdog for tests. */
  watchdogMs?: number;
}

/**
 * @description Run the ordered shutdown sequence:
 *
 *   1. `cleanupTimers()` — drop any background `setInterval`s so they
 *      don't fire mid-shutdown and re-dirty state.
 *   1'. `stopBotMcp()` starts — the bot MCP server takes no new call and lets
 *      the running ones finish (self-bounded) — alongside 1a and 1b; it is
 *      awaited before step 2.
 *   1a. `await finalizePendingOutput()` — flush the not-yet-delivered agent
 *      output (coalesce buffers / DM drafts → send FIFOs) while the Telegram
 *      client is still up, so a restart can't swallow it. Self-bounded.
 *   1b. `await clearTransientFrames()` — best-effort delete of the
 *      "✽ working…" / thinking / sub-agent status frames still on screen,
 *      while the Telegram client is still up. Self-bounded so it can't
 *      starve the flush.
 *   2. `bot.stop(signal)` — Telegraf stops long-polling. Synchronous in
 *      Telegraf 4.x, so safe to call before the flush.
 *   2b. `await drainPendingUpdates()` — drain the off-loop update queues so
 *      updates enqueued during a hot-reload still route to their live agent.
 *      Self-bounded, so it can't starve the flush's watchdog budget.
 *   2c. `await noteLostInput()` — take down what goes with the process
 *      (a file still downloading, what waits in line behind it).
 *   3. `await state.flush()` — atomic-write any pending state changes, that list
 *      included. THIS is the step the old `releaseLock(); process.exit(0)` raced;
 *      we wait for the on-disk rename to land here.
 *   3a. `await tellLostInput()` — tell their senders. Self-bounded: the next bot
 *      tells the rest.
 *   3b. `await waitForLastSends()` — let the lines that started since 1a land.
 *      Self-bounded.
 *   3c. `await stopSidecars()` — stop the helper processes this bot owns
 *      (the local speech engine), after the state is safely on disk.
 *   4. `releaseLock()` — drop the lockfile so the incoming nodemon
 *      respawn can claim it. Idempotent and owner-checked, so the
 *      `process.on('exit')` safety net in `lock.ts` finding nothing to do
 *      is fine.
 *   5. `exit(0)` — let Node tear the rest down.
 *
 * The watchdog races the whole sequence (steps 2-4): if it fires first,
 * we still call `releaseLock(); exit(0)` so the operator's terminal
 * unblocks and nodemon's next iteration finds a free lock. Fired ahead of
 * step 2c, it takes that step and the save itself, and it waits for the last sends
 * where the sequence has not done so: both side by side, within {@link watchdogSaveMaxMs}.
 */
export async function gracefulShutdown(deps: ShutdownDeps): Promise<void> {
  const watchdogMs = deps.watchdogMs ?? DEFAULT_WATCHDOG_MS;
  const log = deps.log ?? ((m: string) => console.log(m));

  log(`\n${deps.signal} received, shutting down...`);

  let alreadyExited = false;
  const finishExit = (code: number): void => {
    if (alreadyExited) return;
    alreadyExited = true;
    try {
      deps.releaseLock();
    } catch (e) {
      console.error('[shutdown] releaseLock failed:', e);
    }
    deps.exit(code);
  };

  let isLostInputNoted = false;
  const noteLostInput = async (): Promise<void> => {
    isLostInputNoted = true;
    try {
      await deps.noteLostInput?.();
    } catch (e) {
      console.error('[shutdown] noteLostInput failed:', e);
    }
  };
  let lastSends: Promise<void> | null = null;
  /** One wait, whoever asks: the watchdog may fire while the sequence is in it. */
  const waitForLastSends = (): Promise<void> => {
    lastSends ??= (async () => {
      try {
        await deps.waitForLastSends?.();
      } catch (e) {
        console.error('[shutdown] waitForLastSends failed:', e);
      }
    })();
    return lastSends;
  };
  const flushState = async (): Promise<void> => {
    try {
      await deps.state.flush();
    } catch (e) {
      console.error('[shutdown] state.flush failed:', e);
    }
  };

  // Race the shutdown sequence against the watchdog. We MUST `Promise.race`
  // (not just `await` the sequence with a separate watchdog timer that
  // calls `exit`): if the sequence's `await state.flush()` hangs, the
  // outer function would otherwise never resolve and any caller awaiting
  // `gracefulShutdown(...)` (the bot's signal handler, our tests) would
  // hang along with it. The race lets the watchdog branch return control
  // immediately while the hung flush stays pending in the background —
  // harmless once we've called `exit(code)`.
  const sequence = (async (): Promise<'sequence'> => {
    if (deps.cleanupTimers) {
      try {
        deps.cleanupTimers();
      } catch (e) {
        console.error('[shutdown] cleanupTimers failed:', e);
      }
    }
    // Started now and awaited before `bot.stop()`; a throw, synchronous or not, is logged like every other step's.
    const { stopBotMcp } = deps;
    const botMcpStopped = stopBotMcp
      ? (async () => stopBotMcp())().catch((e) => {
        console.error('[shutdown] stopBotMcp failed:', e);
      })
      : Promise.resolve();
    if (deps.finalizePendingOutput) {
      try {
        await deps.finalizePendingOutput();
      } catch (e) {
        console.error('[shutdown] finalizePendingOutput failed:', e);
      }
    }
    if (deps.clearTransientFrames) {
      try {
        await deps.clearTransientFrames();
      } catch (e) {
        console.error('[shutdown] clearTransientFrames failed:', e);
      }
    }
    await botMcpStopped;
    try {
      deps.bot.stop(deps.signal);
    } catch (e) {
      console.error('[shutdown] bot.stop failed:', e);
    }
    if (deps.drainPendingUpdates) {
      try {
        await deps.drainPendingUpdates();
      } catch (e) {
        console.error('[shutdown] drainPendingUpdates failed:', e);
      }
    }
    await noteLostInput();
    await flushState();
    if (deps.tellLostInput) {
      try {
        await deps.tellLostInput();
      } catch (e) {
        console.error('[shutdown] tellLostInput failed:', e);
      }
    }
    await waitForLastSends();
    if (deps.stopSidecars) {
      try {
        await deps.stopSidecars();
      } catch (e) {
        console.error('[shutdown] stopSidecars failed:', e);
      }
    }
    return 'sequence';
  })();

  let watchdogHandle: NodeJS.Timeout | undefined;
  const watchdogPromise = new Promise<'watchdog'>((resolve) => {
    watchdogHandle = setTimeout(() => resolve('watchdog'), watchdogMs);
    // Don't let the watchdog keep the event loop alive on its own — once
    // the sequence resolves first and we clear the timer below, this just
    // avoids edge-case timer leaks in long-running test suites.
    watchdogHandle.unref?.();
  });

  const winner = await Promise.race([sequence, watchdogPromise]);
  if (watchdogHandle) clearTimeout(watchdogHandle);

  if (winner === 'watchdog') {
    log(
      `[shutdown] watchdog fired after ${watchdogMs}ms — forcing exit ` +
        `(the steps before it did not end in time)`,
    );
    const lateSave = deps.noteLostInput && !isLostInputNoted ? noteLostInput().then(flushState) : Promise.resolve();
    await Promise.race([
      Promise.all([lateSave, waitForLastSends()]),
      new Promise<void>((resolve) => { setTimeout(resolve, watchdogSaveMaxMs).unref(); }),
    ]);
  }
  finishExit(0);
}
