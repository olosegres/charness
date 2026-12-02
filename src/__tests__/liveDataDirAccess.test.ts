/**
 * @description Every write the bot's code makes goes through `dataDirFs` (`src/dataDirFs.ts`), which refuses one inside a data
 * dir another running instance holds; this file fails when a source file writes with `node:fs` directly, outside the reasoned
 * exemptions below. The scan reads the syntax tree (`fsWriteScanKit.ts`), so no alias, line break, cast or computed key hides a write. A test or a script started from an agent's shell carries the running bot's `DATA_DIR`; a writer that
 * bypasses the accessor puts its records, ledgers, session folders or todo lists into the bot's files (or deletes them).
 *
 * It also proves the accessor itself: a held data dir refuses every kind of write, nested paths included, the instance's own
 * lock and a free folder do not.
 *
 * Test case: N/A - Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearHeldDataDirCache, dataDirFs, DataDirHeldError, checkMayWriteAt } from '../dataDirFs';
import { writeLiveInstanceLock } from './testOwnedDirectory';
import { getDirectFsWrites, readOnlyOpenMarker } from './fsWriteScanKit';

const sourceRoot = path.resolve(__dirname, '..');

/**
 * Files that write with `node:fs` directly ON PURPOSE, each with the reason it is not (or must not be) refused in a held data
 * dir. Nothing else may.
 */
const exemptFiles: Record<string, string> = {
  'dataDirFs.ts': 'the accessor itself',
  'instanceLock.ts': 'the lock: a start takes a free or stale lock and releases only its own; the refusal is decided here',
  'legacyMigration.ts': 'runs under this process\'s own lock at a cold start, through its own injectable FsOps seam',
  'hooks/claudeSkillsRestoreHook.ts': 'runs inside the bot\'s own agents (a Claude Code hook) and writes the skills-restore markers of their conversation on purpose',
  'cli/claudeProfiles.ts': '`charness claude-profiles`, which agents run with the bot\'s DATA_DIR on purpose: its repair of the account folders writes with node:fs',
  'utils/claudeApiCredit.ts': 'an agent\'s `charness claude-profiles credit` records the API credit figure into the running bot\'s data dir on purpose; the bot reads it from there',
  'stt/sttSettings.ts': 'writes the config dir (`~/.config/charness`), never a data dir',
  'selfUpdate/hostLock.ts': 'the host-wide update lock beside the install, never a data dir',
  'selfUpdate/selfCheck.ts': 'a throwaway data dir of its own in the temp folder',
  'release/cli.ts': 'release tooling: writes the checkout',
  'release/updateRunnerLock.ts': 'release tooling: writes the checkout',
  'release/updateShrinkwrap.ts': 'release tooling: writes the checkout',
  'walkthrough/cli.ts': 'dev tooling (not built or shipped): writes its own output folder',
  'walkthrough/recorder.ts': 'dev tooling (not built or shipped): writes its own output folder',
  'walkthrough/renderWalkthrough.ts': 'dev tooling (not built or shipped): writes its own output folder',
};
/** Folders whose files never write a data dir: the runner machine's program, the hub's runner gate, the remote-run CLI. */
const exemptFolders: Record<string, string> = {
  'runnerUtility/': '`charness-runner` on a runner machine: writes that machine\'s install, service and job folders',
  'runners/': 'the hub\'s runner registry and gate, run by sshd as their own processes: `~/.config/charness/runners/`, never a data dir',
  'remoteRun/': '`charness remote-run`, run by agents: loads no env file and never opens the store; writes its job folders',
};

/** @description Every `.ts` source file under `directory`, relative to the source root, tests left out. */
function listSourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listSourceFiles(entryPath);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts') || entry.name.endsWith('.d.ts')) return [];
    return [path.relative(sourceRoot, entryPath)];
  });
}

/** @description Why `relativePath` may write directly, or null. */
function getExemptionReason(relativePath: string): string | null {
  const normalized = relativePath.split(path.sep).join('/');
  if (exemptFiles[normalized]) return exemptFiles[normalized];
  const folder = Object.keys(exemptFolders).find((prefix) => normalized.startsWith(prefix));
  return folder ? exemptFolders[folder] : null;
}

/** @description How many direct writes the scan finds in `source`. */
function countDirectWrites(source: string): number {
  return getDirectFsWrites(source).length;
}

