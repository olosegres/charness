/**
 * @description `remoteRun/jobRecords.ts` and `jobFiles.ts resolveFetchTarget`: where a job's result files go is decided by the MAIN
 * BOX's own record of the job (written at submit, in the local cache), never by what the runner says — a hostile runner could name any
 * folder of this user in its `meta.json`. A job this machine and user did not submit has no record and its files are not fetched; the
 * `pull:` patterns are those of the recorded project's local `.remote-run`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveFetchTarget } from '../remoteRun/jobFiles';
import { findOtherRunnersJobRecords, getRecordExpiryMs, readLastRunnerNameOfProject, readLocalJobRecord, writeLocalJobRecord } from '../remoteRun/jobRecords';
import { RemoteRunError } from '../remoteRun/remoteRunError';

const jobId = 'box1-abc234';
const otherJobId = 'box1-bcd345';
const dayMs = 24 * 60 * 60 * 1000;

let workRoot = '';
let cacheDir = '';
let projectRoot = '';

describe('local job records', () => {
  beforeEach(() => {
    workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'job-records-')));
    cacheDir = path.join(workRoot, 'cache');
    projectRoot = path.join(workRoot, 'project');
    fs.mkdirSync(projectRoot);
  });
  afterEach(() => {
    fs.rmSync(workRoot, { recursive: true, force: true });
  });

  it('what was written is read back; the file and its folder are private to the user', () => {
    const submittedAtMs = Date.now();
    writeLocalJobRecord(cacheDir, jobId, { projectRoot, slug: 'project-0123456789', submittedAtMs, timeoutSeconds: 600 });
    assert.deepEqual(readLocalJobRecord(cacheDir, jobId), { projectRoot, slug: 'project-0123456789', submittedAtMs, timeoutSeconds: 600 });
    assert.equal(fs.statSync(path.join(cacheDir, 'jobs', `${jobId}.json`)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(cacheDir, 'jobs')).mode & 0o777, 0o700);
  });

  it('a job nobody here submitted, a damaged record and a record of the wrong shape are all "no record"', () => {
    assert.equal(readLocalJobRecord(cacheDir, jobId), null);
    fs.mkdirSync(path.join(cacheDir, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'jobs', `${jobId}.json`), '{not json');
    assert.equal(readLocalJobRecord(cacheDir, jobId), null);
    fs.writeFileSync(path.join(cacheDir, 'jobs', `${jobId}.json`), JSON.stringify({ projectRoot: 5 }));
    assert.equal(readLocalJobRecord(cacheDir, jobId), null);
  });

  it('only a job id names a record: a path in its place reads nothing and writes nothing', () => {
    fs.mkdirSync(path.join(cacheDir, 'jobs'), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'secret.json'), JSON.stringify({ projectRoot, slug: 's', submittedAtMs: 1 }));
    assert.equal(readLocalJobRecord(cacheDir, '../secret'), null);
    assert.throws(() => writeLocalJobRecord(cacheDir, '../escape', { projectRoot, slug: 's', submittedAtMs: 1 }), /not a job id/);
    assert.equal(fs.existsSync(path.join(cacheDir, 'escape.json')), false);
  });

  it('a record lives until its job\'s deadline plus the days the runner keeps a finished job — NOT by the age of its file: a job that runs for days still finds it', () => {
    const nowMs = Date.UTC(2026, 10, 1);
    const writeAged = (id: string, submittedDaysAgo: number, timeoutDays: number | undefined): void => {
      writeLocalJobRecord(cacheDir, id, { projectRoot, slug: 's', submittedAtMs: nowMs - submittedDaysAgo * dayMs, ...(timeoutDays === undefined ? {} : { timeoutSeconds: timeoutDays * 24 * 3600 }) }, nowMs - submittedDaysAgo * dayMs);
      // The file itself is as old as the job: what the age-based rule used to look at.
      const when = new Date(nowMs - submittedDaysAgo * dayMs);
      fs.utimesSync(path.join(cacheDir, 'jobs', `${id}.json`), when, when);
    };
    writeAged('box1-longrn', 6, 5);
    writeAged('box1-shortk', 2, 0.04);
    writeAged('box1-shortg', 4, 0.04);
    writeAged('box1-legacy', 9, undefined);
    writeAged('box1-legac2', 11, undefined);
    writeAged('box1-longgn', 9, 5);
    writeLocalJobRecord(cacheDir, otherJobId, { projectRoot, slug: 's', submittedAtMs: nowMs, timeoutSeconds: 3600 }, nowMs);
    assert.notEqual(readLocalJobRecord(cacheDir, 'box1-longrn'), null, 'a 5-day job submitted 6 days ago is still within 5 + 3 days');
    assert.notEqual(readLocalJobRecord(cacheDir, 'box1-shortk'), null, 'a short job from 2 days ago is within its 3 days');
    assert.equal(readLocalJobRecord(cacheDir, 'box1-shortg'), null, 'a 1-hour job from 4 days ago has outlived the runner\'s retention');
    assert.notEqual(readLocalJobRecord(cacheDir, 'box1-legacy'), null, 'a record with no timeout stands for the longest one (7 + 3 days): 9 days is within it');
    assert.equal(readLocalJobRecord(cacheDir, 'box1-legac2'), null, 'and 11 days is not');
    assert.equal(readLocalJobRecord(cacheDir, 'box1-longgn'), null, 'a 5-day job from 9 days ago is past 5 + 3');
    assert.notEqual(readLocalJobRecord(cacheDir, otherJobId), null);
  });

  it('the expiry is the job\'s deadline plus the retention, and a file that is not a record is dropped by its own age after the longest possible life', () => {
    assert.equal(getRecordExpiryMs({ projectRoot, slug: 's', submittedAtMs: 1000, timeoutSeconds: 60 }), 1000 + 60_000 + 3 * dayMs);
    assert.equal(getRecordExpiryMs({ projectRoot, slug: 's', submittedAtMs: 1000 }), 1000 + 7 * dayMs + 3 * dayMs);
    const nowMs = Date.UTC(2026, 10, 1);
    fs.mkdirSync(path.join(cacheDir, 'jobs'), { recursive: true });
    const garbage = path.join(cacheDir, 'jobs', 'box1-garbge.json');
    fs.writeFileSync(garbage, '{not json');
    const old = new Date(nowMs - 11 * dayMs);
    fs.utimesSync(garbage, old, old);
    writeLocalJobRecord(cacheDir, jobId, { projectRoot, slug: 's', submittedAtMs: nowMs }, nowMs);
    assert.equal(fs.existsSync(garbage), false);
  });
});

describe('readLastRunnerNameOfProject', () => {
  beforeEach(() => {
    workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'last-runner-')));
    cacheDir = path.join(workRoot, 'cache');
    projectRoot = path.join(workRoot, 'project');
    fs.mkdirSync(projectRoot);
  });
  afterEach(() => {
    fs.rmSync(workRoot, { recursive: true, force: true });
  });

  it('the runner of the newest job of THIS project, whichever runner the older ones went to; other projects\' jobs do not count', () => {
    const otherRoot = path.join(workRoot, 'other');
    const nowMs = Date.UTC(2026, 10, 1);
    writeLocalJobRecord(cacheDir, 'box1-aaaaa2', { projectRoot, slug: 's', submittedAtMs: nowMs - 3000 }, nowMs);
    writeLocalJobRecord(cacheDir, 'box2-bbbbb3', { projectRoot, slug: 's', submittedAtMs: nowMs - 1000 }, nowMs);
    writeLocalJobRecord(cacheDir, 'box1-ccccc4', { projectRoot, slug: 's', submittedAtMs: nowMs - 2000 }, nowMs);
    writeLocalJobRecord(cacheDir, 'box1-ddddd5', { projectRoot: otherRoot, slug: 'o', submittedAtMs: nowMs }, nowMs);
    assert.equal(readLastRunnerNameOfProject(cacheDir, projectRoot), 'box2');
    assert.equal(readLastRunnerNameOfProject(cacheDir, otherRoot), 'box1');
  });

  it('a record that names its runner is believed over the job id\'s prefix (a short name, which can change)', () => {
    const nowMs = Date.UTC(2026, 10, 1);
    writeLocalJobRecord(cacheDir, 'box1-aaaaa2', { projectRoot, slug: 's', submittedAtMs: nowMs - 3000 }, nowMs);
    writeLocalJobRecord(cacheDir, 'mac-12', { projectRoot, slug: 's', submittedAtMs: nowMs - 1000, runnerName: 'studio-mac' }, nowMs);
    assert.equal(readLastRunnerNameOfProject(cacheDir, projectRoot), 'studio-mac');
    assert.equal(readLocalJobRecord(cacheDir, 'mac-12')?.runnerName, 'studio-mac');
  });

  it('a runner name that has dashes is read whole, and a damaged record or a file that is not a job id is ignored', () => {
    const nowMs = Date.UTC(2026, 10, 1);
    writeLocalJobRecord(cacheDir, 'build-box-eeeee6', { projectRoot, slug: 's', submittedAtMs: nowMs - 5000 }, nowMs);
    fs.writeFileSync(path.join(cacheDir, 'jobs', 'box1-fffff7.json'), '{not json');
    fs.writeFileSync(path.join(cacheDir, 'jobs', 'notes.json'), JSON.stringify({ projectRoot, slug: 's', submittedAtMs: nowMs }));
    assert.equal(readLastRunnerNameOfProject(cacheDir, projectRoot), 'build-box');
  });

  it('no record, or no records folder at all: null', () => {
    assert.equal(readLastRunnerNameOfProject(cacheDir, projectRoot), null);
    writeLocalJobRecord(cacheDir, 'box1-aaaaa2', { projectRoot: path.join(workRoot, 'elsewhere'), slug: 's', submittedAtMs: Date.now() });
    assert.equal(readLastRunnerNameOfProject(cacheDir, projectRoot), null);
  });
});

describe('resolveFetchTarget', () => {
  beforeEach(() => {
    workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-target-')));
    projectRoot = path.join(workRoot, 'project');
    fs.mkdirSync(projectRoot);
  });
  afterEach(() => {
    fs.rmSync(workRoot, { recursive: true, force: true });
  });

  it('the recorded project, its runner folder name, and the patterns of ITS local .remote-run', () => {
    fs.writeFileSync(path.join(projectRoot, '.remote-run'), 'pull: out test-results\n');
    const target = resolveFetchTarget({ projectRoot, slug: 'project-0123456789', submittedAtMs: 1 });
    assert.deepEqual({ root: target.root, slug: target.slug, patterns: target.patterns }, { root: projectRoot, slug: 'project-0123456789', patterns: ['out', 'test-results'] });
    assert.ok(target.hookDirectories.includes('.husky'), 'the folders git takes hooks from are part of the target');
  });

  it('a project without a .remote-run names no pull pattern: nothing will be copied', () => {
    assert.deepEqual(resolveFetchTarget({ projectRoot, slug: 's', submittedAtMs: 1 }).patterns, []);
  });

  it('no record: refused with the reason — the files of a job this user did not submit here are not fetched', () => {
    assert.throws(() => resolveFetchTarget(null), (error: Error) => error instanceof RemoteRunError && /did not submit the job as this user/.test(error.message));
  });

  it('a project folder that is gone from this machine is refused naming it', () => {
    fs.rmSync(projectRoot, { recursive: true });
    assert.throws(() => resolveFetchTarget({ projectRoot, slug: 's', submittedAtMs: 1 }), (error: Error) => error instanceof RemoteRunError && error.message.includes(projectRoot));
  });
});

describe('findOtherRunnersJobRecords', () => {
  beforeEach(() => {
    workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'other-runners-')));
    cacheDir = path.join(workRoot, 'cache');
    projectRoot = path.join(workRoot, 'project');
    fs.mkdirSync(projectRoot);
  });
  afterEach(() => {
    fs.rmSync(workRoot, { recursive: true, force: true });
  });

  it('counts the live records of a prefix that belong to another runner — by the record\'s runner, or (an earlier build\'s record) by the id\'s own prefix — and when the last expires', () => {
    const nowMs = Date.UTC(2026, 10, 1);
    const record = (runnerName?: string, submittedAtMs: number = nowMs) => ({ projectRoot, slug: 's', submittedAtMs, timeoutSeconds: 600, ...(runnerName === undefined ? {} : { runnerName }) });
    writeLocalJobRecord(cacheDir, 'mac-1', record('studio-mac'), nowMs);
    writeLocalJobRecord(cacheDir, 'mac-2', record('box1'), nowMs);
    writeLocalJobRecord(cacheDir, 'mac-abcdef', record(), nowMs);
    writeLocalJobRecord(cacheDir, 'mac-3', record('studio-mac', nowMs - 10 * dayMs), nowMs - 10 * dayMs);
    writeLocalJobRecord(cacheDir, 'box1-4', record('studio-mac'), nowMs);
    const found = findOtherRunnersJobRecords(cacheDir, 'mac', { runnerName: 'box1', pairedAtMs: null }, nowMs);
    assert.equal(found.count, 2, 'mac-1 (studio-mac) and mac-abcdef (the runner named mac); not box1\'s own, not the expired mac-3, not another prefix');
    assert.deepEqual(found.runnerNames.sort(), ['mac', 'studio-mac']);
    assert.equal(found.latestExpiryMs, getRecordExpiryMs(record('studio-mac')));
    assert.equal(findOtherRunnersJobRecords(cacheDir, 'mac', { runnerName: 'studio-mac', pairedAtMs: null }, nowMs).count, 2, 'box1 and the old record');
    assert.equal(findOtherRunnersJobRecords(path.join(workRoot, 'none'), 'mac', { runnerName: 'box1', pairedAtMs: null }, nowMs).count, 0, 'no records at all');
  });

  it('a record of the asker\'s NAME from before its pairing is another runner\'s (a removed one whose name it got again); none asking (a pairing) counts every live record', () => {
    const nowMs = Date.UTC(2026, 10, 1);
    const record = (submittedAtMs: number) => ({ projectRoot, slug: 's', submittedAtMs, timeoutSeconds: 600, runnerName: 'mac-mini' });
    writeLocalJobRecord(cacheDir, 'mac-1', record(nowMs - dayMs), nowMs);
    writeLocalJobRecord(cacheDir, 'mac-2', record(nowMs), nowMs);
    const earlier = findOtherRunnersJobRecords(cacheDir, 'mac', { runnerName: 'mac-mini', pairedAtMs: nowMs - 1000 }, nowMs);
    assert.equal(earlier.count, 1, 'mac-1 is the removed mac-mini\'s; mac-2 its own');
    assert.equal(earlier.isEarlierRunnerOfAskersName, true);
    assert.deepEqual(earlier.runnerNames, [], 'the asker\'s own name is never listed as another runner\'s');
    assert.deepEqual(findOtherRunnersJobRecords(cacheDir, 'mac', null, nowMs).runnerNames, ['mac-mini'], 'none asking: an owner like any other');
    assert.equal(findOtherRunnersJobRecords(cacheDir, 'mac', { runnerName: 'mac-mini', pairedAtMs: null }, nowMs).count, 0, 'a hand-made runner keeps the name test');
    assert.equal(findOtherRunnersJobRecords(cacheDir, 'mac', null, nowMs).count, 2, 'a runner being paired has no jobs yet');
  });
});
