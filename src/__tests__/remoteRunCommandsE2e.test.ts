/**
 * @description The `charness runners` job commands at PROCESS level, as an agent types them, against a runner made of a throwaway loopback `sshd` and a private
 * Pueue (`remoteRunE2e/remoteRunFlowKit.ts`, `remoteRunFlowHarness.ts`; a flow of its own: `remoteRunE2e.test.ts` is near its time cap). In order, each step on the
 * state the one before left:
 *
 *   `run box1 --bg` prints a short id the RUNNER numbered (`box1-<n>`) and `wait` brings the output and the exit code back; two submits at the same moment get two
 *   consecutive numbers
 *   → a runner word that names no runner, options before the runner word, and a word that is no verb (`list`, `ps`, `cancel`, a program's name) are refused with
 *     exit 2 and the way to say it — and nothing reached the runner (its job counter did not move, the job list is the same)
 *   → `jobs` lists this project's jobs, `jobs box1` the runner's, `jobs --all` every project's; outside a git project it says how to list them all
 *   → a job of the old id form (`box1-ab2cde`, made before short names) still answers `status`, `logs`, `fetch`, `wait` and `kill`
 *   → `short-name box1 b1`: the next job is `b1-<n>`, a job started before keeps its id and still answers, the reserved `any` is refused (a bad or taken one:
 *     `runnersCli.test.ts` › «short-name sets one…», `runnersShortNames.test.ts` › «setRunnerShortName»)
 *   → the old form `charness remote-run` still runs (one stderr line names the same call in the new form; stdout is the id alone), and refuses, with exit 2 and
 *     nothing sent, `remote-run jobs`, `remote-run cancel <id>`, `remote-run run box1 …` and `remote-run box1 …`; `remote-run -- jobs` sends
 *
 * Needs sshd, ssh, rsync, Pueue and the built CLI (`yarn build`): a local run without them is SKIPPED with the reason, CI (`CI` is `true` or `1`) installs them and
 * fails without. Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createProject, type FlowProject } from './remoteRunE2e/remoteRunFlowKit';
import { layout, project, readJobId, run, setUpFlow, skipReason, tearDownFlow } from './remoteRunE2e/remoteRunFlowHarness';

const oldFormJobId = 'box1-ab2cde';

/** The runner's job counter (`<work>/job-number`, written by `prepare`): a refused command must not move it. */
function readJobCounter(): string {
  return fs.readFileSync(path.join(layout.workDir, 'job-number'), 'utf8');
}

function readJobNumber(jobId: string): number {
  return Number(/-(\d+)$/.exec(jobId)?.[1]);
}

/** The job ids a `jobs` listing names, in its order (the rest of a row says how long ago, which moves with the clock). */
function readListedJobIds(listing: string): string[] {
  return listing.split('\n').filter((line) => line !== '').map((line) => line.split(' ')[0]);
}

/** The local cache's record of a job (`<cache>/jobs/<id>.json`). */
function getJobRecordPath(jobId: string): string {
  return path.join(layout.cacheDir, 'charness', 'remote-run', 'jobs', `${jobId}.json`);
}

