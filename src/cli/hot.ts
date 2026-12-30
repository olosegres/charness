import * as fs from 'fs';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { loadEnvWithConnectorGuards } from './connectorGuards';
import { parseConnectors } from '../platform/connectorSet';
import {
  checkIsInstalled,
  clearOpenCodeExternalHostEnv,
  ensureOpenCodeServer,
  getDefaultOpenCodeOwnershipFilePath,
  getProcessIdentity,
  openCodeExternalHostEnvValue,
  setOpenCodeOwnershipFileEnv,
  stopOpenCodeServer,
} from '../installManager';
import { hotReloadEnvName, hotSupervisorPidEnvName, sttOwnerPidEnvName, sttOwnerStartTokenEnvName, warnLegacyNamesAtBoot } from '../legacyNames';
import {
  createDefaultSttSidecarOwnerDeps,
  stopRecordedSttSidecar,
  type SttOwnerContext,
} from '../stt/sttSidecarOwner';
import { migrateLegacyNamesUnderLock } from '../legacyMigration';
import { checkIsOpenCodeV2ActivationUnreadableOf, getOpenCodeV2ActivationOf } from '../openCodeV2/selectOpenCodeVersion';
import {
  claimDataDirForHotWorker,
  instanceLockFileName,
  resolveOwnDataDirectory,
  setDataDirBaseDirectory,
  waitForOtherInstanceToLeave,
  type InstanceLockHolder,
} from '../instanceLock';
import { getLaunchEnvironment } from '../selfUpdate/launchEnvironment';
import { createDefaultReexecDeps, getReexecProblems, getReexecTarget, reexecProcess } from '../selfUpdate/restart';
import { collectLoadedDistModules, supervisorReexecSignal, writeHotSupervisorRecord } from '../selfUpdate/hotSupervisor';
import { createTscWatchGuard, listStaleSources, readTscWatchGuardTimings, runFreshTscCompile } from './tscWatchGuard';

interface HotOpenCodeDeps {
  checkIsInstalled: (toolName: string) => boolean;
  ensureOpenCodeServer: () => Promise<void>;
  stopOpenCodeServer: () => void;
  writeWarning: (message: string) => void;
}

type HotChildName = 'tsc' | 'nodemon';

const tscWatchCompleteMarker = 'Watching for file changes.';
const tscWatchReadyMarker = `Found 0 errors. ${tscWatchCompleteMarker}`;
const tscWatchTailLength = tscWatchReadyMarker.length - 1;
/** How long a `tsc -w` asked to stop for a restart gets before it is killed outright (a hung watcher must not block its replacement). */
const tscStopGraceMs = 5000;

