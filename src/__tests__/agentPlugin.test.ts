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
  type ClaudeCodeVersionReading,
} from '../utils/agentPlugin';

const repoAgentPluginDir = path.join(fs.realpathSync(path.resolve(__dirname, '..', '..')), 'agent-plugin');

function reportVersion(version: string): () => Promise<ClaudeCodeVersionReading> {
  return async () => ({ version });
}

function reportFailure(failureReason: string): () => Promise<ClaudeCodeVersionReading> {
  return async () => ({ version: null, failureReason });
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

  test('Claude Code gets --plugin-dir with that folder; nothing when it is missing, for a CLI older than the flag or of unreadable version', async () => {
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.1.310 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir]);
    assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.0.25 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir], 'the first version with the flag');
    await withLogLines(async () => {
      assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.0.24 (Claude Code)')), [], 'it would exit «unknown option»');
      assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportFailure('exit 1')), []);
      assert.deepEqual(await getClaudeAgentPluginFlags('claude', true, undefined, reportVersion('2.1.310 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir], 'quiet the back-again line');
    });
    let isVersionRead = false;
    const recordRead = async (): Promise<ClaudeCodeVersionReading> => {
      isVersionRead = true;
      return { version: '2.1.310 (Claude Code)' };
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
    const recordRead = async (): Promise<ClaudeCodeVersionReading> => {
      isVersionRead = true;
      return { version: '2.1.310 (Claude Code)' };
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

  test('a CLI that answers its version slowly on a loaded host is still read, so its sessions keep the bot\'s skills', async () => {
    // On a 4-CPU CI runner booting 16 flows at once, `claude --version` took over 10 s: the read gave up, the version read as
    // unknown and the first sessions started without `--plugin-dir`. 12 s stands for such a host.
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

  test('launches that ask at once share one `claude --version` — the read a boot warmed is the one they wait for', async () => {
    const binary = writeClaude('claude', 0.3, '2.1.310 (Claude Code)');
    const warmRead = readClaudeCodeVersion(binary);
    const launches = await Promise.all([1, 2, 3].map(() => getClaudeAgentPluginFlags(binary, true)));
    assert.deepEqual(launches, [1, 2, 3].map(() => ['--plugin-dir', repoAgentPluginDir]));
    assert.deepEqual(await warmRead, { version: '2.1.310 (Claude Code)' });
    assert.equal(countRuns(), 1, 'one CLI process for the warm read and the three launches');
  });

  test('a failed read shared by callers at once is dropped, so the next call reads again', async () => {
    const binary = writeClaude('broken-claude', 0.3, '', 3);
    const together = await Promise.all([readClaudeCodeVersion(binary), readClaudeCodeVersion(binary)]);
    assert.deepEqual(together, [{ version: null, failureReason: 'exit 3' }, { version: null, failureReason: 'exit 3' }]);
    assert.equal(countRuns(), 1, 'the two callers shared one run');
    await readClaudeCodeVersion(binary);
    assert.equal(countRuns(), 2, 'not kept: read again');
  });

  test('a read cut off by its deadline says so — not «printed no version», not a CLI too old', async () => {
    assert.deepEqual(await readClaudeCodeVersion(writeClaude('slow-claude', 5, '2.1.310 (Claude Code)'), 200), { version: null, failureReason: 'timed out after 200 ms' });
    assert.deepEqual(await readClaudeCodeVersion(writeClaude('silent-claude', 0, '')), { version: null, failureReason: 'printed no version' });
    assert.deepEqual(await readClaudeCodeVersion(path.join(binDir, 'missing-claude')), { version: null, failureReason: 'exit ENOENT' });
  });

  test('/version and /doctor wait for a read under way only briefly, and the read goes on for the launches that share it', async () => {
    const binary = writeClaude('busy-claude', 1, '2.1.310 (Claude Code)');
    assert.deepEqual(await getClaudeCodeVersionDisplay(binary, 100), { kind: 'reading' });
    assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.310 (Claude Code)' }, 'the read was not cut short');
    assert.equal(countRuns(), 1, 'one run: the command joined the read and gave up waiting, nothing more');
    assert.deepEqual(await getClaudeCodeVersionDisplay(binary, 100), { kind: 'read', version: '2.1.310 (Claude Code)' });
    assert.deepEqual(await getClaudeCodeVersionDisplay(writeClaude('broken-claude', 0, '', 1), 2_000), { kind: 'unreadable' });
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
    assert.deepEqual(await refreshClaudeCodeVersion(binary), { version: null, failureReason: 'exit 1' });
    assert.deepEqual(await readClaudeCodeVersion(binary), { version: '2.1.320 (Claude Code)' }, 'a failed refresh keeps what was read');
    assert.equal(countRuns(), 3, 'the first read and two refreshes, nothing more');
  });

  test('a launch logs an unreadable version with its reason, apart from a CLI too old; the next readable one says the skills are back', async () => {
    const binary = path.join(binDir, 'logged-claude');
    const lines = await withLogLines(async () => {
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true, undefined, reportFailure('timed out after 20000 ms')), []);
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true, undefined, reportFailure('exit 1')), []);
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true, undefined, reportVersion('2.1.310 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir]);
      assert.deepEqual(await getClaudeAgentPluginFlags(binary, true, undefined, reportVersion('2.1.310 (Claude Code)')), ['--plugin-dir', repoAgentPluginDir]);
    });
    assert.deepEqual(lines, [
      `[agentPlugin] the version of Claude Code (${binary}) could not be read: timed out after 20000 ms; this session starts without the bot's skills, the next launch reads it again`,
      `[agentPlugin] the version of Claude Code (${binary}) could not be read: exit 1; this session starts without the bot's skills, the next launch reads it again`,
      `[agentPlugin] the version of Claude Code (${binary}) is read now (2.1.310 (Claude Code)); its sessions get the bot's skills again`,
    ]);
    assert.ok(lines.every((line) => !line.includes('predates')), 'an unreadable version is never called too old');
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
