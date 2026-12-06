import { execFile, spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { writeTextFileAtomically } from '../configDirFile';
import { keepAwakeHoldSeconds, type KeepAwakeMethod } from '../remoteRun/probe';
import type { RunnerHomePaths } from './runnerHome';

import { dataDirFs } from '../dataDirFs';
/**
 * @description A runner keeps its machine awake while its link runs: it holds an IDLE-sleep assertion, the way `caffeinate -i` does, so a Mac with its lid
 * open never goes to sleep under a job (or between two jobs), and one with the lid closed sleeps as it always did — closing the lid is not idle, and
 * nothing here overrides it. No power setting of the machine is changed (`pmset` only ever LISTS the assertions, nothing needs an admin), and the
 * display may still turn off:
 *
 *   macOS   `caffeinate -i -t <holdSeconds>`
 *   Linux   `systemd-inhibit --what=idle … sleep <holdSeconds>`
 *   else    nothing — and `runners` says so (no `systemd-inhibit` on the PATH, no D-Bus session for it, another system)
 *
 * WHY A TIMED HOLDER THAT OUTLIVES THE LINK, not one tied to the link's process (`caffeinate -w <pid>`): the link restarts itself for every update of the hub's
 * package, and a holder that died with it left the Mac with NO assertion for the moment before the new link took its own.
 *   MEASURED on a real Mac (macOS 26, `pmset -g log`, four restarts since 11-05): the old `caffeinate` died with `[System: No Assertions]` and `Entering Sleep state due to 'Idle Sleep'` followed five seconds
 *   later, every time; powerd's own ages date the new link's `caffeinate` to the same second as the old one's death; after that every dark wake (about 45 s, every ~15 min) with the assertion held ended in a
 *   Maintenance Sleep, and the Mac came back fully only at a key press (the three I followed to it: about 1 h, 34 min and 9 h).
 *   LIKELY, NOT PROVEN: the instant without an assertion — on a Mac whose user is away and whose idle timer is long expired — is what let the sleep start, and an assertion that arrives after it began does not stop
 *   it. The mechanism was not isolated (no experiment was run on the Mac), and the fix has NOT been verified there yet: after the first update that installs it, `pmset -g log` must show no `No Assertions` at the
 *   restart and no `Idle Sleep` right after it.
 * So the holder is:
 *
 *   - timed: it ends by itself after {@link keepAwakeHoldSeconds}, whatever became of the link — a stop, a SIGKILL, a crash leave no orphan for longer than that;
 *   - renewed every {@link renewEveryMs} while the link runs, the NEW holder first and the old one ended only once the OS LISTS the new one's assertion (`pmset -g assertions`,
 *     `systemd-inhibit --list`; {@link checkIsHolderListed}) — never an instant with none. A process that is merely alive is not enough:
 *     MEASURED on the same Mac (2026-12-06 04:27:10, two iOS jobs loading it): the new `caffeinate` was alive past the settle time, the old one was ended, and powerd logged
 *     `[System: No Assertions]` and dated the new assertion a second later; the Mac idle-slept 45 s after. A new holder the list does not show after {@link defaultListLooks}
 *     looks is kept all the same (it is the one on record), and the old one is left to run out by itself: two holders for a while, never none. The next renewal that IS listed
 *     ends every older holder this link still has;
 *   - left running when the link leaves to come back (an update, a restart, a crash: {@link KeepAwake.handOver}), so the next link starts its own holder while this
 *     one still holds — and ends it (the pid in `<state>/awake`, if it still is one of our holders) once the OS lists its own: one holder per machine, so a crash loop piles nothing up;
 *   - ended at once only when the link is stopped ({@link KeepAwake.stop}: the operator's stop, an unpair, a removal) — with every older holder it still has, and the previous link's.
 *
 * What is not covered, and `runners` says: a closed lid, the Apple menu's Sleep and the power button, a battery running out, and a link that stays away for longer than
 * {@link keepAwakeHoldSeconds} (a crash loop, a machine that was busy for minutes before the new link came up).
 *
 * What was done is written to `<state>/awake` (`caffeinate 123`, `systemd-inhibit 123`, or `none <reason>`) for `runner.sh probe`, which tells whether the
 * holder is still alive. A holder that ends while the link runs is tried again every {@link retryAfterMs}.
 */

/** @name KeepAwakeState @description How the machine is kept awake right now: by which holder process, or not at all and why. */
export type KeepAwakeState = { method: KeepAwakeMethod; holderPid: number } | { method: null; reason: string };

/** What a holder is asked to be: the command line, and which method it is. */
export type KeepAwakePlan = { method: KeepAwakeMethod; file: string; args: string[] } | { reason: string };

/** How often the link starts a new holder: at most a fifth of the lifetime, so a renewal that fails (no process slot on a loaded machine) is tried again several times before the old holder runs out. */
export const renewEveryMs = 60 * 1000;
/** How long a holder must stay up to count as holding: one that dies at once (no bus for `systemd-inhibit`) is a failure, not a lock. */
export const defaultSettleMs = 500;
export const retryAfterMs = 30 * 1000;
/** How many times the link looks for a new holder in the OS's list before it gives up on ending the old one, and how long it waits between two looks: a loaded Mac took about a second. */
export const defaultListLooks = 6;
export const defaultListLookEveryMs = 500;
/** One look at the OS's list must not hang the renewal: `pmset` and `systemd-inhibit --list` answer at once on an idle machine. */
const listTimeoutMs = 5000;
const listMaxBufferBytes = 1024 * 1024;
const stderrTailChars = 400;
/** The `--who` of the lock `systemd-inhibit` takes; also what tells a holder of this runner from any other process behind a recorded pid. */
const holderWho = 'charness-runner';
/** `ps` for the command line of one pid answers at once; a hung one must not hold the link's start. */
const psTimeoutMs = 3000;
const reasonMaxChars = 200;

/** @description The holder to start for this platform, lasting `holdSeconds`, or why there is none: pure, `findExecutable` is the PATH lookup. */
export function planKeepAwake(platform: NodeJS.Platform, holdSeconds: number, findExecutable: (name: string) => string | null): KeepAwakePlan {
  if (platform === 'darwin') {
    const file = findExecutable('caffeinate');
    return file === null ? { reason: 'caffeinate was not found on this Mac' } : { method: 'caffeinate', file, args: ['-i', '-t', `${holdSeconds}`] };
  }
  if (platform === 'linux') {
    const file = findExecutable('systemd-inhibit');
    if (file === null) return { reason: 'systemd-inhibit was not found (no systemd here, or not on the PATH of the runner)' };
    return { method: 'systemd-inhibit', file, args: ['--what=idle', `--who=${holderWho}`, '--why=the runner link is up', '--mode=block', 'sleep', `${holdSeconds}`] };
  }
  return { reason: `keeping the machine awake is not supported on ${platform}` };
}

/** @description The one line of `<state>/awake`. A reason is one line, cut short: it is the machine's own text (a holder's stderr). */
export function formatKeepAwakeState(state: KeepAwakeState): string {
  if (state.method !== null) return `${state.method} ${state.holderPid}\n`;
  return `none ${state.reason.replace(/\s+/g, ' ').trim().slice(0, reasonMaxChars)}\n`;
}

/** @description The holder's pid in the text of `<state>/awake` (`caffeinate 123`), `null` for `none <reason>`, a damaged pid or nothing. */
export function parseHolderPid(stateText: string): number | null {
  const match = /^(?:caffeinate|systemd-inhibit) ([0-9]+)\s*$/.exec(stateText);
  const pid = match === null ? null : Number(match[1]);
  return pid !== null && Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

/**
 * @description Is `commandLine` (what `ps` says of a pid) a holder this runner starts — `caffeinate -i -t <seconds>` or `systemd-inhibit --what=idle --who=charness-runner … sleep <seconds>`, however it was launched (a
 * script of the same name included)? The pid in the state file may have gone to something else by the time the next link reads it: only a process that looks like our own holder is ended.
 */
export function checkIsHolderCommand(commandLine: string): boolean {
  return /(?:^|[\s/])caffeinate -i -t [0-9]+$/.test(commandLine.trim()) || new RegExp(`(?:^|[\\s/])systemd-inhibit --what=idle --who=${holderWho}(?:\\s|$)`).test(commandLine);
}

/** What lists the assertions the OS holds, read-only and with no admin: powerd's list on a Mac, logind's on Linux. */
export function planHolderListing(method: KeepAwakeMethod): { file: string; args: string[] } {
  return method === 'caffeinate' ? { file: 'pmset', args: ['-g', 'assertions'] } : { file: 'systemd-inhibit', args: ['--list', '--no-pager'] };
}

/**
 * @description Does `listing` (the output of {@link planHolderListing}) show the idle-sleep assertion of holder `pid`? macOS: powerd's `pid <n>(caffeinate): […] <age> PreventUserIdleSystemSleep` line;
 * Linux: logind's line of an `idle` lock with who `charness-runner` and that PID (the systemd-inhibit process is the one that asked for the lock). Pure.
 */
export function checkIsHolderListed(method: KeepAwakeMethod, pid: number, listing: string): boolean {
  if (method === 'caffeinate') return new RegExp(`^\\s*pid ${pid}\\(caffeinate\\):.*\\sPreventUserIdleSystemSleep\\s`, 'm').test(listing);
  return listing.split('\n').some((line) => {
    const columns = line.trim().split(/\s+/);
    return columns[0] === holderWho && columns.includes(`${pid}`) && columns.includes('idle');
  });
}

export interface KeepAwakeDeps {
  platform: NodeJS.Platform;
  /** How long one holder lasts ({@link keepAwakeHoldSeconds}). */
  holdSeconds: number;
  /** How often a new holder takes over from the old one ({@link renewEveryMs}). */
  renewMs: number;
  findExecutable: (name: string) => string | null;
  spawnHolder: (file: string, args: readonly string[]) => ChildProcess;
  settleMs: number;
  retryMs: number;
  writeState: (line: string) => void;
  removeState: () => void;
  /** The holder the state file names — the previous link's, still running when it left (a hand-over) — or `null`. Read before this link writes its own. */
  readPredecessorPid: () => number | null;
  /** End the previous link's holder: only if `pid` is still one of ours (a recorded pid may be anyone's by now). */
  endPredecessor: (pid: number) => void;
  /** One look at the OS's list of assertions ({@link planHolderListing}); `null` when it could not be read. */
  readHolderListing: (method: KeepAwakeMethod) => Promise<string | null>;
  /** How many looks a new holder gets ({@link defaultListLooks}) and the wait between two. */
  listLooks: number;
  listLookEveryMs: number;
}

export interface KeepAwake {
  getState: () => KeepAwakeState;
  /** The link is stopped for good: end the holder and forget the state. Idempotent, synchronous (it runs from the process's `exit` too). */
  stop: () => void;
  /**
   * The link leaves but will be back (an update, a restart onto a new Node, a crash that its service restarts): no more renewals, and the holder is NOT ended — it runs
   * out by itself, so the next link's holder takes over while it still holds. The state file stays: it names the holder that is still there. Idempotent, synchronous.
   */
  handOver: () => void;
}

type HolderOutcome = { kind: 'holding' } | { kind: 'ended'; detail: string };

/** Wait up to `settleMs` for the holder to end: `ended` with what it said, or `holding` when it is still there. */
function waitForHolderToSettle(child: ChildProcess, settleMs: number, getStderrTail: () => string): Promise<HolderOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'holding' }), settleMs);
    child.once('error', (error: Error) => {
      clearTimeout(timer);
      resolve({ kind: 'ended', detail: error.message });
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const said = getStderrTail().trim().split('\n').pop() ?? '';
      resolve({ kind: 'ended', detail: said !== '' ? said : `exit ${code ?? signal ?? 'unknown'}` });
    });
  });
}

