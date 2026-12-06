/**
 * @description `runner-scripts/runner.sh` `prepare` numbers the jobs: given a prefix that ends in a dash (`mac-`) it takes the next number of the work
 * folder's ONE counter under its own lock (`number_job`) and answers `job=<prefix><n>` — so every hub that shares the runner, and two submits at the same
 * moment, get distinct ids; a number whose job folder exists in some copy is skipped. A whole id (an older hub) still works, and one already used in ANY
 * copy is refused. The hub side that reads the answer is `remoteRunSubmit.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { removeTestRoot, scriptPath, slug, startRunnerStandIn, stopRunnerStandIns, writeFile } from './remoteRunRunnerScriptKit';

/** A Pueue that answers every call: `prepare` gets to its end. */
const answeringPueue = '#!/bin/bash\nexit 0\n';
const parallelSubmits = 8;

let root = '';
let workDir = '';
let pueuePath = '';

function runPrepare(job: string, prepareSlug: string = slug): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('bash', [scriptPath, 'prepare', workDir, prepareSlug, job, 'default=1'], { encoding: 'utf8', env: { ...process.env, PUEUE_BIN: pueuePath }, timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readAnsweredJob(stdout: string): string | null {
  return /^job=(.*)$/m.exec(stdout)?.[1] ?? null;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-job-number-')));
  workDir = path.join(root, 'work');
  fs.mkdirSync(workDir);
  pueuePath = path.join(root, 'bin', 'pueue');
  writeFile(root, 'bin/pueue', answeringPueue);
  fs.chmodSync(pueuePath, 0o755);
});
afterEach(() => {
  stopRunnerStandIns();
  removeTestRoot(root);
});

describe('prepare numbers a job of a prefix', () => {
  it('from 1, one counter for the work folder whatever the prefix (a runner renamed keeps counting); the job folder is made and the answer carries the id before the work dir', () => {
    const first = runPrepare('mac-');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readAnsweredJob(first.stdout), 'mac-1');
    assert.match(first.stdout, /^job=mac-1\nwork=/m);
    assert.ok(fs.existsSync(path.join(workDir, 'p', slug, 'jobs', 'mac-1')));
    assert.equal(readAnsweredJob(runPrepare('mac-').stdout), 'mac-2');
    assert.equal(readAnsweredJob(runPrepare('mc-').stdout), 'mc-3');
    assert.equal(fs.readFileSync(path.join(workDir, 'job-number'), 'utf8'), '3\n');
  });

  it('skips a number whose job folder exists in any copy (a counter that was lost or set back)', () => {
    writeFile(workDir, 'p/other-0123456789/jobs/mac-1/meta.json', '{}');
    writeFile(workDir, `p/${slug}/jobs/mac-2/log`, '');
    assert.equal(readAnsweredJob(runPrepare('mac-').stdout), 'mac-3');
  });

  it('two submits at the same moment never get the same number', async () => {
    const answers = await Promise.all(Array.from({ length: parallelSubmits }, () => new Promise<string>((resolve, reject) => {
      const child = spawn('bash', [scriptPath, 'prepare', workDir, slug, 'mac-', 'default=1'], { env: { ...process.env, PUEUE_BIN: pueuePath } });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(readAnsweredJob(stdout) ?? '') : reject(new Error(`prepare exited ${code}`))));
    })));
    assert.deepEqual([...answers].sort((left, right) => Number(left.slice(4)) - Number(right.slice(4))), Array.from({ length: parallelSubmits }, (_, index) => `mac-${index + 1}`));
  });

  it('a counter whose lock a live holder keeps is waited for, then refused with the reason (nothing numbered)', () => {
    writeFile(workDir, 'tmp/job-number.lock', `${startRunnerStandIn()}\n\n`);
    const result = spawnSync('bash', ['-c', 'source "$1"; job_number_lock_wait_sec=1; number_job "$2" mac-; echo "numbered=$numbered_job"', 'harness', scriptPath, workDir], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 125);
    assert.match(result.stderr, /could not number the job: its counter stayed locked/);
    assert.equal(fs.existsSync(path.join(workDir, 'job-number')), false);
  });

  it('a prefix that is not lowercase letters, digits and dashes is refused before anything is touched', () => {
    for (const badPrefix of ['../x-', 'UP-', '-x-']) {
      const result = runPrepare(badPrefix);
      assert.equal(result.status, 125, badPrefix);
      assert.match(result.stderr, /bad job id/, badPrefix);
    }
    assert.deepEqual(fs.readdirSync(workDir), []);
  });
});

describe('prepare with a whole id (an older hub sharing the runner)', () => {
  it('takes it as it is and answers it back', () => {
    const result = runPrepare('box1-aaaaaa');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readAnsweredJob(result.stdout), 'box1-aaaaaa');
  });

  it('refuses an id already used in ANOTHER copy (ids name jobs across copies), and still accepts a retry of this very prepare', () => {
    writeFile(workDir, 'p/other-0123456789/jobs/box1-bbbbbb/log', '');
    const taken = runPrepare('box1-bbbbbb');
    assert.equal(taken.status, 125);
    assert.match(taken.stderr, /job id already in use: box1-bbbbbb/);
    assert.equal(runPrepare('box1-cccccc').status, 0);
    const retried = runPrepare('box1-cccccc');
    assert.equal(retried.status, 0, retried.stderr);
  });
});
