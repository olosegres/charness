/**
 * @description `utils/agentPlugin.ts`: where the bot finds the skills it gives its agents, the Claude Code flags that
 * load them — none when the folder is missing, so a broken install starts its sessions without them instead of failing —
 * and the OpenCode side: the bot-owned config folder whose `skills` links to the package's, what the server's
 * environment gets (nothing when the operator set `OPENCODE_CONFIG_DIR`), and how a running server's launch is read
 * from `/proc` (only an `opencode … serve` process is ever judged, never a listener the bot cannot identify).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  getClaudeAgentPluginFlags,
  getClaudeCodeVersionDisplay,
  getInstalledClaudeCode,
  getUnloadedAgentSkillsDir,
  getOpenCodeAgentSkillsExpectation,
  getOpenCodeAgentConfigDir,
  getOpenCodeAgentConfigEnv,
  getOpenCodeAgentSkillsServerAction,
  getPidlessServerLaunchReading,
  openCodeConfigDirEnvName,
  parseOpenCodeServerLaunch,
  prepareOpenCodeAgentConfigDir,
  readClaudeCodeVersion,
  refreshClaudeCodeVersion,
  resolveAgentPluginDir,
} from '../utils/agentPlugin';

const repoAgentPluginDir = path.join(fs.realpathSync(path.resolve(__dirname, '..', '..')), 'agent-plugin');

/** A known-version source that answers `version` (null: not known yet). */
function reportVersion(version: string | null): () => string | null {
  return () => version;
}

/** Run `action` with `console.log` captured; resolves the lines it logged. */
async function withLogLines(action: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...parts: unknown[]) => {
    lines.push(parts.join(' '));
  };
  try {
    await action();
  } finally {
    console.log = originalLog;
  }
  return lines;
}

