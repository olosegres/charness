/**
 * @description Which Claude launches carry the full auto-compact window (`utils/claudeAutoCompactWindow.ts`): the settings a
 * user may have set the window in, read the way Claude Code 2.1.337 does (a number at the top level or per model — `"auto"` is no
 * window of the user's; user, project, local — also at the repository root — and managed files). That the value reaches a
 * launched session, and the user's own file in `$HOME`, are the process-level flow `autoCompactWindowE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  checkHasOwnAutoCompactWindowSize,
  checkShouldLaunchWithFullAutoCompactWindow,
  getCanonicalGitRootFromRevParse,
  getClaudeCanonicalGitRoot,
  getClaudeManagedSettingsDir,
  getClaudeSettingsFilePaths,
} from '../utils/claudeAutoCompactWindow';

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-compact-window-'));
after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

let caseCounter = 0;

interface SettingsLayout {
  userConfigDir: string;
  workDir: string;
  canonicalGitRoot: string | null;
  managedSettingsDir: string;
}

/** A fresh user folder, project folder and managed folder, all empty; the project is no git checkout. */
function createLayout(): SettingsLayout {
  caseCounter += 1;
  const caseDir = path.join(rootDir, `case-${caseCounter}`);
  const folders = { userConfigDir: path.join(caseDir, 'user'), workDir: path.join(caseDir, 'project'), managedSettingsDir: path.join(caseDir, 'managed') };
  for (const dir of Object.values(folders)) fs.mkdirSync(dir, { recursive: true });
  return { ...folders, canonicalGitRoot: null };
}

/** The layout of a folder `packages/app` inside a repository whose root is the layout's `workDir`. */
function createSubFolderLayout(): SettingsLayout {
  const layout = createLayout();
  const subFolder = path.join(layout.workDir, 'packages', 'app');
  fs.mkdirSync(subFolder, { recursive: true });
  return { ...layout, workDir: subFolder, canonicalGitRoot: layout.workDir };
}

function checkLaunchCarriesFullWindow(layout: SettingsLayout): boolean {
  return checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: true, settingsFilePaths: getClaudeSettingsFilePaths(layout) });
}

/** git with no user config of the runner's: a commit needs a name, and nothing else may change what it does. */
function runGit(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    stdio: 'ignore',
    env: { PATH: process.env.PATH ?? '', HOME: rootDir, GIT_CONFIG_NOSYSTEM: '1' },
  });
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

describe('checkHasOwnAutoCompactWindowSize', () => {
  it('a number at the top level or for any model is the user\'s own window', () => {
    assert.equal(checkHasOwnAutoCompactWindowSize({ autoCompactWindow: 500_000 }), true);
    assert.equal(checkHasOwnAutoCompactWindowSize({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400_000 } } }), true);
    assert.equal(checkHasOwnAutoCompactWindowSize({ modelSettings: { opus: { autoCompactWindow: 'auto' }, sonnet: { autoCompactWindow: 600_000 } } }), true);
  });

  it('"auto" — the CLI\'s own default, which its notice writes when tapped — is no window of the user\'s, at the top level or per model', () => {
    assert.equal(checkHasOwnAutoCompactWindowSize({ autoCompactWindow: 'auto' }), false);
    assert.equal(checkHasOwnAutoCompactWindowSize({ modelSettings: { opus: { effortLevel: 'high' }, sonnet: { autoCompactWindow: 'auto' } } }), false);
  });

  it('a file without it — or no settings object at all — sets nothing', () => {
    assert.equal(checkHasOwnAutoCompactWindowSize({ model: 'opus', modelSettings: { opus: { effortLevel: 'high' } } }), false);
    assert.equal(checkHasOwnAutoCompactWindowSize({ modelSettings: ['autoCompactWindow'] }), false);
    assert.equal(checkHasOwnAutoCompactWindowSize({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' } }), false, 'a variable beats the bot\'s settings value by itself');
    assert.equal(checkHasOwnAutoCompactWindowSize(null), false);
    assert.equal(checkHasOwnAutoCompactWindowSize(['autoCompactWindow']), false);
  });
});

describe('the canonical git root', () => {
  it('is the main checkout for a worktree, the top level for a plain checkout or a sub-folder, and the top level for a submodule', () => {
    assert.equal(getCanonicalGitRootFromRevParse('/repo/packages/app', '/repo\n/repo/.git\n'), '/repo');
    assert.equal(getCanonicalGitRootFromRevParse('/repo', '/repo\n.git'), '/repo', 'a relative common dir, from the top level');
    assert.equal(getCanonicalGitRootFromRevParse('/wt/sub', '/wt\n/repo/.git'), '/repo', 'a linked worktree: its main checkout');
    assert.equal(getCanonicalGitRootFromRevParse('/repo/lib', '/repo/lib\n/repo/.git/modules/lib'), '/repo/lib', 'a submodule: its own top level');
    assert.equal(getCanonicalGitRootFromRevParse('/repo', ''), null);
  });

  it('git answers it for a real repository, its sub-folder and its linked worktree; a folder outside a checkout has none', async () => {
    const repoDir = path.join(rootDir, 'git-repo');
    fs.mkdirSync(path.join(repoDir, 'packages', 'app'), { recursive: true });
    runGit(repoDir, ['init', '-q']);
    runGit(repoDir, ['commit', '-q', '--allow-empty', '-m', 'first']);
    const worktreeDir = path.join(rootDir, 'git-worktree');
    runGit(repoDir, ['worktree', 'add', '-q', worktreeDir]);
    const realRepoDir = fs.realpathSync(repoDir);
    assert.equal(await getClaudeCanonicalGitRoot(path.join(repoDir, 'packages', 'app')), realRepoDir);
    assert.equal(await getClaudeCanonicalGitRoot(worktreeDir), realRepoDir);
    const outside = path.join(rootDir, 'not-a-checkout');
    fs.mkdirSync(outside);
    assert.equal(await getClaudeCanonicalGitRoot(outside), null);
  });
});

