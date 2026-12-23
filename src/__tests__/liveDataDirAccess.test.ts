/**
 * @description Every write the bot's code makes goes through `dataDirFs` (`src/dataDirFs.ts`), which refuses one inside a data
 * dir another running instance holds; this file fails when a source file writes with `node:fs` directly, outside the reasoned
 * exemptions below. The scan reads the syntax tree (`fsWriteScanKit.ts`), so no alias, line break, cast or computed key hides a write. A test or a script started from an agent's shell carries the running bot's `DATA_DIR`; a writer that
 * bypasses the accessor puts its records, ledgers, session folders or todo lists into the bot's files (or deletes them).
 *
 * It also proves the accessor itself: a held data dir refuses every kind of write, nested paths included, the instance's own
 * lock and a free folder do not.
 *
 * Not scanned: a write a CHILD process makes (a shell redirect, `mkfifo`, `tar -C`, `rsync`, an installer). The rule (`dataDirFs.ts`):
 * such a child runs only after a guarded write of its target folder — a reviewer checks that by hand.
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
import { getDataDirReads, getDirectFsWrites, readOnlyOpenMarker } from './fsWriteScanKit';
import ts from 'typescript';
import { getModuleImports } from './importGraphKit';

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
  'runnerUtility/adminService.ts': 'the runner machine\'s root step (`rootServiceCli.ts`, as root, from a root-owned copy) imports it: that graph is held to Node built-ins and its own files, never the bot\'s lock code (`runnerUtilityRootStep.test.ts`); writes the LaunchDaemons',
  'runnerUtility/serviceCommon.ts': 'in the root step\'s graph too (see adminService.ts): writes service files on the runner machine',
  'opencodePlugin/saveFetchedPage.ts': 'runs inside an OpenCode server from a copy of the plugin folder alone (no dataDirFs there); the writer is the server that owns the store, and it writes only into that store\'s tool-output folder',
};

/**
 * The raw writers two exempt modules export: they write with `node:fs` on the RUNNER machine (its service files, as root in the root
 * step), so only the runner machine's own program — the files under `runnerUtility/` — may import them. Imported anywhere else they
 * would write unguarded beside the bot. `all`: every value the module exports.
 */
const runnerOnlyWriterExports: Record<string, ReadonlySet<string> | 'all'> = {
  'runnerUtility/serviceCommon.ts': new Set(['writeDefinition', 'restorePreviousDefinitions', 'installLaunchdJobs']),
  'runnerUtility/adminService.ts': 'all',
};
const runnerProgramDirectory = 'runnerUtility/';

/** @description The exempt runner module `specifier` names from `relativePath`, with its writers; null for any other module. */
function getRunnerWriterModule(relativePath: string, specifier: string): { importedPath: string; writers: ReadonlySet<string> | 'all' } | null {
  if (!specifier.startsWith('.')) return null;
  const importedPath = path.posix.normalize(path.posix.join(path.posix.dirname(relativePath), `${specifier.replace(/\.js$/, '')}.ts`));
  const writers = runnerOnlyWriterExports[importedPath];
  return writers === undefined ? null : { importedPath, writers };
}

/**
 * @description The writers a runner-program file hands on through a local export of the name it imported them under (`export { x }`,
 * `export default x`, `export const y = x` or `= namespace.x`), as `<module>: <local name>`.
 */
