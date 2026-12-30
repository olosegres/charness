/**
 * @description What a bot killed in the middle of a save leaves beside the file (`utils/leftTempFiles.ts`): a copy that can hold a person's or
 * an agent's words, or the key of an account the person has signed out since. The next start removes it from every folder with a file per topic,
 * from the folders of the Claude and OpenCode accounts and of the OpenCode 2 server, and the copies of `state.json` and of the OpenCode server's
 * two files from the data dir itself. What the agents' own programs keep in those folders stays. Outside the data dir (the config folder, the
 * registry of the paired runners, Claude Code's own folder) no lock says that the writer is gone: there the process in the copy's name must be.
 *
 * That the bot does it at its start: `openCodeRestartE2e.test.ts`, the bot that is killed while an answer ends.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { jiraContextDirName, JiraContextLedger } from '../connectors/jira/contextLedger';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { dataDirFs } from '../dataDirFs';
import { openCodeServerCredentialFileName } from '../installManager';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { getOpenCodeV2ActivationPath } from '../openCodeV2/selectOpenCodeVersion';
import { writeFileAtomic } from '../state';
import { createEmptyTodoTopicFile, getTodosDir, TodoStore } from '../todos/store';
import { removeClaudeProfileApiKey, resolveClaudeProfileApiKeyFile, resolveClaudeProfilesRoot, writeClaudeProfileApiKey } from '../utils/claudeProfiles';
import { getRealEnvFilePath } from '../configDirectory';
import { saveInstanceSettingsChange } from '../instanceSettings';
import { getHubFilePaths } from '../runners/hubPaths';
import { clearLeftTempFiles, clearLeftTempFilesOutsideDataDir } from '../utils/leftTempFiles';
import { getOpenCodeAuthFilePath } from '../utils/openCodeAuthLogin';
import { createOpenCodeProfile, removeOpenCodeProfile, writeOpenCodeProfileApiKey } from '../utils/openCodeProfiles';
import { saveShownAnswer } from '../utils/shownAnswerMarks';
import { getTestDataDir } from './testOwnedDirectory';

const dataDir = getTestDataDir();
const words = 'the agent\'s words';
const key = makeTelegramKey(-1001111111111, 77);
const hourMs = 60 * 60 * 1000;
const claudeAccountDir = path.join(resolveClaudeProfilesRoot(dataDir), 'work');
const openCodeAccountDir = path.join(dataDir, 'opencode-profiles', 'work');
const topicFolders = ['shown-answers', 'todos', 'opencode2/prompts', 'opencode2/compactions', 'jira-context'].map((folder) => path.join(dataDir, folder));

/** Write `filePath` as a process did that ran before this one. */
function leave(filePath: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, words);
  const anHourAgo = new Date(Date.now() - hourMs);
  fs.utimesSync(filePath, anHourAgo, anHourAgo);
  return filePath;
}

function listMissing(filePaths: readonly string[]): string[] {
  return filePaths.filter((filePath) => !fs.existsSync(filePath));
}