describe('charness runners: the job commands against a loopback runner', { skip: skipReason }, () => {
  let firstJobId = '';

  before(setUpFlow);
  after(tearDownFlow);

  it('`run box1 --bg` prints the id the runner numbered, says how to wait for it, and `wait` brings the output and the exit code back', async () => {
    const submitted = await run(['run', 'box1', '--bg', 'echo', 'hi']);
    assert.equal(submitted.exitCode, 0, submitted.stderr);
    firstJobId = readJobId(submitted);
    assert.equal(submitted.stdout, `${firstJobId}\n`, 'stdout holds the id alone');
    assert.match(submitted.stderr, new RegExp(`remote-run: job ${firstJobId} runs on box1 — \`charness runners wait ${firstJobId}\` blocks until it ends`));
    const waited = await run(['wait', firstJobId]);
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.match(waited.stdout, /^hi$/m);
  });

  it('two submits at the same moment get two different, consecutive numbers', async () => {
    const [left, right] = await Promise.all([run(['run', 'box1', '--bg', 'true']), run(['run', 'any', '--bg', 'true'])]);
    const numbers = [readJobNumber(readJobId(left)), readJobNumber(readJobId(right))].sort((a, b) => a - b);
    assert.equal(numbers[1] - numbers[0], 1, `${numbers.join(', ')}`);
    assert.ok(numbers[0] > readJobNumber(firstJobId));
    for (const jobId of [readJobId(left), readJobId(right)]) assert.equal((await run(['wait', jobId])).exitCode, 0);
  });

  it('an unknown runner word, options before it, or a word that is no verb: exit 2 with the way to say it, and nothing reaches the runner', async () => {
    const counter = readJobCounter();
    const listed = readListedJobIds((await run(['jobs', '--all'])).stdout);
    const unknownRunner = await run(['run', 'macc', 'yarn', 'test']);
    assert.equal(unknownRunner.exitCode, 2);
    assert.equal(unknownRunner.stderr, 'runners: no runner named "macc" — the runners: box1; or any (the first that fits)\n');
    const optionsFirst = await run(['run', '--bg', 'box1', 'yarn', 'test']);
    assert.equal(optionsFirst.exitCode, 2);
    assert.equal(optionsFirst.stderr, 'runners: the runner comes right after run: charness runners run box1 --bg yarn test\n');
    const list = await run(['list']);
    assert.equal(list.exitCode, 2);
    assert.equal(list.stderr, 'runners: unknown command "list" — did you mean `charness runners jobs` (the jobs) or `charness runners` (the machines)?\nTo run it as a command on a runner: charness runners run any list\n');
    assert.match((await run(['ps'])).stderr, /did you mean `charness runners jobs` \(the jobs\)/);
    const cancel = await run(['cancel', firstJobId]);
    assert.equal(cancel.exitCode, 2);
    assert.match(cancel.stderr, /did you mean `charness runners kill <job id>`/);
    const program = await run(['yarn', 'test']);
    assert.equal(program.exitCode, 2);
    assert.equal(program.stderr, 'runners: unknown command "yarn"\nTo run it as a command on a runner: charness runners run any yarn test\n');
    const forgottenRun = await run(['box1', 'yarn', 'test']);
    assert.equal(forgottenRun.exitCode, 2);
    assert.equal(forgottenRun.stderr, 'runners: unknown command "box1"\nTo run it on box1: charness runners run box1 yarn test\n');
    const execOption = await run(['exec', 'box1', '--bg', 'ls']);
    assert.equal(execOption.exitCode, 2);
    assert.equal(execOption.stderr, 'runners: exec takes no options (--bg: the options are run\'s); a command that starts with "-" goes after --: charness runners exec box1 -- <command…>\n');
    assert.equal(readJobCounter(), counter, 'no job was numbered');
    assert.deepEqual(readListedJobIds((await run(['jobs', '--all'])).stdout), listed, 'no job was added');
  });

  it('`jobs` lists this project\'s jobs, `jobs box1` the runner\'s, `jobs --all` every project\'s; outside a git project it says how to list them all', async () => {
    const other: FlowProject = createProject(layout, 'other-app', { 'a.txt': 'a\n' });
    const otherJob = readJobId(await run(['run', 'box1', '--bg', 'true'], { cwd: other.root }));
    assert.equal((await run(['wait', otherJob], { cwd: other.root })).exitCode, 0);
    const ofThisProject = await run(['jobs']);
    assert.equal(ofThisProject.exitCode, 0, ofThisProject.stderr);
    assert.match(ofThisProject.stdout, new RegExp(`^${firstJobId} `, 'm'));
    assert.doesNotMatch(ofThisProject.stdout, new RegExp(`^${otherJob} `, 'm'));
    assert.deepEqual(readListedJobIds((await run(['jobs', 'box1'])).stdout), readListedJobIds(ofThisProject.stdout), 'one runner: the same list');
    const everything = await run(['jobs', '--all']);
    assert.match(everything.stdout, new RegExp(`^${otherJob} `, 'm'));
    assert.match(everything.stdout, new RegExp(`^${firstJobId} `, 'm'));
    const unknownRunner = await run(['jobs', 'nope']);
    assert.equal(unknownRunner.exitCode, 2);
    assert.match(unknownRunner.stderr, /^runners: no runner named "nope" — the runners: box1\n$/);
    const outside = await run(['jobs'], { cwd: layout.projectsDir });
    assert.equal(outside.exitCode, 125);
    assert.match(outside.stderr, /is not inside a git working tree .*; `charness runners jobs --all` lists every project's jobs/);
  });

  it('a job with an id of the old form (made before short names) still answers status, logs, fetch, wait and kill', async () => {
    // The folder of an ended job copied under an old-form id, its description and this machine's record with it: what an earlier build left on the runner.
    const jobsDir = path.join(project.runnerDirectory, 'jobs');
    fs.cpSync(path.join(jobsDir, firstJobId), path.join(jobsDir, oldFormJobId), { recursive: true });
    const metaPath = path.join(jobsDir, oldFormJobId, 'meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaPath, 'utf8')), id: oldFormJobId }));
    const record = JSON.parse(fs.readFileSync(getJobRecordPath(firstJobId), 'utf8'));
    delete record.runnerName;
    fs.writeFileSync(getJobRecordPath(oldFormJobId), JSON.stringify(record), { mode: 0o600 });

    const status = await run(['status', oldFormJobId]);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`^job ${oldFormJobId} — passed \\(exit 0\\)$`, 'm'));
    assert.match(status.stdout, /^ {2}runner: box1$/m);
    assert.match((await run(['logs', oldFormJobId])).stdout, /^hi$/m);
    const fetched = await run(['fetch', oldFormJobId]);
    assert.equal(fetched.exitCode, 0, fetched.stderr);
    const waited = await run(['wait', oldFormJobId]);
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.match(waited.stdout, /^hi$/m);
    const killed = await run(['kill', oldFormJobId]);
    assert.equal(killed.exitCode, 0, killed.stderr);
    assert.match(killed.stderr, new RegExp(`job ${oldFormJobId} had already ended \\(exit 0\\) — nothing to kill`));
  });

  it('`short-name box1 b1`: the next job is b1-<n>, a job started before keeps its id and still answers; the reserved `any` is refused', async () => {
    const set = await run(['short-name', 'box1', 'b1']);
    assert.equal(set.exitCode, 0, set.stderr);
    assert.equal(set.stdout, 'Runner "box1" now has the short name "b1": new job ids look like b1-<number> (jobs started before keep their ids).\n');
    const next = await run(['run', 'b1', '--bg', 'echo', 'after the change']);
    assert.equal(next.exitCode, 0, next.stderr);
    const nextId = next.stdout.trim();
    assert.match(nextId, /^b1-[1-9]\d*$/);
    assert.ok(readJobNumber(nextId) > readJobNumber(firstJobId), 'the runner keeps counting');
    assert.match((await run(['wait', nextId])).stdout, /^after the change$/m);
    const before = await run(['status', firstJobId]);
    assert.equal(before.exitCode, 0, before.stderr);
    assert.match(before.stdout, /^ {2}runner: box1 \(b1\)$/m);
    assert.match((await run(['jobs', 'b1'])).stdout, new RegExp(`^${nextId} `, 'm'), 'the short name names the runner');
    const reserved = await run(['short-name', 'box1', 'any']);
    assert.equal(reserved.exitCode, 2);
    assert.match(reserved.stderr, /"any" is reserved/);
    assert.match((await run(['ls'])).stdout, /^box1 \(b1\) — online · /m, 'the machine view heads it with both');
  });

  it('the old form `charness remote-run` still runs and names the same call in the new form; it refuses a lone command word, `run …` and a runner word, and `--` sends them', async () => {
    const oldForm = { form: 'remote-run' as const };
    const submitted = await run(['--bg', 'echo', 'old-form'], oldForm);
    assert.equal(submitted.exitCode, 0, submitted.stderr);
    const jobId = submitted.stdout.trim();
    assert.match(jobId, /^b1-[1-9]\d*$/, 'stdout holds the id alone');
    assert.equal(submitted.stderr.split('\n')[0], 'remote-run: [deprecated] `charness remote-run` is the old form — the same call now: charness runners run any --bg echo old-form');
    assert.match((await run(['wait', jobId], oldForm)).stdout, /^old-form$/m);

    const counter = readJobCounter();
    const listed = readListedJobIds((await run(['jobs', '--all'])).stdout);
    const refused: Array<[string[], RegExp]> = [
      [['jobs'], /^remote-run: "jobs" is not a command of remote-run, and it was not sent to a runner\.\nThe jobs: charness runners jobs · the machines: charness runners · to run a program called "jobs": charness runners run any jobs\n$/],
      [['cancel', jobId], /^remote-run: "cancel" is not a command of remote-run/],
      [['run', 'box1', 'yarn', 'test'], /^remote-run: "run" is the verb of the new form, which is not this command: charness runners run box1 yarn test\n/],
      [['box1', 'yarn', 'test'], /^remote-run: "box1" is a runner word of the new form, so this was not sent: charness runners run box1 yarn test\n/],
    ];
    for (const [argv, refusal] of refused) {
      const result = await run(argv, oldForm);
      assert.equal(result.exitCode, 2, argv.join(' '));
      assert.match(result.stderr, refusal, argv.join(' '));
    }
    assert.equal(readJobCounter(), counter, 'nothing was numbered');
    assert.deepEqual(readListedJobIds((await run(['jobs', '--all'])).stdout), listed, 'nothing was sent');

    const sent = await run(['--', 'jobs'], oldForm);
    assert.equal(sent.exitCode, 0, sent.stderr);
    assert.match(sent.stderr, /the same call now: charness runners run any jobs\n/);
    assert.notEqual(readJobCounter(), counter, '`--` sends it: the runner numbered a job');
  });
});
