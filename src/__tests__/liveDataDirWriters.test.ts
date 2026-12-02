/**
 * @description The writers that resolve their file from `DATA_DIR` write nothing into a data dir another running instance holds:
 * the log writers that do so the moment they load (`diagLog.ts`, the output trace), the state store, and the per-topic prefs
 * files of the adapters (OpenCode's model and effort, the tmux Claude's effort). A test or a script started from an agent's shell
 * inherits the live bot's `DATA_DIR`; without the check its diagnostic lines, trace records, state and prefs landed in the live
 * bot's files (and a trace prune deleted the live buckets, a corrupt-looking prefs file was archived away).
 *
 * The test's own `DATA_DIR` (from the global setup) stands in for the live one: an `instance.lock` naming this process's parent
 * makes it "held". Once the lock names this process — the instance itself — the same calls write again: the control that the
 * check, not something else, held them, and that an instance is never kept out of its own data dir.
 * The same holds for the config folder the holder's lock names (`settings.json`, `stt.json`, the migration marker beside it).
 * The test writes and removes that lock itself, so it first refuses a data dir it cannot own: one outside the temp folder, or one
 * that already has a lock (a real instance's, when the file is run without the global setup from a shell that names the bot's).
 *
 * Test case: N/A - Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { appendDiagLog } from '../diagLog';
import { checkIsDataDirHeldByOtherInstance, instanceHoldFileName } from '../instanceLock';
import { flushTraceBufferSyncOnExit, pruneTraceBuckets, setTraceConfig, traceRecvUpdate } from '../outputTrace';
import { StateStore } from '../state';
import { getHourBucketPath, retentionMs } from '../utils/rotatingLogFile';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { clearEffortPref, loadEffortPrefs, saveEffortPref } from '../adapters/claudeCliAdapter';
import { stateFileName } from '../stateFile';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { getTestDataDir, writeLiveInstanceLock } from './testOwnedDirectory';
import { clearHeldDataDirCache, DataDirHeldError, heldDataDirCacheMs } from '../dataDirFs';
import { saveInstanceSettingsChange } from '../instanceSettings';
import { createEmptySttConfig, migrateSttStoredDefaults, saveSttConfig, sttDefaultsMigratedMarkerName } from '../stt/sttSettings';
import { RunLedger, type ScheduleRunRecord } from '../scheduler/runLedger';
import { RotatingJsonlFile } from '../utils/rotatingJsonlFile';
import { createEmptyTodoTopicFile, TodoStore } from '../todos/store';
import { ensureThreadFilesDir, resolveThreadFilesDir } from '../botFileStorage';
import { cleanupMcpTempFiles } from '../mcpConfig';
import { keyToString } from '../sessionKey';

const diagLogFileName = 'agent-diag.log';
const traceFileBase = 'output-trace';
const traceFileExt = 'jsonl';
const oneHourMs = 60 * 60 * 1000;
const openCodeModelPrefsFileName = '.opencode-model-prefs.json';
const openCodeEffortPrefsFileName = '.opencode-effort-prefs.json';
const claudeEffortPrefsFileName = '.claude-effort-prefs.json';
const threadKey = makeTelegramKey(-1001111111111, 7);
const openCodeModelLabel = 'anthropic/claude-opus-4-8';

/** @description An OpenCode adapter with no session whose server reads `setModel` / `setEffort` reach are stubbed. */
function createOpenCodeAdapterWithoutSession(): OpenCodeAdapter {
  const adapter = new OpenCodeAdapter();
  adapter['getAvailableModels'] = async () => [openCodeModelLabel];
  adapter['apiRequest'] = (async (_method: string, urlPath: string) => {
    if (urlPath === '/config/providers') {
      return { providers: [{ id: 'anthropic', models: { 'claude-opus-4-8': { variants: { low: {}, high: {} } } } }] };
    }
    if (urlPath === '/config') return { defaultModel: { providerID: 'anthropic', modelID: 'claude-opus-4-8' } };
    throw new Error(`unexpected apiRequest: ${urlPath}`);
  }) as OpenCodeAdapter['apiRequest'];
  return adapter;
}

