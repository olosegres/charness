/**
 * @description `charness runners` (the job verbs: run, jobs, wait, …) at PROCESS level, end to end, against a runner made of a throwaway loopback `sshd` (no root) and
 * a private Pueue, all in temp dirs (`remoteRunE2e/remoteRunFlowKit.ts`, shared helpers in `remoteRunFlowHarness.ts`): the built CLI is run
 * as a child process exactly as an agent runs it, with its own HOME, `runners.json` and cache. This file is the first of the flow's, in
 * order, each step on the state the one before left (background jobs and refusals are `remoteRunJobsE2e.test.ts`; interrupts, time limits, kill, `exec`, `clean` are the five files
 * `remoteRunLifecycle*E2e.test.ts`; each with a runner of its own, so they all run side by side):
 *
 *   runners → the stand-in online with its capabilities; a runner whose Pueue is too slow for the probe's version call is online, told so (not
 *     «MISSING») and takes a job; an entry on a closed port offline with its last snapshot; an unknown host key says to connect once by hand
 *   → a passing and a failing command return their exit codes, output streams while the command runs
 *   → deletions are mirrored, the runner's own ignored files are never touched, a `.env` is held back until `send:` names it
 *   → the dependencies step runs once, again when the lockfile changes, again after a failure
 *   → no environment variable of this process reaches the runner, `-e` passes one
 *
 * "Nothing left" is asserted on real pids: every decoy writes its own pid and its child's.
 *
 * Needs sshd, ssh, rsync, Pueue and the built CLI (`yarn build`): a local run without them is SKIPPED with the reason, CI (`CI` is `true`
 * or `1`) installs them and fails without. Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createRunnerEntry,
  getSshOptions,
  runnerName,
  writeProjectFile,
  writeRunnersJson,
} from './remoteRunE2e/remoteRunFlowKit';
import { listLayoutProcesses } from './remoteRunE2e/remoteRunFlowSweep';
import { closeSshMaster } from '../remoteRun/ssh';
import {
  skipReason,
  baseRemoteRunConfig,
  layout,
  project,
  writeRemoteRunConfig,
  readDepsCounter,
  readJobId,
  run,
  setUpFlow,
  tearDownFlow,
} from './remoteRunE2e/remoteRunFlowHarness';

describe('charness runners against a loopback runner', { skip: skipReason }, () => {
  before(setUpFlow);
  after(tearDownFlow);

  describe('the runners', () => {
    it('`runners` shows the stand-in online, with its hardware, jobs, groups and what it can do', async () => {
      const result = await run(['ls']);
      assert.equal(result.exitCode, 0, result.stderr);
      const lines = result.stdout.split('\n');
      assert.match(lines[0], new RegExp(`^${runnerName} — online · `));
      // A machine that names its CPU nowhere (ARM without `lscpu`) shows a bare «CPU».
      assert.match(result.stdout, /\n {2}CPU( \S.*)?, \d+ cores \/ \d+ threads.* · RAM .* free · disk .* free \(work dir\)\n/);
      assert.match(result.stdout, /\n {2}jobs: 0 running, 0 queued, 0 projects · groups: default 3, emulator 1\n/);
      assert.match(result.stdout, /\n {2}can: .*ios: no \(Linux\)/);
      assert.ok(fs.existsSync(path.join(layout.workDir, 'bin')), 'the runner script was put on the runner by remote-run itself');
    });

    it('a runner whose Pueue is too slow for the probe\'s version call (a loaded machine) is online, told that Pueue is there but did not answer — never MISSING — and a job runs on it', async () => {
      // The runner's Pueue, wrapped: `--version` hangs past the probe's 4 s step limit (the watchdog cuts it off); every other call goes through to the real one. The wrapper has a folder of its own with
      // `pueued` beside it, as a real `bin/` has: the runner script starts the daemon from the folder of `pueue.bin` (else from its PATH — a runner's ssh shell has `~/.local/bin` only where its startup files add it).
      const slowVersionBin = path.join(layout.root, 'slow-version-pueue-bin');
      const slowVersionPueue = path.join(slowVersionBin, 'pueue');
      fs.mkdirSync(slowVersionBin);
      fs.writeFileSync(slowVersionPueue, `#!/usr/bin/env bash\nfor word in "$@"; do\n  if [ "$word" = --version ]; then exec sleep 30; fi\ndone\nexec ${layout.pueueBin} "$@"\n`, { mode: 0o755 });
      fs.symlinkSync(path.join(path.dirname(layout.pueueBin), 'pueued'), path.join(slowVersionBin, 'pueued'));
      writeRunnersJson(layout, [createRunnerEntry(layout, { pueue: { bin: slowVersionPueue, config: layout.pueueConfigPath } })]);
      try {
        const listed = await run(['ls']);
        assert.equal(listed.exitCode, 0, listed.stderr);
        assert.match(listed.stdout, new RegExp(`^${runnerName} — online`, 'm'));
        assert.match(listed.stdout, / · Pueue: present, no answer in time\n/);
        assert.doesNotMatch(listed.stdout, /MISSING/);
        // Before the fix the runner read «no Pueue» and this was refused with 125.
        const ran = await run(['run', runnerName, 'echo slow-pueue']);
        assert.equal(ran.exitCode, 0, ran.stderr);
        assert.match(ran.stdout, /slow-pueue/);
        assert.ok(!ran.stderr.includes('joined with spaces'), ran.stderr);
      } finally {
        writeRunnersJson(layout, [createRunnerEntry(layout)]);
        fs.rmSync(slowVersionBin, { recursive: true, force: true });
      }
    });

    it('an entry on a closed port is offline with its last snapshot, and is skipped when a runner is picked', async () => {
      const closedPort = layout.sshPort + 1;
      writeRunnersJson(layout, [
        createRunnerEntry(layout, { name: 'ghost', sshOptions: getSshOptions(layout, { port: closedPort }) }),
        createRunnerEntry(layout),
      ]);
      // The stand-in was seen online a moment ago: its cached snapshot is what a ghost that was once online would have left.
      const cacheDir = path.join(layout.cacheDir, 'charness', 'remote-run');
      fs.copyFileSync(path.join(cacheDir, `${runnerName}.probe.json`), path.join(cacheDir, 'ghost.probe.json'));
      const result = await run(['ls']);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /^ghost — offline \(ssh: .*\) · last seen \d{4}-\d\d-\d\d \d\d:\d\d UTC — as it was then: /m);
      assert.match(result.stdout, new RegExp(`^${runnerName} — online`, 'm'));
      const echoed = await run(['run', 'any', 'echo', 'picked']);
      assert.equal(echoed.exitCode, 0, echoed.stderr);
      assert.match(echoed.stdout, /picked/);
      writeRunnersJson(layout, [createRunnerEntry(layout)]);
    });

    it('a runner that accepts the connection and never answers: `runners` ends within its 20 s limit, shows it offline WITH its last snapshot, and leaves no ssh of it running', async () => {
      const cacheDir = path.join(layout.cacheDir, 'charness', 'remote-run');
      // Its snapshot, from when it was healthy: the healthy runner's, taken here so the case needs no other.
      writeRunnersJson(layout, [createRunnerEntry(layout)]);
      assert.equal((await run(['ls'])).exitCode, 0);
      // The second key's sshd entry forces `sleep 600` in place of any command: the connection is made and nothing ever comes back.
      // No shared connection (ControlPath=none), or the entry would ride on the master of the healthy one and never reach sshd.
      const frozen = createRunnerEntry(layout, { name: 'frozen', sshOptions: [...getSshOptions(layout, { keyPath: layout.hangKeyPath }), '-o', 'ControlMaster=no', '-o', 'ControlPath=none'] });
      writeRunnersJson(layout, [frozen, createRunnerEntry(layout)]);
      fs.copyFileSync(path.join(cacheDir, `${runnerName}.probe.json`), path.join(cacheDir, 'frozen.probe.json'));
      const startedAt = Date.now();
      const result = await run(['ls'], { timeoutMs: 120_000 });
      const elapsedMs = Date.now() - startedAt;
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /^frozen — offline \(no answer within 20 s\) · last seen \d{4}-\d\d-\d\d \d\d:\d\d UTC — as it was then: /m);
      assert.match(result.stdout, new RegExp(`^${runnerName} — online`, 'm'), 'the healthy runner is not held back');
      assert.ok(elapsedMs < 45_000, `the process lived ${elapsedMs} ms: its ssh call outlived the view (its own limit is 60 s)`);
      assert.deepEqual(listLayoutProcesses(layout.root).filter((candidate) => candidate.args.includes('hang_key')).map((candidate) => candidate.pid), [], 'no ssh of the frozen runner is left');
      writeRunnersJson(layout, [createRunnerEntry(layout)]);
    });

    it('a host key that is not known yet says to connect once by hand — never a prompt, never a silent trust', async () => {
      const emptyKnownHosts = path.join(layout.root, 'keys', 'empty_known_hosts');
      fs.writeFileSync(emptyKnownHosts, '');
      // The earlier steps left a master connection (ControlPersist) for this host, port and user; it was verified, and a new
      // connection over it would be too — close it so the entry below really connects.
      await closeSshMaster(createRunnerEntry(layout), path.join(layout.cacheDir, 'charness', 'remote-run'));
      writeRunnersJson(layout, [createRunnerEntry(layout, { name: 'strange', sshOptions: getSshOptions(layout, { knownHostsPath: emptyKnownHosts }) })]);
      const result = await run(['ls']);
      assert.match(result.stdout, /^strange — offline \(ssh: the host key is not trusted yet — connect once by hand/m);
      assert.equal(fs.readFileSync(emptyKnownHosts, 'utf8'), '', 'the unknown key was not added behind the operator\'s back');
      writeRunnersJson(layout, [createRunnerEntry(layout)]);
    });
  });

  describe('running a command', () => {
    it('a passing command returns 0 with its output, a failing one its own exit code', async () => {
      const passing = await run(['run', 'any', 'echo', 'hello from the runner']);
      assert.equal(passing.exitCode, 0, passing.stderr);
      assert.match(passing.stdout, /hello from the runner/);
      const failing = await run(['run', 'any', "sh -c 'echo out; echo err >&2; exit 7'"]);
      assert.equal(failing.exitCode, 7, failing.stderr);
      assert.match(failing.stdout, /out/);
      assert.match(failing.stdout, /err/, 'the job\'s stderr is in its output');
    });

    it('output streams while the command runs, not at its end', async () => {
      const result = await run(['run', 'any', "sh -c 'echo first; sleep 4; echo second'"]);
      assert.equal(result.exitCode, 0, result.stderr);
      const firstAt = result.chunks.find((chunk) => chunk.stream === 'stdout' && chunk.text.includes('first'))?.atMs;
      const secondAt = result.chunks.find((chunk) => chunk.stream === 'stdout' && chunk.text.includes('second'))?.atMs;
      assert.ok(firstAt !== undefined && secondAt !== undefined, result.stdout);
      assert.ok(secondAt - firstAt >= 3000, `first came ${secondAt - firstAt} ms before second`);
    });
  });

  describe('the files there', () => {
    it('deletions are mirrored, and what the runner keeps of its own (an ignored node_modules) is never touched', async () => {
      writeProjectFile(project, 'src/to-delete.txt', 'delete me\n');
      const first = await run(['run', 'any', 'cat src/to-delete.txt']);
      assert.equal(first.exitCode, 0, first.stderr);
      assert.match(first.stdout, /delete me/);
      fs.mkdirSync(path.join(project.runnerDirectory, 'tree', 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(project.runnerDirectory, 'tree', 'node_modules', 'marker'), 'runner-owned\n');
      fs.rmSync(path.join(project.root, 'src/to-delete.txt'));
      const second = await run(['run', 'any', "sh -c 'test ! -e src/to-delete.txt && cat node_modules/marker'"]);
      assert.equal(second.exitCode, 0, second.stderr);
      assert.match(second.stdout, /runner-owned/);
      assert.equal(fs.existsSync(path.join(project.runnerDirectory, 'tree', 'src', 'to-delete.txt')), false);
    });

    it('a .env is held back and says so ONCE; `--send` brings it for one call; `send:` brings it for all', async () => {
      writeProjectFile(project, '.env', 'SECRET=1\n');
      const held = await run(['run', 'any', "sh -c 'test ! -e .env && echo env-absent'"]);
      assert.equal(held.exitCode, 0, held.stderr);
      assert.match(held.stdout, /env-absent/);
      assert.match(held.stderr, /remote-run: held back 1 secret-looking file: \.env — send them for this call with --send <path>, or for every call with "send: <path>" in \.remote-run/);
      const heldAgain = await run(['run', 'any', "sh -c 'test ! -e .env && echo env-still-absent'"]);
      assert.equal(heldAgain.exitCode, 0, heldAgain.stderr);
      assert.match(heldAgain.stdout, /env-still-absent/);
      assert.ok(!heldAgain.stderr.includes('held back'), `the same list is not said again: ${heldAgain.stderr}`);
      const sentForOneCall = await run(['run', 'any', '--send', '.env', 'cat .env']);
      assert.equal(sentForOneCall.exitCode, 0, sentForOneCall.stderr);
      assert.match(sentForOneCall.stdout, /SECRET=1/);
      assert.match(sentForOneCall.stderr, /remote-run: sending 1 secret-looking file named by --send: \.env/);
      assert.ok(!sentForOneCall.stderr.includes('held back'), sentForOneCall.stderr);
      const heldAfterwards = await run(['run', 'any', "sh -c 'test ! -e .env && echo env-gone-again'"]);
      assert.equal(heldAfterwards.exitCode, 0, `the next call without --send holds it back again: ${heldAfterwards.stderr}`);
      assert.match(heldAfterwards.stdout, /env-gone-again/);
      assert.ok(!heldAfterwards.stderr.includes('held back'), `the list is the one said before: ${heldAfterwards.stderr}`);
      writeProjectFile(project, 'keys/extra.pem', 'PEM\n');
      const grown = await run(['run', 'any', '--send', 'nothing/here', 'echo grown']);
      assert.match(grown.stderr, /remote-run: held back 2 secret-looking files: \.env, keys\/extra\.pem — /, 'a list that changed is said again');
      assert.match(grown.stderr, /remote-run: --send nothing\/here matched no file that can be sent/);
      fs.rmSync(path.join(project.root, 'keys'), { recursive: true, force: true });
      writeRemoteRunConfig(`${baseRemoteRunConfig}send: .env\n`);
      const sent = await run(['run', 'any', 'cat .env']);
      assert.equal(sent.exitCode, 0, sent.stderr);
      assert.match(sent.stdout, /SECRET=1/);
      assert.ok(!sent.stderr.includes('held back'), sent.stderr);
      writeRemoteRunConfig(baseRemoteRunConfig);
      fs.rmSync(path.join(project.root, '.env'));
    });
  });

  describe('more of the files and groups', () => {

    it('`.git` stays home unless `--with-git` — and a copy that got one for a run does not keep it for the next', async () => {
      const without = await run(['run', 'any', "sh -c 'test ! -e .git && echo no-git-there'"]);
      assert.equal(without.exitCode, 0, without.stderr);
      assert.match(without.stdout, /no-git-there/);
      const withGit = await run(['run', 'any', '--with-git', 'git log --oneline']);
      assert.equal(withGit.exitCode, 0, withGit.stderr);
      assert.match(withGit.stdout, /init/, 'the history came with it');
      const gone = await run(['run', 'any', "sh -c 'test ! -e .git && echo no-git-again'"]);
      assert.equal(gone.exitCode, 0, `the next plain run found a stale .git:\n${gone.stdout}${gone.stderr}`);
      assert.match(gone.stdout, /no-git-again/);
    });

    it('a Pueue group the runner has is accepted', async () => {
      const result = await run(['run', 'any', '--group', 'emulator', 'echo', 'in the emulator group']);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /in the emulator group/);
    });
  });

  describe('the dependencies step', () => {
    it('runs once, not again on an unchanged lockfile, again when the lockfile changes', async () => {
      assert.equal(readDepsCounter(), 1, 'every run so far skipped the step after the first');
      writeProjectFile(project, 'yarn.lock', '# lock v2\n');
      const changed = await run(['run', 'any', 'echo', 'after the lockfile changed']);
      assert.equal(changed.exitCode, 0, changed.stderr);
      assert.match(changed.stderr, /installing dependencies:/);
      assert.equal(readDepsCounter(), 2);
      const unchanged = await run(['run', 'any', 'echo', 'unchanged again']);
      assert.equal(unchanged.exitCode, 0, unchanged.stderr);
      assert.ok(!unchanged.stderr.includes('installing dependencies'), unchanged.stderr);
      assert.equal(readDepsCounter(), 2);
    });

    it('a failing step is remote-run\'s own failure (125), and runs again next time even on an unchanged key', async () => {
      writeRemoteRunConfig("pull: out test-results\ninstall: sh -c 'if [ -f ../deps-ok ]; then exit 0; fi; echo broken-install; exit 5'\n");
      const failed = await run(['run', 'any', 'echo', 'never runs']);
      assert.equal(failed.exitCode, 125, failed.stderr);
      assert.match(failed.stdout, /broken-install/, 'the step\'s own output is shown');
      assert.match(failed.stderr, /the dependencies step failed/);
      assert.ok(!failed.stderr.includes('the first errors'), 'a step that printed no error-looking line gets no summary');
      assert.ok(!failed.stdout.includes('never runs'));
      fs.writeFileSync(path.join(project.runnerDirectory, 'deps-ok'), '');
      const retried = await run(['run', 'any', 'echo', 'now it runs']);
      assert.equal(retried.exitCode, 0, retried.stderr);
      assert.match(retried.stderr, /installing dependencies:/, 'the key had not changed, but the last install failed: it runs again');
      assert.match(retried.stdout, /now it runs/);
      writeRemoteRunConfig(baseRemoteRunConfig);
    });
  });

  describe('a failed dependencies step says why', () => {
    /** A step like a yarn install that fails to build one package: the root cause first, then 80 lines of noise, then the tool's own summary line naming a build log. */
    const failingInstallScript = [
      'echo "starting install"',
      'echo "ERROR: could not resolve dependency foo"',
      'i=0; while [ $i -lt 80 ]; do echo "noise $i"; i=$((i+1)); done',
      'dir=$(mktemp -d)',
      "printf 'gyp info it worked\\nModuleNotFoundError: No module named distutils\\n' > \"$dir/build.log\"",
      'echo "YN0009: sqlite3 could not be built successfully (exit code 1, logs can be found here: $dir/build.log)"',
      '[ -f ../keep-build-log ] || rm -rf "$dir"',
      'exit 1',
      '',
    ].join('\n');

    async function waitForFailedBackgroundJob(): Promise<{ stdout: string; stderr: string }> {
      const submitted = await run(['run', 'any', '--bg', 'echo', 'never runs']);
      assert.equal(submitted.exitCode, 0, submitted.stderr);
      const waited = await run(['wait', readJobId(submitted)]);
      assert.equal(waited.exitCode, 125, waited.stderr);
      return waited;
    }

    it('`wait` shows the FIRST error lines of the step and of the build log it names — not only the last 50 lines, where the cause is not', async () => {
      writeProjectFile(project, 'install.sh', failingInstallScript);
      writeRemoteRunConfig('pull: out test-results\ninstall: sh install.sh\n');
      fs.writeFileSync(path.join(project.runnerDirectory, 'keep-build-log'), '');
      try {
        const waited = await waitForFailedBackgroundJob();
        assert.ok(!waited.stdout.includes('could not resolve dependency'), 'the last 50 lines of the log are noise: the cause is above them');
        assert.match(waited.stderr, /remote-run: the first errors of the dependencies step/);
        assert.match(waited.stderr, /remote-run:   ERROR: could not resolve dependency foo/);
        assert.match(waited.stderr, /remote-run: the build log the tool names, \S+\/build\.log — its first errors:\nremote-run:   ModuleNotFoundError: No module named distutils/);
        assert.ok(!waited.stderr.includes('noise '), 'noise lines are not error lines');
      } finally {
        fs.rmSync(path.join(project.runnerDirectory, 'keep-build-log'), { force: true });
      }
    });

    it('a build log the tool has already removed is named as gone, with the way to get the build output into the log', async () => {
      const waited = await waitForFailedBackgroundJob();
      assert.match(waited.stderr, /remote-run:   ERROR: could not resolve dependency foo/);
      assert.match(waited.stderr, /remote-run: the build log the tool names, \S+\/build\.log, is gone \(the tool removes it when it exits\): run the step again with -e YARN_ENABLE_INLINE_BUILDS=1/);
      fs.rmSync(path.join(project.root, 'install.sh'), { force: true });
      writeRemoteRunConfig(baseRemoteRunConfig);
    });
  });

  describe('the environment', () => {
    it('no variable of this process reaches the runner; `-e` passes one explicitly', async () => {
      const result = await run(['run', 'any', '-e', 'RR_PASSED=yes', `sh -c 'echo "marker=[$RR_MAIN_BOX_MARKER] passed=[$RR_PASSED]"'`], { env: { RR_MAIN_BOX_MARKER: 'leaked' } });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /marker=\[\] passed=\[yes\]/);
    });

    it('`-e PATH=…` puts a tool the runner\'s own PATH lacks within reach of the command AND of the dependencies step (the way docs/remote-run.md gives)', async () => {
      const toolDirectory = path.join(layout.root, 'runner-tools');
      fs.mkdirSync(toolDirectory, { recursive: true });
      fs.writeFileSync(path.join(toolDirectory, 'rr-tool'), '#!/bin/sh\necho "tool ran: $1"\n', { mode: 0o755 });
      const toolPath = `PATH=${toolDirectory}:/usr/bin:/bin`;
      const missing = await run(['run', 'any', 'rr-tool', 'plain']);
      assert.equal(missing.exitCode, 127, 'without it the tool is not found, as on a runner whose PATH lacks nvm');
      writeRemoteRunConfig("pull: out test-results\ninstall: sh -c 'rr-tool install >> ../tool-install.log'\n");
      try {
        writeProjectFile(project, 'yarn.lock', '# lock for the tool path\n');
        const failedStep = await run(['run', 'any', 'true']);
        assert.equal(failedStep.exitCode, 125, 'the dependencies step cannot find it either: «dependencies step failed»');
        const withPath = await run(['run', 'any', '-e', toolPath, 'rr-tool', 'command']);
        assert.equal(withPath.exitCode, 0, withPath.stderr);
        assert.match(withPath.stdout, /tool ran: command/);
        assert.match(fs.readFileSync(path.join(project.runnerDirectory, 'tool-install.log'), 'utf8'), /tool ran: install/, 'the dependencies step found it too');
      } finally {
        writeRemoteRunConfig(baseRemoteRunConfig);
        writeProjectFile(project, 'yarn.lock', '# lock v3\n');
      }
    });
  });
});
