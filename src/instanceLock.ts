import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { DEFAULT_WATCHDOG_MS } from './shutdown';
import { hotSupervisorPidEnvName, resolveDefaultDataDir } from './legacyNames';
import { getConfigDirectory } from './configDirectory';
import { getProcessStartStamp } from './processIdentity';

/**
 * @description Number of acquisition attempts before giving up.
 *
 * One retry is enough to recover from a stale lockfile we cleared in the
 * first iteration. More attempts buy nothing — if two live processes both
 * see EEXIST with a valid live holder, we're in a real conflict and the
 * polite thing is to surface it instead of spinning.
 */
const MAX_ACQUIRE_ATTEMPTS = 2;

/**
 * @description On-disk shape of `${DATA_DIR}/instance.lock`.
 *
 * `tokenHash` is the first 12 hex chars of SHA-256(TELEGRAM_BOT_TOKEN) so the
 * lockfile reveals which bot is holding it, without leaking the token itself.
 * Useful when a user has multiple tokens behind multiple `DATA_DIR`s and
 * confuses them.
 */
interface LockData {
  pid: number;
  cwd: string;
  startedAt: string;
  tokenHash: string;
  /** The holder's host; absent in a lock written before it was recorded. */
  hostname?: string;
  /** The holder's pid namespace (`pid:[<inode>]`); absent before it was recorded or where `/proc` has none. */
  pidNamespace?: string;
  /** The holder's config directory ({@link getConfigDirectory}); absent in a lock written before it was recorded. */
  configDirectory?: string;
  /**
   * When the holder process started ({@link getProcessStartStamp}). With the pid it tells this very process's own record — after a
   * restart in place or a supervisor re-exec (`execve` keeps both) and whatever host name it records. Absent in an older record.
   */
  processStart?: string;
  /** The pid of the hot supervisor whose worker took this lock (its handshake, {@link hotSupervisorPidEnvName}); absent otherwise. */
  hotSupervisorPid?: number;
}

/** Where Linux names the pid namespace of the calling process. */
const ownPidNamespaceLink = '/proc/self/ns/pid';

/** This process's pid namespace, or `undefined` where the system has no such link (macOS). */
function readOwnPidNamespace(): string | undefined {
  try {
    return fs.readlinkSync(ownPidNamespaceLink);
  } catch {
    return undefined;
  }
}

/** @name LockHolderState @description What an existing lock means for a starting instance. */
type LockHolderState = 'live' | 'stale' | 'foreign-host';

/** This process's {@link getProcessStartStamp}: `undefined` until first read, null when it cannot be read. */
let ownProcessStart: string | null | undefined;

/** @description This process's start stamp, read once (`execve` keeps it: a restarted image reads the same). */
function getOwnProcessStart(): string | null {
  if (ownProcessStart === undefined) ownProcessStart = getProcessStartStamp(process.pid);
  return ownProcessStart;
}

/**
 * @description Classify an existing lock (plan S8 C20, the whole bot in a container). A record with this process's pid and start
 * stamp is this very process — `live`, whatever host name it records (the host may have been renamed since it was written: macOS
 * renames with the network). Otherwise a pid is only meaningful in the pid namespace and on the host that wrote it:
 *  - another hostname → `foreign-host`: its holder cannot be probed from here, so the start is refused;
 *  - the same hostname, another pid namespace → `stale`: the container that wrote it was restarted and every
 *    process in it ended — a probe would read a reused small container pid as a live holder;
 *  - otherwise (or a lock without these fields) → today's probe.
 */
function getLockHolderState(holder: LockData, own: { hostname: string; pidNamespace: string | undefined }): LockHolderState {
  if (holder.pid === process.pid && holder.processStart !== undefined && holder.processStart === getOwnProcessStart()) return 'live';
  if (holder.hostname !== undefined && holder.hostname !== own.hostname) return 'foreign-host';
  if (holder.pidNamespace !== undefined && own.pidNamespace !== undefined && holder.pidNamespace !== own.pidNamespace) return 'stale';
  return isAlive(holder.pid) ? 'live' : 'stale';
}

/**
 * @description Resolve the data directory the lockfile lives in.
 *
 * Mirrors `state.ts`'s `resolveDataDir` — kept independent (not imported)
 * because lock acquisition runs BEFORE the bot module is loaded, and `state.ts`
 * reads `process.env.DATA_DIR` at module scope which we want to avoid coupling
 * to. Both take the home-dir default from `resolveDefaultDataDir`. The path is not made absolute here: the lock is read and
 * written by this process alone (nothing hands it to an agent), and the bot never changes its working folder.
 */