/** @description The data dir's entries that are not the lock: what "nothing was written" is compared by. */
function getDataDirEntries(directory: string): string[] {
  return fs.readdirSync(directory).filter((name) => name !== 'instance.lock').sort();
}

/** @description Remove what a test of this file wrote into the shared test data dir. */
function removeEntries(directory: string, names: string[]): void {
  for (const name of fs.readdirSync(directory)) {
    if (names.some((prefix) => name.startsWith(prefix))) fs.rmSync(path.join(directory, name), { force: true });
  }
}

/**
 * @description The test's data dir, refused — before anything in it is touched — unless the test owns it: this file writes and
 * deletes `instance.lock`, `state.json` and the prefs files there.
 */
function getOwnTestDataDir(): string {
  const dataDir = getTestDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

/** @description The trace bucket files in `directory`. */
function getTraceBucketNames(directory: string): string[] {
  return fs.readdirSync(directory).filter((name) => name.startsWith(traceFileBase)).sort();
}

/** @description Write one diagnostic line and one trace record, flushed, as a process that loaded these modules would. */
function writeOneOfEach(marker: string): void {
  appendDiagLog(marker);
  traceRecvUpdate({ updateType: 'message', updateId: 1, chatId: -1001111111111, threadId: 7, preview: marker });
  flushTraceBufferSyncOnExit();
}

test('a data dir another running instance holds gets no diagnostic line, no trace record and no trace prune', { skip: process.platform === 'win32' }, async () => {
  const dataDir = getOwnTestDataDir();
  const diagLogPath = path.join(dataDir, diagLogFileName);
  fs.rmSync(diagLogPath, { force: true });
  for (const name of getTraceBucketNames(dataDir)) fs.rmSync(path.join(dataDir, name), { force: true });
  const nowMs = Date.now();
  // A bucket past the retention window: what a prune deletes.
  const expiredBucketPath = getHourBucketPath(dataDir, traceFileBase, traceFileExt, nowMs - retentionMs - oneHourMs);
  fs.writeFileSync(expiredBucketPath, '{"kind":"recv"}\n');
  const expiredAt = new Date(nowMs - retentionMs - oneHourMs);
  fs.utimesSync(expiredBucketPath, expiredAt, expiredAt);
  setTraceConfig({ allThreads: true, threadKeys: [] });
  try {
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();
    assert.ok(checkIsDataDirHeldByOtherInstance(dataDir), 'the stand-in live data dir reads as held');

    writeOneOfEach('while-held');
    await pruneTraceBuckets(nowMs);

    assert.equal(fs.existsSync(diagLogPath), false, 'no diagnostic line was written');
    assert.deepEqual(getTraceBucketNames(dataDir), [path.basename(expiredBucketPath)], 'no trace record was written and no bucket was pruned');

    // The running instance is this process now (its own lock): it writes into its data dir as before.
    writeLiveInstanceLock(dataDir, process.pid);
    // Re-read now, not after the writers' cache window.
    clearHeldDataDirCache();
    assert.equal(checkIsDataDirHeldByOtherInstance(dataDir), false);

    writeOneOfEach('own-lock');
    await pruneTraceBuckets(nowMs);

    assert.match(fs.readFileSync(diagLogPath, 'utf8'), /own-lock/, 'the instance writes its diagnostic line');
    assert.doesNotMatch(fs.readFileSync(diagLogPath, 'utf8'), /while-held/);
    assert.equal(fs.existsSync(expiredBucketPath), false, 'the instance prunes its trace');
    const currentBucket = getHourBucketPath(dataDir, traceFileBase, traceFileExt, Date.now());
    const traceText = fs.readFileSync(currentBucket, 'utf8');
    assert.match(traceText, /own-lock/, 'the instance writes its trace record');
    assert.doesNotMatch(traceText, /while-held/);
  } finally {
    setTraceConfig({ allThreads: false, threadKeys: [] });
    fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
    fs.rmSync(diagLogPath, { force: true });
    for (const name of getTraceBucketNames(dataDir)) fs.rmSync(path.join(dataDir, name), { force: true });
  }
});

test('a data dir another running instance holds gets no state save and no prefs write, and no state or prefs file is archived from it', { skip: process.platform === 'win32' }, async () => {
  const dataDir = getOwnTestDataDir();
  const ownFiles = [stateFileName, openCodeModelPrefsFileName, openCodeEffortPrefsFileName, claudeEffortPrefsFileName];
  removeEntries(dataDir, ownFiles);
  const store = new StateStore(dataDir);
  await store.init();
  const originalWarn = console.warn;
  try {
    // A prefs file that does not parse: a writer that may own the dir archives it on load.
    // And a state file that does not parse: a store that may own the dir archives it at boot.
    const corruptFileNames = [claudeEffortPrefsFileName, openCodeModelPrefsFileName, openCodeEffortPrefsFileName, stateFileName];
    for (const name of corruptFileNames) fs.writeFileSync(path.join(dataDir, name), '{not json');
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();
    const before = getDataDirEntries(dataDir);
    console.warn = () => {};

    await store.flush();
    await new StateStore(dataDir).init();
    saveEffortPref(threadKey, 'high');
    clearEffortPref(threadKey);
    assert.deepEqual(loadEffortPrefs(), {});
    const openCodeAdapter = createOpenCodeAdapterWithoutSession();
    assert.equal(await openCodeAdapter.setModel(threadKey, openCodeModelLabel), null);
    assert.deepEqual(await openCodeAdapter.setEffort(threadKey, 'high'), { status: 'applied' });

    assert.deepEqual(getDataDirEntries(dataDir), before, 'no state.json, no prefs file, no archived copy');
    for (const name of corruptFileNames) assert.equal(fs.readFileSync(path.join(dataDir, name), 'utf8'), '{not json', `the live ${name} is as it was`);

    // The running instance is this process now (its own lock): it writes, and archives, in its data dir as before.
    writeLiveInstanceLock(dataDir, process.pid);
    clearHeldDataDirCache();
    // The OpenCode ones would only fail the saves below; the Claude one and the state file are the archives' controls.
    fs.rmSync(path.join(dataDir, openCodeModelPrefsFileName));
    fs.rmSync(path.join(dataDir, openCodeEffortPrefsFileName));
    console.warn = originalWarn;
    const silencedError = console.error;
    console.error = () => {};
    try {
      await new StateStore(dataDir).init();
    } finally {
      console.error = silencedError;
    }
    assert.ok(fs.readdirSync(dataDir).some((name) => name.startsWith(`${stateFileName}.corrupted-`)), 'the instance archives its corrupt state at boot');

    await store.flush();
    assert.ok(fs.existsSync(path.join(dataDir, stateFileName)), 'the instance saves its state');
    assert.deepEqual(loadEffortPrefs(), {}, 'the instance archives its corrupt prefs file');
    assert.ok(fs.readdirSync(dataDir).some((name) => name.startsWith(`${claudeEffortPrefsFileName}.corrupted-`)));
    saveEffortPref(threadKey, 'high');
    assert.deepEqual(loadEffortPrefs(), { '-1001111111111:7': 'high' });
    assert.equal(await createOpenCodeAdapterWithoutSession().setModel(threadKey, openCodeModelLabel), null);
    assert.ok(fs.existsSync(path.join(dataDir, openCodeModelPrefsFileName)), 'the instance saves its OpenCode model pick');
    assert.deepEqual(await createOpenCodeAdapterWithoutSession().setEffort(threadKey, 'high'), { status: 'applied' });
    assert.ok(fs.existsSync(path.join(dataDir, openCodeEffortPrefsFileName)), 'the instance saves its OpenCode effort pick');
  } finally {
    console.warn = originalWarn;
    fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
    removeEntries(dataDir, ownFiles);
  }
});

test('a store that loaded its state while another instance held the data dir saves nothing there once that instance is between two locks (a reload, a restart in place); its own instance saves again', { skip: process.platform === 'win32' }, async () => {
  const dataDir = getOwnTestDataDir();
  removeEntries(dataDir, [stateFileName]);
  const statePath = path.join(dataDir, stateFileName);
  const originalWarn = console.warn;
  try {
    // The live instance's state, written compactly: a save by the store would rewrite it indented.
    const liveState = new StateStore(dataDir);
    await liveState.init();
    await liveState.flush();
    const liveStateText = JSON.stringify(JSON.parse(fs.readFileSync(statePath, 'utf8')));
    fs.writeFileSync(statePath, liveStateText);
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();
    console.warn = () => {};
    const store = new StateStore(dataDir);
    await store.init();

    // The holder's worker reloads: its lock is gone for a moment, and the guard's cache has long expired.
    fs.rmSync(path.join(dataDir, 'instance.lock'));
    await new Promise((resolve) => setTimeout(resolve, heldDataDirCacheMs * 2));
    await store.flush();

    assert.equal(fs.readFileSync(statePath, 'utf8'), liveStateText, 'the live state.json is as it was');

    // This process takes the lock itself: the earlier refusal ends.
    writeLiveInstanceLock(dataDir, process.pid);
    await store.flush();
    assert.notEqual(fs.readFileSync(statePath, 'utf8'), liveStateText, 'the instance saves its state');
  } finally {
    console.warn = originalWarn;
    fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
    clearHeldDataDirCache();
    removeEntries(dataDir, [stateFileName]);
  }
});

test('a data dir another running instance holds gets no request or run history line, no todo list, no file intake folder and no MCP temp file change; its own instance writes them all', { skip: process.platform === 'win32' }, async () => {
  const dataDir = getOwnTestDataDir();
  const ownEntries = ['requests.jsonl', 'scheduler-runs.jsonl', 'todos', 'files', 'tmp'];
  removeEntries(dataDir, ownEntries);
  const mcpTempDir = path.join(dataDir, 'tmp');
  const mcpTempFile = path.join(mcpTempDir, `mcp-${keyToString(threadKey)}-group.json`);
  const runRecord: ScheduleRunRecord = { runId: 'run-1', jobId: 'schedule-1', threadKey: keyToString(threadKey), firedAt: 1, kind: 'on-time' };
  /** Every writer once: true for each one that reported its write as done. */
  const writeWithEach = async (): Promise<Record<string, boolean>> => {
    new RunLedger(path.join(dataDir, 'scheduler-runs.jsonl')).append(runRecord);
    const isRequestLineWritten = new RotatingJsonlFile(path.join(dataDir, 'requests.jsonl'), 1024 * 1024).append({ id: 'request-1' });
    const isTodoListSaved = await Promise.resolve()
      .then(() => new TodoStore(dataDir).saveTopic(threadKey, createEmptyTodoTopicFile(threadKey)))
      .then(() => true, () => false);
    const isIntakeFolderMade = await ensureThreadFilesDir(dataDir, threadKey).then(() => true, () => false);
    cleanupMcpTempFiles({ dataDir, key: threadKey });
    return { isRequestLineWritten, isTodoListSaved, isIntakeFolderMade };
  };
  const originalWarn = console.warn;
  try {
    fs.mkdirSync(mcpTempDir, { recursive: true });
    fs.writeFileSync(mcpTempFile, '{}');
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();
    const before = getDataDirEntries(dataDir);
    console.warn = () => {};

    assert.deepEqual(await writeWithEach(), { isRequestLineWritten: false, isTodoListSaved: false, isIntakeFolderMade: false });
    assert.deepEqual(getDataDirEntries(dataDir), before, 'no history file, no todo folder, no intake folder');
    assert.ok(fs.existsSync(mcpTempFile), 'the running instance\'s MCP temp file is left in place');

    // The instance itself: its own lock.
    writeLiveInstanceLock(dataDir, process.pid);
    clearHeldDataDirCache();
    console.warn = originalWarn;
    assert.deepEqual(await writeWithEach(), { isRequestLineWritten: true, isTodoListSaved: true, isIntakeFolderMade: true });
    assert.match(fs.readFileSync(path.join(dataDir, 'scheduler-runs.jsonl'), 'utf8'), /schedule-1/, 'the run ledger line');
    assert.ok(fs.existsSync(path.join(dataDir, 'todos')), 'the todo list');
    assert.ok(fs.existsSync(resolveThreadFilesDir(dataDir, threadKey)), 'the intake folder');
    assert.equal(fs.existsSync(mcpTempFile), false, 'the instance removes its MCP temp file');
  } finally {
    console.warn = originalWarn;
    fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
    clearHeldDataDirCache();
    for (const name of ownEntries) fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
  }
});

/** @description Every file in `directory` with its content. */
function readFolderSnapshot(directory: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(directory).sort().map((name) => [name, fs.readFileSync(path.join(directory, name), 'utf8')]));
}

