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
  getClaudeLocalSettingsRoot,
  getLocalSettingsRootProbe,
  getClaudeManagedSettingsDir,
  getClaudeSettingsFilePaths,
} from '../utils/claudeAutoCompactWindow';

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-compact-window-'));
after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

let caseCounter = 0;

interface SettingsLayout {
  userConfigDir: string;
  workDir: string;
  localSettingsRoot: string | null;
  managedSettingsDir: string;
}

/** A fresh user folder, project folder and managed folder, all empty; the project is no git checkout. */
function createLayout(): SettingsLayout {
  caseCounter += 1;
  const caseDir = path.join(rootDir, `case-${caseCounter}`);
  const folders = { userConfigDir: path.join(caseDir, 'user'), workDir: path.join(caseDir, 'project'), managedSettingsDir: path.join(caseDir, 'managed') };
  for (const dir of Object.values(folders)) fs.mkdirSync(dir, { recursive: true });
  return { ...folders, localSettingsRoot: null };
}

/** The layout of a folder `packages/app` inside a repository whose root is the layout's `workDir`. */
function createSubFolderLayout(): SettingsLayout {
  const layout = createLayout();
  const subFolder = path.join(layout.workDir, 'packages', 'app');
  fs.mkdirSync(subFolder, { recursive: true });
  return { ...layout, workDir: subFolder, localSettingsRoot: layout.workDir };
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

describe('getClaudeLocalSettingsRoot — the other folder whose settings.local.json Claude Code 2.1.337 reads', () => {
  /** This process, with a home folder that is none of the test's folders. */
  const probe = { ...getLocalSettingsRootProbe(), realHomeDir: path.join(rootDir, 'some-home') };

  /** A fresh repository with one commit and a `packages/app` sub-folder; its real path. */
  function createRepository(name: string, initArgs: string[] = []): string {
    const repoDir = path.join(rootDir, name);
    fs.mkdirSync(path.join(repoDir, 'packages', 'app'), { recursive: true });
    runGit(repoDir, ['init', '-q', ...initArgs]);
    runGit(repoDir, ['commit', '-q', '--allow-empty', '-m', 'first']);
    return fs.realpathSync(repoDir);
  }

  it('a sub-folder of a checkout: the repository root; the root itself and a folder outside any checkout: none', () => {
    const repoDir = createRepository('plain');
    assert.equal(getClaudeLocalSettingsRoot(path.join(repoDir, 'packages', 'app'), probe), repoDir);
    assert.equal(getClaudeLocalSettingsRoot(repoDir, probe), null);
    const outside = path.join(rootDir, 'not-a-checkout');
    fs.mkdirSync(outside);
    assert.equal(getClaudeLocalSettingsRoot(outside, probe), null);
  });

  it('a real linked worktree: its main checkout', () => {
    const repoDir = createRepository('main-of-worktree');
    const worktreeDir = path.join(rootDir, 'linked-worktree');
    runGit(repoDir, ['worktree', 'add', '-q', worktreeDir]);
    assert.equal(getClaudeLocalSettingsRoot(worktreeDir, probe), repoDir);
    fs.mkdirSync(path.join(worktreeDir, 'packages', 'app'), { recursive: true });
    assert.equal(getClaudeLocalSettingsRoot(path.join(worktreeDir, 'packages', 'app'), probe), repoDir);
  });

  it('a checkout whose git dir lives elsewhere (--separate-git-dir) is no worktree: its own root, never the git dir\'s parent', () => {
    const gitStorage = path.join(rootDir, 'git-storage', 'repo', '.git');
    fs.mkdirSync(path.dirname(gitStorage), { recursive: true });
    const repoDir = createRepository('separate-git-dir', [`--separate-git-dir=${gitStorage}`]);
    assert.ok(fs.statSync(path.join(repoDir, '.git')).isFile(), 'the checkout\'s .git is a pointer file');
    assert.equal(getClaudeLocalSettingsRoot(path.join(repoDir, 'packages', 'app'), probe), repoDir);
  });

  it('a .git that is a symlink to a git folder makes its folder the root (Je / G3t follow the link); a broken link is passed over', () => {
    const repoDir = createRepository('symlinked-dotgit');
    const gitStore = path.join(rootDir, 'dotgit-store', 'symlinked-dotgit.git');
    fs.mkdirSync(path.dirname(gitStore), { recursive: true });
    fs.renameSync(path.join(repoDir, '.git'), gitStore);
    fs.symlinkSync(gitStore, path.join(repoDir, '.git'));
    assert.equal(getClaudeLocalSettingsRoot(path.join(repoDir, 'packages', 'app'), probe), repoDir, 'the linked .git');

    const brokenLinkFolder = path.join(createRepository('around-broken-link'), 'packages');
    fs.symlinkSync(path.join(rootDir, 'no-such-git-dir'), path.join(brokenLinkFolder, '.git'));
    assert.equal(getClaudeLocalSettingsRoot(path.join(brokenLinkFolder, 'app'), probe), path.dirname(brokenLinkFolder), 'past the broken link, the real root above');
  });

  it('a main checkout that lies inside its own linked worktree: the worktree stays the root (tn)', () => {
    const mainDir = createRepository('nested-main-source');
    const worktreeDir = path.join(rootDir, 'outer-worktree');
    runGit(mainDir, ['worktree', 'add', '-q', worktreeDir]);
    const movedMainDir = path.join(worktreeDir, 'inner-main');
    fs.renameSync(mainDir, movedMainDir);
    runGit(movedMainDir, ['worktree', 'repair', worktreeDir]);
    fs.mkdirSync(path.join(worktreeDir, 'packages', 'app'), { recursive: true });
    assert.equal(getClaudeLocalSettingsRoot(path.join(worktreeDir, 'packages', 'app'), probe), fs.realpathSync(worktreeDir));
  });

  it('none when the root is the user\'s real home folder (dotfiles in git), or when the process does not own it', () => {
    const repoDir = createRepository('owned-checks');
    const appDir = path.join(repoDir, 'packages', 'app');
    assert.equal(getClaudeLocalSettingsRoot(appDir, { ...probe, realHomeDir: repoDir }), null, 'the home folder');
    assert.equal(getClaudeLocalSettingsRoot(appDir, { ...probe, effectiveUid: (probe.effectiveUid ?? 0) + 1 }), null, 'another user\'s root');
    assert.equal(getClaudeLocalSettingsRoot(appDir, { ...probe, effectiveUid: null }), null, 'a platform without uids');
    fs.mkdirSync(path.join(repoDir, '.claude'));
    assert.equal(getClaudeLocalSettingsRoot(appDir, probe), repoDir, 'a .claude folder of the process\'s own is fine');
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

  it('a local settings root adds its settings.local.json, after the folder\'s own', () => {
    const layout = createSubFolderLayout();
    const paths = getClaudeSettingsFilePaths(layout);
    const rootLocal = path.join(layout.localSettingsRoot ?? '', '.claude', 'settings.local.json');
    assert.equal(paths.indexOf(rootLocal), paths.indexOf(path.join(layout.workDir, '.claude', 'settings.local.json')) + 1);
    assert.equal(getClaudeSettingsFilePaths({ ...layout, localSettingsRoot: null }).includes(rootLocal), false);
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
      (layout) => path.join(layout.localSettingsRoot ?? '', '.claude', 'settings.local.json'),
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
