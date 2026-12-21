import type { OccupancyReservation } from './occupancy';
import type { WorkerProcessView } from './workerProcesses';

/**
 * @description The places `claude_profiles` holds for the workers its answers were asked for (plan `2026-12-14-account-load-and-context-caps`
 * S3): two quick asks never share the last place. A reservation counts as in use until the worker it was asked for shows up in the
 * process listing — then that worker counts instead — or {@link workerReservationMs} lapse. Memory only, in the bot's process: the CLI
 * reserves nothing. Pure except the book's own list; the clock is the caller's.
 */

/** How long a reservation holds its place when no worker it fits shows up. */
export const workerReservationMs = 3 * 60_000;

/** @name KnownWorker @description A worker listed when a reservation was made: one carrying the same id and pid is never NEW for it. */
export interface KnownWorker {
  id: string;
  pid: number;
}

/**
 * @name WorkerReservation
 * @description One held place: {@link OccupancyReservation} plus the workers listed at the ask (`knownWorkers`) and when it lapses.
 */
export interface WorkerReservation extends OccupancyReservation {
  id: number;
  knownWorkers: readonly KnownWorker[];
  expiresAtMs: number;
}

/** The key a worker uses a reservation up by: a resumed process (same session id, new pid) is a new worker. */
function getWorkerUseKey(worker: Pick<WorkerProcessView, 'id' | 'pid'>): string {
  return `${worker.id}#${worker.pid}`;
}

/**
 * @description Whether the NEW worker `worker` fits `reservation`: one that `replaces` a session takes the first new process carrying that
 * id; an owned one the owner's first new marked worker, on any account or CLI (the agent may launch elsewhere than the pick); one with no
 * owner any new `claude` worker on its account. Another conversation's worker never fits an owned reservation.
 */
export function checkDoesWorkerFitReservation(worker: WorkerProcessView, reservation: WorkerReservation): boolean {
  if (reservation.knownWorkers.some((known) => known.id === worker.id && known.pid === worker.pid)) return false;
  if (reservation.replaces !== null) return worker.id === reservation.replaces;
  if (reservation.mark !== null) return worker.mark === reservation.mark;
  return reservation.account !== null && worker.account === reservation.account;
}

/**
 * @description Which reservations the listed workers use up: each worker not yet counted against one (`usedWorkerKeys`) uses up at most
 * ONE — the one that replaces its id first, else the oldest that fits. Returns the reservations used up and the workers that used one.
 */
export function planReservationUseUp(input: {
  reservations: readonly WorkerReservation[];
  workers: readonly WorkerProcessView[];
  usedWorkerKeys: ReadonlySet<string>;
}): { usedReservationIds: number[]; workerKeys: string[] } {
  const open = [...input.reservations].sort((a, b) => a.id - b.id);
  const usedReservationIds: number[] = [];
  const workerKeys: string[] = [];
  for (const worker of [...input.workers].sort((a, b) => a.pid - b.pid)) {
    const key = getWorkerUseKey(worker);
    if (input.usedWorkerKeys.has(key)) continue;
    const fitting = open.filter((reservation) => !usedReservationIds.includes(reservation.id) && checkDoesWorkerFitReservation(worker, reservation));
    const chosen = fitting.find((reservation) => reservation.replaces === worker.id) ?? fitting[0];
    if (chosen === undefined) continue;
    usedReservationIds.push(chosen.id);
    workerKeys.push(key);
  }
  return { usedReservationIds, workerKeys };
}

/** @name ReservationBook @description The bot's live reservations. */
export interface ReservationBook {
  /** Hold a place: `knownWorkers` are the workers listed now. */
  add(reservation: Omit<WorkerReservation, 'id' | 'expiresAtMs'>, nowMs: number): WorkerReservation;
  /** The reservations still live at `nowMs`; the lapsed ones are dropped (`lapsedCount` says how many). */
  list(nowMs: number): { reservations: WorkerReservation[]; lapsedCount: number };
  /** The listed workers use up what they fit ({@link planReservationUseUp}); returns how many reservations went. */
  useUp(workers: readonly WorkerProcessView[], nowMs: number): number;
}

export function createReservationBook(reservationMs: number = workerReservationMs): ReservationBook {
  let nextId = 1;
  let reservations: WorkerReservation[] = [];
  /** The workers that used a reservation up, kept while they are listed: each uses up one at most. */
  let usedWorkerKeys = new Set<string>();
  const dropLapsed = (nowMs: number): number => {
    const before = reservations.length;
    reservations = reservations.filter((reservation) => reservation.expiresAtMs > nowMs);
    return before - reservations.length;
  };
  return {
    add(reservation, nowMs) {
      const added: WorkerReservation = { ...reservation, id: nextId, expiresAtMs: nowMs + reservationMs };
      nextId += 1;
      reservations.push(added);
      return added;
    },
    list(nowMs) {
      const lapsedCount = dropLapsed(nowMs);
      return { reservations: [...reservations], lapsedCount };
    },
    useUp(workers, nowMs) {
      dropLapsed(nowMs);
      const listedKeys = new Set(workers.map(getWorkerUseKey));
      usedWorkerKeys = new Set([...usedWorkerKeys].filter((key) => listedKeys.has(key)));
      const plan = planReservationUseUp({ reservations, workers, usedWorkerKeys });
      reservations = reservations.filter((reservation) => !plan.usedReservationIds.includes(reservation.id));
      for (const key of plan.workerKeys) usedWorkerKeys.add(key);
      return plan.usedReservationIds.length;
    },
  };
}