test('the scan finds a direct write in every shape it can take: any alias, a named function, a split call, a computed key, a hand-over', () => {
  const cases: Array<[string, string]> = [
    ["import * as fs from 'node:fs';\nfs.writeFileSync(file, 'x');", 'the namespace'],
    ["import fs from 'fs';\nawait fs.promises.rename(a, b);", 'the default import and its .promises'],
    ["import * as fileSystem from 'node:fs';\nfileSystem.writeFileSync(file, 'x');", 'an alias of the namespace'],
    ["import { promises as fsAsync } from 'fs';\nawait fsAsync.rm(dir, { recursive: true });", 'promises under an alias'],
    ["const nodeFsModule = require('node:fs');\nnodeFsModule.mkdirSync(dir);", 'a require under an alias'],
    ["import * as fsp from 'node:fs/promises';\nawait fsp.appendFile(file, 'x');", 'fs/promises'],
    ["import { appendFileSync as appendLine } from 'node:fs';\nappendLine(file, 'x');", 'a named write function under an alias'],
    ["import { open } from 'node:fs/promises';\nconst handle = await open(file, 'w');", 'a named open that writes'],
    ["import * as fs from 'fs';\nconst fd = fs.openSync(fifo, fs.constants.O_WRONLY);", 'an open with write flags'],
    ["import * as fs from 'fs';\nfs\n  .writeFileSync(file, 'x');", 'a call split across lines'],
    ["import * as fs from 'fs';\nfs['writeFileSync'](file, 'x');", 'a literal computed key'],
    ["import * as fs from 'fs';\nconst name = pick();\nfs[name](file, 'x');", 'a computed key the scan cannot read'],
    ["import * as fs from 'fs';\nconst writer = fs as typeof dataDirFs;", 'a cast hand-over'],
    ["import * as fs from 'fs';\nconst ops = {\n  label: 'x',\n  fsOps: fs\n};", 'the last property of a multi-line object'],
    ["import * as fs from 'fs';\nconst ops = { fs };", 'a shorthand property'],
    ["import * as fs from 'fs';\nwriteJsonFileAtomically(file, value, 0o600, fs);", 'an argument'],
    ["import * as fs from 'fs';\nconst { writeFileSync } = fs;", 'destructured'],
    ["import * as fs from 'fs';\nconst write = fs.writeSync;", 'a write function handed over'],
    ["import * as fs from 'fs';\nfs.lutimesSync(file, now, now);\nfs.ftruncateSync(fd);\nfs.writev(fd, buffers, done);", 'the descriptor and link writes'],
    ["import * as fs from 'fs';\nexport { fs as fsForTests };", 'an export'],
    ["export { writeFileSync } from 'node:fs';", 'a re-export'],
    ["const fs = await import('node:fs');", 'a run-time import'],
    ["require('fs').unlinkSync(file);", 'an inline require'],
    [`import * as fs from 'fs';\nconst text = fs.readFileSync(file, 'utf8'); ${readOnlyOpenMarker}`, 'the read-only open marker on a line with no open'],
  ];
  for (const [source, shape] of cases) assert.ok(countDirectWrites(source) >= 1, `${shape}: ${source}`);
});

test('the scan lets through the accessor, reads, read-only opens, types, strings and comments', () => {
  const cases: Array<[string, string]> = [
    ["import { dataDirFs } from '../dataDirFs';\ndataDirFs.writeFileSync(file, 'x');\nawait dataDirFs.promises.rm(dir);", 'the accessor'],
    ["import * as fs from 'fs';\nconst text = fs.readFileSync(file, 'utf8');\nconst isThere = fs.existsSync(file);\nconst mode = fs.constants.O_RDONLY;", 'reads'],
    ["import * as fs from 'fs';\nconst fd = fs.openSync(file, 'r');\nconst other = fs.openSync(file);", 'read-only opens'],
    ["import { open } from 'node:fs/promises';\nconst handle = await open(filePath, 'r');", 'a named read-only open'],
    [`import * as fs from 'fs';\nconst fd = fs.openSync(root, readFlags); ${readOnlyOpenMarker}`, 'an open with the marker'],
    [`import * as fs from 'fs';\nconst fd = fs.openSync(\n  root,\n  readFlags, ${readOnlyOpenMarker}\n);`, 'a split open with the marker on one of its lines'],
    ["import * as fs from 'fs';\ntype Ops = Pick<typeof fs, 'writeFileSync'>;\nlet stat: fs.Stats;", 'types'],
    ["import * as fs from 'fs';\nconst script = 'fs.writeFileSync(file, \"x\");';", 'a script built as text'],
    ["import * as fs from 'fs';\n// fs.writeFileSync(file, 'x') is what it used to do\n/* fs.rmSync(dir) */", 'comments'],
    ["const store = { fs: 1 };\nstore.fs = 2;\nfunction fs() {}", 'a name that is not the module'],
    ["import * as fs from 'fs';\nconst config = { fs: readConfig() };\nconfig.fs.writeFileSync(file);", 'a property that happens to be called fs'],
  ];
  for (const [source, shape] of cases) assert.deepEqual(getDirectFsWrites(source), [], shape);
});

