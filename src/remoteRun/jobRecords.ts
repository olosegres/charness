import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { maxTimeoutSeconds } from './cliArgs';
import { parseJobId } from './jobId';

import { dataDirFs } from '../dataDirFs';
/**
 * @description The main box's own record of a job: which local project it was submitted from. `wait` and `fetch` bring result files back
 * into THAT project — the runner is not trusted to say where its files go (its `meta.json` is only shown by `ls` and `status`; a
 * hostile runner could name any folder of this user, and the slug of a root is a hash of public inputs it can compute). A job submitted
 * from another user or machine has no record here, and its files are not fetched.
 *
 * Kept in the local cache (`<cache>/jobs/<id>.json`, mode 0600) for as long as the runner can still have the job: until its own deadline
 * (`submittedAtMs` + its `--timeout`, up to 7 days) and then the days the runner keeps a finished one. Not by the age of the file: a job
 * that runs or queues for days, or one fetched on the last day of the runner's retention, would find its record gone and its files
 * silently left on the runner.
 */

/** The runner removes a job this long after it ended (`runner.sh`: `job_keep_days`); the record has no use past it. */
const recordKeepDays = 3;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const recordsDirectoryName = 'jobs';
const recordFileMode = 0o600;
const recordsDirectoryMode = 0o700;
const recordSuffix = '.json';

/**
 * `timeoutSeconds` is absent in a record an earlier build wrote: the longest `--timeout` allowed stands in for it. `runnerName` (absent in an earlier
 * build's record): the runner the job went to — what finds it first, whatever its short name became since (`findRunnerOfJob`).
 */
const recordSchema = z.looseObject({ projectRoot: z.string().min(1), slug: z.string().min(1), submittedAtMs: z.number(), timeoutSeconds: z.number().positive().optional(), runnerName: z.string().min(1).optional() });

export type LocalJobRecord = z.infer<typeof recordSchema>;

function getRecordPath(cacheDir: string, jobId: string): string {
  if (parseJobId(jobId) === null) throw new Error(`not a job id: ${jobId}`);
  return path.join(cacheDir, recordsDirectoryName, `${jobId}${recordSuffix}`);
}

/** @description Remember where `jobId` came from; also drops the records the runner has surely pruned. */
export function writeLocalJobRecord(cacheDir: string, jobId: string, record: LocalJobRecord, nowMs: number = Date.now()): void {
  const recordPath = getRecordPath(cacheDir, jobId);
  dataDirFs.mkdirSync(path.dirname(recordPath), { recursive: true, mode: recordsDirectoryMode });
  dataDirFs.writeFileSync(recordPath, JSON.stringify(record), { mode: recordFileMode });
  pruneLocalJobRecords(cacheDir, nowMs);
}