/**
 * @description Start holding the idle-sleep assertion. Resolves once the first attempt has settled — a holder that stayed up, or the reason there is none — and never
 * rejects: a machine that cannot be kept awake is a state `runners` shows, not a reason for the link not to come up.
 */
export async function startKeepAwake(deps: KeepAwakeDeps): Promise<KeepAwake> {
  // The holder the previous link left running (a hand-over leaves it for up to 5 minutes): this link ends it once the OS lists its own — one holder per machine, so a stop ends everything and a crash loop piles nothing up.
  let predecessorPid = deps.readPredecessorPid();
  let state: KeepAwakeState = { method: null, reason: 'not started' };
  let holder: ChildProcess | null = null;
  /** Older holders of this link that were not ended because the OS did not list the newer one in time: each runs out by itself, the next listed renewal or a stop ends them. */
  const leftOver = new Set<ChildProcess>();
  let timer: NodeJS.Timeout | null = null;
  let end: 'stop' | 'handOver' | null = null;
  /** How the link ended, read fresh: a flag another callback sets while an attempt awaits (TypeScript would keep a narrowing from before the await). */
  const getEnd = (): typeof end => end;

  const publish = (next: KeepAwakeState): void => {
    state = next;
    try {
      deps.writeState(formatKeepAwakeState(next));
    } catch {
      /* the state file is for `runners`; a folder that cannot be written is already the link's problem */
    }
  };

  const schedule = (delayMs: number): void => {
    if (end !== null) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void attempt();
    }, delayMs);
    timer.unref();
  };

  /** Let go of a holder that runs on by itself: this process must be able to leave without it. */
  const release = (child: ChildProcess): void => {
    child.stderr?.destroy();
    child.unref();
  };

  /** Does the OS list `child`'s assertion — looked up to {@link KeepAwakeDeps.listLooks} times while it lives and the link has not ended? `ended` when it died meanwhile. */
  const waitForListing = async (method: KeepAwakeMethod, child: ChildProcess, pid: number): Promise<'listed' | 'unlisted' | 'ended'> => {
    let hasEnded = false;
    child.once('exit', () => { hasEnded = true; });
    for (let look = 1; look <= deps.listLooks; look += 1) {
      if (look > 1) await new Promise((resolve) => setTimeout(resolve, deps.listLookEveryMs));
      if (hasEnded) return 'ended';
      if (getEnd() !== null) return 'unlisted';
      const listing = await deps.readHolderListing(method).catch(() => null);
      if (hasEnded) return 'ended';
      if (listing !== null && checkIsHolderListed(method, pid, listing)) return 'listed';
    }
    return 'unlisted';
  };

  /**
   * Start a holder — the first one, a renewal, or a retry — and let it take over from the ones there are only once the OS lists its assertion, so no instant is left without one.
   * Whatever goes wrong while a holder is still there leaves that holder and its state alone: it lasts for most of its lifetime yet, and the next try comes soon.
   */
  const attempt = async (): Promise<void> => {
    const plan = planKeepAwake(deps.platform, deps.holdSeconds, deps.findExecutable);
    if ('reason' in plan) {
      if (holder === null) publish({ method: null, reason: plan.reason });
      return;
    }
    let stderrTail = '';
    let child: ChildProcess;
    try {
      child = deps.spawnHolder(plan.file, plan.args);
    } catch (error) {
      if (holder === null) publish({ method: null, reason: `${plan.method} could not be started (${error instanceof Error ? error.message : 'unknown error'})` });
      schedule(deps.retryMs);
      return;
    }
    child.stderr?.on('data', (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString()).slice(-stderrTailChars); });
    const outcome = await waitForHolderToSettle(child, deps.settleMs, () => stderrTail);
    const pid = child.pid;
    const failAttempt = (detail: string): void => {
      if (holder === null) publish({ method: null, reason: `${plan.method} ended at once (${detail})` });
      schedule(deps.retryMs);
    };
    if (end === 'stop') {
      child.kill('SIGTERM');
      return;
    }
    if (outcome.kind === 'ended' || pid === undefined) {
      failAttempt(outcome.kind === 'ended' ? outcome.detail : 'no pid');
      return;
    }
    // Something would be ended once this holder takes over: only after the OS lists its assertion. Nothing to end (a first start) — nothing to wait for.
    const hasOlder = holder !== null || leftOver.size > 0 || predecessorPid !== null;
    const listing = hasOlder && end === null ? await waitForListing(plan.method, child, pid) : 'listed';
    if (getEnd() === 'stop') {
      child.kill('SIGTERM');
      return;
    }
    if (getEnd() === 'handOver') {
      release(child);
      return;
    }
    if (listing === 'ended') {
      failAttempt(`exit while the list of ${plan.method} was read`);
      return;
    }
    const previous = holder;
    holder = child;
    publish({ method: plan.method, holderPid: pid });
    if (previous !== null) leftOver.add(previous);
    if (listing === 'listed') {
      // The older holders go only now: the OS lists the new one's assertion, so the machine is never left with none.
      for (const older of leftOver) older.kill('SIGTERM');
      leftOver.clear();
      if (predecessorPid !== null && predecessorPid !== pid) deps.endPredecessor(predecessorPid);
      predecessorPid = null;
    }
    child.once('exit', (code, signal) => {
      leftOver.delete(child);
      if (holder !== child) return;
      holder = null;
      if (end !== null) return;
      publish({ method: null, reason: `the ${plan.method} process ended while the link runs (${code ?? signal ?? 'unknown'}); trying again` });
      schedule(deps.retryMs);
    });
    schedule(deps.renewMs);
  };

  await attempt();
  return {
    getState: () => state,
    stop: () => {
      if (end !== null) return;
      end = 'stop';
      if (timer !== null) clearTimeout(timer);
      holder?.kill('SIGTERM');
      holder = null;
      for (const older of leftOver) older.kill('SIGTERM');
      leftOver.clear();
      if (predecessorPid !== null) deps.endPredecessor(predecessorPid);
      predecessorPid = null;
      try {
        deps.removeState();
      } catch {
        /* already gone */
      }
    },
    handOver: () => {
      if (end !== null) return;
      end = 'handOver';
      if (timer !== null) clearTimeout(timer);
      if (holder !== null) release(holder);
      holder = null;
      for (const older of leftOver) release(older);
      leftOver.clear();
    },
  };
}