/**
 * @description Wrapper-entry for `charness hot` — hot-reload mode for
 * the global terminal bin.
 *
 * **What it does:** starts `tsc -w` from the project root, then starts
 * `nodemon` only after the watcher's first completed compile. Editing any
 * `src/**` file rebuilds `dist/` and nodemon restarts the internal
 * `dist/cli/botEntry.js` worker on the new artifact. The bot's own
 * graceful-shutdown sequence (state flush → lock release → exit) makes the
 * old → new handoff clean enough that mid-work agent sessions are re-attached
 * on the next boot. (nodemon signals the worker twice; the bot lets the second
 * signal pass, see its signal handlers.) OpenCode is pre-started by this long-lived supervisor;
 * later generations use a one-shot external host, so none remain inside
 * nodemon's worker subtree and in-flight turns survive reloads.
 *
 * **Why it lives in the bin** (not only as `yarn hot`): the user runs
 * `charness` as a globally-installed `npm link` symlink, so they don't
 * have a yarn project in front of them. Exposing hot reload as a
 * subcommand makes the same workflow reachable from any CWD — we just
 * resolve the project root from the bin's own realpath. `yarn hot` in the
 * repo is the in-project equivalent.
 *
 * **Re-executing itself.** A worker reload is all an update needs — until a file the SUPERVISOR itself loaded changed.
 * Right at its start the supervisor writes `DATA_DIR/hot-supervisor.json` (its pid, start token and the hash of every
 * `dist/` module it loaded); a worker that finds one of those files changed signals it with `SIGUSR2` at an idle point,
 * and the supervisor stops `tsc -w` and nodemon, leaves the OpenCode server and the speech sidecar alone, and replaces
 * itself with `process.execve` — the same pid, so a Docker entrypoint `wait`ing on it, `charness-restart-bot` and systemd
 * see nothing. The new image gets the environment this one was launched with, not what it loaded since.
 *
 * The supervisor is also the OWNER of the local speech engine's sidecar: it exports its pid and start
 * token to the worker (`buildHotWorkerEnv`), the sidecar dies with it (its own watchdog covers a SIGKILL), and
 * the supervisor's shutdown stops the recorded one. A reload of the worker leaves it running for the next
 * worker to adopt.
 *
 * **A blind watcher.** `tsc -w` learns of a changed source only from file-system events, which a burst (a pull of dozens of
 * commits, then `yarn install`) can overflow and drop — it then keeps the old text of the files it missed and the worker keeps
 * running the old build, silently. A guard (`tscWatchGuard.ts`) compares the watcher with the tree and restarts the WATCHER
 * (not the supervisor, not the worker) when a compiled source stays newer than its output while the watcher is idle.
 *
 * **Failure modes handled:**
 *   - fresh checkout → nodemon waits until `tsc -w` produces the worker entry;
 *   - broken intermediate TS edit → `tsc -w` doesn't emit, so nodemon
 *     never sees a new artifact and the running bot keeps serving;
 *   - bot crash at runtime (e.g. a second poller appears and Telegram
 *     answers 409) → nodemon's `exitcrash` exits instead of parking on
 *     "app crashed - waiting for file changes", so this wrapper tears
 *     down and the supervisor (systemd) starts a clean generation.
 *     Without it the wrapper stays alive with no bot under it, and the
 *     service looks `active (running)` while the bot is dead;
 *   - wrapper termination → tsc receives the original signal, while nodemon
 *     receives its graceful `SIGINT`; we wait for both before exiting.
 *
 * `yarn hot` reaches this same wrapper. It spawns directly so the installed
 * bin doesn't need any devDep but `nodemon` + `typescript`
 * (always present in this project because the consumer of the bin IS this
 * project — `npm link` exposes the same `node_modules/.bin`).
 */