describe('agentPlugin', () => {
  test('the plugin folder is the package\'s own agent-plugin/', () => {
    assert.equal(resolveAgentPluginDir(), repoAgentPluginDir);
  });

  test('Claude Code gets --plugin-dir with that folder; nothing when it is missing or for a CLI known to be older than the flag — an unknown version gets it', async () => {
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.1.310 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir]);
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.0.25 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir], 'the first version with the flag');
    await withLogLines(async () => {
      assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.0.24 (Claude Code)')), [], 'it would exit «unknown option»');
      assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion(null)), ['--plugin-dir', repoAgentPluginDir], 'not known yet: every 2.0.25 or newer takes it');
    });
    let isVersionRead = false;
    const recordRead = (): string | null => {
      isVersionRead = true;
      return '2.1.310 (Claude Code)';
    };
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, null, recordRead), []);
    assert.equal(isVersionRead, false, 'no folder, no version read');
  });

  test('the skills restore calls the bot\'s skills unavailable exactly when a launch does not load them', () => {
    assert.equal(getUnloadedAgentSkillsDir(['--plugin-dir', repoAgentPluginDir], repoAgentPluginDir), null, 'loaded: available');
    assert.equal(getUnloadedAgentSkillsDir([], repoAgentPluginDir), path.join(repoAgentPluginDir, 'skills'), 'switched off or a CLI too old: their folder');
    assert.equal(getUnloadedAgentSkillsDir([], null), null, 'a broken install has no such folder');
  });

  test('a conversation with the bot\'s skills switched off gets no --plugin-dir, and the CLI is not even asked its version', async () => {
    let isVersionRead = false;
    const recordRead = (): string | null => {
      isVersionRead = true;
      return '2.1.310 (Claude Code)';
    };
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', false, undefined, recordRead), []);
    assert.equal(isVersionRead, false);
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, recordRead), ['--plugin-dir', repoAgentPluginDir], 'the same call with the skills on loads them');
  });

  test('the CLI version is read once per binary (a failed read is not kept: «one shared read» below)', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-claude-version-'));
    try {
      const callsFile = path.join(binDir, 'calls');
      const binary = path.join(binDir, 'claude');
      fs.writeFileSync(binary, `#!/bin/sh\necho call >> '${callsFile}'\necho '2.1.310 (Claude Code)'\n`, { mode: 0o755 });
      assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.310 (Claude Code)' });
      assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.310 (Claude Code)' });
      assert.equal(fs.readFileSync(callsFile, 'utf8'), 'call\n', 'one run of --version');
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('a CLI that answers its version slowly on a loaded host is still read, so the bot knows whether it takes the flag', async () => {
    // On a 4-CPU CI runner booting 16 flows at once, `claude --version` took over 10 s; the read's 20 s deadline still gets the
    // version (a launch does not wait for it: «a launch never waits» below). 12 s stands for such a host.
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-claude-version-'));
    try {
      const slow = path.join(binDir, 'slow-claude');
      fs.writeFileSync(slow, '#!/bin/sh\nsleep 12\necho \'2.1.310 (Claude Code)\'\n', { mode: 0o755 });
      assert.deepEqual(await readClaudeCodeVersion(slow), { version: '2.1.310 (Claude Code)' });
      assert.deepEqual(await getClaudeAgentPluginFlags(slow, true), ['--plugin-dir', repoAgentPluginDir], 'read once, from the cache');
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });
});

/** How long a test waits for a read a launch started (the fake answers in 0.3 s), and how often it looks. */
const launchReadWaitMs = 5_000;
const launchReadPollMs = 50;

describe('one shared read of the Claude Code version', () => {
  let binDir = '';
  let callsFile = '';

  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-claude-version-'));
    callsFile = path.join(binDir, 'calls');
  });
  afterEach(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  /** A `claude` that records each run, waits `delaySeconds`, then prints `output` and exits `exitCode`. */
  function writeClaude(name: string, delaySeconds: number, output: string, exitCode = 0): string {
    const binary = path.join(binDir, name);
    fs.writeFileSync(binary, `#!/bin/sh\necho call >> '${callsFile}'\nsleep ${delaySeconds}\necho '${output}'\nexit ${exitCode}\n`, { mode: 0o755 });
    return binary;
  }

  function countRuns(): number {
    return fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).length : 0;
  }

  test('a launch never waits for the version read: while it runs the launch takes the flag at once, and a version known too old later drops it', async () => {
    const binary = writeClaude('old-claude', 1, '2.0.24 (Claude Code)');
    const lines = await withLogLines(async () => {
      const warmRead = readClaudeCodeVersion(binary);
      const firstToEnd = await Promise.race([
        getClaudeAgentPluginFlags(binary, true).then((flags) => ({ launchFlags: flags })),
        warmRead.then(() => ({ launchFlags: null })),
      ]);
      assert.deepEqual(firstToEnd, { launchFlags: ['--plugin-dir', repoAgentPluginDir] }, 'the launch answered before the read ended, with the flag');
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true), ['--plugin-dir', repoAgentPluginDir], 'still not known: still the flag');
      assert.deepEqual(await warmRead, { version: '2.0.24 (Claude Code)' });
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true), [], 'known now — too old for the flag');
    });
    assert.equal(countRuns(), 1, 'the launches joined the warm read: one CLI process');
    assert.deepEqual(lines.filter((line) => line.includes('not known yet')), [
      `[agentPlugin] the version of Claude Code (${binary}) is not known yet; its sessions get --plugin-dir without waiting for it, as any 2.0.25 or newer takes the flag`,
    ], 'said once per binary');
  });

  test('with no version kept and no read running, a launch starts the one read the next launches go by', async () => {
    // Only launches touch this binary: the version can become known only through a read a launch started.
    const binary = writeClaude('cold-claude', 0.3, '2.0.24 (Claude Code)');
    const deadline = Date.now() + launchReadWaitMs;
    let flags: string[] = [];
    await withLogLines(async () => {
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true), ['--plugin-dir', repoAgentPluginDir], 'not known yet');
      do {
        await new Promise((resolve) => setTimeout(resolve, launchReadPollMs));
        flags = await getClaudeAgentPluginFlags(binary, true);
      } while (flags.length > 0 && Date.now() < deadline);
    });
    assert.deepEqual(flags, [], 'a later launch knows the version the first launch had read: too old');
    assert.equal(countRuns(), 1, 'one read for all the launches');
  });

  test('a failed read shared by callers at once is dropped, so the next call reads again', async () => {
    const binary = writeClaude('broken-claude', 0.3, '', 3);
    const together = await Promise.all([readClaudeCodeVersion(binary), readClaudeCodeVersion(binary)]);
    assert.deepEqual(together, [{ version: null, failureReason: 'exit 3', isBinaryMissing: false, isEndedByItself: true }, { version: null, failureReason: 'exit 3', isBinaryMissing: false, isEndedByItself: true }]);
    assert.equal(countRuns(), 1, 'the two callers shared one run');
    await readClaudeCodeVersion(binary);
    assert.equal(countRuns(), 2, 'not kept: read again');
  });

  test('a read cut off by its deadline says so — not «printed nothing», not a CLI too old', async () => {
    assert.deepEqual(await readClaudeCodeVersion(writeClaude('slow-claude', 5, '2.1.310 (Claude Code)'), 200), { version: null, failureReason: 'timed out after 200 ms', isBinaryMissing: false, isEndedByItself: false });
    assert.deepEqual(await readClaudeCodeVersion(writeClaude('silent-claude', 0, '')), { version: null, failureReason: 'printed nothing', isBinaryMissing: false, isEndedByItself: true });
    assert.deepEqual(await readClaudeCodeVersion(path.join(binDir, 'missing-claude')), { version: null, failureReason: 'exit ENOENT', isBinaryMissing: true, isEndedByItself: false });
  });

  test('/version and /doctor wait for a read under way only briefly, and the read goes on to its end', async () => {
    const binary = writeClaude('busy-claude', 1, '2.1.310 (Claude Code)');
    assert.deepEqual(await getClaudeCodeVersionDisplay(binary, 100), { kind: 'reading' });
    assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.310 (Claude Code)' }, 'the read was not cut short');
    assert.equal(countRuns(), 1, 'one run: the command joined the read and gave up waiting, nothing more');
    assert.deepEqual(await getClaudeCodeVersionDisplay(binary, 100), { kind: 'read', version: '2.1.310 (Claude Code)' });
    const lines = await withLogLines(async () => {
      assert.deepEqual(await getClaudeCodeVersionDisplay(writeClaude('broken-claude', 0, '', 1), 2_000), { kind: 'unreadable', failureReason: 'exit 1' }, 'there, but silent');
      assert.deepEqual(await getClaudeCodeVersionDisplay(path.join(binDir, 'missing-claude'), 2_000), { kind: 'missing' }, 'not there at all');
    });
    assert.equal(lines.length, 2, 'each failed read logged');
  });

  test('a kept version is refreshed in the background, one read at a time, and a failed refresh keeps it', async () => {
    const versionFile = path.join(binDir, 'version');
    const binary = path.join(binDir, 'updating-claude');
    // Prints the version file; `fail` makes it exit 1, as a CLI caught mid-update could.
    fs.writeFileSync(binary, `#!/bin/sh\necho call >> '${callsFile}'\nsleep 0.3\nread -r v < '${versionFile}'\n[ "$v" = fail ] && exit 1\necho "$v"\n`, { mode: 0o755 });
    assert.equal(refreshClaudeCodeVersion(binary), null, 'nothing kept yet: nothing to refresh');
    fs.writeFileSync(versionFile, '2.1.310 (Claude Code)\n');
    await readClaudeCodeVersion(binary);

    fs.writeFileSync(versionFile, '2.1.320 (Claude Code)\n');
    const refresh = refreshClaudeCodeVersion(binary);
    assert.ok(refresh, 'a kept version is read again');
    assert.equal(refreshClaudeCodeVersion(binary), null, 'not while that read runs');
    assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.310 (Claude Code)' }, 'a launch meanwhile takes the kept version, without waiting');
    assert.deepEqual(await refresh, { version: '2.1.320 (Claude Code)' });
    assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.320 (Claude Code)' }, 'the next caller sees the new version');

    fs.writeFileSync(versionFile, 'fail\n');
    const lines = await withLogLines(async () => {
      assert.deepEqual(await refreshClaudeCodeVersion(binary), { version: null, failureReason: 'exit 1', isBinaryMissing: false, isEndedByItself: true });
    });
    assert.deepEqual(lines, [`[agentPlugin] \`${binary} --version\` gave no version: exit 1; the version read before, 2.1.320 (Claude Code), stays`], 'no launch reads again: the kept version stays');
    assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.320 (Claude Code)' }, 'a failed refresh keeps what was read');
    assert.equal(countRuns(), 3, 'the first read and two refreshes, nothing more');
  });

  test('a Claude Code that updated itself under the bot is seen at once, without waiting, and its version is read in the background', async () => {
    const binary = path.join(binDir, 'claude');
    // As the installer leaves it: a link to the version's own file, turned to the new one by an update.
    fs.symlinkSync(writeClaude('2.1.358', 0, '2.1.358 (Claude Code)'), binary);
    assert.deepEqual(getInstalledClaudeCode(binary), { kind: 'notRead' }, 'a new bot: the read has just begun');
    await readClaudeCodeVersion(binary);
    assert.deepEqual(getInstalledClaudeCode(binary), { kind: 'known', version: '2.1.358 (Claude Code)' });
    assert.equal(countRuns(), 1, 'the same file: not read again');

    fs.rmSync(binary);
    fs.symlinkSync(writeClaude('2.1.400', 0.3, '2.1.400 (Claude Code)'), binary);
    assert.deepEqual(getInstalledClaudeCode(binary), { kind: 'changed' });
    assert.deepEqual(getInstalledClaudeCode(binary), { kind: 'changed' });
    const deadline = Date.now() + launchReadWaitMs;
    while (getInstalledClaudeCode(binary).kind === 'changed' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, launchReadPollMs));
    assert.deepEqual(getInstalledClaudeCode(binary), { kind: 'known', version: '2.1.400 (Claude Code)' });
    assert.equal(countRuns(), 2, 'one read for the update');
  });

  test('a failed read logs its reason — not a CLI too old — and the next launch, which still takes the flag, reads again', async () => {
    const binary = writeClaude('broken-claude', 0, '', 3);
    const lines = await withLogLines(async () => {
      await readClaudeCodeVersion(binary);
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true), ['--plugin-dir', repoAgentPluginDir]);
      await readClaudeCodeVersion(binary);
    });
    assert.deepEqual(lines.filter((line) => line.includes('gave no version')), [
      `[agentPlugin] \`${binary} --version\` gave no version: exit 3; the next launch reads it again`,
      `[agentPlugin] \`${binary} --version\` gave no version: exit 3; the next launch reads it again`,
    ]);
    assert.ok(lines.every((line) => !line.includes('predates')), 'an unreadable version is never called too old');
    assert.equal(countRuns(), 2, 'the launch started the second read, which the last call joined');
  });
});

