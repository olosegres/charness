/**
 * @description Unit coverage for hot-mode worker environment, OpenCode process
 * ownership, and child shutdown signals.
 *
 * The load-bearing concern: in hot mode the worker inherits cwd = projectRoot
 * (nodemon's cwd), so without this injection it would default WORK_ROOT to the
 * Charness checkout and `/bind` would list the wrong folders. These tests
 * pin that the operator's launch dir is propagated, while an explicit
 * WORK_ROOT override still wins and unrelated env is untouched.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildHotWorkerEnv,
  checkIsHotModeSupported,
  checkIsTscWatchReady,
  getUnexpectedHotChildExitCode,
  checkShouldPreStartOpenCode,
  getHotChildShutdownSignal,
  prepareHotOpenCodeServer,
  getHotDataDirRefusal,
} from '../cli/hot';
import {
  checkIsOpenCodeExternalHost,
  clearOpenCodeExternalHostEnv,
  getDefaultOpenCodeOwnershipFilePath,
  getOpenCodeChildEnv,
  openCodeExternalHostEnvName,
  openCodeOwnershipFileEnvName,
  readOpenCodeOwnershipFilePath,
  setOpenCodeOwnershipFileEnv,
} from '../installManager';

const launchCwd = '/home/op/src';

test('hands the worker the supervisor as the local speech engine\'s owner, and nothing when it has none', () => {
  const withOwner = buildHotWorkerEnv({ PATH: '/usr/bin' }, launchCwd, { pid: 4242, startToken: '987654' });
  assert.equal(withOwner.CHARNESS_STT_OWNER_PID, '4242');
  assert.equal(withOwner.CHARNESS_STT_OWNER_START_TOKEN, '987654');

  const withoutOwner = buildHotWorkerEnv({ PATH: '/usr/bin' }, launchCwd);
  assert.equal(withoutOwner.CHARNESS_STT_OWNER_PID, undefined);
  assert.equal(withoutOwner.CHARNESS_STT_OWNER_START_TOKEN, undefined);
});

test('hands the worker the supervisor\'s pid, which the worker records in its lock', () => {
  const env = buildHotWorkerEnv({ PATH: '/usr/bin' }, launchCwd);
  assert.equal(env.CHARNESS_HOT_SUPERVISOR_PID, process.pid.toString());
});

test('injects launchCwd as WORK_ROOT when unset', () => {
  const env = buildHotWorkerEnv({ PATH: '/usr/bin' }, launchCwd);
  assert.equal(env.WORK_ROOT, launchCwd);
});

test('marks the nodemon worker so every OpenCode generation is externally hosted', () => {
  const env = buildHotWorkerEnv({ PATH: '/usr/bin' }, launchCwd);
  assert.equal(env.CHARNESS_HOT_RELOAD, '1');
  // A supervisor that outlives a hot reload may still hand its worker to code that reads the old name.
  assert.equal(env.TELEGRAMCODE_HOT_RELOAD, '1');
});

test('passes the persisted OpenCode ownership file to every worker generation', () => {
  const ownershipFilePath = '/tmp/charness-opencode-process';
  const env = buildHotWorkerEnv(
    { [openCodeOwnershipFileEnvName]: ownershipFilePath },
    launchCwd,
  );
  assert.equal(env[openCodeOwnershipFileEnvName], ownershipFilePath);
});

test('resolves a relative DATA_DIR against the hot worker project root', () => {
  const savedDataDirectory = process.env.DATA_DIR;
  process.env.DATA_DIR = 'relative-data';
  try {
    assert.equal(
      getDefaultOpenCodeOwnershipFilePath('/opt/charness'),
      '/opt/charness/relative-data/.opencode-server-process',
    );
  } finally {
    if (savedDataDirectory === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedDataDirectory;
  }
});

test('strips hot ownership controls from every OpenCode child environment', () => {
  const env = getOpenCodeChildEnv({
    PATH: '/usr/bin',
    [openCodeExternalHostEnvName]: '1',
    [openCodeOwnershipFileEnvName]: '/tmp/owned-process',
    TELEGRAMCODE_HOT_RELOAD: '1',
    TELEGRAMCODE_OPENCODE_PROCESS_FILE: '/tmp/owned-process',
  });
  assert.deepEqual(env, { PATH: '/usr/bin' });
});

test('the hot handshake reads the CHARNESS_* name first and falls back to the TELEGRAMCODE_* one', () => {
  assert.equal(checkIsOpenCodeExternalHost({}), false);
  assert.equal(checkIsOpenCodeExternalHost({ CHARNESS_HOT_RELOAD: '1' }), true);
  assert.equal(
    checkIsOpenCodeExternalHost({ TELEGRAMCODE_HOT_RELOAD: '1' }),
    true,
    'a worker under a supervisor that still runs the pre-rename code',
  );
  assert.equal(checkIsOpenCodeExternalHost({ CHARNESS_HOT_RELOAD: '0', TELEGRAMCODE_HOT_RELOAD: '1' }), false, 'the new name wins');

  assert.equal(readOpenCodeOwnershipFilePath({}), undefined);
  assert.equal(readOpenCodeOwnershipFilePath({ TELEGRAMCODE_OPENCODE_PROCESS_FILE: '/old' }), '/old');
  assert.equal(
    readOpenCodeOwnershipFilePath({ CHARNESS_OPENCODE_PROCESS_FILE: '/new', TELEGRAMCODE_OPENCODE_PROCESS_FILE: '/old' }),
    '/new',
    'the new name wins',
  );
});

test('the supervisor names the ownership file under both names and unmarks itself under both', () => {
  const env: NodeJS.ProcessEnv = { CHARNESS_HOT_RELOAD: '1', TELEGRAMCODE_HOT_RELOAD: '1' };

  clearOpenCodeExternalHostEnv(env);
  setOpenCodeOwnershipFileEnv('/data/owned-process', env);

  assert.equal(env.CHARNESS_HOT_RELOAD, undefined);
  assert.equal(env.TELEGRAMCODE_HOT_RELOAD, undefined);
  assert.equal(env.CHARNESS_OPENCODE_PROCESS_FILE, '/data/owned-process');
  assert.equal(env.TELEGRAMCODE_OPENCODE_PROCESS_FILE, '/data/owned-process');
});

/**
 * The stripped child environment as the OpenCode spawn sites write it: `getOpenCodeChildEnv()` itself, or — for a named
 * ChatGPT login — the same environment with that login's data folder laid over it by `getOpenCodeProfileEnv`.
 */
