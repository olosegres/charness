/**
 * @description `remoteRun/remoteRunCli.ts` in-process, with its io injected: the old form `charness remote-run` — the exit codes of a bad command line (2, with
 * the reason and its short usage), of `help` (0, stdout) and of no arguments at all (2, stderr); the deprecation line every call prints, and the calls it
 * refuses before anything is sent; what a missing, invalid or empty `runners.json` says (125, naming the file and its fields, never a value); and the
 * usage of `charness runners` (the words of a command, the exit codes, jobs beside each other). Nothing here reaches a runner: the commands that do are the
 * flows `remoteRunCommandsE2e.test.ts`, `remoteRunE2e.test.ts`, `remoteRunJobsE2e.test.ts` and `remoteRunLifecycle*E2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { formatNewFormCall } from '../remoteRun/oldForm';
import { createProcessIo, readCurrentRunners, remoteRunUsage, runRemoteRunCli } from '../remoteRun/remoteRunCli';
import { runnersUsage } from '../runners/runnersCli';
import type { CliIo } from '../remoteRun/output';
import { getRunnersConfigPath, resetRunnersConfigCache } from '../remoteRun/runnersConfig';

let homeDir = '';

function createTestIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (text) => out.push(text), stderr: (text) => err.push(text), cwd: homeDir, env: { PATH: process.env.PATH, XDG_CACHE_HOME: path.join(homeDir, 'cache') }, homeDir },
    out,
    err,
  };
}

function writeRunnersFile(content: string): void {
  const filePath = getRunnersConfigPath(homeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe('runRemoteRunCli', () => {
  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-cli-'));
    resetRunnersConfigCache();
  });
  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('`--help` and `help` print the usage on stdout and exit 0', async () => {
    for (const word of ['--help', '-h', 'help']) {
      const { io, out, err } = createTestIo();
      assert.equal(await runRemoteRunCli([word], io), 0);
      assert.equal(out.join(''), remoteRunUsage);
      assert.deepEqual(err, []);
    }
  });

  it('no arguments at all is a usage mistake: the usage on stderr, exit 2', async () => {
    const { io, out, err } = createTestIo();
    assert.equal(await runRemoteRunCli([], io), 2);
    assert.deepEqual(out, []);
    assert.equal(err.join(''), remoteRunUsage);
  });

  it('a bad command line says why, then the usage, and exits 2 — before any runner is looked at', async () => {
    const { io, err } = createTestIo();
    assert.equal(await runRemoteRunCli(['--nope', 'echo', 'x'], io), 2);
    const text = err.join('');
    assert.match(text, /^remote-run: unknown option: --nope/);
    assert.ok(text.endsWith(remoteRunUsage));
    assert.equal(fs.existsSync(getRunnersConfigPath(homeDir)), false);
  });

  it('a command whose words the runner would read again prints ONE note on stderr before anything is looked at; a shell script that is quoted for the user prints none', async () => {
    const wrapped = createTestIo();
    assert.equal(await runRemoteRunCli(['exec', 'nice', '-n', '19', 'bash', '-c', 'cd a && ls'], wrapped.io), 125);
    const note = 'remote-run: the words are joined with spaces and read again on the runner — pass the whole command as one quoted word\n';
    assert.match(wrapped.err[0], /^remote-run: \[deprecated\] /, 'the old form says the new one first');
    assert.equal(wrapped.err[1], note);
    assert.equal(wrapped.err.filter((text) => text === note).length, 1);
    const quoted = createTestIo();
    assert.equal(await runRemoteRunCli(['exec', 'bash', '-c', 'cd a && ls'], quoted.io), 125);
    assert.ok(!quoted.err.join('').includes('read again on the runner'));
  });

  it('the usage says how the words of a command are joined, and what is quoted for the user', () => {
    assert.match(runnersUsage, /The words are joined with spaces and read again by the runner's shell: pass a whole script as ONE quoted word/);
    assert.ok(runnersUsage.includes("`bash -c '<script>'` is quoted for you"));
  });

  it('the usage names every command and the exit codes', () => {
    for (const word of ['charness runners [ls]', 'jobs [<runner>] [--all]', 'status <job id>', 'logs <job id>', 'wait <job id>', 'kill <job id>', 'fetch <job id>', 'exec <runner>', 'clean [<copy name>]', 'short-name <runner>', '--bg', '--needs', '--timeout', '--with-git', 'docs/remote-run.md']) {
      assert.ok(runnersUsage.includes(word), word);
    }
    assert.match(runnersUsage, /125 remote-run failed, 124 timeout, 130\/143\/129 interrupted/);
  });

  it('the old form\'s usage says it is the old form and points to the new one', () => {
    assert.match(remoteRunUsage, /^Usage: `charness remote-run …` is the old form of `charness runners`/);
    assert.ok(remoteRunUsage.includes('charness runners --help'));
  });

  it('the usage tells an agent how a job lives beside others: the three variables of a step, that `exec` has none, and what never to do to the others (`simctl … all`, `killall Simulator`, killing by port) - and where the rest is', () => {
    const section = runnersUsage.slice(runnersUsage.indexOf('Jobs beside each other:'), runnersUsage.indexOf('Exit codes:'));
    assert.ok(section.length > 0, 'a section of its own, before the exit codes');
    for (const word of ['REMOTE_RUN_PORT_BASE', 'TMPDIR', 'REMOTE_RUN_IOS_SIMULATOR_UDID', '`exec` has none of them', 'xcrun simctl shutdown|erase|delete all', 'never \`booted\`', 'killall Simulator', 'by its pid', 'docs/remote-run.md, «Jobs beside each other»', 'jobs-at-once']) {
      assert.ok(section.includes(word), word);
    }
  });

  it('the usage says an iOS build or a Simulator test always carries --needs ios (an always-on Mac refuses it without a login session, and runs it there with one)', () => {
    assert.match(runnersUsage, /An iOS build or a Simulator test always carries --needs ios: an always-on Mac runs such a job in its\s+login session and refuses it with the reason when there is none/);
  });

  it('without a runners.json: exit 125, naming where the file belongs', async () => {
    const { io, err } = createTestIo();
    assert.equal(await runRemoteRunCli(['ls'], io), 125);
    assert.equal(err.slice(1).join(''), `remote-run: no runners are set up: ${getRunnersConfigPath(homeDir)} does not exist and none is paired (docs/remote-run.md explains how to add one; \`charness runners pair\` pairs one)\n`);
  });

  it('an empty list: exit 125 saying so', async () => {
    writeRunnersFile(JSON.stringify({ runners: [] }));
    const { io, err } = createTestIo();
    assert.equal(await runRemoteRunCli(['ls'], io), 125);
    assert.match(err.join(''), /lists no runners/);
  });

  it('an invalid file: exit 125 with every error naming its field and no value', async () => {
    writeRunnersFile(JSON.stringify({ runners: [{ name: 'Bad Name', ssh: 'user@secret-host.example', workDir: 'relative' }] }));
    const { io, err } = createTestIo();
    assert.equal(await runRemoteRunCli(['ls'], io), 125);
    const text = err.join('');
    assert.match(text, /runners\.json runners\.0\.name:/);
    assert.match(text, /runners\.json runners\.0\.workDir:/);
    assert.ok(!text.includes('secret-host.example'), 'a value of the file is not echoed');
  });
});

describe('the old form `charness remote-run`', () => {
  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-old-'));
    resetRunnersConfigCache();
    writeRunnersFile(JSON.stringify({ runners: [{ name: 'box1', ssh: 'user@127.0.0.1', workDir: '/w' }] }));
  });
  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('every call prints ONE stderr line naming the same call in the new form, then goes on as before (here: the folder is no git project)', async () => {
    const { io, out, err } = createTestIo();
    assert.equal(await runRemoteRunCli(['--bg', 'yarn', 'test'], io), 125);
    assert.deepEqual(out, [], 'stdout is untouched');
    assert.equal(err[0], 'remote-run: [deprecated] `charness remote-run` is the old form — the same call now: charness runners run any --bg yarn test\n');
    assert.match(err[1], /^remote-run: .* is not inside a git working tree/);
  });

  it('the refusals: a lone subcommand-looking word (with job ids or options), `run …`, a runner word — exit 2, nothing loaded past the runners', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['jobs'], /^remote-run: "jobs" is not a command of remote-run, and it was not sent to a runner\.\nThe jobs: charness runners jobs · the machines: charness runners · to run a program called "jobs": charness runners run any jobs\n$/],
      [['cancel', 'box1-12'], /"cancel" is not a command of remote-run/],
      [['list', '--all'], /"list" is not a command of remote-run/],
      // A subcommand-looking word with a job id anywhere after it, or only options and the values of the CLI's own options (`--tail 50`, `--runner mac`).
      [['log', 'box1-223', '--tail', '50'], /"log" is not a command of remote-run/],
      [['tail', 'box1-223', '-n', '50'], /"tail" is not a command of remote-run/],
      [['jobs', '--runner', 'mac'], /"jobs" is not a command of remote-run/],
      [['run', 'mac', 'yarn', 'test'], /^remote-run: "run" is the verb of the new form, which is not this command: charness runners run mac yarn test\n/],
      [['run', 'mac', 'yarn build && yarn test'], /which is not this command: charness runners run mac 'yarn build && yarn test'\n/],
      // Old-form options typed before `run` join the new line after the runner; a bare `run` gets the usage, never a line ending in a space.
      [['--bg', '-e', 'A=a && b', 'run', 'mac', 'yarn', 'test'], /which is not this command: charness runners run mac --bg -e 'A=a && b' yarn test\n/],
      [['run'], /which is not this command: charness runners run <runner\|any> <command…>\n/],
      [['-e', 'A=a && b', 'box1', 'yarn', 'test'], /this was not sent: charness runners run box1 -e 'A=a && b' yarn test\n/],
      // The escape lines keep the runner and the options too: pasted, the call goes where it meant to, with what it meant to send.
      [['--runner', 'studio', '-e', 'A=1', 'box1', 'yarn', 'test'], /\(to run a program called "box1": charness remote-run --runner studio -e A=1 -- box1 yarn test\)\n$/],
      [['exec', '--runner', 'studio', 'box1', 'ls'], /\(to run a program called "box1": charness remote-run exec --runner studio -- box1 ls\)\n$/],
      [['--runner', 'studio', 'exec', 'box1', 'ls'], /\(to run a program called "box1": charness remote-run exec --runner studio -- box1 ls\)\n$/],
      [['--runner', 'studio', '--send', 'x y.txt', 'top', '-b'], /to run a program called "top": charness runners run studio --send 'x y\.txt' top -b\n$/],
      [['--bg', 'run', 'mac', 'yarn', 'test'], /\(to run a program called "run": charness remote-run --bg -- run mac yarn test\)\n$/],
      [['box1', 'yarn', 'test'], /^remote-run: "box1" is a runner word of the new form, so this was not sent: charness runners run box1 yarn test\n\(to run a program called "box1": charness remote-run -- box1 yarn test\)\n$/],
      [['--bg', 'any', 'yarn', 'test'], /this was not sent: charness runners run any --bg yarn test/],
      [['exec', 'box1', 'ls'], /this was not sent: charness runners exec box1 ls\n\(to run a program called "box1": charness remote-run exec -- box1 ls\)/],
    ];
    for (const [argv, refusal] of cases) {
      const { io, err } = createTestIo();
      assert.equal(await runRemoteRunCli(argv, io), 2, argv.join(' '));
      assert.match(err.join(''), refusal, argv.join(' '));
      assert.ok(!err.join('').includes('[deprecated]'), 'a refusal is not also a deprecation');
    }
  });

  it('`--` lifts the refusals, and a word with real arguments is a program to run (the old escape hatch and grammar)', async () => {
    for (const argv of [['--', 'jobs'], ['--', 'box1', 'x'], ['ps', 'aux'], ['top', '-b', '-n', '1'], ['tail', '-n', '100', 'server-output'], ['rm', '-rf', 'dist', 'tmp-1'], ['top', '-e', 'm'], ['exec', '--', 'box1']]) {
      const { io, err } = createTestIo();
      assert.equal(await runRemoteRunCli(argv, io), 125, argv.join(' '));
      assert.match(err[0], /^remote-run: \[deprecated\] /, argv.join(' '));
    }
  });

  it('the new form of each old command', async () => {
    const cases: Array<[string[], string]> = [
      [['ls', '--all'], 'charness runners jobs --all'],
      [['--runner', 'box1', '--timeout', '1h', 'yarn', 'test'], 'charness runners run box1 --timeout 1h yarn test'],
      [['--', '-weird'], 'charness runners run any -- -weird'],
      [['exec', 'ls', '-la'], 'charness runners exec <runner> ls -la'],
      [['--runner', 'box1', 'exec', 'ls'], 'charness runners exec box1 ls'],
      [['echo', 'a b'], "charness runners run any echo 'a b'"],
      [['status', 'box1-12'], 'charness runners status box1-12'],
      // Option values are quoted as the command is: pasted, `&&` in a value must not end the line's command, nor a space split a path.
      [['-e', 'GREETING=a && b', 'yarn', 'test'], "charness runners run any -e 'GREETING=a && b' yarn test"],
      [['--send', 'my notes.txt', '--runner', 'box1', 'yarn', 'test'], "charness runners run box1 --send 'my notes.txt' yarn test"],
    ];
    for (const [argv, newForm] of cases) {
      const { io, err } = createTestIo();
      await runRemoteRunCli(argv, io);
      assert.equal(err[0], `remote-run: [deprecated] \`charness remote-run\` is the old form — the same call now: ${newForm}\n`, argv.join(' '));
    }
  });
});

describe('formatNewFormCall', () => {
  it('a job command\'s line quotes its words too (the lines are made to be pasted)', () => {
    assert.equal(formatNewFormCall(['fetch', 'box1-12 x'], { kind: 'fetch', jobId: 'box1-12 x' }), "charness runners fetch 'box1-12 x'");
    assert.equal(formatNewFormCall(['exec', '--runner', 'a b', 'ls'], { kind: 'exec', runner: 'a b', command: 'ls' }), "charness runners exec 'a b' ls");
  });
});

describe('the runners a look in the middle of a command reads', () => {
  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-cli-'));
    resetRunnersConfigCache();
  });
  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('a runners.json that is half-way through an edit does not end a wait: the list that last loaded is used, and the fixed file is read at once', () => {
    writeRunnersFile(JSON.stringify({ runners: [{ name: 'box1', ssh: 'runner@runner.example', workDir: '/w' }] }));
    assert.deepEqual(readCurrentRunners(homeDir).runners.map((runner) => runner.name), ['box1']);
    writeRunnersFile('{ "runners": [');
    assert.deepEqual(readCurrentRunners(homeDir).runners.map((runner) => runner.name), ['box1'], 'broken for the moment: the last good list');
    writeRunnersFile(JSON.stringify({ runners: [{ name: 'box2', ssh: 'runner@runner.example', workDir: '/w' }] }));
    assert.deepEqual(readCurrentRunners(homeDir).runners.map((runner) => runner.name), ['box2']);
  });

  it('with nothing ever loaded a broken file still stops the caller with its errors', () => {
    writeRunnersFile(JSON.stringify({ runners: [{ name: 'Bad Name', ssh: 'x', workDir: 'relative' }] }));
    assert.throws(() => readCurrentRunners(homeDir), /runners\.json runners\.0\.name:/);
  });
});

describe('createProcessIo', () => {
  it('is the real process: its cwd, environment and home', () => {
    const io = createProcessIo();
    assert.equal(io.cwd, process.cwd());
    assert.equal(io.env, process.env);
    assert.equal(io.homeDir, os.homedir());
  });
});
