/**
 * @description Which `autoCompactWindow` a Claude launch carries (`utils/claudeAutoCompactWindow.ts`): the context cap, or the full
 * window of a conversation compacted on idle, against the settings a user may have set the window in, read the way Claude Code 2.1.337
 * does (a number at the top level or per model — `"auto"` is no window of the user's; user, project, local — also at the repository
 * root — and managed files); and which window a live process runs under, told by its launch file's name. That the value reaches a
 * launched session, the user's own file in `$HOME`, the cap set from General and the variable no process inherits are the
 * process-level flow `autoCompactWindowE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  getContextCapTokens, setContextCapReader,
  checkIsLaunchAutoCompactWindowStale,
  claudeFullAutoCompactWindowTokens,
  getAutoCompactWindowOfSettingsArgument,
  getLaunchAutoCompactWindow,
  getOwnAutoCompactWindows,
  getSettingsFileAutoCompactWindows,
  readOwnAutoCompactWindows,
  type LaunchAutoCompactWindowSetting,
  getClaudeLocalSettingsRoot,
  getLocalSettingsRootProbe,
  getClaudeManagedSettingsDir,
  getClaudeSettingsFilePaths,
} from '../utils/claudeAutoCompactWindow';

it('reads the cap for this conversation, keeping a smaller personal window even under an explicit 1000k', () => {
  const topic = { platform: 'telegram', space: '1', thread: '2' } as const;
  setContextCapReader((key) => key === topic ? 1_000_000 : 400_000);
  try {
    assert.equal(getContextCapTokens({ ...topic, thread: '3' }), 400_000);
    const capTokens = getContextCapTokens(topic);
    assert.equal(capTokens, 1_000_000);
    const ownWindows = getOwnAutoCompactWindows([getSettingsFileAutoCompactWindows({ autoCompactWindow: 500_000 })]);
    assert.equal(getLaunchAutoCompactWindow({ capTokens, ownWindows, isIdleCompactionEnabled: false })?.tokens, 500_000);
  } finally {
    setContextCapReader(() => null);
  }
});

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

/** The window setting a launch carries in `layout`: idle compaction on unless said, no cap unless given. */
function getLaunchWindowSetting(layout: SettingsLayout, options: { isIdleCompactionEnabled?: boolean; capTokens?: number | null } = {}): LaunchAutoCompactWindowSetting | null {
  return getLaunchAutoCompactWindow({
    isIdleCompactionEnabled: options.isIdleCompactionEnabled ?? true,
    capTokens: options.capTokens ?? null,
    ownWindows: readOwnAutoCompactWindows(getClaudeSettingsFilePaths(layout)),
  });
}

/** The top-level window a launch carries in `layout` (`null`: none); every case of it carries no per-model size. */
function getLaunchWindow(layout: SettingsLayout, options: { isIdleCompactionEnabled?: boolean; capTokens?: number | null } = {}): number | null {
  const setting = getLaunchWindowSetting(layout, options);
  if (setting !== null) assert.deepEqual(setting.perModelTokens, {}, 'no per-model size rides this launch');
  return setting?.tokens ?? null;
}

