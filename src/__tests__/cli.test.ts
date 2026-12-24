/**
 * @description End-to-end coverage for the `charness` CLI dispatcher.
 *
 * Spawns the built CLI (`dist/cli.js`) as a subprocess and asserts on stdio
 * + exit code. This catches integration concerns
 * the per-module unit tests miss:
 *
 *   - argv branching (no-arg bot startup vs unknown; removed internal/public
 *     subcommands stay unknown)
 *   - the bot preflight (env load, WORK_ROOT default, lock acquire) runs
 *
 * The bot path is not exercised past preflight — booting the real
 * `startBot()` would try to connect to Telegram. The preflight internals
 * are covered separately by `state.test.ts` and `lock.test.ts`.
 */

import { test, beforeEach, afterEach, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { once } from 'node:events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readUpdatePending, writeUpdatePending } from '../selfUpdate/updatePending';
import { testTimingsEnvName } from '../testTimings';
import { consoleFileBase, consoleFileExt } from '../utils/consoleFileTap';
import { getHourBucketPath } from '../utils/rotatingLogFile';
import { createOwnerGuardScript } from './openCodeOwnershipFixtures';

let tmpRoot: string;
let claudeShim: string;
// Use the built artifact rather than `--import tsx` so the test doesn't
// depend on Node's module resolution finding `tsx` from a tmpdir cwd. The
// `before()` hook guards against running the test against stale output.
const cliPath = path.resolve(__dirname, '..', '..', 'dist', 'cli.js');
const botEntryPath = path.resolve(__dirname, '..', '..', 'dist', 'cli', 'botEntry.js');

/**
 * A Bot API that refuses every token, on loopback: a start that gets past the preflight ends the way a fake token ends it,
 * without the machine reaching Telegram. Its own process, as `spawnSync` blocks this one; it ends with this one, even killed.
 */
const refusingBotApiScript = `
  const server = require('node:http').createServer((request, response) => {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
  });
  server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  ${createOwnerGuardScript(process.pid)}
`;
let refusingBotApi: ChildProcess | null = null;

before(async () => {
  if (!fs.existsSync(cliPath) || !fs.existsSync(botEntryPath)) {
    throw new Error(
      'Built CLI entries are missing. Run `yarn build` before `yarn test`.',
    );
  }
  refusingBotApi = spawn(process.execPath, ['-e', refusingBotApiScript], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [port] = await once(refusingBotApi.stdout!, 'data');
  // Every spawn below inherits this process's environment.
  process.env.TELEGRAM_API_ROOT = `http://127.0.0.1:${String(port).trim()}`;
});

after(() => {
  refusingBotApi?.kill();
});

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-cli-e2e-'));
  // A tiny no-op shim CLAUDE_BIN points at, so no spawned subprocess can
  // ever invoke a real claude on the dev machine.
  claudeShim = path.join(tmpRoot, 'claude-shim');
  fs.writeFileSync(claudeShim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * Helper: spawn the CLI with the given subcommand args and a curated env.
 * Always points CLAUDE_BIN at the shim so we never accidentally invoke a
 * real claude on the dev machine. Always points HOME / DATA_DIR at the tmp
 * dir so the lockfile can't collide with reality.
 */
function runCli(
  args: string[],
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cliPath, ...args], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: tmpRoot,
      ...extraEnv,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function getRegexEscapedCanonicalPath(filePath: string): string {
  // Child cwd can canonicalize symlinked temp roots (/var -> /private/var) on macOS.
  return fs.realpathSync(filePath).replace(/\//g, '\\/');
}

test('unknown subcommand exits 2 with usage', () => {
  const { status, stderr } = runCli(['frobnicate']);
  assert.equal(status, 2);
  assert.match(stderr, /Unknown command: frobnicate/);
  assert.match(stderr, /Usage:/);
});

test('removed `cli` passthrough is an unknown command (exit 2, no claude spawn)', () => {
  const { status, stderr } = runCli(['cli', 'claude']);
  assert.equal(status, 2);
  assert.match(stderr, /Unknown command: cli/);
  assert.match(stderr, /Usage:/);
});

test('removed `bot` worker entry is an unknown command', () => {
  const { status, stderr } = runCli(['bot']);
  assert.equal(status, 2);
  assert.match(stderr, /Unknown command: bot/);
  assert.match(stderr, /Usage:/);
});

test('runners and remote-run are dispatched, load no env file (a project\'s .env cannot repoint them), and say where runners.json belongs', () => {
  // The CLI is run from project folders by agents: the `.env` of a project, read with override like the bot's, would repoint HOME.
  fs.writeFileSync(path.join(tmpRoot, '.env'), `HOME=${path.join(tmpRoot, 'poisoned-home')}\nENV_FILE=${path.join(tmpRoot, 'poisoned.env')}\n`);
  for (const args of [['runners', 'jobs'], ['remote-run', 'ls']]) {
    const jobs = runCli(args);
    assert.equal(jobs.status, 125, args.join(' '));
    assert.ok(jobs.stderr.includes(`${path.join(tmpRoot, '.config', 'charness', 'runners.json')} does not exist`), jobs.stderr);
    assert.ok(!jobs.stderr.includes('poisoned'), 'the project .env was not read');
  }
  const machines = runCli(['runners']);
  assert.equal(machines.status, 0, machines.stderr);
  assert.match(machines.stdout, /^No runners yet\./);
  const help = runCli(['runners', '--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:\n {2}charness runners run <runner\|any> /);
  const bad = runCli(['runners', 'run', 'any', '--frob', 'x']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^runners: unknown option: --frob/);
  assert.match(runCli(['--help']).stderr, /charness runners {10}Runner machines and their jobs/);
  assert.match(runCli(['--help']).stderr, /charness remote-run {7}The old form of `charness runners run`/);
});

test('claude-profiles is dispatched: what it prints reaches stdout and stderr, and its exit code is the process\'s (a hand-over 3, a refused flag 2)', () => {
  // The report itself is `claudeProfilesCli.test.ts` (in-process); here only the built binary's wiring. «default» resets first, so a
  // worker on «work» with no last-run time is cold and handed over — the one code no other command uses.
  const inHours = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString();
  const record = (buckets: unknown[]) => ({ createdAt: '2026-10-01T00:00:00.000Z', loggedIn: true, usage: { fetchedAt: new Date().toISOString(), source: 'api', buckets } });
  fs.writeFileSync(path.join(tmpRoot, 'state.json'), JSON.stringify({
    claudeProfiles: {
      default: record([{ kind: 'session', percent: 20, resetsAt: inHours(1), scopeModel: null }, { kind: 'weekly_all', percent: 70, resetsAt: inHours(48), scopeModel: null }]),
      work: record([{ kind: 'session', percent: 30, resetsAt: inHours(1), scopeModel: null }, { kind: 'weekly_all', percent: 40, resetsAt: inHours(120), scopeModel: null }]),
    },
  }));
  const handOver = runCli(['claude-profiles', '--best', '--current', 'work']);
  assert.equal(handOver.status, 3, handOver.stderr);
  assert.equal(handOver.stdout, '\n', 'the account the pick names, for information: the default profile, an empty line');
  // No bot runs here: no occupancy snapshot, so the CLI says it ranks by limits only, then the hand-over.
  assert.match(handOver.stderr, /^no occupancy snapshot of the bot \(account-load\.json\): ranked by limits only, no places or worker caps\nhand over: work is cold /);
  const bad = runCli(['claude-profiles', '--frob']);
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /unknown option: --frob/);
});

/** A pre-rename install under `tmpRoot`: the old config dir (with an old-named key) and the default data dir. */
function writePreRenameInstall(): { legacyDataDir: string; legacyConfigDir: string; workRoot: string } {
  const legacyDataDir = path.join(tmpRoot, '.telegramCode');
  const legacyConfigDir = path.join(tmpRoot, '.config', 'telegramcode');
  fs.mkdirSync(legacyDataDir);
  fs.writeFileSync(path.join(legacyDataDir, 'state.json'), '{}');
  fs.mkdirSync(legacyConfigDir, { recursive: true });
  fs.writeFileSync(path.join(legacyConfigDir, '.env'), 'CLI_TEST_LEGACY_CONFIG=1\nTELEGRAMCODE_CLI_TEST=1\n');
  const workRoot = path.join(tmpRoot, 'work');
  fs.mkdirSync(workRoot);
  return { legacyDataDir, legacyConfigDir, workRoot };
}

/** What the start needs to get past the lock and into the bot, which then fails fast on the fake token. */
function runPastTheLock(entryPath: string, workRoot: string, extraEnv: Record<string, string> = {}): { status: number | null; stderr: string } {
  // The old voice keys would make the child announce its own (unrelated) deprecation and write a stt.json; the suite's own
  // ENV_FILE would make it an isolated instance, which reads only that file and migrates nothing.
  const { GROQ_API_KEY: _groqApiKey, OPENAI_API_KEY: _openAiApiKey, ENV_FILE: _suiteEnvFile, ...inheritedEnv } = process.env;
  const r = spawnSync(process.execPath, [entryPath], {
    env: {
      ...inheritedEnv,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: '',
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '-100',
      WORK_ROOT: workRoot,
      ...extraEnv,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { status: r.status, stderr: r.stderr };
}

test('a cold start moves a pre-rename install once, says what it did in the bot log, and stays silent after', () => {
  const { legacyDataDir, legacyConfigDir, workRoot } = writePreRenameInstall();

  const first = runPastTheLock(cliPath, workRoot);

  const migrateLines = first.stderr.split('\n').filter((line) => line.startsWith('[migrate]'));
  assert.equal(migrateLines.length, 3, first.stderr);
  assert.match(migrateLines[0], /moved ~\/\.config\/telegramcode to ~\/\.config\/charness/);
  assert.match(migrateLines[1], /renamed 1 key\(s\) TELEGRAMCODE_\* to CHARNESS_\* in ~\/\.config\/charness\/\.env \(TELEGRAMCODE_CLI_TEST\)/);
  assert.match(migrateLines[2], /moved ~\/\.telegramCode to ~\/\.charness/);
  assert.doesNotMatch(first.stderr, /deprecated/, 'what the migration fixed is not announced as deprecated');

  const canonicalDataDir = path.join(tmpRoot, '.charness');
  assert.equal(fs.readlinkSync(legacyDataDir), '.charness');
  assert.equal(fs.readlinkSync(legacyConfigDir), 'charness');
  assert.equal(fs.readFileSync(path.join(canonicalDataDir, 'state.json'), 'utf8').startsWith('{'), true);
  assert.equal(
    fs.readFileSync(path.join(tmpRoot, '.config', 'charness', '.env'), 'utf8'),
    'CLI_TEST_LEGACY_CONFIG=1\nCHARNESS_CLI_TEST=1\n',
  );
  const logFile = fs.readdirSync(canonicalDataDir).find((name) => name.startsWith('bot-console-'));
  assert.ok(logFile, 'the console tee kept writing, now into the moved dir');
  assert.match(fs.readFileSync(path.join(canonicalDataDir, logFile), 'utf8'), /\[migrate\] moved ~\/\.telegramCode to ~\/\.charness/);
  assert.equal(fs.existsSync(path.join(canonicalDataDir, 'instance.lock')), false, 'the lock the migration ran under is released at exit');

  const second = runPastTheLock(cliPath, workRoot);

  assert.doesNotMatch(second.stderr, /\[migrate\]|deprecated/, 'a second start finds nothing to do');
});

test('a CHARNESS_TEST_TIMINGS with an unknown key stops the start before the bot connects, naming the key', () => {
  const workRoot = path.join(tmpRoot, 'work');
  fs.mkdirSync(workRoot);
  // No token either: were the check missing, the start would still stop there and never reach Telegram.
  const { status, stderr } = runPastTheLock(cliPath, workRoot, { TELEGRAM_BOT_TOKEN: '', [testTimingsEnvName]: '{"telegramSendIntervalMS":200}' });

  assert.equal(status, 1);
  const timingsErrors = stderr.split('\n').filter((line) => line.startsWith(`[startup] ${testTimingsEnvName}`));
  assert.equal(timingsErrors.length, 1, stderr);
  assert.match(timingsErrors[0], /telegramSendIntervalMS/, 'the misspelt key is named');
});

test('a hot worker reload does not migrate; it announces what the old names still cost', () => {
  const { legacyDataDir, legacyConfigDir, workRoot } = writePreRenameInstall();

  const { stderr } = runPastTheLock(botEntryPath, workRoot);

  assert.doesNotMatch(stderr, /\[migrate\]/);
  assert.equal(fs.lstatSync(legacyDataDir).isDirectory(), true, 'the supervisor and the agents still hold this dir');
  assert.equal(fs.lstatSync(legacyConfigDir).isDirectory(), true);
  assert.equal(fs.existsSync(path.join(tmpRoot, '.charness')), false);
  const deprecations = stderr.split('\n').filter((line) => line.startsWith('[deprecated]'));
  assert.equal(deprecations.filter((line) => line.includes('~/.telegramCode is deprecated')).length, 1, stderr);
  assert.equal(deprecations.filter((line) => line.includes('~/.config/telegramcode is deprecated')).length, 1, stderr);
});

test('a fresh install uses ~/.charness and ~/.config/charness without any deprecation notice', () => {
  fs.mkdirSync(path.join(tmpRoot, '.config', 'charness'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, '.config', 'charness', '.env'), 'CLI_TEST_FRESH_CONFIG=1\n');
  const workRoot = path.join(tmpRoot, 'work');
  fs.mkdirSync(workRoot);

  const { stderr } = runPastTheLock(cliPath, workRoot);

  assert.doesNotMatch(stderr, /deprecated/);
  const defaultDataDir = path.join(tmpRoot, '.charness');
  assert.ok(
    fs.readdirSync(defaultDataDir).some((name) => name.startsWith(`${consoleFileBase}-`)),
    'the lock and the console tee are in the default data dir',
  );
});

test('internal hot worker entry invokes the shared runBot preflight', () => {
  const missingWorkRoot = path.join(tmpRoot, 'missing-work-root');
  const result = spawnSync(process.execPath, [botEntryPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: path.join(tmpRoot, 'data'),
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      WORK_ROOT: missingWorkRoot,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 5_000,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /WORK_ROOT does not exist or is not a directory/);
});

test('--help prints usage and exits 0', () => {
  const { status, stderr } = runCli(['--help']);
  assert.equal(status, 0);
  assert.match(stderr, /Usage:/);
  // The removed passthrough must not be advertised any more.
  assert.doesNotMatch(stderr, /cli claude/);
  assert.doesNotMatch(stderr, /(?:charness|telegramcode) bot/);
  // The usage names the command and the config location users are meant to see.
  assert.match(stderr, /^ {2}charness {2,}Start the bot/m);
  assert.match(stderr, /~\/\.config\/charness\/\.env/);
  assert.doesNotMatch(stderr, /telegramcode/);
  // `claude-profiles`: the resume flags, and what a hand-over does to --best (a script reads the exit code, not the stderr line).
  assert.match(stderr, /--current <name> \[--stopped-by-limit\] \[--last-run-ended-at <ISO>\]\n\s+\[--resume-session <session-id>\] for a resumed worker; a hand-over \(ask again for a\n\s+NEW worker\) makes --best exit 3; an OpenCode model or role exit 4; this\n\s+conversation's workers busy or every account busy exit 1/);
});

test('--version prints the package version to stdout and exits 0', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'),
  );
  for (const flag of ['--version', '-v', 'version']) {
    const { status, stdout } = runCli([flag]);
    assert.equal(status, 0, `exit code for ${flag}`);
    assert.equal(stdout.trim(), pkg.version, `stdout for ${flag}`);
  }
});

test('runBot uses $PWD as WORK_ROOT when unset and proceeds past preflight', () => {
  // Use a fake telegram token so the bot can't actually start polling — it'll
  // fail at the Telegram API call. That's fine: we only care that the
  // preflight (env load, WORK_ROOT default, lock acquire) happened.
  const projectDir = fs.mkdtempSync(path.join(tmpRoot, 'project-'));

  const r = spawnSync(process.execPath, [cliPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: path.join(tmpRoot, 'data'),
      // Required envs the bot reads — kept fake so it can't talk to Telegram.
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '-100',
      // Unset WORK_ROOT so the default kicks in.
      WORK_ROOT: undefined as unknown as string,
    },
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 10_000,
  });

  // The normal wrapper path uses the current directory as the project parent.
  assert.match(
    r.stderr,
    new RegExp(
      `Using \\$PWD as WORK_ROOT: ${getRegexEscapedCanonicalPath(projectDir)}`,
    ),
  );
});

test('runBot exits 1 when WORK_ROOT points at a non-existent directory', () => {
  const bogus = path.join(tmpRoot, 'does-not-exist');
  const r = spawnSync(process.execPath, [cliPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: path.join(tmpRoot, 'data'),
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '-100',
      WORK_ROOT: bogus,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /WORK_ROOT does not exist or is not a directory/);
  assert.match(r.stderr, new RegExp(bogus.replace(/\//g, '\\/')));
});

test('runBot refuses to start when a foreign lockfile holds the data dir', () => {
  // Plant a lockfile naming pid 1 (init — always alive, never us).
  const dataDir = path.join(tmpRoot, 'data-conflict');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'instance.lock'),
    JSON.stringify({
      pid: 1,
      cwd: '/somewhere-else',
      startedAt: '2026-01-01T00:00:00.000Z',
      tokenHash: 'aaaaaaaaaaaa',
    }),
  );

  const r = spawnSync(process.execPath, [cliPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: dataDir,
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '-100',
      WORK_ROOT: tmpRoot,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 5_000,
  });

  assert.equal(r.status, 1);
  assert.match(r.stderr, /charness is already running/);
  assert.match(r.stderr, /pid:\s+1/);
  assert.match(r.stderr, /cwd:\s+\/somewhere-else/);

  // Foreign lock must survive — we don't delete other holders' files.
  const stillThere = fs.existsSync(path.join(dataDir, 'instance.lock'));
  assert.equal(stillThere, true);
});

test('a start that loses the instance lock writes nothing into the running instance\'s console log', () => {
  // The running instance is this test process: it holds the lock and has an hour bucket of its own.
  const dataDir = path.join(tmpRoot, 'data-console-held');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'instance.lock'),
    JSON.stringify({ pid: process.pid, cwd: '/somewhere-else', startedAt: '2026-01-01T00:00:00.000Z', tokenHash: 'aaaaaaaaaaaa', hostname: os.hostname() }),
  );
  const ownBucket = path.join(dataDir, path.basename(getHourBucketPath(dataDir, consoleFileBase, consoleFileExt, Date.now())));
  fs.writeFileSync(ownBucket, 'the running instance\'s line\n');
  const listConsoleFiles = (): string[] => fs.readdirSync(dataDir).filter((name) => name.startsWith(`${consoleFileBase}-`)).sort();
  const filesBefore = listConsoleFiles();

  const r = spawnSync(process.execPath, [cliPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: dataDir,
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '-100',
      WORK_ROOT: tmpRoot,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 5_000,
  });

  assert.equal(r.status, 1);
  assert.match(r.stderr, /charness is already running/);
  assert.deepEqual(listConsoleFiles(), filesBefore, 'no console bucket appeared');
  assert.equal(fs.readFileSync(ownBucket, 'utf8'), 'the running instance\'s line\n', 'the running instance\'s bucket did not grow');
});

test('a start that loses the instance lock does not count as a boot of a pending update', () => {
  // Two stray starts while a healthy new version runs must not reach the boot limit and roll it back from underneath it.
  const dataDir = path.join(tmpRoot, 'data-pending-conflict');
  fs.mkdirSync(dataDir, { recursive: true });
  // The marker first: once the running instance's lock is there, this process may not write into its data dir.
  writeUpdatePending(dataDir, {
    kind: 'npm',
    status: 'pending',
    from: { version: '3.4.0', commit: null },
    to: { version: '3.5.0', commit: null },
    attempts: 2,
    isUserRequested: false,
  });
  fs.writeFileSync(
    path.join(dataDir, 'instance.lock'),
    JSON.stringify({ pid: 1, cwd: '/somewhere-else', startedAt: '2026-01-01T00:00:00.000Z', tokenHash: 'aaaaaaaaaaaa' }),
  );

  const r = spawnSync(process.execPath, [cliPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: dataDir,
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '-100',
      WORK_ROOT: tmpRoot,
    },
    cwd: tmpRoot,
    encoding: 'utf8',
    timeout: 5_000,
  });

  assert.equal(r.status, 1);
  assert.match(r.stderr, /charness is already running/);
  assert.doesNotMatch(r.stderr, /did not start/, 'no rollback was decided');
  const marker = readUpdatePending(dataDir);
  assert.equal(marker?.status, 'pending');
  assert.equal(marker?.attempts, 2, 'the losing start did not count itself in');
});

test('runBot accepts an empty ALLOWED_GROUP_ID and boots into pairing mode', () => {
  // Auto-pair: leaving ALLOWED_GROUP_ID empty must NOT trip the fatal
  // "ALLOWED_GROUP_ID must be numeric / is required" guard (the pre-auto-pair
  // behavior) — instead the bot boots with no effective group and the startup
  // banner announces pairing mode. Fresh DATA_DIR ⇒ no persisted pairing ⇒
  // pairing mode is the expected state. Fake token ⇒ the bot fails fast after
  // the banner, exactly like the WORK_ROOT-default test above.
  const projectDir = fs.mkdtempSync(path.join(tmpRoot, 'project-'));
  const r = spawnSync(process.execPath, [cliPath], {
    env: {
      ...process.env,
      CLAUDE_BIN: claudeShim,
      HOME: tmpRoot,
      DATA_DIR: path.join(tmpRoot, 'data-pairing'),
      TELEGRAM_BOT_TOKEN: 'fake-token-' + Date.now(),
      ALLOWED_GROUP_ID: '', // empty ⇒ auto-pair mode
      WORK_ROOT: projectDir,
    },
    cwd: projectDir,
    encoding: 'utf8',
    timeout: 10_000,
  });

  const out = r.stdout + r.stderr;
  // The old fatal guard must be gone for the empty case.
  assert.doesNotMatch(out, /ALLOWED_GROUP_ID (must be|is required)/);
  // Startup banner reached and announced pairing mode.
  assert.match(out, /pairing mode/);
});
