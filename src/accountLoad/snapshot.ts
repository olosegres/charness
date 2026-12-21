import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonFileAtomically } from '../configDirFile';
import { checkIsRecord } from '../utils/checkIsRecord';
import type { OccupancyItems, OccupancyReservation, OccupancyTurn, OccupancyWorker } from './occupancy';

/**
 * @description The bot's occupancy SNAPSHOT, `DATA_DIR/account-load.json` (plan `2026-12-14-account-load-and-context-caps` S3):
 * `charness claude-profiles` cannot see the bot's running turns or its in-memory reservations, so the bot writes the ITEMS of its count
 * (never totals) every {@link accountLoadSnapshotEveryMs} and at once on a change; the CLI counts them with the SAME function
 * (`occupancy.ts` `countOccupancy`). A snapshot older than {@link accountLoadSnapshotFreshMs} means the bot is down: the CLI then
 * ranks by the limits only.
 */

/** The file in the data dir. */
export const accountLoadSnapshotFileName = 'account-load.json';

/** How often the bot rewrites the snapshot while it runs, a change or not: an idle bot's file stays fresh. */
export const accountLoadSnapshotEveryMs = 30_000;

/** A snapshot older than this is the bot's last word before it stopped: not used. */
export const accountLoadSnapshotFreshMs = 60_000;

/** Owner-only, like `state.json`: the CLI that reads it runs as the bot's own OS user (no secret in it either: marks are hashes, accounts are ids). */
const snapshotFileMode = 0o600;

/** @name AccountLoadSnapshot @description The snapshot: when, the caps in force (`0` = off) and the items. */
export interface AccountLoadSnapshot extends OccupancyItems {
  at: string;
  maxPerAccount: number;
  maxWorkersPerConversation: number;
}

/** @description The snapshot's path in `dataDir`. */
export function getAccountLoadSnapshotPath(dataDir: string): string {
  return path.join(dataDir, accountLoadSnapshotFileName);
}

/** @description Write the snapshot (atomically, through the data-dir guard). */
export function writeAccountLoadSnapshot(dataDir: string, snapshot: AccountLoadSnapshot): void {
  writeJsonFileAtomically(getAccountLoadSnapshotPath(dataDir), snapshot, snapshotFileMode);
}

function readNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function readCap(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** @description The snapshot out of a parsed file, field by field; `null` when it is not one. */
export function parseAccountLoadSnapshot(value: unknown): AccountLoadSnapshot | null {
  if (!checkIsRecord(value) || typeof value.at !== 'string' || !Array.isArray(value.turns) || !Array.isArray(value.workers) || !Array.isArray(value.reservations)) return null;
  const maxPerAccount = readCap(value.maxPerAccount);
  const maxWorkersPerConversation = readCap(value.maxWorkersPerConversation);
  if (maxPerAccount === null || maxWorkersPerConversation === null) return null;
  const turns: OccupancyTurn[] = value.turns.flatMap((turn) => (checkIsRecord(turn) && typeof turn.account === 'string' ? [{ account: turn.account }] : []));
  const workers: OccupancyWorker[] = value.workers.flatMap((worker) => {
    if (!checkIsRecord(worker) || typeof worker.id !== 'string') return [];
    const mark = readNullableString(worker.mark);
    const account = readNullableString(worker.account);
    return mark === undefined || account === undefined ? [] : [{ id: worker.id, mark, account }];
  });
  const reservations: OccupancyReservation[] = value.reservations.flatMap((reservation) => {
    if (!checkIsRecord(reservation)) return [];
    const account = readNullableString(reservation.account);
    const mark = readNullableString(reservation.mark);
    const replaces = readNullableString(reservation.replaces);
    return account === undefined || mark === undefined || replaces === undefined ? [] : [{ account, mark, replaces }];
  });
  return { at: value.at, maxPerAccount, maxWorkersPerConversation, turns, workers, reservations };
}

/** How the CLI found the snapshot: fresh (used), stale (the bot stopped), missing or unreadable. */
export type AccountLoadSnapshotReading =
  | { kind: 'fresh'; snapshot: AccountLoadSnapshot }
  | { kind: 'stale'; at: string }
  | { kind: 'missing' };

/** @description Read the snapshot of `dataDir` as of `nowMs` ({@link AccountLoadSnapshotReading}). */
export function readAccountLoadSnapshot(dataDir: string, nowMs: number): AccountLoadSnapshotReading {
  let raw: string;
  try {
    raw = fs.readFileSync(getAccountLoadSnapshotPath(dataDir), 'utf8');
  } catch {
    return { kind: 'missing' };
  }
  let snapshot: AccountLoadSnapshot | null;
  try {
    snapshot = parseAccountLoadSnapshot(JSON.parse(raw));
  } catch {
    snapshot = null;
  }
  if (snapshot === null) return { kind: 'missing' };
  const atMs = Date.parse(snapshot.at);
  if (!Number.isFinite(atMs) || nowMs - atMs > accountLoadSnapshotFreshMs) return { kind: 'stale', at: snapshot.at };
  return { kind: 'fresh', snapshot };
}