describe('getClaudeSettingsFilePaths', () => {
  it('names the user, project, local and managed files, and every JSON file of managed-settings.d in order', () => {
    const layout = createLayout();
    writeJson(path.join(layout.managedSettingsDir, 'managed-settings.d', '20-b.json'), {});
    writeJson(path.join(layout.managedSettingsDir, 'managed-settings.d', '10-a.json'), {});
    fs.writeFileSync(path.join(layout.managedSettingsDir, 'managed-settings.d', 'notes.txt'), '');
    assert.deepEqual(getClaudeSettingsFilePaths(layout), [
      path.join(layout.userConfigDir, 'settings.json'),
      path.join(layout.workDir, '.claude', 'settings.json'),
      path.join(layout.workDir, '.claude', 'settings.local.json'),
      path.join(layout.managedSettingsDir, 'managed-settings.json'),
      path.join(layout.managedSettingsDir, 'managed-settings.d', '10-a.json'),
      path.join(layout.managedSettingsDir, 'managed-settings.d', '20-b.json'),
    ]);
  });

  it('a folder below its repository root also names the root\'s local file; at the root itself it is named once', () => {
    const layout = createSubFolderLayout();
    const rootLocal = path.join(layout.canonicalGitRoot ?? '', '.claude', 'settings.local.json');
    assert.ok(getClaudeSettingsFilePaths(layout).includes(rootLocal));
    const atRoot = getClaudeSettingsFilePaths({ ...layout, workDir: layout.canonicalGitRoot ?? '' });
    assert.equal(atRoot.filter((filePath) => filePath === rootLocal).length, 1);
  });

  it('a launch that loads no user settings (a tracker conversation) reads no user file', () => {
    const layout = createLayout();
    assert.ok(!getClaudeSettingsFilePaths({ ...layout, userConfigDir: null }).some((filePath) => filePath.startsWith(layout.userConfigDir)));
  });

  it('the managed folder is the one Claude Code reads on each platform', () => {
    assert.equal(getClaudeManagedSettingsDir('linux'), '/etc/claude-code');
    assert.equal(getClaudeManagedSettingsDir('darwin'), '/Library/Application Support/ClaudeCode');
  });
});

describe('checkShouldLaunchWithFullAutoCompactWindow', () => {
  it('idle compaction on and no window set anywhere: the launch carries the full window', () => {
    const layout = createLayout();
    writeJson(path.join(layout.userConfigDir, 'settings.json'), { model: 'opus' });
    assert.equal(checkLaunchCarriesFullWindow(layout), true);
  });

  it('idle compaction off: nothing is set', () => {
    const layout = createLayout();
    assert.equal(checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: false, settingsFilePaths: getClaudeSettingsFilePaths(layout) }), false);
  });

  it('a window the user set in ANY of the files is kept: user, project, local, managed and a managed drop-in', () => {
    const placements: Array<(layout: SettingsLayout) => string> = [
      (layout) => path.join(layout.userConfigDir, 'settings.json'),
      (layout) => path.join(layout.workDir, '.claude', 'settings.json'),
      (layout) => path.join(layout.workDir, '.claude', 'settings.local.json'),
      (layout) => path.join(layout.canonicalGitRoot ?? '', '.claude', 'settings.local.json'),
      (layout) => path.join(layout.managedSettingsDir, 'managed-settings.json'),
      (layout) => path.join(layout.managedSettingsDir, 'managed-settings.d', '50-window.json'),
    ];
    for (const getFilePath of placements) {
      const layout = createSubFolderLayout();
      const filePath = getFilePath(layout);
      writeJson(filePath, { modelSettings: { opus: { autoCompactWindow: 400_000 } } });
      assert.equal(checkLaunchCarriesFullWindow(layout), false, `a window set in ${path.relative(rootDir, filePath)}`);
    }
  });

  it('a user\'s "auto" (the CLI\'s own ~400k default) is no window of theirs: the launch still carries the full one', () => {
    const layout = createLayout();
    writeJson(path.join(layout.userConfigDir, 'settings.json'), { autoCompactWindow: 'auto', modelSettings: { opus: { autoCompactWindow: 'auto' } } });
    assert.equal(checkLaunchCarriesFullWindow(layout), true);
  });

  it('a settings file that is not valid JSON sets no window', () => {
    const layout = createLayout();
    fs.mkdirSync(path.join(layout.workDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(layout.workDir, '.claude', 'settings.json'), '{ "autoCompactWindow": ');
    assert.equal(checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: true, settingsFilePaths: getClaudeSettingsFilePaths(layout) }), true);
  });
});