test('no source file writes with node:fs directly outside the exemptions: every other write goes through dataDirFs', () => {
  const offenders: string[] = [];
  const exemptWithoutWrites: string[] = [];
  for (const relativePath of listSourceFiles(sourceRoot)) {
    const directWrites = getDirectFsWrites(fs.readFileSync(path.join(sourceRoot, relativePath), 'utf8'), relativePath);
    const exemptionReason = getExemptionReason(relativePath);
    if (exemptionReason === null && directWrites.length > 0) offenders.push(`${relativePath}\n    ${directWrites.join('\n    ')}`);
    if (exemptFiles[relativePath.split(path.sep).join('/')] && directWrites.length === 0) exemptWithoutWrites.push(relativePath);
  }
  assert.deepEqual(offenders, [], 'write through dataDirFs (src/dataDirFs.ts), or add a reasoned exemption');
  assert.deepEqual(exemptWithoutWrites, [], 'an exemption of a file that no longer writes directly goes');
});

test('dataDirFs refuses every kind of write inside a data dir another running instance holds, nested paths too; its own lock and a free folder are writable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'data-dir-access-'));
  try {
    const dataDir = path.join(root, 'data');
    const sessionDir = path.join(dataDir, 'json-stream', 'session');
    fs.mkdirSync(sessionDir, { recursive: true });
    const existingFile = path.join(sessionDir, 'question.json');
    fs.writeFileSync(existingFile, '{}');
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();

    const refusedWrites: Array<[string, () => unknown]> = [
      ['writeFileSync', () => dataDirFs.writeFileSync(path.join(dataDir, 'requests.jsonl'), 'x')],
      ['appendFileSync', () => dataDirFs.appendFileSync(existingFile, 'x')],
      ['mkdirSync', () => dataDirFs.mkdirSync(path.join(sessionDir, 'new'), { recursive: true })],
      ['rmSync of a nested folder', () => dataDirFs.rmSync(sessionDir, { recursive: true, force: true })],
      ['rmSync of the data dir itself', () => dataDirFs.rmSync(dataDir, { recursive: true, force: true })],
      ['unlinkSync', () => dataDirFs.unlinkSync(existingFile)],
      ['renameSync into it', () => dataDirFs.renameSync(path.join(root, 'outside'), path.join(dataDir, 'moved'))],
      ['symlinkSync', () => dataDirFs.symlinkSync(root, path.join(dataDir, 'link'))],
      ['chmodSync', () => dataDirFs.chmodSync(existingFile, 0o600)],
      ['openSync', () => dataDirFs.openSync(existingFile, 'a')],
    ];
    for (const [name, write] of refusedWrites) assert.throws(write, DataDirHeldError, name);
    await assert.rejects(dataDirFs.promises.writeFile(path.join(dataDir, 'todos.json'), 'x'), DataDirHeldError);
    await assert.rejects(dataDirFs.promises.rm(sessionDir, { recursive: true }), DataDirHeldError);
    await assert.rejects(dataDirFs.promises.mkdir(path.join(dataDir, 'files'), { recursive: true }), DataDirHeldError);
    const unlinkError = await new Promise<NodeJS.ErrnoException | null>((resolve) => dataDirFs.unlink(existingFile, resolve));
    assert.ok(unlinkError instanceof DataDirHeldError, 'a callback write gets the refusal as its error');
    assert.equal(checkMayWriteAt(existingFile), false);
    assert.equal(fs.readFileSync(existingFile, 'utf8'), '{}', 'the file is as it was');
    assert.deepEqual(fs.readdirSync(dataDir).sort(), ['instance.lock', 'json-stream'], 'nothing appeared in the held data dir');
    assert.equal(checkMayWriteAt(path.join(root, 'outside')), true, 'a folder beside the data dir is anyone\'s');

    // The instance itself: its own lock.
    writeLiveInstanceLock(dataDir, process.pid);
    clearHeldDataDirCache();
    dataDirFs.appendFileSync(existingFile, 'x');
    dataDirFs.rmSync(sessionDir, { recursive: true, force: true });
    await dataDirFs.promises.writeFile(path.join(dataDir, 'todos.json'), 'x');
    assert.deepEqual(fs.readdirSync(dataDir).sort(), ['instance.lock', 'json-stream', 'todos.json']);

    // A folder with no lock.
    fs.rmSync(path.join(dataDir, 'instance.lock'));
    clearHeldDataDirCache();
    dataDirFs.writeFileSync(path.join(dataDir, 'requests.jsonl'), 'x');
    assert.ok(fs.existsSync(path.join(dataDir, 'requests.jsonl')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
