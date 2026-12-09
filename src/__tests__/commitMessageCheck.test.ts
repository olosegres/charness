/**
 * @description The commit-message privacy check where it runs: the repo's `.githooks/commit-msg` on a real `git commit` (a message
 * naming an account's folder is refused, the commit not made — a `#` line of a `-m` message too; a clean one goes through), its
 * `.githooks/pre-push` on a real `git push` to a bare remote (a commit made with `--no-verify`, a new branch: refused, the remote
 * unchanged; a deletion passes), and the CLI the Tests workflow runs over a pushed range (`--pushed-range <old head>`: it names
 * the bad commit, never the account; an unknown old head checks HEAD only).
 * The rule itself: `commitMessagePrivacy.test.ts`.
 */

import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const checkoutRoot = path.resolve(__dirname, '..', '..');
const hooksDir = path.join(checkoutRoot, '.githooks');
const tsxCliPath = require.resolve('tsx/cli');
const checkCliPath = path.join(checkoutRoot, 'src', 'release', 'commitMessageCheck.ts');
const commandTimeoutMs = 60_000;
/** A name no real account on a test machine has: the check must never print it. */
const fakeAccountPath = '/bulk/alice-e2e/tmp/charness';

let sandboxDir = '';
let repoDir = '';

function createGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: sandboxDir,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_AUTHOR_NAME: 'Check Test',
    GIT_AUTHOR_EMAIL: 'check-test@example.invalid',
    GIT_COMMITTER_NAME: 'Check Test',
    GIT_COMMITTER_EMAIL: 'check-test@example.invalid',
  };
}