export async function runHot(): Promise<void> {
  // The operator's real launch directory (e.g. `~/src`). Captured BEFORE any
  // spawn so it reflects where `charness hot` was invoked — the worker
  // can't derive it later, because nodemon runs it with cwd = projectRoot.
  const launchCwd = process.cwd();
  const projectRoot = resolveProjectRoot();
  if (!checkIsHotModeSupported(process.platform)) {
    process.stderr.write(
      'charness hot: Windows is not supported because nodemon cannot gracefully drain its worker tree.\n',
    );
    process.exit(1);
    return;
  }
  // Match the worker's env sources without changing the launch cwd that owns
  // WORK_ROOT. This is load-bearing when the repo .env selects a custom port.
  // The connector guards wrap it, as in the plain start (Jira plan J3).
  loadEnvWithConnectorGuards(projectRoot);
  // Before anything below writes into the data dir or starts something for it (the supervisor record, the OpenCode server, the
  // speech sidecar it stops at exit, the migration): a data dir another running instance holds is that instance's. An agent's
  // shell carries the bot's DATA_DIR, so a `charness hot` started there would take over the live bot's files and processes.
  // A relative DATA_DIR names a folder under the project root, the worker's working folder — for every data dir path this
  // process resolves (the OpenCode server's files, the compaction plugin's owner), not only the ones below.
  setDataDirBaseDirectory(projectRoot);
  const dataDirectory = resolveOwnDataDirectory();
  const otherInstance = await waitForOtherInstanceToLeave(dataDirectory);
  if (otherInstance) {
    process.stderr.write(getHotDataDirRefusal(dataDirectory, otherInstance));
    process.exit(1);
    return;
  }
  // The supervisor's start is the cold start of a hot-mode instance (its workers never migrate): move the
  // pre-rename config / data dirs now, under the instance lock, before anything below resolves a path in them.
  migrateLegacyNamesUnderLock();
  // Only nodemon's replaceable worker externalizes later server generations.
  // The long-lived supervisor owns the initial server directly.
  clearOpenCodeExternalHostEnv();
  setOpenCodeOwnershipFileEnv(getDefaultOpenCodeOwnershipFilePath(projectRoot));
  // After the handshake variables above are set: what is left to announce is the
  // default data dir, not a legacy variable inherited from an older supervisor.
  warnLegacyNamesAtBoot();
  const distEntry = path.join(projectRoot, 'dist', 'cli', 'botEntry.js');
  const tscBin = localBin(projectRoot, 'tsc');
  const nodemonBin = localBin(projectRoot, 'nodemon');

  if (!fs.existsSync(tscBin) || !fs.existsSync(nodemonBin)) {
    process.stderr.write(
      `charness hot: missing devDependencies in ${projectRoot}.\n` +
        `  expected: ${tscBin}\n` +
        `  expected: ${nodemonBin}\n` +
        `Run \`yarn install\` (or \`npm install\`) in the project root and retry.\n`,
    );
    process.exit(1);
    return;
  }

  // nodemon kills the worker's complete descendant tree on every rebuild.
  // Own OpenCode here, as a sibling of nodemon, so an agent turn survives the
  // relay worker being replaced. The worker's normal ensure call adopts it.
  // OpenCode serves Telegram topics only; an instance without Telegram must not
  // start — or, finding a stale server on the port, stop — any OpenCode server.
  const connectors = parseConnectors(process.env.CONNECTORS);
  if (connectors.ok && connectors.connectors.includes('telegram') && checkShouldPreStartOpenCode(resolveOwnDataDirectory())) await prepareHotOpenCodeServer();

  // The data dir the worker will use, resolved again after the migration above. No other instance holds it (checked above), so
  // the lock its worker takes there is this supervisor's own: it may still tidy up the instance's files (the speech sidecar it
  // stops at exit) while the worker holds the lock.
  const workerDataDir = resolveOwnDataDirectory();
  claimDataDirForHotWorker(workerDataDir);
  const supervisorIdentity = getProcessIdentity(process.pid);
  const reexecTarget = getReexecTarget({ execPath: process.execPath, packageRoot: projectRoot, argv: process.argv });
  const canReexec = supervisorIdentity !== null && typeof process.execve === 'function';
  // Before anything rebuilds `dist/`: the hashes must be those of the code this process actually loaded.
  if (supervisorIdentity) {
    try {
      writeHotSupervisorRecord(workerDataDir, {
        pid: supervisorIdentity.pid,
        startToken: supervisorIdentity.startToken,
        canReexec,
        modules: collectLoadedDistModules(path.join(projectRoot, 'dist'), Object.keys(require.cache)),
      });
    } catch (error) {
      process.stderr.write(`charness hot: could not write the supervisor record: ${error instanceof Error ? error.message : error}\n`);
    }
  }
  const sttOwner: SttOwnerContext | undefined = supervisorIdentity
    ? { pid: supervisorIdentity.pid, startToken: supervisorIdentity.startToken }
    : undefined;

  process.stderr.write(
    `charness hot: project=${projectRoot}\n` +
      `charness hot: starting \`tsc -w\`; nodemon starts after the first completed compile.\n` +
      `charness hot: Ctrl-C stops both watchers.\n`,
  );

  // Forward terminating signals. We deliberately do NOT re-raise on
  // ourselves after children exit — once both watchers are down the wrapper
  // resolves normally and Node exits with the recorded code. Re-raising
  // would mask the underlying child exit code.
  const children = new Set<ChildProcess>();
  /** The `tsc -w` processes stopped on purpose to be replaced by a fresh one (a restart is no exit to shut down on). */
  const plannedTscStops = new Set<ChildProcess>();
  let nodemonChild: ChildProcess | null = null;
  let tscWatcher: ChildProcess | null = null;
  let shuttingDown = false;
  let isReexecuting = false;
  let isSidecarStopped = false;
  let finalCode = 0;
  let resolveChildrenStopped: (() => void) | null = null;
  const childrenStopped = new Promise<void>((resolve) => {
    resolveChildrenStopped = resolve;
  });

  const checkShouldResolveChildren = () => {
    if (shuttingDown && children.size === 0 && isSidecarStopped) resolveChildrenStopped?.();
  };

  const forwardSignal = (sig: NodeJS.Signals, options: { isReexec?: boolean } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    tscWatchGuard.stop();
    isReexecuting = options.isReexec === true;
    for (const child of children) {
      if (child.killed || child.exitCode !== null) continue;
      const childName: HotChildName = child === nodemonChild ? 'nodemon' : 'tsc';
      child.kill(getHotChildShutdownSignal(childName, sig));
    }
    // A re-exec keeps the sidecar (and the OpenCode server): the new image is the same process, the same owner.
    if (isReexecuting) {
      isSidecarStopped = true;
      checkShouldResolveChildren();
      return;
    }
    // The sidecar does not outlive its owner: stop the recorded one (guarded, bounded at ~3 s) while the
    // watchers wind down; the wrapper exits only after both.
    void stopRecordedSttSidecar(createDefaultSttSidecarOwnerDeps(() => workerDataDir))
      .catch((error) => {
        process.stderr.write(`charness hot: stopping the local speech engine failed: ${error instanceof Error ? error.message : error}\n`);
      })
      .finally(() => {
        isSidecarStopped = true;
        checkShouldResolveChildren();
      });
    checkShouldResolveChildren();
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => forwardSignal(sig));
  }
  // A worker asks for a re-exec (see the docstring). Checked first: nothing is stopped when the new image could not start.
  process.on(supervisorReexecSignal, () => {
    if (shuttingDown || !canReexec) return;
    const problems = getReexecProblems(reexecTarget);
    if (problems.length > 0) {
      process.stderr.write(`charness hot: not re-executing — ${problems.join('; ')}\n`);
      return;
    }
    process.stderr.write('charness hot: re-executing the supervisor (a file it loaded changed)\n');
    forwardSignal('SIGTERM', { isReexec: true });
  });

  const registerChild = (child: ChildProcess, childName: HotChildName) => {
    children.add(child);
    let isSettled = false;
    const settleChild = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (isSettled) return;
      isSettled = true;
      children.delete(child);
      if (error) {
        process.stderr.write(`charness hot: child error (${childName}): ${error.message}\n`);
        if (!shuttingDown && finalCode === 0) finalCode = 1;
      } else if (plannedTscStops.delete(child)) {
        process.stderr.write(`charness hot: tsc -w stopped to be restarted (code=${code ?? 'null'}, signal=${signal ?? 'null'})\n`);
        checkShouldResolveChildren();
        return;
      } else {
        const label = childName === 'tsc' ? 'tsc -w' : 'nodemon';
        process.stderr.write(
          `charness hot: ${label} exited ` +
            `(code=${code ?? 'null'}, signal=${signal ?? 'null'})\n`,
        );
        if (!shuttingDown && finalCode === 0) {
          finalCode = getUnexpectedHotChildExitCode(code);
        }
      }
      if (!shuttingDown) forwardSignal('SIGTERM');
      checkShouldResolveChildren();
    };
    child.on('exit', (code, signal) => settleChild(code, signal));
    child.on('error', (error) => settleChild(null, null, error));
  };

  const startNodemon = () => {
    if (shuttingDown || nodemonChild !== null) return;
    nodemonChild = spawn(process.execPath, [nodemonBin], {
      cwd: projectRoot,
      stdio: 'inherit',
      env: buildHotWorkerEnv(process.env, launchCwd, sttOwner),
    });
    registerChild(nodemonChild, 'nodemon');
  };

  // Keep stdout piped so tsc does not clear the terminal between rebuilds and
  // so nodemon can be gated on the first completed watch compile.
  let tscOutputTail = '';
  const startTscWatcher = () => {
    const tscChild = spawn(process.execPath, [tscBin, '-w'], {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    tscWatcher = tscChild;
    registerChild(tscChild, 'tsc');
    tscChild.stdout?.on('data', (chunk: Buffer) => {
      const output = chunk.toString();
      process.stdout.write(output);
      tscWatchGuard.noteOutput(output);
      const inspectionText = tscOutputTail + output;
      const isWatchComplete = inspectionText.includes(tscWatchCompleteMarker);
      const isWatchReady = checkIsTscWatchReady(inspectionText);
      tscOutputTail = inspectionText.slice(-tscWatchTailLength);
      if (!isWatchComplete || nodemonChild !== null || shuttingDown) return;
      tscOutputTail = '';
      if (!isWatchReady) {
        process.stderr.write(
          'charness hot: compile has TypeScript errors; nodemon is waiting for a clean build. ' +
            'Fix the errors and save.\n',
        );
        return;
      }
      if (fs.existsSync(distEntry)) {
        startNodemon();
        return;
      }
      process.stderr.write(
        'charness hot: clean compile produced no dist worker entry. ' +
          'Check the TypeScript output path and save; nodemon will keep waiting.\n',
      );
    });
  };
  // The guard restarts the WATCHER only: the supervisor, nodemon and the worker stay. The fresh `tsc -w` compiles the whole
  // tree again and emits it, which nodemon turns into one worker reload.
  const restartTscWatcher = () => {
    const stopping = tscWatcher;
    if (shuttingDown || stopping === null) return;
    plannedTscStops.add(stopping);
    const killTimer = setTimeout(() => stopping.kill('SIGKILL'), tscStopGraceMs);
    stopping.once('exit', () => {
      clearTimeout(killTimer);
      if (!shuttingDown) startTscWatcher();
    });
    tscOutputTail = '';
    stopping.kill('SIGTERM');
  };
  const tscWatchGuard = createTscWatchGuard(
    {
      getNowMs: () => Date.now(),
      listStaleSources: (graceMs) => listStaleSources(projectRoot, Date.now(), graceMs),
      runFreshCompile: () => runFreshTscCompile(projectRoot, tscBin),
      restartWatcher: restartTscWatcher,
      log: (message) => process.stderr.write(message),
    },
    readTscWatchGuardTimings(process.env),
  );
  startTscWatcher();
  tscWatchGuard.start();

  await childrenStopped;

  if (isReexecuting) {
    reexecProcess(reexecTarget, getLaunchEnvironment(), createDefaultReexecDeps());
    return;
  }
  process.exit(finalCode);
}

/**
 * @description Select the signal used to stop each hot-mode watcher. Nodemon's
 * SIGTERM handler can terminate its shell before the asynchronous process-tree
 * sweep reaches the bot worker, leaving that worker alive with the instance
 * lock. SIGINT follows nodemon's graceful quit path and waits for the tree.
 */
export function getHotChildShutdownSignal(
  childName: HotChildName,
  wrapperSignal: NodeJS.Signals,
): NodeJS.Signals {
  return childName === 'nodemon' ? 'SIGINT' : wrapperSignal;
}

/** Return a failing wrapper code whenever a watcher stops on its own. */
export function getUnexpectedHotChildExitCode(code: number | null): number {
  return code !== null && code !== 0 ? code : 1;
}

export function checkIsHotModeSupported(platform: typeof process.platform): boolean {
  return platform !== 'win32';
}

export function checkIsTscWatchReady(text: string): boolean {
  return text.includes(tscWatchReadyMarker);
}

/** @description Why `charness hot` does not start: `dataDirectory` is held by another running instance (`holder`). */
export function getHotDataDirRefusal(dataDirectory: string, holder: InstanceLockHolder): string {
  return (
    `charness hot: ${dataDirectory} belongs to the running instance ${holder.isOnThisHost ? `pid ${holder.pid}` : 'on another host'} ` +
    `(its ${instanceLockFileName}); this supervisor does not start on it.\n` +
    'Stop the running instance first, or set DATA_DIR to a data dir of its own.' +
    // Another host's holder cannot be probed from here: only the operator can tell it is gone.
    (holder.isOnThisHost ? '' : ` If it is already gone, remove ${instanceLockFileName} and start again.`) +
    '\n'
  );
}

/**
 * @description An instance moved to OpenCode 2 starts no OpenCode 1 server; nor does one whose `ACTIVE.json` cannot be read,
 * where which version runs is not known.
 */
export function checkShouldPreStartOpenCode(dataDirectory: string): boolean {
  return getOpenCodeV2ActivationOf(dataDirectory) === null && !checkIsOpenCodeV2ActivationUnreadableOf(dataDirectory);
}

/**
 * @description Pre-start OpenCode in the long-lived hot supervisor, outside
 * nodemon's worker subtree. A missing binary or failed start stays non-fatal:
 * hot mode must still serve Claude/terminal and the worker can retry OpenCode
 * through the externally hosted startup path.
 */
export async function prepareHotOpenCodeServer(
  deps: HotOpenCodeDeps = {
    checkIsInstalled,
    ensureOpenCodeServer,
    stopOpenCodeServer,
    writeWarning: (message) => process.stderr.write(message),
  },
): Promise<boolean> {
  if (!deps.checkIsInstalled('opencode')) return false;
  try {
    await deps.ensureOpenCodeServer();
    return true;
  } catch (error) {
    // `ensureOpenCodeServer` confirms cleanup for generations it started. This
    // extra stop also covers failures outside that startup window.
    deps.stopOpenCodeServer();
    const message =
      error instanceof Error ? error.message : error?.toString() ?? 'unknown error';
    deps.writeWarning(`charness hot: OpenCode pre-start failed: ${message}\n`);
    return false;
  }
}

/**
 * @description Build the env handed to the hot-mode worker (nodemon → bot).
 *
 * In hot mode the supervisor runs `nodemon` with cwd = projectRoot (it must,
 * to watch `dist/`), and the worker (`node dist/cli/botEntry.js`) inherits that
 * cwd. Left alone the worker would default `WORK_ROOT` to `process.cwd()` =
 * the project checkout, so `/bind` would list folders inside the Charness
 * checkout instead of the operator's projects parent. We hand the worker the real
 * launch dir as `WORK_ROOT` so it binds against where the wrapper was started.
 *
 * An explicit `WORK_ROOT` in the inherited env always wins (advanced
 * override); empty/unset falls back to `launchCwd` — matching how `runBot`
 * itself treats `WORK_ROOT` (`!process.env.WORK_ROOT`).
 */
export function buildHotWorkerEnv(
  baseEnv: NodeJS.ProcessEnv,
  launchCwd: string,
  sttOwner?: SttOwnerContext,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    WORK_ROOT: baseEnv.WORK_ROOT || launchCwd,
    // Both names: this supervisor may outlive a rename of the worker's code.
    [hotReloadEnvName.current]: openCodeExternalHostEnvValue,
    [hotReloadEnvName.legacy]: openCodeExternalHostEnvValue,
    // The worker's lock names this supervisor, so the supervisor knows its own worker's lock whatever it records (a renamed host).
    [hotSupervisorPidEnvName]: process.pid.toString(),
    // The long-lived process the local speech engine's sidecar dies with. Without it (an older supervisor) the
    // worker sees no owner and keeps the engine unavailable.
    ...(sttOwner ? { [sttOwnerPidEnvName]: sttOwner.pid.toString(), [sttOwnerStartTokenEnvName]: sttOwner.startToken } : {}),
  };
}

/**
 * @description Resolve the project root from this module's own location.
 *
 * Layout: this file compiles to `<root>/dist/cli/hot.js`, so two `dirname`
 * hops land on `<root>`. We canonicalize via `fs.realpathSync` because the
 * global bin is an `npm link` symlink — without it, `__dirname` would point
 * at the symlinked clone in the user's `node_modules`, not the editable
 * checkout where `tsc -w` and `nodemon` must actually run.
 */
function resolveProjectRoot(): string {
  const here = fs.realpathSync(__dirname);
  return path.resolve(here, '..', '..');
}

/**
 * @description Path to a binary inside the project's local `node_modules/.bin`.
 *
 * Returned even if the file is missing — the caller checks `fs.existsSync`
 * and prints a help message naming the expected path.
 */
function localBin(projectRoot: string, name: string): string {
  return path.join(projectRoot, 'node_modules', '.bin', name);
}