function dataDir(): string {
  return process.env.DATA_DIR || resolveDefaultDataDir();
}

/**
 * The folder a relative `DATA_DIR` is resolved against when it is not this process's working folder: the hot supervisor runs
 * in the folder it was launched from, its worker in the project root ({@link setDataDirBaseDirectory}).
 */
let dataDirBaseDirectory: string | null = null;

/** @description Resolve a relative `DATA_DIR` against `directory` from now on (the hot supervisor: its worker's working folder). */
export function setDataDirBaseDirectory(directory: string): void {
  dataDirBaseDirectory = directory;
}

/** @description The absolute path of this instance's data dir — the one its lock is (or will be) in. */
export function resolveOwnDataDirectory(): string {
  return path.resolve(dataDirBaseDirectory ?? process.cwd(), dataDir());
}

/** The lock's file name inside a data dir. */
export const instanceLockFileName = 'instance.lock';

/** @description Lockfile path: `${DATA_DIR}/instance.lock`. */
export function lockPath(): string {
  return path.join(dataDir(), instanceLockFileName);
}

/**
 * @description Is the given pid currently a live process?
 *
 * `process.kill(pid, 0)` is the standard portable liveness probe:
 *   - throws `ESRCH` → no such process (dead)
 *   - throws `EPERM` → process exists but we lack permission to signal it
 *     (still counts as alive for our purposes)
 *   - resolves → alive
 *
 * Notably it does NOT verify that `pid` is *our* old bot vs. an unrelated
 * process that happened to inherit the same pid number. PID reuse is a known
 * edge case (see plan §risks/2); we accept it.
 */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

/**
 * @description Try to read and parse an existing lockfile. Returns `null` for
 * any I/O or JSON error (file gone, truncated, corrupted) so the caller can
 * treat it the same as "stale".
 */