function runGit(args: readonly string[]): { status: number | null; output: string } {
  const result = spawnSync('git', [...args], { cwd: repoDir, env: createGitEnv(), encoding: 'utf8', timeout: commandTimeoutMs });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function commit(message: string): { status: number | null; output: string } {
  fs.writeFileSync(path.join(repoDir, 'file.txt'), `${message}\n${Date.now()}-${Math.random()}\n`);
  assert.equal(runGit(['add', 'file.txt']).status, 0);
  return runGit(['commit', '-q', '-m', message]);
}

function getHeadHash(): string {
  return runGit(['rev-parse', 'HEAD']).output.trim();
}

function runCheck(args: readonly string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [tsxCliPath, checkCliPath, ...args], { cwd: repoDir, env: createGitEnv(), encoding: 'utf8', timeout: commandTimeoutMs });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('the commit-message check: the commit-msg hook and the pushed-range check', () => {
  before(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-commit-msg-'));
    repoDir = path.join(sandboxDir, 'repo');
    fs.mkdirSync(repoDir);
    assert.equal(runGit(['init', '-q', '-b', 'main']).status, 0);
    // What `yarn setup-hooks` does in the repo itself, pointed at this checkout's hooks.
    assert.equal(runGit(['config', 'core.hooksPath', hooksDir]).status, 0);
  });

  after(() => {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('the hook refuses a message that names an account folder: no commit is made, and the name is not printed', () => {
    assert.equal(commit('init: a clean first commit').status, 0);
    const headBefore = getHeadHash();
    const refused = commit(`fix: something\n\nRan with TMPDIR=${fakeAccountPath} exactly.`);
    assert.notEqual(refused.status, 0, refused.output);
    assert.ok(refused.output.includes('line 3: /bulk/<account>/'), refused.output);
    assert.ok(!refused.output.includes('alice-e2e'), 'the account name is not repeated');
    assert.equal(getHeadHash(), headBefore, 'no commit was made');
  });

  it('the hook checks a `#` line of a `-m` message: git keeps it in the commit', () => {
    const headBefore = getHeadHash();
    const refused = commit(`fix: something\n\n#3 ran with TMPDIR=${fakeAccountPath}`);
    assert.notEqual(refused.status, 0, refused.output);
    assert.ok(refused.output.includes('line 3: /bulk/<account>/'), refused.output);
    assert.equal(getHeadHash(), headBefore, 'no commit was made');
  });

  it('the hook lets a message with placeholders through', () => {
    const accepted = commit('fix: something\n\nRan with TMPDIR=/bulk/<user>/tmp/<project>; examples under /home/user/.');
    assert.equal(accepted.status, 0, accepted.output);
  });

  it('the pushed-range check names the commit whose message names an account folder, and passes a clean range', () => {
    const oldHead = getHeadHash();
    assert.equal(runCheck(['--pushed-range', oldHead]).status, 0, 'an empty range');
    // Committed past the hook, as a commit made elsewhere would arrive.
    assert.equal(runGit(['config', 'core.hooksPath', path.join(sandboxDir, 'no-hooks')]).status, 0);
    try {
      assert.equal(commit('feat: clean one').status, 0);
      assert.equal(commit(`fix: leaky one\n\nsee ${fakeAccountPath}`).status, 0);
      const leakyHash = runGit(['rev-parse', '--short', 'HEAD']).output.trim();
      assert.equal(commit('docs: clean again').status, 0);
      const checked = runCheck(['--pushed-range', oldHead]);
      assert.equal(checked.status, 1, checked.output);
      assert.ok(checked.output.includes(`The message of commit ${leakyHash}`), checked.output);
      assert.ok(!checked.output.includes('alice-e2e'), 'the account name is not repeated');
      assert.equal(runCheck(['--pushed-range', getHeadHash()]).status, 0, 'nothing new since the leaky commit');
    } finally {
      assert.equal(runGit(['config', 'core.hooksPath', hooksDir]).status, 0);
    }
  });

  it('a push with no known old head checks HEAD alone; a wrong call is a usage error', () => {
    const newBranch = runCheck(['--pushed-range', '0000000000000000000000000000000000000000']);
    assert.equal(newBranch.status, 0, newBranch.output);
    assert.ok(newBranch.output.includes('checking HEAD only'), newBranch.output);
    assert.equal(runCheck(['--pushed-range', '']).status, 0, 'a workflow run with no push event');
    const optionLike = runCheck(['--pushed-range', '--output=/tmp/x']);
    assert.equal(optionLike.status, 0, `an old head that is no hash is not handed to git: ${optionLike.output}`);
    assert.ok(optionLike.output.includes('checking HEAD only'), optionLike.output);
    assert.equal(runCheck(['--wrong']).status, 2);
  });
});

describe('the pre-push hook: a push that would publish a message naming an account folder is refused', () => {
  let remoteDir = '';

  function getRemoteHead(branch: string): string {
    const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: remoteDir, env: createGitEnv(), encoding: 'utf8', timeout: commandTimeoutMs });
    return result.stdout.trim();
  }

  before(() => {
    sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-pre-push-'));
    repoDir = path.join(sandboxDir, 'repo');
    remoteDir = path.join(sandboxDir, 'remote.git');
    fs.mkdirSync(repoDir);
    assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remoteDir], { env: createGitEnv(), timeout: commandTimeoutMs }).status, 0);
    assert.equal(runGit(['init', '-q', '-b', 'main']).status, 0);
    assert.equal(runGit(['config', 'core.hooksPath', hooksDir]).status, 0);
    assert.equal(runGit(['remote', 'add', 'origin', remoteDir]).status, 0);
  });

  after(() => {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('a clean push goes through', () => {
    assert.equal(commit('init: clean').status, 0);
    const pushed = runGit(['push', '-q', 'origin', 'main']);
    assert.equal(pushed.status, 0, pushed.output);
    assert.equal(getRemoteHead('main'), getHeadHash());
  });

  it('a commit made past the commit-msg hook (`--no-verify`) is caught at the push: refused, the remote unchanged, no name printed', () => {
    const remoteHeadBefore = getRemoteHead('main');
    fs.writeFileSync(path.join(repoDir, 'file.txt'), 'leaky\n');
    assert.equal(runGit(['add', 'file.txt']).status, 0);
    assert.equal(runGit(['commit', '-q', '--no-verify', '-m', `fix: leaky\n\nsee ${fakeAccountPath}`]).status, 0);
    const leakyHash = runGit(['rev-parse', '--short', 'HEAD']).output.trim();
    const refused = runGit(['push', 'origin', 'main']);
    assert.notEqual(refused.status, 0, refused.output);
    assert.ok(refused.output.includes(`The message of commit ${leakyHash}`), refused.output);
    assert.ok(!refused.output.includes('alice-e2e'), 'the account name is not repeated');
    assert.equal(getRemoteHead('main'), remoteHeadBefore, 'nothing reached the remote');
    // Reworded, it goes through.
    assert.equal(runGit(['commit', '-q', '--amend', '--no-verify', '-m', 'fix: reworded with $TMPDIR']).status, 0);
    assert.equal(runGit(['push', '-q', 'origin', 'main']).status, 0);
  });

  it('a new branch is checked over the commits no remote has yet; deleting a branch pushes no message', () => {
    // History already public with such a message (as an old commit on main is): pushed past every hook.
    fs.writeFileSync(path.join(repoDir, 'file.txt'), 'old leak\n');
    assert.equal(runGit(['add', 'file.txt']).status, 0);
    assert.equal(runGit(['commit', '-q', '--no-verify', '-m', `fix: old leak\n\n${fakeAccountPath}`]).status, 0);
    assert.equal(runGit(['push', '-q', '--no-verify', 'origin', 'main']).status, 0);

    assert.equal(runGit(['checkout', '-q', '-b', 'feature']).status, 0);
    fs.writeFileSync(path.join(repoDir, 'file.txt'), 'feature leaky\n');
    assert.equal(runGit(['add', 'file.txt']).status, 0);
    assert.equal(runGit(['commit', '-q', '--no-verify', '-m', `feat: leaky\n\nin ${fakeAccountPath}`]).status, 0);
    const refused = runGit(['push', 'origin', 'feature']);
    assert.notEqual(refused.status, 0, refused.output);
    assert.equal(getRemoteHead('feature'), '', 'the branch was not created');

    assert.equal(runGit(['commit', '-q', '--amend', '--no-verify', '-m', 'feat: clean']).status, 0);
    assert.equal(runGit(['push', '-q', 'origin', 'feature']).status, 0, 'the new branch goes through once clean: the old leak main already published is not checked again');
    const deleted = runGit(['push', '-q', 'origin', '--delete', 'feature']);
    assert.equal(deleted.status, 0, deleted.output);
    assert.equal(getRemoteHead('feature'), '');
  });
});