/** @description The first executable `name` in `pathValue`'s folders, or `null`. */
export function findExecutableOnPath(name: string, pathValue: string, checkIsExecutable: (candidate: string) => boolean): string | null {
  for (const folder of pathValue.split(path.delimiter)) {
    if (folder === '') continue;
    const candidate = path.join(folder, name);
    if (checkIsExecutable(candidate)) return candidate;
  }
  return null;
}

/** Where the system's own tools are, whatever the PATH of the account's service says. */
const systemToolFolders = '/usr/bin:/bin:/usr/sbin:/sbin';
const stateFileMode = 0o644;

function checkIsExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** @description The real holder of this machine's link: the PATH's `caffeinate` / `systemd-inhibit` (then the system's folders), `<state>/awake` for its state. */
export function createKeepAwakeDeps(paths: RunnerHomePaths): KeepAwakeDeps {
  return {
    platform: process.platform,
    holdSeconds: keepAwakeHoldSeconds,
    renewMs: renewEveryMs,
    findExecutable: (name) => findExecutableOnPath(name, `${process.env.PATH ?? ''}${path.delimiter}${systemToolFolders}`, checkIsExecutableFile),
    // Its own process group: a service manager that ends the link's group (launchd does, once the job's main process is gone) must not take the holder with it — that is the very gap this closes.
    spawnHolder: (file, args) => spawn(file, [...args], { stdio: ['ignore', 'ignore', 'pipe'], detached: true }),
    settleMs: defaultSettleMs,
    retryMs: retryAfterMs,
    writeState: (line) => { writeTextFileAtomically(paths.awakeFile, line, stateFileMode); },
    removeState: () => { dataDirFs.rmSync(paths.awakeFile, { force: true }); },
    readPredecessorPid: () => {
      try {
        return parseHolderPid(fs.readFileSync(paths.awakeFile, 'utf8'));
      } catch {
        return null;
      }
    },
    endPredecessor: (pid) => {
      const listing = spawnSync('ps', ['-p', `${pid}`, '-o', 'command='], { encoding: 'utf8', timeout: psTimeoutMs });
      if (listing.status !== 0 || !checkIsHolderCommand(listing.stdout)) return;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* gone in the meantime, or not ours to end */
      }
    },
    readHolderListing: (method) => new Promise((resolve) => {
      const { file, args } = planHolderListing(method);
      const found = findExecutableOnPath(file, `${process.env.PATH ?? ''}${path.delimiter}${systemToolFolders}`, checkIsExecutableFile);
      if (found === null) {
        resolve(null);
        return;
      }
      // Asynchronous: the link keeps serving its connection while a loaded machine takes its time to answer.
      execFile(found, args, { encoding: 'utf8', timeout: listTimeoutMs, maxBuffer: listMaxBufferBytes }, (error, stdout) => { resolve(error === null ? stdout : null); });
    }),
    listLooks: defaultListLooks,
    listLookEveryMs: defaultListLookEveryMs,
  };
}
