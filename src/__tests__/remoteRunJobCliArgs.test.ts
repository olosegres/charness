/**
 * @description `remoteRun/jobCliArgs.ts`: the job verbs of `charness runners`, where positions decide — the runner word comes right after `run` / `exec`,
 * options sit between it and the command, a job verb takes one job id. Options before the runner word are refused with the corrected line, never guessed;
 * `any` is the first runner that fits for `run`, and is passed on for `exec` (which refuses it with the last runner of the project). Every run of these
 * verbs against a runner is in `remoteRunCommandsE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { JobCommand } from '../remoteRun/cliArgs';
import { checkIsJobVerb, parseJobVerbArgs, type JobVerb } from '../remoteRun/jobCliArgs';

function parseOk(verb: JobVerb, words: string[]): JobCommand {
  const parsed = parseJobVerbArgs(verb, words);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.command;
}

function parseError(verb: JobVerb, words: string[]): string {
  const parsed = parseJobVerbArgs(verb, words);
  assert.ok(!parsed.ok, `expected a refusal of ${verb} ${words.join(' ')}`);
  return parsed.error;
}

describe('the job verbs', () => {
  it('are run, exec, jobs, status, logs, wait, kill, fetch and clean — no other word', () => {
    for (const verb of ['run', 'exec', 'jobs', 'status', 'logs', 'wait', 'kill', 'fetch', 'clean']) assert.equal(checkIsJobVerb(verb), true, verb);
    for (const word of ['ls', 'list', 'ps', 'cancel', 'pair', 'yarn']) assert.equal(checkIsJobVerb(word), false, word);
  });
});

describe('run <runner|any> [options] <command…>', () => {
  it('the runner word first, then the options, then every word of the command — no quoting needed', () => {
    const command = parseOk('run', ['mac', '--bg', '--timeout', '90m', '-e', 'A=1', 'yarn', 'test', '--watch=false']);
    assert.equal(command.kind, 'run');
    if (command.kind !== 'run') return;
    assert.equal(command.options.runner, 'mac');
    assert.equal(command.options.isBackground, true);
    assert.equal(command.options.timeoutSeconds, 90 * 60);
    assert.deepEqual(command.options.env, [{ name: 'A', value: '1' }]);
    assert.equal(command.command, 'yarn test --watch=false');
  });

  it('`any` is the first runner that fits (no runner named), with `--needs`', () => {
    const command = parseOk('run', ['any', '--needs', 'ios', 'xcodebuild', 'test']);
    assert.ok(command.kind === 'run' && command.options.runner === null && command.options.needs === 'ios' && command.command === 'xcodebuild test');
  });

  it('a word that looks like a verb is just the command: `run mac jobs` runs a program called jobs', () => {
    const command = parseOk('run', ['mac', 'jobs']);
    assert.ok(command.kind === 'run' && command.command === 'jobs');
  });

  it('a command that starts with "-" goes after --', () => {
    const command = parseOk('run', ['mac', '--', '-weird', 'x']);
    assert.ok(command.kind === 'run' && command.command === '-weird x');
    assert.match(parseError('run', ['mac', '-weird']), /^unknown option: -weird .*after --/);
  });

  it('options before the runner word are refused with the line corrected — never guessed', () => {
    assert.equal(parseError('run', ['--bg', 'mac', 'yarn', 'test']), 'the runner comes right after run: charness runners run mac --bg yarn test');
    assert.equal(parseError('run', ['--bg', 'mac', 'yarn build && yarn test']), "the runner comes right after run: charness runners run mac --bg 'yarn build && yarn test'", 'a word with an operator stays one quoted word: pasted, nothing runs here');
    assert.equal(parseError('run', ['--timeout', '1h', 'mac', 'yarn']), 'the runner comes right after run: charness runners run mac --timeout 1h yarn');
    assert.equal(parseError('run', ['--bg']), 'the runner comes right after run: charness runners run <runner|any> [options] <command…>');
  });

  it('the old `--runner` is not an option of the new form; a missing runner or command says the shape', () => {
    assert.match(parseError('run', ['mac', '--runner', 'box1', 'ls']), /^unknown option: --runner/);
    assert.match(parseError('run', []), /^run needs a runner \(its name or short name, or any\) and a command/);
    assert.equal(parseError('run', ['mac', '--bg']), 'run needs a command after the runner: charness runners run mac [options] <command…>');
  });

  it('a whole script passed as words is read again by the runner\'s shell: the note says so', () => {
    const parsed = parseJobVerbArgs('run', ['mac', 'echo', 'a && b']);
    assert.ok(parsed.ok && parsed.note !== undefined && /read again on the runner/.test(parsed.note));
  });
});

describe('exec <runner> <command…>', () => {
  it('the runner word first — `any` passed on, refused by the command with the project\'s last runner', () => {
    assert.deepEqual(parseOk('exec', ['mac', 'ls', 'build/']), { kind: 'exec', runner: 'mac', command: 'ls build/' });
    assert.deepEqual(parseOk('exec', ['any', 'ls']), { kind: 'exec', runner: 'any', command: 'ls' });
    assert.deepEqual(parseOk('exec', ['mac', '--', '-x']), { kind: 'exec', runner: 'mac', command: '-x' });
  });

  it('an option where the command starts (exec takes none) is refused with the way to run a command that starts with "-"', () => {
    for (const words of [['mac', '--bg', 'ls'], ['mac', '-e', 'FOO=1', 'ls']]) {
      assert.equal(parseError('exec', words), `exec takes no options (${words[1]}: the options are run's); a command that starts with "-" goes after --: charness runners exec mac -- <command…>`, words.join(' '));
    }
  });

  it('no runner, an option in its place, or no command is refused', () => {
    assert.match(parseError('exec', []), /exec needs the runner first/);
    assert.match(parseError('exec', ['--bg', 'mac', 'ls']), /exec needs the runner first/);
    assert.match(parseError('exec', ['mac']), /exec needs a command after the runner/);
  });
});

describe('jobs [<runner>] [--all]', () => {
  it('this project\'s jobs, every project\'s with --all, on every runner or the one named', () => {
    assert.deepEqual(parseOk('jobs', []), { kind: 'jobs', runner: null, isAll: false });
    assert.deepEqual(parseOk('jobs', ['--all']), { kind: 'jobs', runner: null, isAll: true });
    assert.deepEqual(parseOk('jobs', ['mac', '--all']), { kind: 'jobs', runner: 'mac', isAll: true });
    assert.match(parseError('jobs', ['mac', 'box1']), /at most one runner/);
    assert.match(parseError('jobs', ['--mine']), /unknown option for jobs: --mine/);
  });
});

describe('the verbs of one job', () => {
  it('take one job id, of the new form or the old', () => {
    for (const verb of ['status', 'wait', 'kill', 'fetch'] as const) {
      assert.deepEqual(parseOk(verb, ['mac-223']), { kind: verb, jobId: 'mac-223' });
      assert.deepEqual(parseOk(verb, ['box1-ab2cde']), { kind: verb, jobId: 'box1-ab2cde' });
      assert.match(parseError(verb, ['mac']), /"mac" is not a job id \(they look like mac-223\)/);
      assert.match(parseError(verb, ['mac-1', 'mac-2']), /takes one job id/);
      assert.match(parseError(verb, []), /needs a job id/);
    }
  });

  it('logs keeps -f and --tail N', () => {
    assert.deepEqual(parseOk('logs', ['mac-3', '-f', '--tail', '20']), { kind: 'logs', jobId: 'mac-3', isFollow: true, tail: 20 });
  });

  it('clean takes a copy name, or nothing for this project\'s copy', () => {
    assert.deepEqual(parseOk('clean', []), { kind: 'clean', slug: null });
    assert.deepEqual(parseOk('clean', ['myapp-0a1b2c3d4e']), { kind: 'clean', slug: 'myapp-0a1b2c3d4e' });
  });
});