/** Run `script` in a process that is killed the moment it would rename the temp file over the file; it knows the file's path as `target`. */
function saveAndGetKilled(script: string, target: string): number {
  const killInstead = 'const fs = require(\'node:fs\'); const die = () => process.kill(process.pid, \'SIGKILL\'); fs.renameSync = die; fs.promises.rename = die;';
  const killed = spawnSync(process.execPath, ['--import', 'tsx', '-e', `${killInstead} const target = process.argv[1]; ${script}`, target], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  return killed.pid;
}

const saveServerPassword = 'require(\'./src/configDirFile\').writeJsonFileAtomically(target, { password: \'words\' }, 0o600);';

let namesBefore: string[] = [];

beforeEach(() => { namesBefore = fs.readdirSync(dataDir); });
afterEach(() => {
  mock.restoreAll();
  for (const name of fs.readdirSync(dataDir)) if (!namesBefore.includes(name)) fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
});

describe('the copy a killed bot left is gone after the next start', () => {
  for (const { what, target, script } of [
    { what: 'of a topic\'s file', target: path.join(dataDir, 'shown-answers', 'topic.json'), script: 'require(\'./src/configDirFile\').writeTextFileAtomically(target, \'words\', 0o600);' },
    { what: 'of the bot\'s whole state', target: path.join(dataDir, 'state.json'), script: 'require(\'./src/state\').writeFileAtomic(target, \'words\');' },
    {
      what: 'of a Claude account\'s API key',
      target: resolveClaudeProfileApiKeyFile(claudeAccountDir),
      script: 'require(\'./src/utils/claudeProfiles\').writeClaudeProfileApiKey(require(\'node:path\').dirname(target), \'words\');',
    },
    {
      what: 'of an OpenCode account\'s API key',
      target: getOpenCodeAuthFilePath({ XDG_DATA_HOME: openCodeAccountDir }),
      script: `require('./src/utils/openCodeProfiles').writeOpenCodeProfileApiKey({ id: 'work', provider: 'openai', label: 'Work', dataHome: ${JSON.stringify(openCodeAccountDir)} }, 'words');`,
    },
    // The two below are written while a server is started: the same save, without the server.
    { what: 'of the password of an OpenCode account\'s server', target: path.join(openCodeAccountDir, '.server'), script: saveServerPassword },
    { what: 'of the password of the OpenCode 2 server', target: getOpenCodeV2Store(dataDir).passwordFile, script: saveServerPassword },
    // The same save, of the files a move between the OpenCode versions writes.
    { what: 'of the name of an account in a store', target: path.join(getOpenCodeV2Store(dataDir, 'work').data, 'label'), script: saveServerPassword },
    { what: 'of the provider of an account in a store', target: path.join(getOpenCodeV2Store(dataDir, 'work').data, 'provider'), script: saveServerPassword },
    { what: 'of the file that says OpenCode 2 runs', target: getOpenCodeV2ActivationPath(dataDir), script: saveServerPassword },
  ]) {
    it(what, () => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'in use');
      saveAndGetKilled(script, target);
      const directory = path.dirname(target);
      const left = fs.readdirSync(directory).filter((name) => name.includes(`${path.basename(target)}.`));
      assert.equal(left.length, 1, 'the killed process left one');
      const leftPath = path.join(directory, left[0]);
      assert.match(fs.readFileSync(leftPath, 'utf8'), /words/);
      leave(leftPath);
      clearLeftTempFiles(dataDir);
      assert.deepEqual({ isCopyLeft: fs.existsSync(leftPath), file: fs.readFileSync(target, 'utf8') }, { isCopyLeft: false, file: 'in use' });
    });
  }

  it('of the key of an account the person has signed out or removed since', () => {
    fs.mkdirSync(claudeAccountDir, { recursive: true });
    writeClaudeProfileApiKey(claudeAccountDir, words);
    const openCodeAccount = createOpenCodeProfile(dataDir, 'work', 'Work', 'openai');
    writeOpenCodeProfileApiKey(openCodeAccount, words);
    const files = [resolveClaudeProfileApiKeyFile(claudeAccountDir), getOpenCodeAuthFilePath({ XDG_DATA_HOME: openCodeAccountDir })];
    assert.deepEqual(listMissing(files), []);
    const left = files.map((filePath) => leave(`${filePath}.4242.tmp`));
    removeClaudeProfileApiKey(claudeAccountDir);
    removeOpenCodeProfile(openCodeAccount);
    clearLeftTempFiles(dataDir);
    assert.deepEqual(listMissing([...files, ...left]), [...files, ...left]);
  });

  it('of the OpenCode server\'s credential and process note; the files a running server goes by stay', () => {
    const files = [openCodeServerCredentialFileName, '.opencode-server-process'].map((name) => leave(path.join(dataDir, name)));
    const left = files.map((filePath) => leave(`${filePath}.tmp-4242`));
    clearLeftTempFiles(dataDir);
    assert.deepEqual(listMissing([...files, ...left]), left);
  });

  it('in every folder with a file per topic, whoever wrote it: any pid, this one\'s too, and the random name of older versions', () => {
    for (const [folder, saveOne] of [
      ['shown-answers', () => saveShownAnswer(key, { mark: null, unsentTexts: ['left'] }, { running: '4.17.0', lastRun: '4.17.0' })],
      [path.relative(dataDir, getTodosDir(dataDir)), () => new TodoStore(dataDir).saveTopic(key, createEmptyTodoTopicFile(key))],
      ['opencode2/prompts', () => new OpenCodeV2PromptStore(dataDir).save(key, { records: [], runningChildren: [{ sessionId: 'ses_child', parentSessionId: 'ses_1' }] })],
      ['opencode2/compactions', () => new OpenCodeV2PromptStore(dataDir).saveCompaction(key, { sessionId: 'ses_1', id: 'cmp_1', attempt: 1 })],
      [jiraContextDirName, () => JiraContextLedger.createForDataDir(dataDir).reset('PROJ-1')],
    ] as const) {
      const directory = path.join(dataDir, folder);
      saveOne();
      const [saved, ...others] = fs.readdirSync(directory);
      assert.ok(saved && others.length === 0, `${folder}: the topic's file is there`);
      leave(path.join(directory, saved));
      for (const mark of [process.ppid, process.pid, '0a1b2c3d4e5f']) leave(path.join(directory, `${saved}.${mark}.tmp`));
      clearLeftTempFiles(dataDir);
      assert.deepEqual(fs.readdirSync(directory), [saved], folder);
    }
  });
});