const strippedOpenCodeEnvSource = String.raw`(?:profile \? getOpenCodeProfileEnv\(getOpenCodeChildEnv\(\), profile\) : )?getOpenCodeChildEnv\(\)`;

test('OpenCode OAuth uses the stripped child environment at its spawn boundary', () => {
  const loginSource = fs.readFileSync(path.join(__dirname, '..', 'agentLogin', 'agentLogin.ts'), 'utf8');
  const functionStart = loginSource.indexOf('async function startOpenCodeOAuthLogin');
  const functionEnd = loginSource.indexOf('\n  async function ', functionStart + 1);
  const functionSource = loginSource.slice(functionStart, functionEnd);
  assert.ok(functionStart >= 0);
  assert.match(functionSource, new RegExp(String.raw`const env\b[^=]* = ${strippedOpenCodeEnvSource};`));
  assert.doesNotMatch(functionSource, /const env\b[^=]* = \{ \.\.\.process\.env \}/);
  assert.match(functionSource, /spawnPty\([\s\S]*?\{[\s\S]*?\benv,\s*\n\s*\}\)/);
  assert.doesNotMatch(functionSource, /spawnPty\([\s\S]*?env:\s*process\.env/);
});

test('OpenCode models uses the stripped child environment at its exec boundary', () => {
  const adapterSource = fs.readFileSync(
    path.join(__dirname, '..', 'adapters', 'openCodeAdapter.ts'),
    'utf8',
  );
  const functionStart = adapterSource.indexOf('async function lookUpModels');
  const functionEnd = adapterSource.indexOf('\nfunction ', functionStart + 1);
  const functionSource = adapterSource.slice(functionStart, functionEnd);
  assert.ok(functionStart >= 0);
  assert.match(
    functionSource,
    new RegExp(String.raw`execFileAsync\([\s\S]*?\{[\s\S]*?env:\s*${strippedOpenCodeEnvSource},[\s\S]*?\}\)`),
  );
  assert.doesNotMatch(functionSource, /execFileAsync\([\s\S]*?env:\s*process\.env/);
});

test('injects launchCwd as WORK_ROOT when set to empty string', () => {
  const env = buildHotWorkerEnv({ WORK_ROOT: '' }, launchCwd);
  assert.equal(env.WORK_ROOT, launchCwd);
});

test('explicit WORK_ROOT override wins over launchCwd', () => {
  const env = buildHotWorkerEnv(
    { WORK_ROOT: '/explicit/override' },
    launchCwd,
  );
  assert.equal(env.WORK_ROOT, '/explicit/override');
});

test('passes through unrelated env vars unchanged', () => {
  const base = { PATH: '/usr/bin', TELEGRAM_BOT_TOKEN: 'secret', HOME: '/home/op' };
  const env = buildHotWorkerEnv(base, launchCwd);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.TELEGRAM_BOT_TOKEN, 'secret');
  assert.equal(env.HOME, '/home/op');
});

test('does not mutate the input env object', () => {
  const base: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
  buildHotWorkerEnv(base, launchCwd);
  assert.equal(base.WORK_ROOT, undefined);
});

test('hot supervisor pre-starts OpenCode 1 only for a data dir that is surely not on OpenCode 2', (context) => {
  const getDataDirectory = (activation: string | null): string => {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-hot-prestart-'));
    context.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));
    if (activation !== null) {
      fs.mkdirSync(path.join(dataDirectory, 'opencode2'));
      fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), activation);
    }
    return dataDirectory;
  };

  assert.equal(checkShouldPreStartOpenCode(getDataDirectory(null)), true);
  assert.equal(checkShouldPreStartOpenCode(getDataDirectory('{"format":2,"openCode":"2.5.1","switchId":"a","signInFirst":[]}')), false);
  // Which version runs is not known: a server of the wrong one must not come up.
  assert.equal(checkShouldPreStartOpenCode(getDataDirectory('{"format":2,')), false);
});