test('the config folder the running instance holding this data dir names in its lock gets no settings, voice settings or migration marker; another folder, an older lock and the instance itself do', { skip: process.platform === 'win32' }, () => {
  const dataDir = getOwnTestDataDir();
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'live-config-dir-'));
  try {
    // The lock names the folder as the instance resolved it: its real path.
    const liveConfigDir = path.join(fs.realpathSync(configRoot), 'live');
    fs.mkdirSync(liveConfigDir);
    const otherConfigDir = path.join(configRoot, 'other');
    const settingsFile = path.join(liveConfigDir, 'settings.json');
    const sttFile = path.join(liveConfigDir, 'stt.json');
    fs.writeFileSync(settingsFile, '{"defaultEffort":"high"}\n');
    // An earlier build's file: the migration would drop its 15 and write the marker.
    fs.writeFileSync(sttFile, JSON.stringify({ engines: [{ id: 'g', kind: 'gigaam' }], language: null, gigaam: { idleMinutes: 15, workers: 4 } }));
    const liveFolderBefore = readFolderSnapshot(liveConfigDir);

    writeLiveInstanceLock(dataDir, process.ppid, undefined, liveConfigDir);
    clearHeldDataDirCache();
    assert.equal(saveInstanceSettingsChange(settingsFile, { defaultEffort: 'low' }), 'EDATADIRHELD');
    assert.throws(() => saveSttConfig(sttFile, createEmptySttConfig()), DataDirHeldError);
    assert.deepEqual(migrateSttStoredDefaults(sttFile), { status: 'writeFailed', error: 'EDATADIRHELD' });
    assert.deepEqual(readFolderSnapshot(liveConfigDir), liveFolderBefore, 'the live config folder is as it was');

    assert.equal(saveInstanceSettingsChange(path.join(otherConfigDir, 'settings.json'), { defaultEffort: 'low' }), null, 'another folder');
    saveSttConfig(path.join(otherConfigDir, 'stt.json'), createEmptySttConfig());
    assert.deepEqual(fs.readdirSync(otherConfigDir).sort(), ['settings.json', sttDefaultsMigratedMarkerName, 'stt.json']);

    writeLiveInstanceLock(dataDir, process.ppid);
    assert.equal(saveInstanceSettingsChange(settingsFile, { defaultEffort: 'low' }), null, 'a lock that names no config folder');

    writeLiveInstanceLock(dataDir, process.pid, undefined, liveConfigDir);
    assert.deepEqual(migrateSttStoredDefaults(sttFile), { status: 'migrated', isIdleMinutesDropped: true }, 'the instance itself');
    assert.ok(fs.existsSync(path.join(liveConfigDir, sttDefaultsMigratedMarkerName)));
  } finally {
    fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
    clearHeldDataDirCache();
    fs.rmSync(configRoot, { recursive: true, force: true });
  }
});

