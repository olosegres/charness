/**
 * @description Every write the bot's code makes goes through `dataDirFs` (`src/dataDirFs.ts`), which refuses one inside a data
 * dir another running instance holds; this file fails when a source file writes with `node:fs` directly, outside the reasoned
 * exemptions below. A test or a script started from an agent's shell carries the running bot's `DATA_DIR`; a writer that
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

const sourceRoot = path.resolve(__dirname, '..');

/** The `node:fs` calls that change the file system: a call of one of them on `fs`, `fsp`, `promises` … is a direct write. */
const writeFunctionNames = [
  'writeFileSync', 'appendFileSync', 'writeFile', 'appendFile', 'rmSync', 'rm', 'unlinkSync', 'unlink', 'renameSync', 'rename',
  'mkdirSync', 'mkdir', 'createWriteStream', 'copyFileSync', 'copyFile', 'cpSync', 'cp', 'symlinkSync', 'symlink', 'linkSync',
  'link', 'chmodSync', 'chmod', 'rmdirSync', 'rmdir', 'truncateSync', 'truncate', 'mkdtempSync', 'mkdtemp', 'openSync', 'open',
  'utimesSync', 'utimes', 'chownSync', 'chown',
];
const writeNamesPattern = writeFunctionNames.join('|');
/** `fs.writeFileSync(`, `fsp.rm(`, `fs.promises.rename(` — but not `dataDirFs.writeFileSync(` / `dataDirFs.promises.rename(`. */
const directWriteCallPattern = new RegExp(`(?<!dataDirFs\\.)\\b(?:fs|fsp|fsPromises|nodeFs|promises)\\.(?:${writeNamesPattern})\\(`);
/**
 * `import { appendFileSync } from 'node:fs'` (and `fs/promises`). A named `open` is left to the reader: most are read-only opens,
 * which a bare call does not tell apart from a write.
 */
const importedWriteNamesPattern = writeFunctionNames.filter((name) => name !== 'open' && name !== 'openSync').join('|');
const directWriteImportPattern = new RegExp(
  `import\\s*\\{[^}]*\\b(?:${importedWriteNamesPattern})\\b[^}]*\\}\\s*from\\s*['"](?:node:)?fs(?:/promises)?['"]`,
);
/** `fsOps: options.fsOps ?? fs,`, `save(file, body, mode, fs)` — the raw module handed to a writer as its file operations. */
const rawModuleHandOverPattern = /(?:\?\?|[^=!<>]=|:|,|\()\s*(?:fs|fsp|fs\.promises)\s*[,;)}]/;
/** An open for reading only: no write. */
const readOnlyOpenPattern = /\.(?:openSync|open)\([^,()]+,\s*'r'\s*[,)]/;
/** A line that opens for reading with flags in a constant says so; the scan takes its word. */
const readOnlyOpenMarker = '// read-only open';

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

/** @description The lines of `source` that write with `node:fs` directly, as `<line number>: <text>`; comments do not count. */
function getDirectWriteLines(source: string): string[] {
  const offendingLines: string[] = [];
  const importMatch = directWriteImportPattern.exec(source);
  if (importMatch) offendingLines.push(`import: ${importMatch[0].replace(/\s+/g, ' ')}`);
  source.split('\n').forEach((line, index) => {
    const code = line.trimStart();
    if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) return;
    // A line of a script built as text (a hook another process runs): not this process's write.
    if (/^['"`]/.test(code)) return;
    if (!directWriteCallPattern.test(line) && !rawModuleHandOverPattern.test(line)) return;
    if (readOnlyOpenPattern.test(line) || line.includes(readOnlyOpenMarker)) return;
    offendingLines.push(`${index + 1}: ${code}`);
  });
  return offendingLines;
}

/** @description Why `relativePath` may write directly, or null. */
function getExemptionReason(relativePath: string): string | null {
  const normalized = relativePath.split(path.sep).join('/');
  if (exemptFiles[normalized]) return exemptFiles[normalized];
  const folder = Object.keys(exemptFolders).find((prefix) => normalized.startsWith(prefix));
  return folder ? exemptFolders[folder] : null;
}

test('the scan finds a direct write in every shape it can take, and lets the accessor, a read-only open and comments through', () => {
  assert.equal(getDirectWriteLines("fs.writeFileSync(file, 'x');").length, 1);
  assert.equal(getDirectWriteLines('await fsp.rm(dir, { recursive: true });').length, 1);
  assert.equal(getDirectWriteLines('await fs.promises.rename(a, b);').length, 1);
  assert.equal(getDirectWriteLines("const fd = fs.openSync(fifo, fs.constants.O_WRONLY);").length, 1);
  assert.equal(getDirectWriteLines("import { appendFileSync, existsSync } from 'node:fs';").length, 1);
  assert.equal(getDirectWriteLines("import { mkdir } from 'fs/promises';").length, 1);
  assert.equal(getDirectWriteLines('    fsOps: options.fsOps ?? fs,').length, 1, 'the raw module handed over as a writer\'s file operations');
  assert.equal(getDirectWriteLines('  writeJsonFileAtomically(filePath, next, mode, fs);').length, 1, 'the raw module passed as an argument');
  assert.deepEqual(getDirectWriteLines("dataDirFs.writeFileSync(file, 'x');"), []);
  assert.deepEqual(getDirectWriteLines('await dataDirFs.promises.rm(dir);'), []);
  assert.deepEqual(getDirectWriteLines("const fd = fs.openSync(file, 'r');"), []);
  assert.deepEqual(getDirectWriteLines(`const fd = fs.openSync(root, readFlags); ${readOnlyOpenMarker}`), []);
  assert.deepEqual(getDirectWriteLines(' * naive `fs.openSync(lp, \'wx\')` followed by'), []);
  assert.deepEqual(getDirectWriteLines("import { existsSync, readFileSync } from 'node:fs';"), []);
  assert.deepEqual(getDirectWriteLines("  '    try { fs.renameSync(file, taken); } catch { return; }',"), [], 'a line of a script another process runs');
  assert.deepEqual(getDirectWriteLines('const isSame = a === fs;'), []);
});

test('no source file writes with node:fs directly outside the exemptions: every other write goes through dataDirFs', () => {
  const offenders: string[] = [];
  const exemptWithoutWrites: string[] = [];
  for (const relativePath of listSourceFiles(sourceRoot)) {
    const directWrites = getDirectWriteLines(fs.readFileSync(path.join(sourceRoot, relativePath), 'utf8'));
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