it('a save of the state that fails half way, as on a full disk, leaves no copy and the state as it was', async () => {
  const target = path.join(dataDir, 'state.json');
  fs.writeFileSync(target, 'saved before');
  const open = dataDirFs.promises.open;
  mock.method(dataDirFs.promises, 'open', async (...openArguments: Parameters<typeof open>) => {
    const file = await open(...openArguments);
    mock.method(file, 'writeFile', async () => {
      await file.write('wor');
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });
    return file;
  });
  await assert.rejects(writeFileAtomic(target, words), { code: 'ENOSPC' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'saved before');
  assert.deepEqual(fs.readdirSync(dataDir).filter((name) => name.includes('state.json')), ['state.json']);
});

describe('what stays', () => {
  it('a copy written since this process started: a save may be under way', () => {
    const fresh = [path.join(topicFolders[0], 'topic.json.4242.tmp'), path.join(dataDir, '.state.json.tmp-4242-1700000000000-a1b2c3')];
    for (const filePath of fresh) {
      leave(filePath);
      fs.utimesSync(filePath, new Date(), new Date());
    }
    clearLeftTempFiles(dataDir);
    assert.deepEqual(listMissing(fresh), []);
  });

  it('everything else: other names, other folders, a folder of such a name', () => {
    const kept = [
      'state.json', 'notes.20261224.tmp', '.env.tmp-4242', 'state.json.tmp-4242', '.state.json.tmp-notes', 'projects/topic.json.4242.tmp', 'todos/archive/topic.json.4242.tmp',
      'todos/notes.tmp', 'todos/topic.json.4242.tmp.old', 'todos/folder.4242.tmp/inside',
      // The agents' own programs write there too, and outlive the bot.
      'claude-profiles/work/.claude.json.tmp.4242.1700000000000', 'claude-profiles/work/projects/notes.4242.tmp', 'opencode-profiles/work/opencode/storage/notes.json.4242.tmp',
      'opencode2/stores/default/data/notes.json.4242.tmp',
    ].map((name) => leave(path.join(dataDir, name)));
    const anHourAgo = new Date(Date.now() - hourMs);
    fs.utimesSync(path.join(dataDir, 'todos/folder.4242.tmp'), anHourAgo, anHourAgo);
    const warnings = mock.method(console, 'warn', () => {});
    clearLeftTempFiles(dataDir);
    assert.deepEqual(listMissing(kept), []);
    assert.equal(warnings.mock.callCount(), 0);
  });
});

describe('outside the data dir', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-left-copies-'));
  const configDirectory = path.join(homeDir, '.config', 'charness');
  const envFile = path.join(configDirectory, '.env');
  const runnersDirectory = path.join(configDirectory, 'runners');
  const homeClaudeDirectory = path.join(homeDir, '.claude');
  const places = { envFile, runnersDirectory, homeClaudeDirectory };
  after(() => { fs.rmSync(homeDir, { recursive: true, force: true }); });

  for (const { what, target, script, tempName } of [
    {
      what: 'of the settings',
      target: path.join(configDirectory, 'settings.json'),
      script: `require('./src/instanceSettings').${saveInstanceSettingsChange.name}(target, { defaultEffort: 'high' });`,
    },
    {
      what: 'of the env file with the bot\'s token',
      target: envFile,
      script: `require('./src/legacyMigration').migrateLegacyNames({ homeDir: ${JSON.stringify(homeDir)}, env: {} });`,
      tempName: (pid: number) => `.env.tmp-${pid}`,
    },
    {
      what: 'of the private key every paired runner trusts',
      target: getHubFilePaths(runnersDirectory).hubKey,
      script: 'require(\'./src/runners/hubKey\').readOrCreateHubKeyLocked(require(\'node:path\').dirname(target));',
    },
    {
      what: 'of the logins a person signed out of',
      target: path.join(homeClaudeDirectory, '.credentials.json'),
      script: 'require(\'./src/utils/claudeProfiles\').signOutDefaultClaudeLogin(require(\'node:path\').dirname(target));',
    },
  ]) {
    it(`the copy a killed bot left is gone after the next start: ${what}`, () => {
      fs.rmSync(homeDir, { recursive: true, force: true });
      for (const directory of [runnersDirectory, homeClaudeDirectory]) fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(envFile, 'TELEGRAMCODE_EXAMPLE=1\n');
      // The config folder has moved from its old name, the env file's keys are not renamed yet.
      fs.symlinkSync(configDirectory, path.join(homeDir, '.config', 'telegramcode'));
      fs.writeFileSync(path.join(homeClaudeDirectory, '.credentials.json'), JSON.stringify({ claudeAiOauth: {}, mcpOAuth: { example: 'words' } }));
      const pid = saveAndGetKilled(script, target);
      const leftPath = path.join(path.dirname(target), tempName ? tempName(pid) : `${path.basename(target)}.${pid}.tmp`);
      assert.deepEqual(listMissing([leftPath]), [], 'the killed process left one');
      const anHourAgo = new Date(Date.now() - hourMs);
      fs.utimesSync(leftPath, anHourAgo, anHourAgo);
      const inUse = fs.existsSync(target);
      clearLeftTempFilesOutsideDataDir(places);
      assert.deepEqual({ isCopyLeft: fs.existsSync(leftPath), isFileThere: fs.existsSync(target) }, { isCopyLeft: false, isFileThere: inUse });
    });
  }

  /** One copy of each kind, as the process `pid` leaves them when it is killed. */
  const leaveCopiesOf = (pid: number): string[] => [
    `settings.json.${pid}.tmp`, `stt.json.${pid}.tmp`, `.env.tmp-${pid}`, `runners/paired.json.${pid}.tmp`, `runners/link/abc.json.${pid}.tmp`,
  ].map((name) => leave(path.join(configDirectory, name))).concat(leave(path.join(homeClaudeDirectory, `.credentials.json.${pid}.tmp`)));

  it('a copy whose writer still runs stays: another bot of this account saves there too', () => {
    const { pid: gonePid } = spawnSync(process.execPath, ['-e', '']);
    const [written, left] = [leaveCopiesOf(process.ppid), leaveCopiesOf(gonePid)];
    clearLeftTempFilesOutsideDataDir(places);
    assert.deepEqual(listMissing([...written, ...left]), left);
  });

  it('a copy whose writer had the number this process has now is gone: a container gives the bot the same small one at every start', () => {
    const left = leaveCopiesOf(process.pid);
    clearLeftTempFilesOutsideDataDir(places);
    assert.deepEqual(listMissing(left), left);
  });

  it('what a person or another program keeps there stays, whatever its name looks like', () => {
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    const kept = [
      `.config/charness/runners.json.${pid}.tmp`, `.config/charness/notes.${pid}.tmp`, `.config/charness/other.env.tmp-${pid}`, '.config/charness/.env.tmp-old',
      '.config/charness/.env.before-rename', `.config/charness/settings.json.${pid}.tmp.old`, '.config/charness/runners/hub_ed25519', '.config/charness/runners/notes.tmp',
      `.config/charness/runners/package/charness.${pid}.tmp`, `.claude/settings.json.${pid}.tmp`, `.claude/.credentials.json.tmp.${pid}.1700000000000`,
      `.claude/.credentials.json.${pid}.abc.tmp`, `.claude/projects/.credentials.json.${pid}.tmp`, `.ssh/authorized_keys.${pid}.tmp`,
    ].map((name) => leave(path.join(homeDir, name)));
    clearLeftTempFilesOutsideDataDir(places);
    assert.deepEqual(listMissing(kept), []);
  });

  it('an env file that is a link: its copies are beside the file it points to', () => {
    const target = leave(path.join(homeDir, 'vault', 'charness.env'));
    const link = path.join(homeDir, 'linked.env');
    fs.symlinkSync(target, link);
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    const left = [`${target}.tmp-${pid}`, path.join(homeDir, 'vault', `settings.json.${pid}.tmp`)].map(leave);
    clearLeftTempFilesOutsideDataDir({ ...places, envFile: getRealEnvFilePath({ ENV_FILE: link }) });
    assert.deepEqual(listMissing([target, ...left]), left);
  });
});

it('a folder that cannot be read is told in the log, the others are cleared, and nothing is thrown', () => {
  const left = leave(path.join(dataDir, 'jira-context', 'PROJ-1.json.4242.tmp'));
  // A file where a folder should be.
  for (const folder of ['shown-answers', 'claude-profiles']) leave(path.join(dataDir, folder));
  const warnings = mock.method(console, 'warn', () => {});
  clearLeftTempFiles(dataDir);
  assert.equal(fs.existsSync(left), false);
  assert.equal(warnings.mock.callCount(), 2, 'a folder that is not there yet is no problem');
  for (const [index, folder] of ['shown-answers', 'claude-profiles'].entries()) assert.match(String(warnings.mock.calls[index].arguments[0]), new RegExp(folder));
});