/** A settings file's windows as plain data: its top-level value and its per-model ones. */
function readFileWindows(settings: unknown): { topLevelTokens: number | null | undefined; perModelTokens: Record<string, number | null> } {
  const windows = getSettingsFileAutoCompactWindows(settings);
  return { topLevelTokens: windows.topLevelTokens, perModelTokens: Object.fromEntries(windows.perModelTokens) };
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

describe('getSettingsFileAutoCompactWindows / getOwnAutoCompactWindows — the user\'s own sizes, file by file and in force', () => {
  it('a number at the top level or for a model is a size of the user\'s own; "auto" is set but no size', () => {
    assert.deepEqual(readFileWindows({ autoCompactWindow: 500_000 }), { topLevelTokens: 500_000, perModelTokens: {} });
    assert.deepEqual(readFileWindows({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400_000 } } }), { topLevelTokens: undefined, perModelTokens: { 'claude-opus-5-5': 400_000 } });
    assert.deepEqual(readFileWindows({ autoCompactWindow: 'auto', modelSettings: { opus: { autoCompactWindow: 'auto' }, sonnet: { autoCompactWindow: 600_000 } } }), { topLevelTokens: null, perModelTokens: { opus: null, sonnet: 600_000 } });
  });

  it('a file without it — or no settings object at all — says nothing', () => {
    const nothing = { topLevelTokens: undefined, perModelTokens: {} };
    assert.deepEqual(readFileWindows({ model: 'opus', modelSettings: { opus: { effortLevel: 'high' } } }), nothing);
    assert.deepEqual(readFileWindows({ modelSettings: ['autoCompactWindow'] }), nothing);
    assert.deepEqual(readFileWindows({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' } }), nothing, 'a variable beats the bot\'s settings value by itself');
    assert.deepEqual(readFileWindows(null), nothing);
    assert.deepEqual(readFileWindows(['autoCompactWindow']), nothing);
  });

  it('in force across the files in the CLI\'s order: a later top-level value drops the per-model values before it; a later per-model value replaces its model\'s, "auto" drops it', () => {
    const file = (settings: unknown) => getSettingsFileAutoCompactWindows(settings);
    assert.deepEqual(getOwnAutoCompactWindows([file({ modelSettings: { haiku: { autoCompactWindow: 100_000 } } }), file({ autoCompactWindow: 500_000 })]), { hasAnySize: true, topLevelTokens: 500_000, perModelTokens: {} });
    assert.deepEqual(getOwnAutoCompactWindows([file({ autoCompactWindow: 500_000 }), file({ modelSettings: { haiku: { autoCompactWindow: 100_000 } } })]), { hasAnySize: true, topLevelTokens: 500_000, perModelTokens: { haiku: 100_000 } });
    assert.deepEqual(getOwnAutoCompactWindows([file({ modelSettings: { haiku: { autoCompactWindow: 100_000 } } }), file({ modelSettings: { haiku: { autoCompactWindow: 'auto' } } })]), { hasAnySize: true, topLevelTokens: null, perModelTokens: {} });
    assert.deepEqual(getOwnAutoCompactWindows([file({ autoCompactWindow: 'auto' })]), { hasAnySize: false, topLevelTokens: null, perModelTokens: {} });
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

describe('getLaunchAutoCompactWindow', () => {
  it('idle compaction on, no cap and no window set anywhere: the launch carries the full window', () => {
    const layout = createLayout();
    writeJson(path.join(layout.userConfigDir, 'settings.json'), { model: 'opus' });
    assert.equal(getLaunchWindow(layout), claudeFullAutoCompactWindowTokens);
  });

  it('idle compaction off and no cap: nothing is set', () => {
    assert.equal(getLaunchWindow(createLayout(), { isIdleCompactionEnabled: false }), null);
  });

  it('a window the user set in ANY of the files is kept with no cap (nothing is set): user, project, local, managed and a managed drop-in', () => {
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
      assert.equal(getLaunchWindow(layout), null, `a window set in ${path.relative(rootDir, filePath)}`);
    }
  });

  it('a user\'s "auto" (the CLI\'s own ~400k default) is no window of theirs: the launch still carries the full one', () => {
    const layout = createLayout();
    writeJson(path.join(layout.userConfigDir, 'settings.json'), { autoCompactWindow: 'auto', modelSettings: { opus: { autoCompactWindow: 'auto' } } });
    assert.equal(getLaunchWindow(layout), claudeFullAutoCompactWindowTokens);
  });

  it('a settings file that is not valid JSON sets no window', () => {
    const layout = createLayout();
    fs.mkdirSync(path.join(layout.workDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(layout.workDir, '.claude', 'settings.json'), '{ "autoCompactWindow": ');
    assert.equal(getLaunchWindow(layout), claudeFullAutoCompactWindowTokens);
  });

  it('a context cap: every launch carries it, idle compaction on or off', () => {
    assert.equal(getLaunchWindow(createLayout(), { capTokens: 400_000 }), 400_000);
    assert.equal(getLaunchWindow(createLayout(), { capTokens: 400_000, isIdleCompactionEnabled: false }), 400_000);
  });

  it('a context cap and a size of the user\'s own: the smaller wins — a smaller own number keeps its own, a larger one gets the cap', () => {
    const smaller = createLayout();
    writeJson(path.join(smaller.workDir, '.claude', 'settings.json'), { autoCompactWindow: 300_000 });
    assert.equal(getLaunchWindow(smaller, { capTokens: 400_000 }), 300_000);
    const larger = createLayout();
    writeJson(path.join(larger.userConfigDir, 'settings.json'), { modelSettings: { opus: { autoCompactWindow: 800_000 } } });
    assert.equal(getLaunchWindow(larger, { capTokens: 400_000 }), 400_000);
  });

  it('a context cap and a smaller PER-MODEL size of the user\'s own: that model keeps its size, every other model gets the cap — not the smaller size for all', () => {
    // The bot's top-level value replaces the user's per-model ones (measured on 2.1.304), so the size rides beside the cap for its model.
    const layout = createLayout();
    writeJson(path.join(layout.userConfigDir, 'settings.json'), { modelSettings: { haiku: { autoCompactWindow: 100_000 }, opus: { autoCompactWindow: 800_000 } } });
    assert.deepEqual(getLaunchWindowSetting(layout, { capTokens: 400_000 }), { tokens: 400_000, perModelTokens: { haiku: 100_000 } });
    // A smaller top-level size of the user's lowers the top level; their per-model sizes beat it for their models: one below the cap
    // stays as it is — also above that top level (Sonnet runs at 350k without the bot, so with it too) —, one above the cap is capped.
    writeJson(path.join(layout.workDir, '.claude', 'settings.json'), { autoCompactWindow: 300_000, modelSettings: { sonnet: { autoCompactWindow: 350_000 }, haiku: { autoCompactWindow: 150_000 } } });
    assert.deepEqual(getLaunchWindowSetting(layout, { capTokens: 400_000 }), { tokens: 300_000, perModelTokens: { sonnet: 350_000, haiku: 150_000 } });
    writeJson(path.join(layout.workDir, '.claude', 'settings.local.json'), { modelSettings: { sonnet: { autoCompactWindow: 900_000 }, haiku: { autoCompactWindow: 300_000 } } });
    assert.deepEqual(getLaunchWindowSetting(layout, { capTokens: 400_000 }), { tokens: 300_000, perModelTokens: { sonnet: 400_000 } }, 'Sonnet at 900k is capped to 400k, not cut to the user\'s 300k top level; Haiku at 300k is the top level already');
    // Without a cap any size of the user's — a per-model one included — keeps the bot out, as before the cap existed.
    assert.equal(getLaunchWindowSetting(layout), null);
  });
});

describe('getAutoCompactWindowOfSettingsArgument — the window a live process runs under, by its launch file\'s name', () => {
  it('a `-window-<n>` file carries n; the older full-window files carry the full window; any other bot file the CLI\'s default', () => {
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('/home/user/.charness/claude-launch-hooks-window-400000.json'), { isKnown: true, tokens: 400_000 });
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('/home/user/.charness/claude-launch-hooks-window-400000-models-0a1b2c3d.json'), { isKnown: true, tokens: 400_000 }, 'the user\'s per-model sizes beside it change nothing of the top level');
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('/home/user/.charness/claude-profiles/work/charness-settings-skills-restore-without-bot-skills-window-1000000.json'), { isKnown: true, tokens: 1_000_000 });
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('/home/user/.charness/claude-launch-hooks-full-compact-window.json'), { isKnown: true, tokens: claudeFullAutoCompactWindowTokens });
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('/home/user/.charness/claude-profiles/work/charness-settings-skills-restore-full-compact-window.json'), { isKnown: true, tokens: claudeFullAutoCompactWindowTokens });
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('/home/user/.charness/claude-launch-hooks.json'), { isKnown: true, tokens: null });
  });

  it('no `--settings`, or settings passed inline (the file could not be written): unknown — and never stale', () => {
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument(null), { isKnown: false });
    assert.deepEqual(getAutoCompactWindowOfSettingsArgument('{"hooks":{},"autoCompactWindow":400000}'), { isKnown: false });
    assert.equal(checkIsLaunchAutoCompactWindowStale({ isKnown: false }, { tokens: 400_000, perModelTokens: {} }), false);
  });

  it('stale: a known window other than the one a launch carries now — the full one under a 400k cap, none under a cap, a cap with none in force', () => {
    assert.equal(checkIsLaunchAutoCompactWindowStale({ isKnown: true, tokens: claudeFullAutoCompactWindowTokens }, { tokens: 400_000, perModelTokens: {} }), true);
    assert.equal(checkIsLaunchAutoCompactWindowStale({ isKnown: true, tokens: null }, { tokens: 400_000, perModelTokens: {} }), true);
    assert.equal(checkIsLaunchAutoCompactWindowStale({ isKnown: true, tokens: 400_000 }, null), true);
    assert.equal(checkIsLaunchAutoCompactWindowStale({ isKnown: true, tokens: 400_000 }, { tokens: 400_000, perModelTokens: { haiku: 100_000 } }), false);
    assert.equal(checkIsLaunchAutoCompactWindowStale({ isKnown: true, tokens: null }, null), false);
  });
});