function readLock(lp: string): LockData | null {
  try {
    const raw = fs.readFileSync(lp, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockData>;
    if (typeof parsed.pid !== 'number') return null;
    return parsed as LockData;
  } catch {
    return null;
  }
}

/**
 * @description Hash a bot token for display in the lockfile.
 *
 * 12 hex chars from SHA-256 is enough collision resistance for "is this the
 * same token the running instance is using" but reveals nothing useful to an
 * attacker who reads `<DATA_DIR>/instance.lock`.
 */
function hashToken(token: string | undefined): string {
  if (!token) return 'no-token';
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
}

/** @description Who holds the instance lock of a data dir: its pid, and whether that pid can be probed from this host. */
export interface InstanceLockHolder {
  pid: number;
  /** false: the lock was written on another host (a shared disk) — its pid names no process here. */
  isOnThisHost: boolean;
  /** Which bot token the holder runs with ({@link hashToken}): the same one is this instance's own predecessor. */
  tokenHash: string;
  /** The holder's config directory, or null when its lock does not name one (written before it was recorded). */
  configDirectory: string | null;
  /** The file that names the holder: `instance.lock`, or the hot supervisor's `instance.hold` between two workers. */
  recordFileName: string;
}

/**
 * The file a hot supervisor keeps in its data dir for the instance's whole life ({@link holdDataDirForInstance}): the folder stays
 * held while no worker holds `instance.lock` — a reload, the supervisor's start before its first worker, its re-exec. Same shape as
 * the lock.
 */
export const instanceHoldFileName = 'instance.hold';

/** A lock-shaped record and the name of the file it was read from. */
type HolderRecord = LockData & { recordFileName: string };

/** @description A lock-shaped record of `filePath` whose holder is live here or on another host; null when absent or left behind. */
function readUnstaleRecord(filePath: string): HolderRecord | null {
  const record = readLock(filePath);
  if (!record) return null;
  if (getLockHolderState(record, { hostname: os.hostname(), pidNamespace: readOwnPidNamespace() }) === 'stale') return null;
  return { ...record, recordFileName: path.basename(filePath) };
}

/**
 * @description What holds `directory` now: its `instance.lock`, or — while no live lock is there — the instance's hold record
 * ({@link instanceHoldFileName}). Null when neither names a holder that is still there.
 */
function readLiveHolder(directory: string): HolderRecord | null {
  return readUnstaleRecord(path.join(directory, instanceLockFileName)) ?? readUnstaleRecord(path.join(directory, instanceHoldFileName));
}

/**
 * @description The process holding `directory` — a data dir — by its instance lock or, between workers, by its hold record; null
 * when no instance holds it (no lock, a corrupt one, or one whose holder is gone). Read-only: unlike {@link tryAcquireLock} it never
 * clears a stale lock.
 */
export function readInstanceLockHolder(directory: string): InstanceLockHolder | null {
  const holder = readLiveHolder(directory);
  if (!holder) return null;
  const holderState = getLockHolderState(holder, { hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  return {
    pid: holder.pid,
    isOnThisHost: holderState === 'live',
    tokenHash: holder.tokenHash,
    configDirectory: typeof holder.configDirectory === 'string' ? holder.configDirectory : null,
    recordFileName: holder.recordFileName,
  };
}

/**
 * The `startedAt` of the lock this process took ({@link tryAcquireLock}), until it releases it. With the pid it identifies the
 * lock as this process's own wherever it is read from: a lock records the host name, which can change while the bot runs (a
 * renamed host), and a host check alone would then read the bot's own lock as another instance's and stop its own writes.
 */
let ownLockStartedAt: string | null = null;

/**
 * The data dir this process writes for an instance it did not start itself, and that instance's bot token
 * ({@link claimDataDirForHotWorker}, {@link claimDataDirForInstanceJob}): a lock in it taken with that token by a live process here
 * counts as this process's own, whatever pid, start and host name it records. So the claim outlives a reload of the instance (a
 * hot worker replaced, the bot restarted in place): the new lock carries the same token. One record and one rule for every claim.
 */
let dataDirClaim: { directory: string; tokenHash: string } | null = null;

/**
 * @description Called by the hot supervisor once it made sure no other instance holds `directory` (its predecessor left, no
 * other bot runs there): from then on a lock in `directory` taken with the same bot token by a live process here is its own
 * worker's, whatever host name it records (the host may be renamed while they run).
 * `null` drops the claim.
 */
export function claimDataDirForHotWorker(directory: string | null): void {
  dataDirClaim = directory === null ? null : { directory: path.resolve(directory), tokenHash: hashToken(process.env.TELEGRAM_BOT_TOKEN) };
}

/** @description What a lock or hold this process writes records about where and since when it runs ({@link getLockHolderState}). */
function getOwnRecordIdentity(): Pick<LockData, 'hostname' | 'pidNamespace' | 'processStart'> {
  const processStart = getOwnProcessStart();
  return { hostname: os.hostname(), pidNamespace: readOwnPidNamespace(), ...(processStart === null ? {} : { processStart }) };
}

/**
 * @description The pid of the hot supervisor that started this process as its worker — the handshake it hands only its own
 * worker ({@link hotSupervisorPidEnvName}; the bot strips it from every child it starts for an agent) — or null.
 */
function readHotSupervisorPid(): number | null {
  const pid = Number(process.env[hotSupervisorPidEnvName]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * The file in an instance's config folder (beside its real `.env`) that names the data dir of the instance using that folder:
 * `{ dataDirectory }`. A process with a data dir of its own reaches the bot's config folder through the bot's `.env` all the same;
 * this record lets the config-folder guard (`assertMayWriteConfigDirFile`) find the instance there. It is judged by that data dir's
 * live holder, never by itself: one left behind (the instance is gone) holds nothing, so it is only ever rewritten, never removed —
 * a worker's release must not open a gap while its supervisor still holds the data dir.
 */
export const configDirHolderFileName = 'instance-holder.json';

/**
 * @description Record in this process's config folder that the instance of `dataDirectory` uses it. Best effort: a config folder
 * that cannot be written (a read-only mount) keeps the lock's own record (`configDirectory`), which guards a process that carries
 * the instance's `DATA_DIR`.
 */
function recordInstanceInConfigDirectory(dataDirectory: string): void {
  const configDirectory = getConfigDirectory();
  const recordPath = path.join(configDirectory, configDirHolderFileName);
  const tempPath = `${recordPath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, JSON.stringify({ dataDirectory: path.resolve(dataDirectory) }));
    fs.renameSync(tempPath, recordPath);
  } catch {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // nothing was written
    }
  }
}

/** @description The data dir the instance record in `configDirectory` names ({@link configDirHolderFileName}), or null. */
export function readConfigDirHolderDataDirectory(configDirectory: string): string | null {
  try {
    const record: { dataDirectory?: string } = JSON.parse(fs.readFileSync(path.join(configDirectory, configDirHolderFileName), 'utf8'));
    return typeof record.dataDirectory === 'string' && path.isAbsolute(record.dataDirectory) ? record.dataDirectory : null;
  } catch {
    return null;
  }
}

/** The data dir whose hold record this process wrote ({@link holdDataDirForInstance}), until it releases it. */
let ownHoldDirectory: string | null = null;

/**
 * @description Called by the hot supervisor once no other instance holds `directory`: write the hold record that keeps the folder
 * held for the instance's whole life — while a reload replaces the worker, before the first worker takes the lock, across the
 * supervisor's own re-exec (the same pid writes it again). Its workers take `instance.lock` as before (the same bot token,
 * {@link tryAcquireLock}); every other process is refused there. {@link releaseDataDirHold} removes it at the supervisor's exit;
 * one a crash leaves behind names a dead pid and holds nothing, like a lock.
 */
export function holdDataDirForInstance(directory: string): void {
  const resolvedDirectory = path.resolve(directory);
  if (ownHoldDirectory !== null && ownHoldDirectory !== resolvedDirectory) releaseDataDirHold();
  fs.mkdirSync(resolvedDirectory, { recursive: true, mode: 0o700 });
  const holdPath = path.join(resolvedDirectory, instanceHoldFileName);
  const record: LockData = {
    pid: process.pid,
    cwd: process.cwd(),
    startedAt: new Date().toISOString(),
    tokenHash: hashToken(process.env.TELEGRAM_BOT_TOKEN),
    configDirectory: getConfigDirectory(),
    ...getOwnRecordIdentity(),
  };
  const tempPath = `${holdPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(record, null, 2));
  fs.renameSync(tempPath, holdPath);
  ownHoldDirectory = resolvedDirectory;
  recordInstanceInConfigDirectory(resolvedDirectory);
}

/** @description Remove the hold record this process wrote ({@link holdDataDirForInstance}); one another process rewrote is left. */
export function releaseDataDirHold(): void {
  if (ownHoldDirectory === null) return;
  const holdPath = path.join(ownHoldDirectory, instanceHoldFileName);
  ownHoldDirectory = null;
  if (readLock(holdPath)?.pid !== process.pid) return;
  try {
    fs.unlinkSync(holdPath);
  } catch {
    // best effort: a hold left behind names a pid that is gone once this process exits
  }
}

/** @description The lock this process took ({@link tryAcquireLock}) while it holds it: what a job it starts claims ({@link claimDataDirForInstanceJob}). */
export function getOwnInstanceLock(): OwnInstanceLock | null {
  return ownLockStartedAt === null ? null : { pid: process.pid, startedAt: ownLockStartedAt, tokenHash: hashToken(process.env.TELEGRAM_BOT_TOKEN) };
}

/** A running instance's lock as a job it started names it: the pid, the `startedAt` and the bot token hash of that lock. */
export interface OwnInstanceLock {
  pid: number;
  startedAt: string;
  tokenHash: string;
}

/** The command-line flag that hands a job the running instance's lock: `--instance-lock <pid>:<startedAt>:<tokenHash>`. */
export const instanceLockFlag = '--instance-lock';

/** What {@link hashToken} returns: 12 hex digits, or `no-token`. */
const tokenHashPattern = /^(?:[0-9a-f]{12}|no-token)$/;

/** @description The command-line arguments that hand `lock` to a job ({@link readInstanceLockArgument} reads them back). */
export function createInstanceLockArguments(lock: OwnInstanceLock): string[] {
  return [instanceLockFlag, `${lock.pid}:${lock.startedAt}:${lock.tokenHash}`];
}

/**
 * @description The lock a job's command line hands it ({@link createInstanceLockArguments}), or null when it names none or a
 * malformed one. The `startedAt` between the pid and the token hash has colons of its own.
 */
export function readInstanceLockArgument(argv: readonly string[]): OwnInstanceLock | null {
  const flagIndex = argv.indexOf(instanceLockFlag);
  const value = flagIndex < 0 ? undefined : argv[flagIndex + 1];
  if (value === undefined) return null;
  const firstSeparatorIndex = value.indexOf(':');
  const lastSeparatorIndex = value.lastIndexOf(':');
  if (firstSeparatorIndex <= 0 || lastSeparatorIndex <= firstSeparatorIndex + 1) return null;
  const pid = Number(value.slice(0, firstSeparatorIndex));
  const startedAt = value.slice(firstSeparatorIndex + 1, lastSeparatorIndex);
  const tokenHash = value.slice(lastSeparatorIndex + 1);
  return Number.isInteger(pid) && pid > 0 && tokenHashPattern.test(tokenHash) ? { pid, startedAt, tokenHash } : null;
}

/** A job's claim on the data dir it writes for the running instance that started it ({@link claimDataDirForInstanceJob}). */
export interface InstanceJobClaim {
  directory: string;
  /** That instance's lock, as its command line named it. */
  lock: OwnInstanceLock;
}

/**
 * @description Called by a job the running instance started to write into its data dir (the speech-engine install): the instance
 * hands its {@link getOwnInstanceLock} on the job's command line. The job reads the lock in `claim.directory` once: a live lock with
 * the handed bot token, taken no earlier than the handed one, is claimed — the handed lock itself, or the lock of the same bot after
 * it reloaded or restarted before the job's first line; with no live lock there (a hot reload between two workers), the live hold
 * record of the same bot's supervisor is. From then on — by the same rule as the hot supervisor's claim — a lock there
 * with that bot token held by a live process counts as this process's own, so the job keeps writing across a reload of the bot (its
 * job environment has no bot token, so the token comes from the command line). A command-line argument, never an environment
 * variable: an agent the bot starts inherits its environment and must not inherit the claim. Returns whether the data dir was
 * claimed; `null` drops the claim.
 */
export function claimDataDirForInstanceJob(claim: InstanceJobClaim | null): boolean {
  dataDirClaim = null;
  if (claim === null) return false;
  const directory = path.resolve(claim.directory);
  const lock = readLock(path.join(directory, instanceLockFileName));
  const liveLock = lock !== null && isAlive(lock.pid) ? lock : null;
  const holder = liveLock ?? readLock(path.join(directory, instanceHoldFileName));
  if (holder === null || holder.tokenHash !== claim.lock.tokenHash || !isAlive(holder.pid)) return false;
  if (liveLock !== null) {
    // The handed lock, or a later one of the same bot. A hold is its supervisor's, older than any lock a worker took: no such check.
    const lockStartMs = Date.parse(liveLock.startedAt);
    const handedStartMs = Date.parse(claim.lock.startedAt);
    if (Number.isNaN(lockStartMs) || Number.isNaN(handedStartMs) || lockStartMs < handedStartMs) return false;
  }
  dataDirClaim = { directory, tokenHash: claim.lock.tokenHash };
  return true;
}

/**
 * @description Is the lock `holder`, read in `directory`, this process's own — the one it took, or the claimed instance's (its hot
 * worker's, the instance's that started this job)? A claimed holder needs only a live pid here and the claim's bot token: the host
 * name it records can be an old one (a renamed host), and a reload gives it a new pid and start.
 */
function checkIsOwnLock(directory: string, holder: LockData): boolean {
  if (holder.pid === process.pid && ownLockStartedAt !== null && holder.startedAt === ownLockStartedAt) return true;
  if (holder.hotSupervisorPid === process.pid) return isAlive(holder.pid);
  if (dataDirClaim !== null && dataDirClaim.directory === path.resolve(directory) && holder.tokenHash === dataDirClaim.tokenHash) {
    return isAlive(holder.pid);
  }
  return holder.pid === process.pid && getLockHolderState(holder, { hostname: os.hostname(), pidNamespace: readOwnPidNamespace() }) === 'live';
}

/** @description Does this process (or, for a hot supervisor, its worker) hold `directory` — by its lock or its hold record? */
export function checkHoldsDataDir(directory: string): boolean {
  const holder = readLiveHolder(directory);
  return holder !== null && checkIsOwnLock(directory, holder);
}

/** @description The running instance that holds `directory` when it is not this process (or its hot worker), else null. */
export function getOtherInstanceLockHolder(directory: string): InstanceLockHolder | null {
  const holder = readLiveHolder(directory);
  if (!holder || checkIsOwnLock(directory, holder)) return null;
  return readInstanceLockHolder(directory);
}

/**
 * @description Does a running instance other than this process hold the data dir `directory`? Such a process — a test or a
 * script started from an agent's shell, which carries the bot's `DATA_DIR` — does not manage that instance's OpenCode server or
 * plugin files. A writer that skips quietly asks `checkMayWriteAt` (`dataDirFs.ts`) about its own target instead.
 */
export function checkIsDataDirHeldByOtherInstance(directory: string): boolean {
  return getOtherInstanceLockHolder(path.resolve(directory)) !== null;
}

/**
 * @description Wait until no other running instance holds `directory`, the way {@link tryAcquireLockWithRetry} waits: only
 * for a holder with this process's own bot token (its predecessor still shutting down — the worker a supervisor re-exec just
 * stopped), up to `maxWaitMs`. Returns the holder that is still there (another bot, or one that outlived the wait), or null.
 */
export async function waitForOtherInstanceToLeave(directory: string, opts: {
  maxWaitMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<InstanceLockHolder | null> {
  const maxWaitMs = opts.maxWaitMs ?? lockHandoffMaxWaitMs;
  const intervalMs = opts.intervalMs ?? lockRetryIntervalMs;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ownTokenHash = hashToken(process.env.TELEGRAM_BOT_TOKEN);
  const deadline = Date.now() + maxWaitMs;
  let holder = getOtherInstanceLockHolder(directory);
  while (holder && holder.tokenHash === ownTokenHash && Date.now() < deadline) {
    await sleep(intervalMs);
    holder = getOtherInstanceLockHolder(directory);
  }
  return holder;
}

/**
 * @description Result of a pure `tryAcquireLock` call. Lifted out of
 * {@link acquireLock} so unit tests don't have to spawn a child process to
 * inspect the failure path.
 *
 *   - `ok: true`              — lock was created with our pid in it
 *   - `live-holder`           — another process already owns the lock
 *   - `lost-race`             — both retry attempts hit EEXIST without a
 *                                clearly-live or clearly-dead holder
 *                                (concurrent starter, exotic FS, etc.)
 */
export type AcquireResult =
  | { ok: true }
  | { ok: false; reason: 'live-holder'; holder: LockData; lockPath: string }
  | { ok: false; reason: 'foreign-host'; holder: LockData; lockPath: string }
  | { ok: false; reason: 'lost-race'; lockPath: string };

/**
 * @description Is `existing` this process's own lock from before an in-place restart? `execve` keeps the pid, and a plain-mode
 * restart keeps its lock so the data dir stays held while the new image starts: the new image replaces it, never waits for it.
 */
function checkIsKeptAcrossRestart(existing: LockData, own: { hostname: string; pidNamespace: string | undefined }): boolean {
  return existing.pid === process.pid && getLockHolderState(existing, own) === 'live';
}

/**
 * @description A refusal when `directory` has no live lock but a hot supervisor's hold record ({@link holdDataDirForInstance}) holds
 * it: only that supervisor itself and its own worker — the process it handed its pid ({@link readHotSupervisorPid}), whatever bot
 * token the worker runs with — take the lock there. Any other process is refused, one with the same bot token too (a test or a
 * script started from an agent's shell carries the bot's `.env`).
 */
function checkIsHeldByOtherBot(directory: string): AcquireResult | null {
  const hold = readUnstaleRecord(path.join(directory, instanceHoldFileName));
  if (!hold) return null;
  const holderState = getLockHolderState(hold, { hostname: os.hostname(), pidNamespace: readOwnPidNamespace() });
  if (holderState === 'live' && (hold.pid === process.pid || hold.pid === readHotSupervisorPid())) return null;
  return { ok: false, reason: holderState === 'foreign-host' ? 'foreign-host' : 'live-holder', holder: hold, lockPath: path.join(directory, instanceHoldFileName) };
}

/**
 * @description Why a lock `existing` in `lp` refuses this process (a live holder here, a holder on another host), or null when it
 * is free or left behind (missing, unreadable, stale) and may be replaced.
 */
function getLockRefusal(existing: LockData | null, own: { hostname: string; pidNamespace: string | undefined }, lp: string): AcquireResult | null {
  if (!existing) return checkIsHeldByOtherBot(path.dirname(lp));
  const holderState = getLockHolderState(existing, own);
  if (holderState === 'stale' || checkIsKeptAcrossRestart(existing, own)) return checkIsHeldByOtherBot(path.dirname(lp));
  return { ok: false, reason: holderState === 'foreign-host' ? 'foreign-host' : 'live-holder', holder: existing, lockPath: lp };
}

/**
 * @description Core acquisition logic — no side effects beyond the
 * filesystem. Returns a structured result for the caller to decide whether
 * to print + exit or to handle programmatically.
 *
 * **Atomicity strategy** — naïve `fs.openSync(lp, 'wx')` followed by
 * `writeSync` is racy: between open and write, a concurrent
 * `tryAcquireLock` could read an empty lockfile, parse-fail, treat it as
 * stale, and `unlinkSync` our just-created file. Both processes then think
 * they own the lock.
 *
 * Instead we write the payload to a per-pid tmp file first, then use
 * `fs.linkSync(tmp, lp)` to publish it atomically: `link` either creates
 * `lp` linked to our already-populated tmp inode (success) or fails
 * EEXIST (someone else got there first). The tmp file is always unlinked
 * afterwards. Readers in the EEXIST branch only ever see a fully-written
 * lockfile.
 *
 * On EEXIST we re-read the existing lockfile:
 *
 *   - holder is alive → return `live-holder` with their details
 *   - holder is dead or lockfile is corrupted → unlink and retry
 *
 * Retry count is capped at `MAX_ACQUIRE_ATTEMPTS` to avoid pathological
 * loops; persistent EEXIST surfaces as `lost-race`.
 */
export function tryAcquireLock(): AcquireResult {
  // Owner-only: on a fresh install this is the folder's first mkdir (the state store chmod-heals an existing one).
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const lp = lockPath();
  const own = { hostname: os.hostname(), pidNamespace: readOwnPidNamespace() };
  const hotSupervisorPid = readHotSupervisorPid();
  const payload: LockData = {
    pid: process.pid,
    cwd: process.cwd(),
    startedAt: new Date().toISOString(),
    tokenHash: hashToken(process.env.TELEGRAM_BOT_TOKEN),
    configDirectory: getConfigDirectory(),
    ...getOwnRecordIdentity(),
    ...(hotSupervisorPid === null ? {} : { hotSupervisorPid }),
  };
  // A live or foreign holder is refused before anything is written beside its lock: a refused start leaves its data dir as it was.
  const existingBeforeWrite = readLock(lp);
  const refusalBeforeWrite = getLockRefusal(existingBeforeWrite, own, lp);
  if (refusalBeforeWrite) return refusalBeforeWrite;
  const tmpPath = `${lp}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));

  try {
    if (existingBeforeWrite && checkIsKeptAcrossRestart(existingBeforeWrite, own)) {
      // Replaced in one step: the folder is never without a lock between the old image and this one.
      fs.renameSync(tmpPath, lp);
      ownLockStartedAt = payload.startedAt;
      recordInstanceInConfigDirectory(path.dirname(lp));
      return { ok: true };
    }
    for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
      try {
        fs.linkSync(tmpPath, lp);
        ownLockStartedAt = payload.startedAt;
        recordInstanceInConfigDirectory(path.dirname(lp));
        return { ok: true };
      } catch (e: unknown) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') throw e;

        const existing = readLock(lp);
        const refusal = getLockRefusal(existing, own, lp);
        if (refusal) return refusal;
        try {
          fs.unlinkSync(lp);
        } catch {
          // Lost the race against another cleaner; the next iteration's
          // linkSync will see whatever they left.
        }
      }
    }

    return { ok: false, reason: 'lost-race', lockPath: lp };
  } finally {
    // Always clean up the tmp file — successful link bumps refcount, so the
    // payload survives via `lp`; failed link leaves an orphan we must remove.
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // best effort
    }
  }
}

/**
 * @description Default same-token handoff wait: the predecessor's graceful
 * shutdown is bounded by its watchdog ({@link DEFAULT_WATCHDOG_MS} — which now
 * covers the bounded output flush), so the incoming process must out-wait that
 * WHOLE window plus margin. Undersizing this re-creates the live 2026-07-05
 * outage: nodemon spawns the replacement while the old process is still
 * flushing, the lock wait expires, the replacement exits "already running",
 * and nodemon then idles until the next file change — bot down.
 */
export const lockHandoffMaxWaitMs = DEFAULT_WATCHDOG_MS + 2000;

/** How often a wait for a holder to release reads the lock again. */
const lockRetryIntervalMs = 100;

/**
 * @description Same as {@link tryAcquireLock} but waits up to `maxWaitMs`
 * for a same-token holder to release before giving up.
 *
 * Why same-token-only: a different token means a genuinely different bot
 * instance is running against the same `DATA_DIR` (operator mistake — they
 * forgot to set distinct `DATA_DIR`s). We MUST refuse fast in that case;
 * polite waiting would mask the misconfiguration. A matching token, on the
 * other hand, almost always means "my own predecessor is in the middle of
 * its graceful-shutdown sequence" — typical during a `nodemon`-driven hot
 * reload where the old PID has been signalled but is still flushing. That
 * shutdown is bounded by the predecessor's watchdog, so the default wait
 * ({@link lockHandoffMaxWaitMs}) out-waits it with margin and the new process
 * picks the lock back up without spamming the operator with a "live-holder"
 * abort.
 *
 * The sleep function is injected so unit tests can drive the retry loop
 * deterministically without spending real wall-clock time.
 */
export async function tryAcquireLockWithRetry(opts: {
  maxWaitMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
} = {}): Promise<AcquireResult> {
  const maxWaitMs = opts.maxWaitMs ?? lockHandoffMaxWaitMs;
  const intervalMs = opts.intervalMs ?? lockRetryIntervalMs;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const ourTokenHash = hashToken(process.env.TELEGRAM_BOT_TOKEN);

  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const r = tryAcquireLock();
    if (r.ok) return r;

    // Foreign holder: refuse fast, no retry. Wrong DATA_DIR config or two
    // different bots competing — surfacing the conflict is correct.
    // A hot supervisor's hold refusing this process lasts that supervisor's whole life: nothing to wait for.
    if (r.reason !== 'live-holder' || r.holder.tokenHash !== ourTokenHash || path.basename(r.lockPath) === instanceHoldFileName) {
      return r;
    }

    // Same-token live holder. Wait for it to release (nodemon hot reload
    // handoff), then retry. Bounded by `maxWaitMs` so a wedged old process
    // can't keep us spinning forever.
    if (Date.now() >= deadline) return r;
    await sleep(intervalMs);
  }
}

/**
 * @description Acquire the single-instance lock for this `DATA_DIR`, or
 * `process.exit(1)` after printing diagnostics.
 *
 * Thin user-facing wrapper around {@link tryAcquireLockWithRetry} — the
 * retry tolerates a brief overlap between an exiting old bot and the
 * incoming new bot during a `nodemon` hot reload (same token, same
 * `DATA_DIR`). Foreign holders still fail immediately.
 */
export async function acquireLock(): Promise<void> {
  const r = await tryAcquireLockWithRetry();
  if (r.ok) return;

  if (r.reason === 'live-holder') {
    process.stderr.write(
      `charness is already running:\n` +
        `  pid:        ${r.holder.pid}\n` +
        `  cwd:        ${r.holder.cwd}\n` +
        `  started:    ${r.holder.startedAt}\n` +
        `  token hash: ${r.holder.tokenHash}\n` +
        `  lock file:  ${r.lockPath}\n\n` +
        `Stop the running instance first, or set DATA_DIR to use a separate state dir.\n`,
    );
  } else if (r.reason === 'foreign-host') {
    process.stderr.write(
      `charness is locked by an instance on another host, which cannot be checked from here:\n` +
        `  host:       ${r.holder.hostname}\n` +
        `  pid:        ${r.holder.pid}\n` +
        `  started:    ${r.holder.startedAt}\n` +
        `  lock file:  ${r.lockPath}\n\n` +
        `Stop that instance; if it is already gone, remove the lock file and start again.\n`,
    );
  } else {
    process.stderr.write(
      `charness could not acquire ${r.lockPath} after retry. ` +
        `Another instance is likely starting concurrently.\n`,
    );
  }
  process.exit(1);
}

/**
 * @description Best-effort lockfile removal.
 *
 * Called from process-exit handlers; we deliberately swallow errors because
 * an exit-time crash here masks the real shutdown cause. The worst case
 * (file left behind after a `kill -9`) is harmless — the next `acquireLock`
 * detects the dead pid and reclaims.
 *
 * Refuses to delete a lockfile that does NOT name us — defensive against
 * `kill -9` parent + child still holding a stale handle.
 */
export function releaseLock(): void {
  const lp = lockPath();
  const existing = readLock(lp);
  if (!existing || existing.pid !== process.pid) return;
  try {
    fs.unlinkSync(lp);
    ownLockStartedAt = null;
  } catch {
    // best effort
  }
}

/**
 * @description Register exit / crash handlers that release the lock.
 *
 * Wired once from `runBot()`. Covers:
 *   - normal exit (release on `process.exit`) — fires whenever any code
 *     path calls `process.exit(N)`, including the bot's own ordered
 *     shutdown (`bot.stop → state.flush → releaseLock → exit(0)`). The
 *     redundant release here is a belt-and-suspenders for code paths that
 *     hit `process.exit` without going through the bot shutdown (CLI
 *     misuse, early env-validation failures).
 *   - `uncaughtException` (release on crash).
 *
 * **Signal handlers are intentionally NOT installed here.** That used to
 * be the case, but it caused a race: this module loads first
 * (`cli/bot.ts:54`), so its `SIGINT`/`SIGTERM` handler always fires before
 * the bot's own (`bot.ts: shutdown(...)`); a synchronous `process.exit(0)`
 * inside the lock handler then pre-empts the bot's *async* `state.flush()`
 * and the last <500ms of state never reaches disk. Letting the bot own
 * signal handling (and ending with `releaseLock(); process.exit(0)` itself)
 * makes the sequence deterministic. If a SIGINT/SIGTERM arrives before the
 * bot installs its handler (very narrow window during boot), Node's
 * default action terminates the process and we leak the lock file —
 * harmless, because the next start sees a dead pid and reclaims it via
 * the stale-lock recovery path in {@link tryAcquireLock}.
 *
 * SIGKILL is not catchable, hence the same stale-lock recovery path.
 */
export function installLockCleanupHandlers(): void {
  const cleanup = (): void => releaseLock();
  process.on('exit', cleanup);
  process.on('uncaughtException', (err) => {
    cleanup();
    // Print the original error ourselves and exit with the canonical
    // crash-on-uncaught code. We intentionally do NOT re-throw — re-throwing
    // would fire `uncaughtException` again, re-enter our handler, schedule
    // another re-throw, and loop forever (the process would never exit and
    // the user would never see the original stack).
    console.error(err);
    process.exit(1);
  });
}