function getRunnerWriterLocalExports(relativePath: string, sourceText: string): string[] {
  const sourceFile = ts.createSourceFile(relativePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const writerModuleOfLocalName = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause) continue;
    const writerModule = getRunnerWriterModule(relativePath, statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (writerModule === null || clause.isTypeOnly) continue;
    if (clause.name) writerModuleOfLocalName.set(clause.name.text, writerModule.importedPath);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) writerModuleOfLocalName.set(bindings.name.text, writerModule.importedPath);
    else if (bindings) {
      for (const element of bindings.elements) {
        const importedName = (element.propertyName ?? element.name).text;
        if (!element.isTypeOnly && (writerModule.writers === 'all' || writerModule.writers.has(importedName))) writerModuleOfLocalName.set(element.name.text, writerModule.importedPath);
      }
    }
  }
  const getHandedOn = (expression: ts.Expression | undefined): string[] => {
    const root = expression !== undefined && ts.isPropertyAccessExpression(expression) ? expression.expression : expression;
    const writerModule = root !== undefined && ts.isIdentifier(root) ? writerModuleOfLocalName.get(root.text) : undefined;
    return writerModule === undefined || root === undefined ? [] : [`${writerModule}: ${root.getText(sourceFile)}`];
  };
  return sourceFile.statements.flatMap((statement) => {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause) && !statement.isTypeOnly) {
      return statement.exportClause.elements.flatMap((element) => (element.isTypeOnly ? [] : getHandedOn(element.propertyName ?? element.name)));
    }
    if (ts.isExportAssignment(statement)) return getHandedOn(statement.expression);
    const isExported = ts.isVariableStatement(statement) && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    return isExported && ts.isVariableStatement(statement) ? statement.declarationList.declarations.flatMap((declaration) => getHandedOn(declaration.initializer)) : [];
  });
}

/**
 * @description The runner-only writers the source file `relativePath` (relative to the source root) takes, as `<module>: <names>`. A file of
 * the runner program may import them, but not hand them on — by a re-export or a local export of what it imported — to a file outside it.
 */
function getRunnerWriterImports(relativePath: string, sourceText: string): string[] {
  const isRunnerProgramFile = relativePath.startsWith(runnerProgramDirectory);
  const takenWriters = getModuleImports(sourceText, relativePath).flatMap(({ specifier, names, isReExport }) => {
    if (isRunnerProgramFile && !isReExport) return [];
    const writerModule = getRunnerWriterModule(relativePath, specifier);
    if (writerModule === null) return [];
    const { importedPath, writers } = writerModule;
    if (writers === undefined) return [];
    const takenNames = names === null ? ['*'] : names.filter((name) => writers === 'all' || writers.has(name));
    return takenNames.length === 0 ? [] : [`${importedPath}: ${takenNames.join(', ')}`];
  });
  return isRunnerProgramFile ? [...takenWriters, ...getRunnerWriterLocalExports(relativePath, sourceText)] : takenWriters;
}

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
  return exemptFiles[relativePath.split(path.sep).join('/')] ?? null;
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
    ["const nodeFs = process.getBuiltinModule('node:fs');\nnodeFs.writeFileSync(file, 'x');", 'process.getBuiltinModule'],
    ["import { createRequire } from 'node:module';\nconst nodeFs = createRequire(__filename)('fs');\nnodeFs.rmSync(dir);", 'a require made by createRequire'],
    ["const nodeFs = module.require('fs');\nnodeFs.unlinkSync(file);", 'module.require'],
    ["import * as fs from 'fs';\nconst stream = new fs.WriteStream(file);", 'the WriteStream constructor'],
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
    ["import type { Stats } from 'node:fs';\ntype FsModule = typeof import('fs');\nlet stream: import('fs').WriteStream;", 'the module named in types'],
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

const testsRoot = __dirname;

/**
 * Test files that read the environment's data dir directly ON PURPOSE, each with the reason. Every other test reaches it through
 * `getTestDataDir()` (`testOwnedDirectory.ts`), which refuses a folder the test does not own.
 */
const dataDirReadExemptTestFiles: Record<string, string> = {
  'testOwnedDirectory.ts': 'the helper itself',
  'legacyNames.test.ts': 'tests `resolveDataDir()` itself, under a HOME and a DATA_DIR of its own',
  'selfUpdateSelfCheck.test.ts': 'checks that the self-check puts the DATA_DIR it swapped for a throwaway one back',
  'globalTestSetup.test.ts': 'checks that the setup\'s own config folder, the one a default config path resolves to, is private',
  'hotWorkerEnv.test.ts': 'tests `getDefaultOpenCodeOwnershipFilePath()` itself, under a relative DATA_DIR of its own that names no folder',
  'openCodeServerPassword.test.ts': 'tests where `getOpenCodeServerCredentialFilePath()` puts the file, inside a fixture whose DATA_DIR and ownership file it created',
};

/** @description Every `.ts` file under the tests folder, relative to it. */
function listTestFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listTestFiles(entryPath);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path.relative(testsRoot, entryPath)] : [];
  });
}

