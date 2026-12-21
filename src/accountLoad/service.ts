import type { AccountLoadSettings } from '../instanceSettings';
import { countOccupancy, type Occupancy, type OccupancyAsk, type OccupancyItems, type OccupancyReservation } from './occupancy';
import { createReservationBook, workerReservationMs, type ReservationBook } from './reservations';
import { accountLoadSnapshotEveryMs, type AccountLoadSnapshot } from './snapshot';
import { groupWorkerProcesses, type ProcProcess, type WorkerCommand, type WorkerProcessView } from './workerProcesses';

/**
 * @description The places per account and the workers per conversation, live (plan `2026-12-14-account-load-and-context-caps` S3): the
 * bot's view of its running turns, the worker processes (`/proc`, cached {@link workerProcessCacheMs}) and its reservations, counted by
 * `occupancy.ts`. It logs every change of a count (`[account-load] places …` / `workers …`), writes the snapshot the CLI counts from
 * (`snapshot.ts`) every 30 s and at once on a change, and tells the wake queue when a place or a worker slot may have freed. With both
 * caps off it reads no process listing at all.
 */

/** A process listing this recent is used again: a wake-queue pass and an ask in the same seconds read `/proc` once. */
export const workerProcessCacheMs = 10_000;

/**
 * How long a PERSON's start holds the place it was given ({@link AccountLoadService.holdStart}) when its turn is never seen running: a start
 * that failed, or a turn that ended before a count read it (its end drops the hold at once).
 */
export const personStartHoldMs = 2 * 60_000;

/**
 * @name AccountLoadDeps
 * @description The service's ports: the clock, the caps, the conversations whose turn runs (the serialized key, the account it resolves to), the process
 * listing (`null` off Linux), which of its processes are the bot's own conversations, a `CLAUDE_CONFIG_DIR` → account id, a mark → the
 * conversation it names (the log's words), the snapshot write, and `onFreed` — a count dropped or a reservation went: the wake queue looks
 * again. Timers and windows are injectable for tests.
 */
export interface AccountLoadDeps {
  now: () => number;
  readSettings: () => AccountLoadSettings;
  listRunningTurns: () => ReadonlyArray<{ conversation: string; account: string }>;
  readProcesses: () => ProcProcess[] | null;
  isBotProcess: (process: ProcProcess, command: WorkerCommand) => boolean;
  resolveAccount: (configDir: string | null) => string | null;
  describeMark: (mark: string) => string;
  writeSnapshot: (snapshot: AccountLoadSnapshot) => void;
  onFreed: () => void;
  log?: (line: string) => void;
  warn?: (line: string, error?: unknown) => void;
  processCacheMs?: number;
  snapshotEveryMs?: number;
  reservationMs?: number;
  startHoldMs?: number;
  /** Arm a repeating timer; returns its cancel. Default: an unref'd `setInterval`. */
  setRepeating?: (run: () => void, everyMs: number) => () => void;
}

/** @name AccountLoadService @description See the module description. */
export interface AccountLoadService {
  /** The caps in force (`0` = off). */
  getSettings: () => AccountLoadSettings;
  /** The live items of the count: the running turns, the workers, the live reservations. */
  readItems: () => OccupancyItems;
  /** The live workers (cached). */
  readWorkers: () => WorkerProcessView[];
  /**
   * The count as one ask sees it. `leaveOutStartHoldOf`: the conversation whose OWN start is being decided — its earlier start's hold (a
   * `/new` then a `/resume` back within the hold) is not counted against it; that hold is replaced by the decision's own right after.
   * Every other conversation's holds and turns still count.
   */
  count: (ask?: OccupancyAsk, options?: { leaveOutStartHoldOf?: string }) => Occupancy;
  /** Hold a place for the worker an answer was given for (`reservations.ts`). */
  reserve: (reservation: OccupancyReservation) => void;
  /**
   * A PERSON starts or wakes `conversation` on `account`: it counts as a running turn there from now — person starts that come together
   * (a tracker poll handing over several issues) each see the places the ones before them took — until its turn is listed running (then
   * the turn counts), its turn ends, or {@link personStartHoldMs} lapse.
   */
  holdStart: (conversation: string, account: string) => void;
  /** A turn of `conversation` ended: its start hold goes, and the places are counted again (a place may have freed). */
  noteTurnEnded: (conversation: string) => void;
  /** Start the 30-s rewrite of the snapshot (and the count it carries). */
  start: () => void;
  stop: () => void;
}

