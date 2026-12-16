/**
 * @description The release's entry guard: the gate job's first step in `.github/workflows/publish.yml` ("Release only from main"),
 * run as GitHub runs it (`bash --noprofile --norc -eo pipefail`) on synthetic `GITHUB_EVENT_NAME` / `GITHUB_REF` values. Only the
 * daily schedule or a manual dispatch on exactly `refs/heads/main` may go on — not a tag, another branch, a case variant of `main`
 * (an expression's `!=` ignores case, the shell's does not) or a push. Also: a local `npm version` refuses (the repository's real
 * `preversion` script) and changes nothing — a version bumped outside the workflow never reaches npm.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const repoRoot = path.resolve(__dirname, '..', '..');
const workflowPath = path.join(repoRoot, '.github', 'workflows', 'publish.yml');
const guardStepName = 'Release only from main';
const stepIndent = '      - ';
const runBodyIndent = ' '.repeat(10);
const commandTimeoutMs = 60_000;

/** The `run:` script of the gate job's FIRST step, which must be the guard (nothing is checked out before it). */
function readGuardScript(): string {
  const lines = fs.readFileSync(workflowPath, 'utf8').split('\n');
  const gateStart = lines.indexOf('  gate:');
  assert.notEqual(gateStart, -1, 'publish.yml has no gate job');
  const firstStep = lines.findIndex((line, index) => index > gateStart && line.startsWith(stepIndent));
  assert.equal(lines[firstStep], `${stepIndent}name: ${guardStepName}`, 'the gate job\'s first step is not the entry guard');

  const stepLines: string[] = [];
  for (const line of lines.slice(firstStep + 1)) {
    if (line.startsWith(stepIndent) || /^ {0,7}\S/.test(line)) break;
    stepLines.push(line);
  }
  assert.ok(!stepLines.some((line) => /^ {8}if:/.test(line)), 'the guard must run unconditionally');
  const runStart = stepLines.indexOf('        run: |');
  assert.notEqual(runStart, -1, 'the guard step has no `run: |` script');
  const body = stepLines.slice(runStart + 1);
  return body.map((line) => (line.startsWith(runBodyIndent) ? line.slice(runBodyIndent.length) : line.trim())).join('\n');
}

function runGuard(eventName: string, ref: string): { status: number | null; stdout: string } {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', readGuardScript()], {
    env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: eventName, GITHUB_REF: ref },
    encoding: 'utf8',
    timeout: commandTimeoutMs,
  });
  return { status: result.status, stdout: result.stdout };
}

describe('the release entry guard (publish.yml)', () => {
  test('the daily schedule and a manual dispatch on main go on', () => {
    for (const eventName of ['schedule', 'workflow_dispatch']) {
      const result = runGuard(eventName, 'refs/heads/main');
      assert.equal(result.status, 0, `${eventName}: ${result.stdout}`);
    }
  });

  test('a dispatch on a case variant of main is refused (the shell compares case-sensitively)', () => {
    for (const ref of ['refs/heads/Main', 'refs/heads/MAIN']) {
      const result = runGuard('workflow_dispatch', ref);
      assert.equal(result.status, 1, ref);
      assert.match(result.stdout, /::error::Releases are cut from main only; this run is on 'refs\/heads\/[Mm][Aa][Ii][Nn]'\./);
    }
  });

  test('a dispatch on a tag or on another branch is refused', () => {
    for (const ref of ['refs/tags/v9.9.9', 'refs/heads/feature', 'refs/heads/main-copy', 'refs/pull/1/merge', '']) {
      const result = runGuard('workflow_dispatch', ref);
      assert.equal(result.status, 1, ref);
      assert.match(result.stdout, /::error::Releases are cut from main only/);
    }
  });

  test('any event but the two — a push (of main or of a tag), a pull request, none — is refused, whatever the ref', () => {
    for (const [eventName, ref] of [['push', 'refs/heads/main'], ['push', 'refs/tags/v9.9.9'], ['pull_request', 'refs/heads/main'], ['release', 'refs/heads/main'], ['', 'refs/heads/main']]) {
      const result = runGuard(eventName, ref);
      assert.equal(result.status, 1, `${eventName} ${ref}`);
      assert.match(result.stdout, /::error::A release starts only from the daily schedule or a manual dispatch/);
    }
  });
});

describe('a local npm version', () => {
  let sandbox: string;
  let homeDir: string;
  let repoDir: string;
  const gitEnv = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_AUTHOR_NAME: 'Release Test',
    GIT_AUTHOR_EMAIL: 'release-test@example.invalid',
    GIT_COMMITTER_NAME: 'Release Test',
    GIT_COMMITTER_EMAIL: 'release-test@example.invalid',
    npm_config_cache: path.join(homeDir, '.npm'),
    npm_config_update_notifier: 'false',
  });
  const git = (...args: string[]): string => {
    const result = spawnSync('git', args, { cwd: repoDir, env: gitEnv(), encoding: 'utf8', timeout: commandTimeoutMs });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };

  before(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-npm-version-'));
    homeDir = path.join(sandbox, 'home');
    repoDir = path.join(sandbox, 'repo');
    fs.mkdirSync(homeDir);
    fs.mkdirSync(repoDir);
  });
  after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('refuses through the repository\'s own preversion script and changes nothing: no version, no commit, no tag', () => {
    const realManifest: { scripts: Record<string, string> } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(realManifest.scripts.version, undefined, 'a `version` script would bring back the hand-release path');
    const manifestText = `${JSON.stringify({ name: 'demo-package', version: '3.2.0', private: true, scripts: { preversion: realManifest.scripts.preversion } }, null, 2)}\n`;
    fs.writeFileSync(path.join(repoDir, 'package.json'), manifestText);
    git('init', '-q', '-b', 'main');
    git('add', 'package.json');
    git('commit', '-q', '-m', 'chore: the package');
    const headBefore = git('rev-parse', 'HEAD');

    const result = spawnSync('npm', ['version', 'minor'], { cwd: repoDir, env: gitEnv(), encoding: 'utf8', timeout: commandTimeoutMs });

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /Releases are cut only by the Release to npm workflow from main/);
    assert.equal(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'), manifestText, 'package.json unchanged');
    assert.equal(git('rev-parse', 'HEAD'), headBefore, 'no commit');
    assert.equal(git('tag', '--list'), '', 'no tag');
    assert.equal(git('status', '--porcelain'), '', 'nothing changed in the tree');
  });
});
