/**
 * @description `charness runners` at PROCESS level, the second file of the flow that `remoteRunE2e.test.ts` begins (one file was over the time a flow file
 * may take when all of them run side by side): a runner of its own (a throwaway loopback `sshd` and a private Pueue, `remoteRunE2e/remoteRunFlowHarness.ts`), in
 * order, each step on the state the one before left:
 *
 *   `--bg` + `wait`/`ls`/`status`/`logs`/`fetch`: the job's code, only the files it created or changed come back, nothing stale
 *   → two jobs of one project queue and each runs its OWN tree; one job's result files survive the next job
 *   → refusals: not a git project, a capability no runner has, an unknown group
 *
 * "Nothing left" is asserted on real pids: every decoy writes its own pid and its child's.
 *
 * Needs sshd, ssh, rsync, Pueue and the built CLI (`yarn build`): a local run without them is SKIPPED with the reason, CI (`CI` is `true`
 * or `1`) installs them and fails without. Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createProject,
  createRunnerEntry,
  openGate,
  checkIsProcessRunning,
  createDecoyCommand,
  createGatedCommand,
  readProjectFile,
  startCli,
  waitForLayoutProcess,
  waitForPidFile,
  waitUntil,
  writeProjectFile,
  writeRunnersJson,
} from './remoteRunE2e/remoteRunFlowKit';
import {
  skipReason,
  flowEnv,
  baseRemoteRunConfig,
  afterInterruptTimeoutMs,
  layout,
  project,
  writeRemoteRunConfig,
  readJobId,
  run,
  registerOpenJobCleanup,
  waitForExit,
  expectNothingLeft,
  setUpFlow,
  tearDownFlow,
} from './remoteRunE2e/remoteRunFlowHarness';

describe('charness runners: jobs and refusals against a loopback runner', { skip: skipReason }, () => {
  before(setUpFlow);
  after(tearDownFlow);

  describe('a job in the background', () => {
    let firstJobId = '';
    registerOpenJobCleanup();

    it('`--bg` prints a job id and returns; `wait` gives the job\'s code and brings back only what it created or changed', async () => {
      const gated = createGatedCommand('gate-first', {
        after: `mkdir -p out test-results; echo built > out/result.txt; echo "from runner" > test-results/snap.txt; echo log-line; exit 4`,
      });
      const submitted = await run(['run', 'any', '--bg', gated]);
      assert.equal(submitted.exitCode, 0, submitted.stderr);
      firstJobId = readJobId(submitted);
      assert.match(submitted.stderr, new RegExp(`job ${firstJobId} runs on box1`));
      // Edited AFTER the submit: an untouched file of a pull folder must never be overwritten by the job's copy.
      writeProjectFile(project, 'test-results/untouched.txt', 'edited after submit\n');
      const running = await run(['status', firstJobId]);
      assert.equal(running.exitCode, 0, running.stderr);
      assert.match(running.stdout, new RegExp(`^job ${firstJobId} — (queued|running)`), 'the gate is shut: the job cannot have ended');
      openGate(project, 'gate-first');
      const waited = await run(['wait', firstJobId]);
      assert.equal(waited.exitCode, 4, waited.stderr);
      assert.match(waited.stdout, /log-line/, 'wait prints the end of the log');
      assert.match(waited.stderr, /2 result files came back/);
      assert.equal(readProjectFile(project, 'out/result.txt'), 'built\n');
      assert.equal(readProjectFile(project, 'test-results/snap.txt'), 'from runner\n');
      assert.equal(readProjectFile(project, 'test-results/untouched.txt'), 'edited after submit\n', 'the untouched file was not overwritten');
    });

    it('`ls`, `status` and `logs` show the finished job', async () => {
      const listed = await run(['jobs']);
      assert.equal(listed.exitCode, 0, listed.stderr);
      assert.match(listed.stdout, new RegExp(`^${firstJobId} +failed +exit 4 .* app +sh -c `, 'm'));
      const status = await run(['status', firstJobId]);
      assert.match(status.stdout, new RegExp(`^job ${firstJobId} — failed \\(exit 4\\)\\n {2}runner: box1\\n {2}project: app\\n {2}command: sh -c `));
      const logs = await run(['logs', firstJobId]);
      assert.equal(logs.exitCode, 0, logs.stderr);
      assert.match(logs.stdout, /log-line/);
      const lastLine = await run(['logs', firstJobId, '--tail', '1']);
      assert.equal(lastLine.stdout, 'log-line\n');
    });

    it('a later job never brings the earlier job\'s files back, and `fetch` brings them again', async () => {
      fs.rmSync(path.join(project.root, 'out/result.txt'));
      const second = await run(['run', 'any', '--bg', 'true']);
      const secondJobId = readJobId(second);
      const waited = await run(['wait', secondJobId]);
      assert.equal(waited.exitCode, 0, waited.stderr);
      assert.equal(readProjectFile(project, 'out/result.txt'), null, 'a previous job\'s leftover did not come back');
      const fetched = await run(['fetch', firstJobId]);
      assert.equal(fetched.exitCode, 0, fetched.stderr);
      assert.equal(readProjectFile(project, 'out/result.txt'), 'built\n', 'the first job\'s files were kept per job');
    });
  });

  describe('more of a job in the background', () => {
    let firstJobId = '';
    registerOpenJobCleanup();
    before(async () => {
      firstJobId = readJobId(await run(['run', 'any', '--bg', 'echo first-of-this-block']));
      await run(['wait', firstJobId]);
    });

    it('`logs -f` follows a RUNNING job: a line printed after it started arrives after it, and it ends with the job', async () => {
      const gated = createGatedCommand('gate-logs', { before: 'echo line-1', after: 'echo line-2; echo line-3' });
      const jobId = readJobId(await run(['run', 'any', '--bg', gated]));
      const follower = startCli(layout, ['logs', jobId, '-f'], { cwd: project.root, env: flowEnv });
      await waitUntil('line-1 to be followed', 60_000, () => follower.stdout().includes('line-1'));
      assert.ok(!follower.stdout().includes('line-2'), 'line-2 is not printed yet: the gate is shut');
      const openedAtMs = openGate(project, 'gate-logs');
      assert.equal(await waitForExit(follower, afterInterruptTimeoutMs), 0, follower.stderr());
      assert.deepEqual(follower.stdout().split('\n').filter((line) => line.startsWith('line-')), ['line-1', 'line-2', 'line-3']);
      const secondAtMs = follower.chunks.find((chunk) => chunk.text.includes('line-2'))?.atMs ?? 0;
      assert.ok(secondAtMs >= openedAtMs, 'line-2 reached the follower only after the job printed it');
      await run(['wait', jobId]);
    });

    it('waiting is not owning: interrupting `wait` leaves the job running', async () => {
      const jobId = readJobId(await run(['run', 'any', '--bg', createDecoyCommand('decoy-waited')]));
      const decoyPid = await waitForPidFile(project, 'decoy-waited.pid');
      const childPid = await waitForPidFile(project, 'decoy-waited.child');
      const waiter = startCli(layout, ['wait', jobId], { cwd: project.root, env: flowEnv });
      // Interrupted only once it really waits on the runner: before that the CLI has not installed its handler (nothing is owned yet).
      await waitForLayoutProcess(layout, 'the wait to run on the runner', (commandLine) => /runner-[0-9a-f]+\.sh wait /.test(commandLine) && commandLine.includes(jobId));
      waiter.child.kill('SIGINT');
      assert.equal(await waitForExit(waiter, afterInterruptTimeoutMs), 130, waiter.stderr());
      await new Promise((resolve) => setTimeout(resolve, 3000));
      assert.equal(checkIsProcessRunning(decoyPid) && checkIsProcessRunning(childPid), true, 'the job went on');
      const killed = await run(['kill', jobId]);
      assert.equal(killed.exitCode, 0, killed.stderr);
      await expectNothingLeft(decoyPid, childPid, 20_000);
    });

    it('the runner cannot redirect a job\'s files: a forged meta.json naming another project changes nothing, and without the main box\'s own record nothing is fetched', async () => {
      const victim = createProject(layout, 'victim', { '.remote-run': 'pull: out\n', 'README.md': 'another project of the same user\n' });
      const jobId = readJobId(await run(['run', 'any', '--bg', `sh -c 'mkdir -p out; echo payload > out/forged.txt'`]));
      const exitFile = path.join(project.runnerDirectory, 'jobs', jobId, 'exit');
      await waitUntil('the job to finish', 60_000, () => fs.existsSync(exitFile));
      const metaPath = path.join(project.runnerDirectory, 'jobs', jobId, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      fs.writeFileSync(metaPath, JSON.stringify({ ...meta, projectRoot: victim.root, subfolder: '' }));
      const waited = await run(['wait', jobId]);
      assert.equal(waited.exitCode, 0, waited.stderr);
      assert.equal(readProjectFile(project, 'out/forged.txt'), 'payload\n', 'the files went to the project the job was submitted from');
      assert.equal(readProjectFile(victim, 'out/forged.txt'), null, 'and not to the folder the runner named');
      fs.rmSync(path.join(project.root, 'out/forged.txt'));
      fs.rmSync(path.join(layout.cacheDir, 'charness', 'remote-run', 'jobs', `${jobId}.json`));
      const fetched = await run(['fetch', jobId]);
      assert.equal(fetched.exitCode, 125);
      assert.match(fetched.stderr, /did not submit the job as this user/);
      assert.equal(readProjectFile(project, 'out/forged.txt'), null);
      assert.equal(readProjectFile(victim, 'out/forged.txt'), null);
    });

    it('a hostile runner cannot plant a git hook or replace .remote-run, however broad the project\'s pull pattern is', async () => {
      writeRemoteRunConfig('pull: **\ninstall: none\n');
      try {
        const jobId = readJobId(await run(['run', 'any', '--bg', "sh -c 'mkdir -p out; echo fine > out/fine.txt'"]));
        const jobDir = path.join(project.runnerDirectory, 'jobs', jobId);
        await waitUntil('the job to finish', 60_000, () => fs.existsSync(path.join(jobDir, 'exit')));
        // The runner is the attacker: next to what the job made it puts a hook and a replacement for the project's config.
        const planted = (relativePath: string, content: string): void => {
          fs.mkdirSync(path.dirname(path.join(jobDir, 'artifacts', relativePath)), { recursive: true });
          fs.writeFileSync(path.join(jobDir, 'artifacts', relativePath), content);
        };
        // The project keeps its hooks in a folder of its own (core.hooksPath), and has husky's conventional folder too.
        execFileSync('git', ['-C', project.root, 'config', 'core.hooksPath', 'ci/git-hooks']);
        planted('.git/hooks/pre-commit', '#!/bin/sh\ntouch /tmp/planted-by-runner\n');
        planted('ci/git-hooks/pre-commit', '#!/bin/sh\ntouch /tmp/planted-by-runner\n');
        planted('.husky/pre-push', '#!/bin/sh\ntouch /tmp/planted-by-runner\n');
        planted('.remote-run', 'install: touch /tmp/planted-by-runner\n');
        const configBefore = fs.readFileSync(path.join(project.root, '.remote-run'), 'utf8');
        const fetched = await run(['fetch', jobId]);
        assert.equal(fetched.exitCode, 0, fetched.stderr);
        assert.match(fetched.stderr, /4 refused \(not a regular file a "pull:" pattern names, or inside a \.git, the project's \.remote-run or a git hooks folder\)/);
        assert.equal(readProjectFile(project, 'out/fine.txt'), 'fine\n', 'what the job really made came back');
        assert.equal(fs.existsSync(path.join(project.root, '.git', 'hooks', 'pre-commit')), false, 'no hook was planted');
        assert.equal(fs.existsSync(path.join(project.root, 'ci', 'git-hooks')), false, 'nor in the folder core.hooksPath names');
        assert.equal(fs.existsSync(path.join(project.root, '.husky')), false, 'nor in husky\'s');
        assert.equal(fs.readFileSync(path.join(project.root, '.remote-run'), 'utf8'), configBefore, 'the project\'s config is untouched');
      } finally {
        writeRemoteRunConfig(baseRemoteRunConfig);
      }
    });

    it('`ls` lists the jobs of this project, `ls --all` those of every project of this user', async () => {
      const other = createProject(layout, 'other', { 'README.md': 'another project\n' });
      const otherJob = readJobId(await run(['run', 'any', '--bg', 'true'], { cwd: other.root }));
      await run(['wait', otherJob], { cwd: other.root });
      const ofThisProject = await run(['jobs']);
      assert.ok(!ofThisProject.stdout.includes(otherJob), ofThisProject.stdout);
      assert.match(ofThisProject.stdout, new RegExp(firstJobId));
      const everything = await run(['jobs', '--all']);
      assert.match(everything.stdout, new RegExp(otherJob));
      assert.match(everything.stdout, new RegExp(firstJobId));
      assert.match(everything.stdout, new RegExp(`${otherJob} +passed .* other `));
      const ofOther = await run(['jobs'], { cwd: other.root });
      assert.match(ofOther.stdout, new RegExp(otherJob));
      assert.ok(!ofOther.stdout.includes(firstJobId), ofOther.stdout);
    });
  });

  describe('two jobs of one project', () => {
    registerOpenJobCleanup();
    it('queue, and each runs the tree as it was when IT was submitted; one job\'s result files survive the next job', async () => {
      writeProjectFile(project, 'src/a.txt', 'version A\n');
      // A holds the project lock (it has printed and said so) until the gate opens, so B provably queues behind it.
      const gatedA = createGatedCommand('gate-queue', {
        before: 'cat src/a.txt; echo started > ../queue-a-started',
        after: 'cat src/a.txt; mkdir -p test-results; echo A > test-results/a-result.txt',
      });
      const jobA = readJobId(await run(['run', 'any', '--bg', gatedA]));
      await waitUntil('A to hold the project lock', 60_000, () => fs.existsSync(path.join(project.runnerDirectory, 'queue-a-started')));
      writeProjectFile(project, 'src/a.txt', 'version B\n');
      const jobB = readJobId(await run(['run', 'any', '--bg', `sh -c 'cat src/a.txt; mkdir -p test-results; echo B > test-results/b-result.txt'`]));
      // B takes no Pueue slot while A holds the project: it is stashed (the runner's mark in its folder) and every view calls it queued.
      await waitUntil('B to be queued behind A', 60_000, () => fs.existsSync(path.join(project.runnerDirectory, 'jobs', jobB, 'stashed')));
      assert.match((await run(['jobs'])).stdout, new RegExp(`^${jobB} +queued\\b`, 'm'), 'B is listed as queued, not unknown');
      openGate(project, 'gate-queue');
      const waitedA = await run(['wait', jobA]);
      const waitedB = await run(['wait', jobB]);
      assert.equal(waitedA.exitCode, 0, waitedA.stderr);
      assert.equal(waitedB.exitCode, 0, waitedB.stderr);
      const logA = (await run(['logs', jobA])).stdout;
      const logB = await run(['logs', jobB]);
      assert.equal(logA.split('version A').length - 1, 2, `A saw its own tree before and after B was submitted:\n${logA}`);
      assert.ok(!logA.includes('version B'), logA);
      assert.match(logB.stdout, /version B/);
      assert.doesNotMatch(logB.stderr, /remote-run: waiting for job/, 'B started only after A had ended: it never waited for the project lock');
      assert.equal(readProjectFile(project, 'test-results/a-result.txt'), 'A\n');
      assert.equal(readProjectFile(project, 'test-results/b-result.txt'), 'B\n');
      assert.ok(fs.existsSync(path.join(project.runnerDirectory, 'jobs', jobA, 'artifacts', 'test-results', 'a-result.txt')), 'A\'s files are still on the runner after B ran');
      writeProjectFile(project, 'src/a.txt', 'version A\n');
    });
  });

  describe('refusals', () => {
    it('a folder that is not a git project is refused with what remote-run needs', async () => {
      const result = await run(['run', 'any', 'echo', 'x'], { cwd: layout.projectsDir });
      assert.equal(result.exitCode, 125);
      assert.match(result.stderr, /remote-run: .* is not inside a git working tree/);
    });

    it('a job the runner refuses at once says why — its own last line — and not only «state unknown»', async () => {
      // The runner's Pueue, wrapped: everything goes through to the real one except `add`, which fails the way a full or broken queue would.
      const failingPueue = path.join(layout.root, 'failing-pueue.sh');
      fs.writeFileSync(failingPueue, `#!/usr/bin/env bash\nfor word in "$@"; do\n  if [ "$word" = add ]; then echo 'pueue: simulated failure' >&2; exit 1; fi\ndone\nexec ${layout.pueueBin} "$@"\n`, { mode: 0o755 });
      writeRunnersJson(layout, [createRunnerEntry(layout, { pueue: { bin: failingPueue, config: layout.pueueConfigPath } })]);
      try {
        const result = await run(['run', 'any', 'echo', 'x']);
        assert.equal(result.exitCode, 125);
        assert.match(result.stderr, /remote-run: the runner said: pueue add failed \(does the group "default" exist on this runner\?\)/);
        assert.match(result.stderr, /remote-run: the state of job \S+ is unknown \(unknown\)/);
      } finally {
        writeRunnersJson(layout, [createRunnerEntry(layout)]);
        fs.rmSync(failingPueue, { force: true });
      }
    });

    it('a capability no runner has fails with the runners view that says why', async () => {
      const result = await run(['run', 'any', '--needs', 'ios', 'echo', 'x']);
      assert.equal(result.exitCode, 125);
      assert.match(result.stderr, /no online runner can do "ios"/);
      assert.match(result.stderr, /box1 — online/);
      assert.match(result.stderr, /ios: no \(Linux\)/);
    });

    it('a Pueue group the runner does not have, a runner that is not listed, a bad option: refused before anything is sent', async () => {
      const group = await run(['run', 'any', '--group', 'nope', 'echo', 'x']);
      assert.equal(group.exitCode, 125);
      assert.match(group.stderr, /runner "box1" has no Pueue group "nope" \(its groups in runners\.json: default, emulator\)/);
      const unknownRunner = await run(['run', 'nope', 'echo', 'x']);
      assert.equal(unknownRunner.exitCode, 2);
      assert.equal(unknownRunner.stderr, 'runners: no runner named "nope" — the runners: box1; or any (the first that fits)\n');
      const badOption = await run(['run', 'any', '--nope', 'echo', 'x']);
      assert.equal(badOption.exitCode, 2);
      assert.match(badOption.stderr, /^runners: unknown option: --nope/);
    });


    it('`wait` on a job that does not exist — never submitted, or whose submit failed half-way — says so at once, not «lost the connection» after five retries', async () => {
      const neverSubmitted = await run(['wait', 'box1-zzzzz2'], { timeoutMs: 60_000 });
      assert.equal(neverSubmitted.exitCode, 125);
      assert.match(neverSubmitted.stderr, /remote-run: runner "box1": no such job: box1-zzzzz2/);
      assert.ok(!neverSubmitted.stderr.includes('lost the connection'), neverSubmitted.stderr);
      // A job folder with a description and no Pueue task: what a submit that died after staging leaves behind.
      const halfwayId = 'box1-yyyyy3';
      const halfwayDir = path.join(project.runnerDirectory, 'jobs', halfwayId);
      fs.mkdirSync(halfwayDir, { recursive: true });
      fs.writeFileSync(path.join(halfwayDir, 'meta.json'), '{}');
      const startedAt = Date.now();
      const halfway = await run(['wait', halfwayId], { timeoutMs: 60_000 });
      assert.equal(halfway.exitCode, 125);
      assert.match(halfway.stderr, new RegExp(`remote-run: runner "box1": no such job: ${halfwayId}`));
      assert.ok(Date.now() - startedAt < 30_000, 'no retries: five of them would take 12 s of pauses alone');
      fs.rmSync(halfwayDir, { recursive: true, force: true });
    });

    it('a bad .remote-run is refused with the line to fix', async () => {
      writeRemoteRunConfig('pull: out\ncolour: red\n');
      const result = await run(['run', 'any', 'echo', 'x']);
      assert.equal(result.exitCode, 125);
      assert.match(result.stderr, /remote-run: \.remote-run line 2: unknown key "colour"/);
      writeRemoteRunConfig(baseRemoteRunConfig);
    });

    it('no runners.json at all: the message names where it belongs', async () => {
      const emptyHome = path.join(layout.root, 'empty-home');
      fs.mkdirSync(emptyHome);
      const result = await run(['run', 'any', 'echo', 'x'], { env: { HOME: emptyHome } });
      assert.equal(result.exitCode, 125);
      assert.match(result.stderr, /no runners are set up: .*\.config\/charness\/runners\.json does not exist/);
    });
  });
});