function setUnrefInterval(run: () => void, everyMs: number): () => void {
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Whether a count fell anywhere between two counts (a place or a worker slot may have freed). */
function checkHasCountDropped(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>): boolean {
  return [...before].some(([key, count]) => (after.get(key) ?? 0) < count);
}

export function createAccountLoadService(deps: AccountLoadDeps): AccountLoadService {
  const log = deps.log ?? ((line: string) => console.log(line));
  const warn = deps.warn ?? ((line: string, error?: unknown) => console.warn(line, error instanceof Error ? error.message : error ?? ''));
  const processCacheMs = deps.processCacheMs ?? workerProcessCacheMs;
  const book: ReservationBook = createReservationBook(deps.reservationMs ?? workerReservationMs);
  let cachedWorkers: { atMs: number; workers: WorkerProcessView[] } | null = null;
  let isUnsupportedLogged = false;
  const loggedUnmarkedIds = new Set<string>();
  let lastOccupancy: Occupancy = { placesByAccount: new Map(), workersByMark: new Map() };
  let lastItemsText = '';
  let cancelRepeating: (() => void) | null = null;
  /** The person starts' held places, by conversation. */
  const startHolds = new Map<string, { account: string; expiresAtMs: number }>();

  function checkIsCounting(settings: AccountLoadSettings): boolean {
    return settings.maxPerAccount > 0 || settings.maxWorkersPerConversation > 0;
  }

  /** Log a worker that carries no mark, once: it counts for no conversation (a `claude` one for its account only). */
  function logUnmarked(workers: readonly WorkerProcessView[]): void {
    const listedIds = new Set(workers.map((worker) => worker.id));
    for (const id of [...loggedUnmarkedIds]) if (!listedIds.has(id)) loggedUnmarkedIds.delete(id);
    for (const worker of workers) {
      if (worker.mark !== null || loggedUnmarkedIds.has(worker.id)) continue;
      loggedUnmarkedIds.add(worker.id);
      const where = worker.kind === 'claude' ? `counted for ${worker.account ?? 'no account of the bot\'s'} only` : 'counted nowhere';
      log(`[account-load] worker ${worker.id} (${worker.kind}, pid ${worker.pid}) carries no conversation mark: ${where}`);
    }
  }

  function readWorkers(): WorkerProcessView[] {
    const nowMs = deps.now();
    if (!checkIsCounting(deps.readSettings())) return [];
    if (cachedWorkers !== null && nowMs - cachedWorkers.atMs < processCacheMs) return cachedWorkers.workers;
    let processes: ProcProcess[] | null;
    try {
      processes = deps.readProcesses();
    } catch (e) {
      warn('[account-load] reading the process list failed; no workers counted this time:', e);
      processes = [];
    }
    if (processes === null && !isUnsupportedLogged) {
      isUnsupportedLogged = true;
      log('[account-load] no /proc on this platform: worker processes are not counted (running turns and reservations still are)');
    }
    const workers = groupWorkerProcesses({ processes: processes ?? [], isBotProcess: deps.isBotProcess, resolveAccount: deps.resolveAccount });
    cachedWorkers = { atMs: nowMs, workers };
    logUnmarked(workers);
    // The read that first lists a worker uses its reservation up: from then on the worker itself counts.
    book.useUp(workers, nowMs);
    return workers;
  }

  /**
   * The running turns, with the person starts still held: a hold whose turn is listed running, or that lapsed, goes. `leaveOutStartHoldOf`:
   * that conversation's hold is not read (it stays held).
   */
  function readTurns(leaveOutStartHoldOf: string | null): Array<{ account: string }> {
    const nowMs = deps.now();
    const running = deps.listRunningTurns();
    for (const [conversation, hold] of startHolds) {
      if (hold.expiresAtMs <= nowMs || running.some((turn) => turn.conversation === conversation)) startHolds.delete(conversation);
    }
    const holds = [...startHolds].filter(([conversation]) => conversation !== leaveOutStartHoldOf).map(([, { account }]) => ({ account }));
    return [...running.map(({ account }) => ({ account })), ...holds];
  }

  function readItems(leaveOutStartHoldOf: string | null = null): OccupancyItems {
    const workers = readWorkers();
    const { reservations } = book.list(deps.now());
    return {
      turns: readTurns(leaveOutStartHoldOf),
      workers: workers.map(({ id, mark, account }) => ({ id, mark, account })),
      reservations: reservations.map(({ account, mark, replaces }) => ({ account, mark, replaces })),
    };
  }

  /** Count again: log what changed, rewrite the snapshot when its items changed (or `isRewriteDue`), tell the queue when a count fell. */
  function recount(isRewriteDue: boolean): void {
    const settings = deps.readSettings();
    const lapsedCount = book.list(deps.now()).lapsedCount;
    const items = readItems();
    const occupancy = countOccupancy(items);
    if (settings.maxPerAccount > 0) {
      const accounts = new Set([...lastOccupancy.placesByAccount.keys(), ...occupancy.placesByAccount.keys()]);
      for (const account of accounts) {
        const count = occupancy.placesByAccount.get(account) ?? 0;
        if (count !== (lastOccupancy.placesByAccount.get(account) ?? 0)) log(`[account-load] places ${account} ${count}/${settings.maxPerAccount}`);
      }
    }
    if (settings.maxWorkersPerConversation > 0) {
      const marks = new Set([...lastOccupancy.workersByMark.keys(), ...occupancy.workersByMark.keys()]);
      for (const mark of marks) {
        const count = occupancy.workersByMark.get(mark) ?? 0;
        if (count !== (lastOccupancy.workersByMark.get(mark) ?? 0)) log(`[account-load] workers ${deps.describeMark(mark)} ${count}/${settings.maxWorkersPerConversation}`);
      }
    }
    const isFreed = lapsedCount > 0
      || checkHasCountDropped(lastOccupancy.placesByAccount, occupancy.placesByAccount)
      || checkHasCountDropped(lastOccupancy.workersByMark, occupancy.workersByMark);
    lastOccupancy = occupancy;
    const itemsText = JSON.stringify({ settings, items });
    if (isRewriteDue || itemsText !== lastItemsText) {
      lastItemsText = itemsText;
      try {
        deps.writeSnapshot({ at: new Date(deps.now()).toISOString(), maxPerAccount: settings.maxPerAccount, maxWorkersPerConversation: settings.maxWorkersPerConversation, ...items });
      } catch (e) {
        warn('[account-load] writing the occupancy snapshot failed:', e);
      }
    }
    if (isFreed) {
      try {
        deps.onFreed();
      } catch (e) {
        warn('[account-load] telling the wake queue a place freed failed:', e);
      }
    }
  }

  function recountSafely(isRewriteDue: boolean): void {
    try {
      recount(isRewriteDue);
    } catch (e) {
      warn('[account-load] counting the places failed; the next tick tries again:', e);
    }
  }

  return {
    getSettings: () => deps.readSettings(),
    readItems: () => readItems(),
    readWorkers,
    count: (ask = {}, options = {}) => countOccupancy(readItems(options.leaveOutStartHoldOf ?? null), ask),
    reserve: (reservation) => {
      const known = readWorkers().map(({ id, pid }) => ({ id, pid }));
      book.add({ ...reservation, knownWorkers: known }, deps.now());
      recountSafely(false);
    },
    holdStart: (conversation, account) => {
      startHolds.set(conversation, { account, expiresAtMs: deps.now() + (deps.startHoldMs ?? personStartHoldMs) });
      recountSafely(false);
    },
    noteTurnEnded: (conversation) => {
      startHolds.delete(conversation);
      recountSafely(false);
    },
    start: () => {
      cancelRepeating?.();
      recountSafely(true);
      cancelRepeating = (deps.setRepeating ?? setUnrefInterval)(() => {
        // The tick re-reads the listing: a worker that exited frees its place within the tick plus the cache.
        cachedWorkers = null;
        recountSafely(true);
      }, deps.snapshotEveryMs ?? accountLoadSnapshotEveryMs);
    },
    stop: () => {
      cancelRepeating?.();
      cancelRepeating = null;
    },
  };
}