describe('the OpenCode config folder', () => {
  let dataDir = '';
  const skillsTarget = path.join(repoAgentPluginDir, 'skills');

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-agent-plugin-'));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('is created in DATA_DIR with a skills link to the package\'s skills, and OpenCode finds the orchestration add-on through it', () => {
    const configDir = prepareOpenCodeAgentConfigDir(dataDir);
    assert.equal(configDir, getOpenCodeAgentConfigDir(dataDir));
    assert.equal(fs.readlinkSync(path.join(dataDir, 'opencode-config', 'skills')), skillsTarget);
    assert.ok(fs.existsSync(path.join(dataDir, 'opencode-config', 'skills', 'charness-orchestration', 'SKILL.md')));
    assert.equal(prepareOpenCodeAgentConfigDir(dataDir), configDir, 'a second boot finds it ready');
  });

  test('a stale link (the package moved) is re-pointed; a skills folder that is not the bot\'s link is left alone', () => {
    const skillsLink = path.join(getOpenCodeAgentConfigDir(dataDir), 'skills');
    fs.mkdirSync(path.dirname(skillsLink), { recursive: true });
    fs.symlinkSync('/old/package/agent-plugin/skills', skillsLink);
    assert.equal(prepareOpenCodeAgentConfigDir(dataDir), getOpenCodeAgentConfigDir(dataDir));
    assert.equal(fs.readlinkSync(skillsLink), skillsTarget);

    fs.unlinkSync(skillsLink);
    fs.mkdirSync(path.join(skillsLink, 'someone-elses'), { recursive: true });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      assert.equal(prepareOpenCodeAgentConfigDir(dataDir), null);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(fs.existsSync(path.join(skillsLink, 'someone-elses')), 'untouched');
  });

  test('nothing to link without the plugin folder', () => {
    assert.equal(prepareOpenCodeAgentConfigDir(dataDir, null), null);
    assert.equal(fs.existsSync(getOpenCodeAgentConfigDir(dataDir)), false);
  });

  test('the server gets OPENCODE_CONFIG_DIR with the folder; an operator\'s own variable is kept and nothing is added', () => {
    assert.deepEqual(getOpenCodeAgentConfigEnv({}, dataDir, true), { [openCodeConfigDirEnvName]: getOpenCodeAgentConfigDir(dataDir) });
    const originalLog = console.log;
    console.log = () => {};
    try {
      assert.deepEqual(getOpenCodeAgentConfigEnv({ [openCodeConfigDirEnvName]: '/operator/own' }, dataDir, true), {});
    } finally {
      console.log = originalLog;
    }
    assert.deepEqual(getOpenCodeAgentSkillsExpectation({ [openCodeConfigDirEnvName]: '/operator/own' }, dataDir, true), { kind: 'unmanaged' });
    assert.deepEqual(getOpenCodeAgentSkillsExpectation({}, dataDir, true), { kind: 'offered', configDir: getOpenCodeAgentConfigDir(dataDir) });
  });

  test('with the instance\'s skills switched off the server gets no folder, and none is prepared for it', () => {
    assert.deepEqual(getOpenCodeAgentConfigEnv({}, dataDir, false), {});
    assert.equal(fs.existsSync(getOpenCodeAgentConfigDir(dataDir)), false, 'nothing is linked for a server that is not to offer it');
    assert.deepEqual(getOpenCodeAgentSkillsExpectation({}, dataDir, false), { kind: 'withheld', configDir: getOpenCodeAgentConfigDir(dataDir) });
    assert.deepEqual(getOpenCodeAgentSkillsExpectation({ [openCodeConfigDirEnvName]: '/operator/own' }, dataDir, false), { kind: 'unmanaged' }, 'the operator\'s own variable is theirs either way');
  });

  test('a folder that cannot be prepared is no expected folder: no server is replaced for skills it would not get', () => {
    fs.mkdirSync(path.join(getOpenCodeAgentConfigDir(dataDir), 'skills', 'someone-elses'), { recursive: true });
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(getOpenCodeAgentSkillsExpectation({}, dataDir, true), { kind: 'unmanaged' });
    } finally {
      console.warn = originalWarn;
    }
  });

  test('a relative DATA_DIR names the same absolute folder the server is started with', () => {
    assert.equal(getOpenCodeAgentConfigDir('relative-data'), path.join(process.cwd(), 'relative-data', 'opencode-config'));
  });
});

