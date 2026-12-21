/**
 * @description What counts against an account and against a conversation (plan `2026-12-14-account-load-and-context-caps` S3): the
 * ONE count the bot and `charness claude-profiles` both make, over the same ITEMS — the bot over its live view, the CLI over the bot's
 * snapshot (`snapshot.ts`) — so the two never count differently. Pure: no clock, no I/O.
 *
 * A place in use on an account: a conversation of the bot's whose turn runs there, a live `claude` worker process started under it, a
 * live reservation of it. A conversation's workers: its live marked worker processes (its own and theirs: they inherit the mark), any
 * CLI, plus its live reservations. The conversation itself never counts among its workers.
 */

/** @name OccupancyTurn @description A conversation of the bot's whose turn runs, on the account it resolves to. */
export interface OccupancyTurn {
  account: string;
}

/** @name OccupancyWorker @description A live worker (`workerProcesses.ts`): its id, its conversation mark, its Claude account (`null`: none). */
export interface OccupancyWorker {
  id: string;
  mark: string | null;
  account: string | null;
}

/**
 * @name OccupancyReservation
 * @description A place an answer of `claude_profiles` held for the worker it was asked for (`reservations.ts`): its account (`null`: an
 * OpenCode ask, no Claude place), its owner's mark (`null`: an asker the bot could not tell) and the session id of the worker it resumes
 * (`replaces`, `null`: a new worker).
 */
export interface OccupancyReservation {
  account: string | null;
  mark: string | null;
  replaces: string | null;
}

/** @name OccupancyItems @description Everything a count reads. */
export interface OccupancyItems {
  turns: readonly OccupancyTurn[];
  workers: readonly OccupancyWorker[];
  reservations: readonly OccupancyReservation[];
}

/**
 * @name OccupancyAsk
 * @description What ONE ask leaves out of the count: the worker it resumes (`resumeSessionId`: that worker and a reservation that
 * replaces it — the worker asked for takes their count over) and, for the bot's MCP asker, its own running turn on the account it runs on
 * (`askerTurnAccount`: it ends right after the launch, so one counts once).
 */
export interface OccupancyAsk {
  resumeSessionId?: string | null;
  askerTurnAccount?: string | null;
}

/** @name Occupancy @description The places in use per account and the workers per conversation mark. */
export interface Occupancy {
  placesByAccount: ReadonlyMap<string, number>;
  workersByMark: ReadonlyMap<string, number>;
}

function addOne(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * @description The places in use per account and the workers per conversation, as one ask sees them ({@link OccupancyAsk}). One worker
 * counts once at every moment: a reservation that `replaces` a session stands in for it only while no listed worker carries that id —
 * in its owner's count whenever such a worker is listed, in its account's places only when that worker runs on the reservation's own
 * account (a resume that MOVES holds the new account's place at once, while the old process still holds the old one).
 */
export function countOccupancy(items: OccupancyItems, ask: OccupancyAsk = {}): Occupancy {
  const resumeSessionId = ask.resumeSessionId ?? null;
  const placesByAccount = new Map<string, number>();
  const workersByMark = new Map<string, number>();
  let isAskerTurnLeftOut = false;
  for (const turn of items.turns) {
    if (!isAskerTurnLeftOut && turn.account === (ask.askerTurnAccount ?? null)) {
      isAskerTurnLeftOut = true;
      continue;
    }
    addOne(placesByAccount, turn.account);
  }
  const workers = items.workers.filter((worker) => worker.id !== resumeSessionId);
  for (const worker of workers) {
    if (worker.account !== null) addOne(placesByAccount, worker.account);
    if (worker.mark !== null) addOne(workersByMark, worker.mark);
  }
  for (const reservation of items.reservations) {
    if (reservation.replaces !== null && reservation.replaces === resumeSessionId) continue;
    const replaced = reservation.replaces === null ? [] : workers.filter((worker) => worker.id === reservation.replaces);
    if (reservation.account !== null && !replaced.some((worker) => worker.account === reservation.account)) addOne(placesByAccount, reservation.account);
    if (reservation.mark !== null && replaced.length === 0) addOne(workersByMark, reservation.mark);
  }
  return { placesByAccount, workersByMark };
}