test('the config folder is compared as a real path on both sides: a lock that records a symlink to the folder refuses a save into it', { skip: process.platform === 'win32' }, () => {
  const dataDir = getOwnTestDataDir();
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'live-config-link-'));
  try {
    const liveConfigDir = path.join(fs.realpathSync(configRoot), 'live');
    fs.mkdirSync(liveConfigDir);
    const linkToLiveConfigDir = path.join(configRoot, 'link');
    fs.symlinkSync(liveConfigDir, linkToLiveConfigDir);
    writeLiveInstanceLock(dataDir, process.ppid, undefined, linkToLiveConfigDir);
    clearHeldDataDirCache();
    assert.equal(saveInstanceSettingsChange(path.join(liveConfigDir, 'settings.json'), { defaultEffort: 'low' }), 'EDATADIRHELD');
    assert.deepEqual(fs.readdirSync(liveConfigDir), [], 'nothing written');
  } finally {
    fs.rmSync(path.join(dataDir, 'instance.lock'), { force: true });
    clearHeldDataDirCache();
    fs.rmSync(configRoot, { recursive: true, force: true });
  }
});

test('a process that holds no data dir saves nothing into the config folder of the live instance its env file names; the live bot saves there while another instance shares the folder', { skip: process.platform === 'win32' }, () => {
  const ownDataDir = getOwnTestDataDir();
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'live-config-shared-'));
  const liveDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-data-dir-'));
  const savedEnvFile = process.env.ENV_FILE;
  try {
    const liveConfigDir = path.join(fs.realpathSync(configRoot), 'live');
    fs.mkdirSync(liveConfigDir);
    // A test or a script started from an agent's shell: it reads the live bot's .env, but set a DATA_DIR of its own.
    process.env.ENV_FILE = path.join(liveConfigDir, '.env');
    fs.writeFileSync(process.env.ENV_FILE, `DATA_DIR=${liveDataDir}\n`);
    const settingsFile = path.join(liveConfigDir, 'settings.json');
    writeLiveInstanceLock(liveDataDir, process.ppid, undefined, liveConfigDir);
    clearHeldDataDirCache();
    const before = readFolderSnapshot(liveConfigDir);
    assert.equal(saveInstanceSettingsChange(settingsFile, { defaultEffort: 'low' }), 'EDATADIRHELD');
    assert.throws(() => saveSttConfig(path.join(liveConfigDir, 'stt.json'), createEmptySttConfig()), DataDirHeldError);
    assert.deepEqual(readFolderSnapshot(liveConfigDir), before, 'the live config folder is as it was');

    // Between two workers the hot supervisor's hold record holds the data dir.
    fs.renameSync(path.join(liveDataDir, 'instance.lock'), path.join(liveDataDir, instanceHoldFileName));
    assert.throws(() => saveSttConfig(path.join(liveConfigDir, 'stt.json'), createEmptySttConfig()), /\(its instance\.hold\)/, 'held by the hold record, named');
    fs.rmSync(path.join(liveDataDir, instanceHoldFileName));

    writeLiveInstanceLock(liveDataDir, process.ppid, undefined, path.join(configRoot, 'moved'));
    assert.equal(saveInstanceSettingsChange(settingsFile, { defaultEffort: 'low' }), null, 'the instance uses another config folder now');
    fs.rmSync(path.join(liveDataDir, 'instance.lock'));
    assert.equal(saveInstanceSettingsChange(settingsFile, { defaultEffort: 'high' }), null, 'no live instance uses the folder');

    // Two instances share the folder (the base .env plus a local override): this process is one of them, holding its own data dir.
    writeLiveInstanceLock(liveDataDir, process.ppid, undefined, liveConfigDir);
    writeLiveInstanceLock(ownDataDir, process.pid, undefined, liveConfigDir);
    clearHeldDataDirCache();
    assert.equal(saveInstanceSettingsChange(settingsFile, { defaultEffort: 'low' }), null, 'the live bot is not refused its own config folder');
    saveSttConfig(path.join(liveConfigDir, 'stt.json'), createEmptySttConfig());
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).defaultEffort, 'low');
  } finally {
    if (savedEnvFile === undefined) delete process.env.ENV_FILE;
    else process.env.ENV_FILE = savedEnvFile;
    fs.rmSync(path.join(ownDataDir, 'instance.lock'), { force: true });
    clearHeldDataDirCache();
    fs.rmSync(configRoot, { recursive: true, force: true });
    fs.rmSync(liveDataDir, { recursive: true, force: true });
  }
});