test('the read scan finds a test reading the environment\'s data dir, and lets a write, a delete and a saved copy that is only put back through', () => {
  const reads: Array<[string, string]> = [
    ["const dataDir = process.env.DATA_DIR ?? '';", 'a read'],
    ["fs.writeFileSync(path.join(process.env.DATA_DIR!, 'x'), '');", 'a read inside a call'],
    ["run(process.env['DATA_DIR']);", 'a literal key'],
    ['const { DATA_DIR } = process.env;', 'destructured'],
    ['const { DATA_DIR: dataDir, HOME } = process.env;', 'destructured under another name'],
    ['let dataDir;\n({ DATA_DIR: dataDir } = process.env);', 'destructured in an assignment'],
    ['const env = process.env;\nrun(env.DATA_DIR);', 'an alias of process.env'],
    ["const environment = process.env;\nconst alias = environment;\nrun(alias['DATA_DIR']);", 'an alias of an alias'],
    ['const { HOME, ...inherited } = process.env;\nrun(inherited.DATA_DIR);', 'the rest of a destructured process.env'],
    ["const savedDataDir = process.env.DATA_DIR;\nfs.rmSync(path.join(savedDataDir!, 'state.json'));", 'a saved copy used for a path'],
    ['let previousDataDir: string | undefined;\npreviousDataDir = process.env.DATA_DIR;\nconst store = { dir: previousDataDir };', 'a saved copy handed on'],
    ['savedEnv.DATA_DIR = process.env.DATA_DIR;', 'a copy into a property'],
    ['const store = new StateStore(resolveDataDir());', 'resolveDataDir()'],
    ['const dataDir = resolveOwnDataDirectory();', 'resolveOwnDataDirectory()'],
    ['fs.writeFileSync(lockPath(), lock);', 'lockPath()'],
    ['const home = resolveDefaultDataDir();', 'resolveDefaultDataDir() handed no home'],
    ['fs.writeFileSync(getOpenCodeServerCredentialFilePath(), credential);', 'the OpenCode server\'s credential file'],
    ["const ownership = getDefaultOpenCodeOwnershipFilePath('/opt/charness');", 'the OpenCode ownership record, whatever base it is handed'],
    ['const claudeDir = resolveHomeClaudeDir();', 'resolveHomeClaudeDir() handed no home'],
    ['signOutDefaultClaudeLogin();', 'signOutDefaultClaudeLogin() handed no folder'],
    ['const runners = getRunnersConfigPath();', 'getRunnersConfigPath() handed no home'],
    ['const envPath = resolveGlobalConfigEnvPath();', 'resolveGlobalConfigEnvPath() handed no home'],
    ['const hub = createHubContext();', 'createHubContext() with no overrides'],
    ["const hub = createHubContext({ dir: hubDir });", 'createHubContext() without authorizedKeysPath'],
    ["const hub = createHubContext({ authorizedKeysPath: keysPath, log });", 'createHubContext() without its folder'],
    ['const dataDir = instanceLock.resolveOwnDataDirectory();', 'a resolver called on its module'],
    ['saveInstanceSettingsChange(getInstanceSettingsPath(), change);', 'getInstanceSettingsPath() with no env'],
    ['const sttFile = getSttConfigPath(process.env);', 'getSttConfigPath() with the environment'],
    ["const marker = getConfigDirFilePath('stt.defaults-migrated');", 'getConfigDirFilePath() with no env'],
    ['const env = process.env;\nconst folder = getConfigDirectory(env, homeDir);', 'getConfigDirectory() with an alias of the environment'],
  ];
  for (const [source, shape] of reads) assert.ok(getDataDirReads(source).length >= 1, `${shape}: ${source}`);
  const passes: Array<[string, string]> = [
    ['process.env.DATA_DIR = dataDir;\ndelete process.env.DATA_DIR;', 'a write and a delete'],
    [[
      'const savedDataDir = process.env.DATA_DIR;',
      'let previousDataDir: string | undefined;',
      'previousDataDir = process.env.DATA_DIR;',
      'if (savedDataDir === undefined) delete process.env.DATA_DIR;',
      'else process.env.DATA_DIR = savedDataDir;',
      'if (undefined !== previousDataDir) process.env.DATA_DIR = previousDataDir;',
    ].join('\n'), 'saved copies that are only put back'],
    ['const env = process.env;\nenv.DATA_DIR = dataDir;', 'a write through an alias'],
    ['const { TMUX, ...inherited } = process.env;\nspawn(cmd, { env: { ...inherited, DATA_DIR: dataDir } });', 'the rest of process.env handed on with a DATA_DIR of its own'],
    ['const home = resolveDefaultDataDir(homeDir);', 'resolveDefaultDataDir() handed a home'],
    ['const claudeDir = resolveHomeClaudeDir(homeDir);\nsignOutDefaultClaudeLogin(claudeDir);', 'the Claude login under a home of its own'],
    ['const runners = getRunnersConfigPath(homeDir);\nconst envPath = resolveGlobalConfigEnvPath(homeDir);', 'the global config under a home of its own'],
    ["const hub = createHubContext({ dir: hubDir, authorizedKeysPath: keysPath });\nconst other = createHubContext({ homeDir });\nconst third = createHubContext(overrides);", 'createHubContext() with its paths, a home, or an overrides variable'],
    ["const settingsFile = getInstanceSettingsPath({ ENV_FILE: envFile });\nconst sttFile = getSttConfigPath({}, homeDir);\nconst marker = getConfigDirFilePath('x', { ENV_FILE: envFile }, homeDir);", 'config paths with an env of their own'],
    ["const script = 'process.stdout.write(process.env.DATA_DIR)';\n// process.env.DATA_DIR in a comment", 'a string and a comment'],
  ];
  for (const [source, shape] of passes) assert.deepEqual(getDataDirReads(source), [], shape);
});