test('hot supervisor starts OpenCode outside the nodemon worker subtree', async () => {
  const events: string[] = [];

  const isReady = await prepareHotOpenCodeServer({
    checkIsInstalled: (toolName) => {
      events.push(`check:${toolName}`);
      return true;
    },
    ensureOpenCodeServer: async () => {
      events.push('ensure');
    },
    stopOpenCodeServer: () => events.push('stop'),
    writeWarning: (message) => events.push(`warning:${message}`),
  });

  assert.equal(isReady, true);
  assert.deepEqual(events, ['check:opencode', 'ensure']);
});

test('hot supervisor leaves OpenCode unavailable when the binary is not installed', async () => {
  let ensureCalls = 0;

  const isReady = await prepareHotOpenCodeServer({
    checkIsInstalled: () => false,
    ensureOpenCodeServer: async () => {
      ensureCalls += 1;
    },
    stopOpenCodeServer: () => {},
    writeWarning: () => {},
  });

  assert.equal(isReady, false);
  assert.equal(ensureCalls, 0);
});

test('hot supervisor keeps the watchers bootable when OpenCode startup fails', async () => {
  const events: string[] = [];

  const isReady = await prepareHotOpenCodeServer({
    checkIsInstalled: () => true,
    ensureOpenCodeServer: async () => {
      throw new Error('port unavailable');
    },
    stopOpenCodeServer: () => events.push('stop'),
    writeWarning: (message) => events.push(`warning:${message}`),
  });

  assert.equal(isReady, false);
  assert.deepEqual(events, [
    'stop',
    'warning:charness hot: OpenCode pre-start failed: port unavailable\n',
  ]);
});

test('hot supervisor asks nodemon to quit gracefully instead of orphaning its worker', () => {
  assert.equal(getHotChildShutdownSignal('nodemon', 'SIGTERM'), 'SIGINT');
  assert.equal(getHotChildShutdownSignal('nodemon', 'SIGHUP'), 'SIGINT');
});

test('hot supervisor preserves the incoming signal for the TypeScript watcher', () => {
  assert.equal(getHotChildShutdownSignal('tsc', 'SIGTERM'), 'SIGTERM');
  assert.equal(getHotChildShutdownSignal('tsc', 'SIGHUP'), 'SIGHUP');
});

test('hot supervisor reports every unexpected child termination as failure', () => {
  assert.equal(getUnexpectedHotChildExitCode(0), 1);
  assert.equal(getUnexpectedHotChildExitCode(null), 1);
  assert.equal(getUnexpectedHotChildExitCode(9), 9);
});

test('hot mode refuses Windows instead of risking an orphaned worker tree', () => {
  assert.equal(checkIsHotModeSupported('win32'), false);
  assert.equal(checkIsHotModeSupported('linux'), true);
  assert.equal(checkIsHotModeSupported('darwin'), true);
});

test('recognizes the TypeScript watch-ready marker before starting nodemon', () => {
  assert.equal(
    checkIsTscWatchReady('Found 0 errors. Watching for file changes.'),
    true,
  );
});

test('does not treat compiler errors or ordinary output as watch readiness', () => {
  assert.equal(checkIsTscWatchReady('Starting compilation in watch mode...'), false);
  assert.equal(checkIsTscWatchReady('Found 1 error.'), false);
  assert.equal(
    checkIsTscWatchReady('Found 1 error. Watching for file changes.'),
    false,
  );
});

test('hot builds never emit broken artifacts that nodemon could restart', () => {
  const tsconfigSource = fs.readFileSync(
    path.join(__dirname, '..', '..', 'tsconfig.json'),
    'utf8',
  );
  assert.match(tsconfigSource, /"noEmitOnError"\s*:\s*true/);
});

test('the refusal of a held data dir tells the operator to remove a record whose holder is on another host once it is gone; a holder here is not', () => {
  const removeHint = 'If it is already gone, remove instance.lock and start again.';
  const lockHolder = { pid: 42, isOnThisHost: false, tokenHash: 'dddddddddddd', configDirectory: null, startedAt: '2026-01-01T00:00:00.000Z' };
  const onAnotherHost = getHotDataDirRefusal('/data/bot', lockHolder);
  assert.match(onAnotherHost, /belongs to the running instance on another host \(its instance\.lock\)/);
  assert.ok(onAnotherHost.includes(removeHint), onAnotherHost);
  const here = getHotDataDirRefusal('/data/bot', { ...lockHolder, isOnThisHost: true });
  assert.match(here, /belongs to the running instance pid 42/);
  assert.ok(!here.includes(removeHint), 'a live holder here is stopped, not removed by hand');
});
