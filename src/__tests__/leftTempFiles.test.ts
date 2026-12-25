/**
 * @description What a bot killed in the middle of a save leaves beside the file (`utils/leftTempFiles.ts`): a copy that can hold a person's or
 * an agent's words. The next start removes it from every folder with a file per topic, and the copies of `state.json` and of the OpenCode
 * server's two files from the data dir itself.
 *
 * That the bot does it at its start: `openCodeRestartE2e.test.ts`, the bot that is killed while an answer ends.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { jiraContextDirName, JiraContextLedger } from '../connectors/jira/contextLedger';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { openCodeServerCredentialFileName } from '../installManager';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { createEmptyTodoTopicFile, getTodosDir, TodoStore } from '../todos/store';
import { clearLeftTempFiles } from '../utils/leftTempFiles';
import { saveShownAnswer } from '../utils/shownAnswerMarks';
import { getTestDataDir } from './testOwnedDirectory';

const dataDir = getTestDataDir();
const words = 'the agent\'s words';
const key = makeTelegramKey(-1001111111111, 77);
const hourMs = 60 * 60 * 1000;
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
function saveAndGetKilled(script: string, target: string): void {
  const killInstead = 'const fs = require(\'node:fs\'); const die = () => process.kill(process.pid, \'SIGKILL\'); fs.renameSync = die; fs.promises.rename = die;';
  const killed = spawnSync(process.execPath, ['--import', 'tsx', '-e', `${killInstead} const target = process.argv[1]; ${script}`, target], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
}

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
  ]) {
    it(what, () => {
      saveAndGetKilled(script, target);
      const directory = path.dirname(target);
      const left = fs.readdirSync(directory).filter((name) => name.includes(`${path.basename(target)}.`));
      assert.equal(left.length, 1, 'the killed process left one');
      const leftPath = path.join(directory, left[0]);
      assert.equal(fs.readFileSync(leftPath, 'utf8'), 'words');
      leave(leftPath);
      clearLeftTempFiles(dataDir);
      assert.equal(fs.existsSync(leftPath), false);
    });
  }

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
    ].map((name) => leave(path.join(dataDir, name)));
    const anHourAgo = new Date(Date.now() - hourMs);
    fs.utimesSync(path.join(dataDir, 'todos/folder.4242.tmp'), anHourAgo, anHourAgo);
    const warnings = mock.method(console, 'warn', () => {});
    clearLeftTempFiles(dataDir);
    assert.deepEqual(listMissing(kept), []);
    assert.equal(warnings.mock.callCount(), 0);
  });
});

it('a folder that cannot be read is told in the log, the others are cleared, and nothing is thrown', () => {
  const left = leave(path.join(dataDir, 'jira-context', 'PROJ-1.json.4242.tmp'));
  // A file where a folder should be.
  leave(path.join(dataDir, 'shown-answers'));
  const warnings = mock.method(console, 'warn', () => {});
  clearLeftTempFiles(dataDir);
  assert.equal(fs.existsSync(left), false);
  assert.equal(warnings.mock.callCount(), 1, 'a folder that is not there yet is no problem');
  assert.match(String(warnings.mock.calls[0].arguments[0]), /shown-answers/);
});
