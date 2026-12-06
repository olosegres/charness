/**
 * @description Which Claude launches carry the full auto-compact window (`utils/claudeAutoCompactWindow.ts`): the settings a
 * user may have set the window in, read the way Claude Code 2.1.337 does (top level and per model; user, project, local and
 * managed files). That the value reaches a launched session is the process-level flow `autoCompactWindowE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  checkHasAutoCompactWindowSetting,
  checkShouldLaunchWithFullAutoCompactWindow,
  getClaudeManagedSettingsDir,
  getClaudeSettingsFilePaths,
} from '../utils/claudeAutoCompactWindow';

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-compact-window-'));
after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

let caseCounter = 0;

/** A fresh user folder, project folder and managed folder, all empty. */
function createLayout(): { userConfigDir: string; workDir: string; managedSettingsDir: string } {
  caseCounter += 1;
  const caseDir = path.join(rootDir, `case-${caseCounter}`);
  const layout = { userConfigDir: path.join(caseDir, 'user'), workDir: path.join(caseDir, 'project'), managedSettingsDir: path.join(caseDir, 'managed') };
  for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true });
  return layout;
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

describe('checkHasAutoCompactWindowSetting', () => {
  it('reads the top-level value and the per-model one; any value is the user\'s choice, "auto" too', () => {
    assert.equal(checkHasAutoCompactWindowSetting({ autoCompactWindow: 500_000 }), true);
    assert.equal(checkHasAutoCompactWindowSetting({ autoCompactWindow: 'auto' }), true);
    assert.equal(checkHasAutoCompactWindowSetting({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 400_000 } } }), true);
    assert.equal(checkHasAutoCompactWindowSetting({ modelSettings: { opus: { effortLevel: 'high' }, sonnet: { autoCompactWindow: 'auto' } } }), true);
  });

  it('a file without it — or no settings object at all — sets nothing', () => {
    assert.equal(checkHasAutoCompactWindowSetting({ model: 'opus', modelSettings: { opus: { effortLevel: 'high' } } }), false);
    assert.equal(checkHasAutoCompactWindowSetting({ modelSettings: ['autoCompactWindow'] }), false);
    assert.equal(checkHasAutoCompactWindowSetting({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' } }), false, 'a variable beats the bot\'s settings value by itself');
    assert.equal(checkHasAutoCompactWindowSetting(null), false);
    assert.equal(checkHasAutoCompactWindowSetting(['autoCompactWindow']), false);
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
    assert.equal(checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: true, settingsFilePaths: getClaudeSettingsFilePaths(layout) }), true);
  });

  it('idle compaction off: nothing is set', () => {
    const layout = createLayout();
    assert.equal(checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: false, settingsFilePaths: getClaudeSettingsFilePaths(layout) }), false);
  });

  it('a window the user set in ANY of the files is kept: user, project, local, managed and a managed drop-in', () => {
    const placements: Array<(layout: ReturnType<typeof createLayout>) => string> = [
      (layout) => path.join(layout.userConfigDir, 'settings.json'),
      (layout) => path.join(layout.workDir, '.claude', 'settings.json'),
      (layout) => path.join(layout.workDir, '.claude', 'settings.local.json'),
      (layout) => path.join(layout.managedSettingsDir, 'managed-settings.json'),
      (layout) => path.join(layout.managedSettingsDir, 'managed-settings.d', '50-window.json'),
    ];
    for (const getFilePath of placements) {
      const layout = createLayout();
      const filePath = getFilePath(layout);
      writeJson(filePath, { modelSettings: { opus: { autoCompactWindow: 400_000 } } });
      assert.equal(
        checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: true, settingsFilePaths: getClaudeSettingsFilePaths(layout) }),
        false,
        `a window set in ${path.relative(rootDir, filePath)}`,
      );
    }
  });

  it('a settings file that is not valid JSON sets no window', () => {
    const layout = createLayout();
    fs.mkdirSync(path.join(layout.workDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(layout.workDir, '.claude', 'settings.json'), '{ "autoCompactWindow": ');
    assert.equal(checkShouldLaunchWithFullAutoCompactWindow({ isIdleCompactionEnabled: true, settingsFilePaths: getClaudeSettingsFilePaths(layout) }), true);
  });
});