describe('reading a running server\'s launch', () => {
  const env = (entries: string[]): string => `${entries.join('\0')}\0`;
  const serveArgv = ['opencode', 'serve', '--hostname', '127.0.0.1', '--port', '4096'];

  test('an opencode serve process: the OPENCODE_CONFIG_DIR it was started with, or none', () => {
    assert.deepEqual(parseOpenCodeServerLaunch(serveArgv, env(['HOME=/home/user', 'OPENCODE_CONFIG_DIR=/home/user/.charness/opencode-config'])), { kind: 'openCodeServe', configDir: '/home/user/.charness/opencode-config' });
    assert.deepEqual(parseOpenCodeServerLaunch(['/usr/lib/node_modules/opencode-ai/bin/opencode.exe', 'serve'], env(['HOME=/home/user'])), { kind: 'openCodeServe', configDir: null });
  });

  test('anything else is unknown: a test runner holding a stand-in server, a sleep, another tool', () => {
    for (const argv of [['node', '--test', 'fakeOpenCodeServer.ts'], ['sleep', '3600'], ['python3', '-m', 'http.server', 'serve'], []]) {
      assert.deepEqual(parseOpenCodeServerLaunch(argv, env(['OPENCODE_CONFIG_DIR=/x'])), { kind: 'unknown' }, argv.join(' '));
    }
  });

  test('the boot step replaces only an opencode serve the bot owns, started without the folder it now offers', () => {
    const botFolder = '/home/user/.charness/opencode-config';
    const offered = { kind: 'offered' as const, configDir: botFolder };
    const started = (configDir: string | null, isOwnedByBot = true) => ({ kind: 'openCodeServe' as const, configDir, isOwnedByBot });
    assert.equal(getOpenCodeAgentSkillsServerAction(started(null), offered), 'replace');
    assert.equal(getOpenCodeAgentSkillsServerAction(started('/old'), offered), 'replace');
    assert.equal(getOpenCodeAgentSkillsServerAction(started(botFolder), offered), 'none');
    assert.equal(getOpenCodeAgentSkillsServerAction(started(null, false), offered), 'skipNotOwned', 'D5: never a server the bot does not own');
    assert.equal(getOpenCodeAgentSkillsServerAction(started(botFolder, false), offered), 'none', 'it already offers them');
    assert.equal(getOpenCodeAgentSkillsServerAction({ kind: 'unknown' }, offered), 'skipUnidentified');
    assert.equal(getOpenCodeAgentSkillsServerAction(started(null), { kind: 'unmanaged' }), 'none', 'the bot offers no folder');
    assert.equal(getOpenCodeAgentSkillsServerAction({ kind: 'unknown' }, { kind: 'unmanaged' }), 'none');
    assert.equal(getOpenCodeAgentSkillsServerAction({ kind: 'none' }, offered), 'none', 'no server listens: nothing to replace, nothing to say');
  });

  test('with the instance\'s skills off, the boot step replaces an owned server that carries the bot\'s folder — and only that', () => {
    const botFolder = '/home/user/.charness/opencode-config';
    const withheld = { kind: 'withheld' as const, configDir: botFolder };
    const started = (configDir: string | null, isOwnedByBot = true) => ({ kind: 'openCodeServe' as const, configDir, isOwnedByBot });
    assert.equal(getOpenCodeAgentSkillsServerAction(started(botFolder), withheld), 'replace');
    assert.equal(getOpenCodeAgentSkillsServerAction(started(null), withheld), 'none', 'it already offers nothing');
    assert.equal(getOpenCodeAgentSkillsServerAction(started('/operator/own'), withheld), 'none', 'a folder of the operator\'s is not the bot\'s to take away');
    assert.equal(getOpenCodeAgentSkillsServerAction(started(botFolder, false), withheld), 'skipNotOwned', 'D5: never a server the bot does not own');
    assert.equal(getOpenCodeAgentSkillsServerAction({ kind: 'unknown' }, withheld), 'skipUnidentified');
    assert.equal(getOpenCodeAgentSkillsServerAction({ kind: 'none' }, withheld), 'none');
  });

  test('no listener PID found: `none` only when no server answers — an unreadable PID with a server answering stays `unknown`', () => {
    assert.deepEqual(getPidlessServerLaunchReading(false), { kind: 'none' });
    assert.deepEqual(getPidlessServerLaunchReading(true), { kind: 'unknown' }, 'another user\'s server, or no lsof / ss: still said once');
  });
});