/** @description The record of `jobId`, or `null` when this machine and user did not submit it (or it was pruned). */
export function readLocalJobRecord(cacheDir: string, jobId: string): LocalJobRecord | null {
  try {
    const parsed = recordSchema.safeParse(JSON.parse(fs.readFileSync(getRecordPath(cacheDir, jobId), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * @description The runner that holds the most recent job of the project at `projectRoot` — the one whose copy of it is the latest — from
 * the newest local job record; `null` when this machine has submitted nothing from that project. The runner is the one the record names, else the
 * one the job id names (a record of an earlier build: its ids carried the runner's name).
 */
export function readLastRunnerNameOfProject(cacheDir: string, projectRoot: string): string | null {
  const directory = path.join(cacheDir, recordsDirectoryName);
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return null;
  }
  let newest: { runnerName: string; submittedAtMs: number } | null = null;
  for (const name of names) {
    if (!name.endsWith(recordSuffix)) continue;
    const jobId = name.slice(0, -recordSuffix.length);
    const idRunnerName = parseJobId(jobId)?.runnerName;
    const record = idRunnerName === undefined ? null : readLocalJobRecord(cacheDir, jobId);
    if (idRunnerName === undefined || record === null || record.projectRoot !== projectRoot) continue;
    if (newest === null || record.submittedAtMs > newest.submittedAtMs) newest = { runnerName: record.runnerName ?? idRunnerName, submittedAtMs: record.submittedAtMs };
  }
  return newest?.runnerName ?? null;
}

/**
 * @name OtherRunnersJobs @description The live job records whose id starts with a word, that belong to runners other than one: how many, whose, and when the
 * last one expires. `runnerNames`: the other runners' names; `isEarlierRunnerOfAskersName`: some are of an earlier runner that had the asker's own name (one
 * removed before the asker was paired) — its name is not in `runnerNames`, so a refusal never reads as the asker being refused its own jobs.
 */
export interface OtherRunnersJobs {
  count: number;
  runnerNames: string[];
  isEarlierRunnerOfAskersName: boolean;
  latestExpiryMs: number;
}

/**
 * @name JobRecordsAsker @description The runner whose short name is checked against the job records: its name, and — a paired one — when it was paired. A
 * record of its name submitted BEFORE that is another runner's: a removed one whose name the new pairing got again (`pickFreeRunnerName` gives a free name
 * back), whose ids the new machine's counter, starting from 1, would hand out again.
 */
export interface JobRecordsAsker {
  runnerName: string;
  pairedAtMs: number | null;
}

/**
 * @description The jobs this machine keeps records of whose id starts with `prefix` (`mac-…`) and that belong to a runner other than `asker` (the record's
 * runner, or — a record of an earlier build — the id's own prefix, then a runner's name; a record of the asker's name from before its pairing is another's),
 * skipping records that have expired by `nowMs`. `asker` `null`: a runner being paired, which has no jobs yet — every live record counts. A short name that still
 * begins such ids must not go to the asker: its counter could hand out one of them, and `status`/`wait` of it would then reach the wrong runner.
 */
export function findOtherRunnersJobRecords(cacheDir: string, prefix: string, asker: JobRecordsAsker | null, nowMs: number): OtherRunnersJobs {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(cacheDir, recordsDirectoryName));
  } catch {
    names = [];
  }
  const found: OtherRunnersJobs = { count: 0, runnerNames: [], isEarlierRunnerOfAskersName: false, latestExpiryMs: 0 };
  for (const name of names) {
    if (!name.endsWith(recordSuffix)) continue;
    const jobId = name.slice(0, -recordSuffix.length);
    if (parseJobId(jobId)?.runnerName !== prefix) continue;
    const record = readLocalJobRecord(cacheDir, jobId);
    if (record === null || nowMs > getRecordExpiryMs(record)) continue;
    const owner = record.runnerName ?? prefix;
    const isAskersOwn = asker !== null && owner === asker.runnerName && (asker.pairedAtMs === null || record.submittedAtMs >= asker.pairedAtMs);
    if (isAskersOwn) continue;
    found.count += 1;
    if (asker !== null && owner === asker.runnerName) found.isEarlierRunnerOfAskersName = true;
    else if (!found.runnerNames.includes(owner)) found.runnerNames.push(owner);
    found.latestExpiryMs = Math.max(found.latestExpiryMs, getRecordExpiryMs(record));
  }
  return found;
}

/** @description When a record has no use any more: the job's deadline, then the days the runner keeps a job that ended. */
export function getRecordExpiryMs(record: LocalJobRecord): number {
  return record.submittedAtMs + (record.timeoutSeconds ?? maxTimeoutSeconds) * 1000 + recordKeepDays * millisecondsPerDay;
}

/** When the file at `recordPath` expires: by its record, or — for a file that is not one — by its own age after the longest life a record can have. */
function readFileExpiryMs(recordPath: string): number {
  try {
    const parsed = recordSchema.safeParse(JSON.parse(fs.readFileSync(recordPath, 'utf8')));
    if (parsed.success) return getRecordExpiryMs(parsed.data);
  } catch {
    /* not JSON: judged by its age below */
  }
  return fs.statSync(recordPath).mtimeMs + maxTimeoutSeconds * 1000 + recordKeepDays * millisecondsPerDay;
}

function pruneLocalJobRecords(cacheDir: string, nowMs: number): void {
  const directory = path.join(cacheDir, recordsDirectoryName);
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith(recordSuffix)) continue;
    const recordPath = path.join(directory, name);
    try {
      if (nowMs > readFileExpiryMs(recordPath)) dataDirFs.rmSync(recordPath, { force: true });
    } catch {
      /* gone already: nothing to prune */
    }
  }
}