test('no test reads the environment\'s data dir except through getTestDataDir(), which checks the test owns it', () => {
  const offenders: string[] = [];
  const exemptWithoutReads: string[] = [];
  for (const relativePath of listTestFiles(testsRoot)) {
    const normalized = relativePath.split(path.sep).join('/');
    const reads = getDataDirReads(fs.readFileSync(path.join(testsRoot, relativePath), 'utf8'), relativePath);
    if (dataDirReadExemptTestFiles[normalized] === undefined && reads.length > 0) offenders.push(`${normalized}\n    ${reads.join('\n    ')}`);
    if (dataDirReadExemptTestFiles[normalized] !== undefined && reads.length === 0) exemptWithoutReads.push(normalized);
  }
  assert.deepEqual(offenders, [], 'read the data dir through getTestDataDir() (testOwnedDirectory.ts), or add a reasoned exemption');
  assert.deepEqual(exemptWithoutReads, [], 'an exemption of a test that no longer reads the data dir goes');
});

test('dataDirFs refuses to delete or move a folder that contains this process\'s data dir while another running instance holds it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'data-dir-container-'));
  const savedDataDir = process.env.DATA_DIR;
  try {
    const container = path.join(root, 'projects');
    const dataDir = path.join(container, 'bot', 'data');
    const sibling = path.join(root, 'sibling');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(sibling);
    process.env.DATA_DIR = dataDir;
    writeLiveInstanceLock(dataDir, process.ppid);
    clearHeldDataDirCache();

    const refusedRemovals: Array<[string, () => unknown]> = [
      ['rmSync', () => dataDirFs.rmSync(container, { recursive: true, force: true })],
      ['rmdirSync', () => dataDirFs.rmdirSync(path.join(container, 'bot'))],
      ['renameSync of the old path', () => dataDirFs.renameSync(container, path.join(root, 'moved'))],
    ];
    for (const [name, removal] of refusedRemovals) assert.throws(removal, DataDirHeldError, name);
    await assert.rejects(dataDirFs.promises.rm(container, { recursive: true }), DataDirHeldError);
    await assert.rejects(dataDirFs.promises.rmdir(path.join(container, 'bot')), DataDirHeldError);
    await assert.rejects(dataDirFs.promises.rename(root, `${root}-moved`), DataDirHeldError);
    assert.ok(fs.existsSync(path.join(dataDir, 'instance.lock')), 'the held data dir is still there');
    dataDirFs.rmSync(sibling, { recursive: true });
    assert.equal(fs.existsSync(sibling), false, 'a folder beside it is anyone\'s');

    // The instance itself may take its own data dir's parent away.
    writeLiveInstanceLock(dataDir, process.pid);
    clearHeldDataDirCache();
    dataDirFs.renameSync(container, path.join(root, 'moved'));
    assert.ok(fs.existsSync(path.join(root, 'moved', 'bot', 'data', 'instance.lock')));
  } finally {
    if (savedDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = savedDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test('only the runner machine\'s program imports the raw writers of the exempt runner modules; the check finds every way of taking them', () => {
  const offenders = listSourceFiles(sourceRoot).flatMap((relativePath) => {
    const normalized = relativePath.split(path.sep).join('/');
    return getRunnerWriterImports(normalized, fs.readFileSync(path.join(sourceRoot, relativePath), 'utf8')).map((found) => `${normalized} → ${found}`);
  });
  assert.deepEqual(offenders, [], 'a raw writer of the runner machine imported outside runnerUtility/');

  const takes: Array<[string, string]> = [
    ["import { writeDefinition } from '../runnerUtility/serviceCommon';", 'a named writer'],
    ["import { getLaunchdFiles, restorePreviousDefinitions as restore } from '../runnerUtility/serviceCommon';", 'a renamed writer beside a reader'],
    ["import * as serviceCommon from '../runnerUtility/serviceCommon';", 'the namespace'],
    ["import { pairAccountFromPackage } from '../runnerUtility/adminService';", 'any value of adminService'],
    ["export { installLaunchdJobs } from '../runnerUtility/serviceCommon';", 'a re-export'],
    ["export * from '../runnerUtility/adminService';", 'a re-export of everything'],
    ["const admin = require('../runnerUtility/adminService');", 'a require'],
    ["const common = await import('../runnerUtility/serviceCommon.js');", 'a dynamic import with the .js name'],
  ];
  for (const [source, shape] of takes) assert.equal(getRunnerWriterImports('runners/someModule.ts', source).length, 1, shape);
  const passes: Array<[string, string]> = [
    ["import { getLaunchdFiles } from '../runnerUtility/serviceCommon';", 'a reader'],
    ["import type { PairRequest } from '../runnerUtility/adminService';", 'a type-only import'],
    ["import { type AdminServiceDeps } from '../runnerUtility/adminService';", 'a type-only specifier'],
    ["import { writeDefinition } from './elsewhere';", 'another module'],
  ];
  for (const [source, shape] of passes) assert.deepEqual(getRunnerWriterImports('runners/someModule.ts', source), [], shape);
  assert.deepEqual(getRunnerWriterImports('runnerUtility/guiAgentHeal.ts', "import { writeDefinition } from './serviceCommon';"), [], 'the runner program itself');
  assert.deepEqual(
    getRunnerWriterImports('runnerUtility/someModule.ts', "import { writeDefinition, getLaunchdFiles } from './serviceCommon';\nexport function heal(): void { writeDefinition(); }\nexport { getLaunchdFiles };"),
    [],
    'the runner program uses a writer in its own function and hands on a reader',
  );
  for (const [source, shape] of [
    ["export { writeDefinition } from './serviceCommon';", 'a named re-export'],
    ["export { writeDefinition as write } from './serviceCommon';", 'a renamed re-export'],
    ["export * from './adminService';", 'a re-export of everything'],
    ["import { writeDefinition } from './serviceCommon';\nexport { writeDefinition };", 'an import, then a local export'],
    ["import { writeDefinition as write } from './serviceCommon';\nexport { write as installed };", 'a renamed import, then a renamed local export'],
    ["import { writeDefinition } from './serviceCommon';\nexport const write = writeDefinition;", 'an exported alias'],
    ["import * as serviceCommon from './serviceCommon';\nexport const write = serviceCommon.writeDefinition;", 'an exported namespace member'],
    ["import * as serviceCommon from './serviceCommon';\nexport default serviceCommon;", 'the namespace as the default export'],
  ]) {
    assert.equal(getRunnerWriterImports('runnerUtility/someModule.ts', source).length, 1, `${shape} inside the runner program hands the writers on`);
  }
});
