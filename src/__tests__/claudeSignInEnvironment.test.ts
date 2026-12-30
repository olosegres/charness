/**
 * @description A Claude account chosen in Telegram runs on its OWN sign-in, and that sign-in never goes to a foreign address
 * (`utils/claudeSignInEnvironment.ts`, `utils/claudeAccountSettings.ts`).
 *
 * What Claude Code does was measured on 2.1.358 with made-up tokens, throwaway folders and a local stand-in for the API and a gateway:
 *  - a credential of the environment, or of any settings file (user, project, local, managed), is sent in place of the folder's token;
 *    `0`, an empty value and a federation rule without its organization leave the folder's sign-in in force;
 *  - whatever `ANTHROPIC_BASE_URL` names — in the environment or in any of those files, also one written while the session runs — gets the
 *    FOLDER's token when no credential is set beside it;
 *  - the settings given with `--settings` outrank the environment and every one of those files but the managed ones, an empty value included;
 *  - an agent's own commands inherit what these settings set, an emptied variable too — so only what is really set is emptied.
 *
 * The environment is checked by running the bot's own wrapper script with a stand-in `claude` that writes down the names it was given.
 * The same at process level: `apiBilledAccountE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildConfigDirEnvPrefix } from '../adapters/claudeCliAdapter';
import { buildClaudeAccountSettings, buildClaudeWorkerLaunch, checkIsClaudeAtOtherAddress, checkIsMainAccountOutOfReach, findClaudeMachineSignIn, readClaudeSettingsAddress, readClaudeSettingsSources, type ClaudeSettingsSource } from '../utils/claudeAccountSettings';
import { buildClaudeApiKeyHelperCommand } from '../utils/claudeApiKeyHelper';
import { prepareClaudeCompactHookFlags } from '../utils/claudeCompactHook';
import { getClaudeAuthCommandEnvironment, writeClaudeProfileApiKey } from '../utils/claudeProfiles';
import { buildWrapperScript, getJsonStreamSessionPaths } from '../utils/jsonStreamHost';
import { parseTmuxEnvironment } from '../utils/tmuxExec';

const accountDir = '/data/dir/claude-profiles/work';
const ownAddress = 'https://api.anthropic.com';
const foreignAddress = 'https://gateway.example';
/** Every variable that replaces the account's sign-in, with a value that puts it in force. */
const replacements: Record<string, string> = {
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: 'true',
  CLAUDE_CODE_USE_FOUNDRY: '1',
  CLAUDE_CODE_USE_MANTLE: '1',
  CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1',
  ANTHROPIC_AUTH_TOKEN: 'made-up',
  ANTHROPIC_API_KEY: 'made-up',
  CLAUDE_CODE_OAUTH_TOKEN: 'made-up',
  ANTHROPIC_PROFILE: 'made-up',
  ANTHROPIC_FEDERATION_RULE_ID: 'made-up',
};
/** What decides where the account's sign-in is sent and what goes with it: never left to a named account either. */
const addressing = { ANTHROPIC_BASE_URL: foreignAddress, ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a' };

let tempDir = '';
beforeEach(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sign-in-')); });
afterEach(() => { fs.rmSync(tempDir, { recursive: true, force: true }); });

/** The variables a stand-in `claude` started by the bot's wrapper script gets, on a machine with `machine` set. */
function readLaunchEnvironmentNames(machine: Record<string, string>, configDir: string | null, settingsAddress: string | null = null): string[] {
  const dir = fs.mkdtempSync(path.join(tempDir, 'launch-'));
  const paths = getJsonStreamSessionPaths(dir);
  const claudePath = path.join(dir, 'claude');
  fs.writeFileSync(claudePath, '#!/bin/sh\nenv | cut -d= -f1\n', { mode: 0o755 });
  execFileSync('mkfifo', [paths.stdinFifo]);
  // The script is built without a word about `machine`: the bot may not have seen it (another tmux server's, a shell's start file's).
  fs.writeFileSync(paths.wrapperFile, buildWrapperScript(claudePath, [], dir, paths, null, configDir, null, null, settingsAddress), { mode: 0o755 });
  execFileSync(paths.wrapperFile, [], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...machine }, timeout: 10_000 });
  return fs.readFileSync(paths.stdoutFile, 'utf8').split('\n').filter((name) => name !== '');
}

/** The names left in `machine` for a sign-in or a status probe of the account. */
function readSignInEnvironmentNames(machine: Record<string, string>, configDir: string | null, settingsAddress: string | null = null): string[] {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, machine);
    return Object.keys(getClaudeAuthCommandEnvironment(configDir, settingsAddress));
  } finally {
    for (const name of Object.keys(machine)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

type SettingsPlace = 'user' | 'project' | 'local' | 'managed';
interface SettingsText { env?: Record<string, unknown>; apiKeyHelper?: string }

/** The settings files of a machine: `files` written into throwaway folders and read back the way a launch in that project reads them. */
function createSettings(files: Partial<Record<SettingsPlace, SettingsText>>): { sources: ClaudeSettingsSource[]; paths: Record<SettingsPlace, string> } {
  const root = fs.mkdtempSync(path.join(tempDir, 'settings-'));
  const userConfigDir = path.join(root, 'home', '.claude');
  const workDir = path.join(root, 'project');
  const managedSettingsDir = path.join(root, 'managed');
  const paths: Record<SettingsPlace, string> = {
    user: path.join(userConfigDir, 'settings.json'),
    project: path.join(workDir, '.claude', 'settings.json'),
    local: path.join(workDir, '.claude', 'settings.local.json'),
    managed: path.join(managedSettingsDir, 'managed-settings.json'),
  };
  for (const place of ['user', 'project', 'local', 'managed'] as const) {
    fs.mkdirSync(path.dirname(paths[place]), { recursive: true });
    const text = files[place];
    if (text !== undefined) fs.writeFileSync(paths[place], JSON.stringify(text));
  }
  return { sources: readClaudeSettingsSources({ userConfigDir, workDir }, managedSettingsDir), paths };
}

/** The settings a session of a named account is started with. */
function buildSessionSettings(files: Partial<Record<SettingsPlace, SettingsText>>, environment: Record<string, string> = {}, configDir = accountDir) {
  return buildClaudeAccountSettings({ configDir, sources: createSettings(files).sources, environment, isEnvironmentInherited: false });
}

describe('a named account runs on its own sign-in: the environment', () => {
  for (const [name, value] of Object.entries({ ...replacements, ...addressing })) {
    it(`${name} of the machine reaches neither its sessions nor its sign-in and status probe, whether the bot knows of it or not`, () => {
      assert.ok(!readLaunchEnvironmentNames({ [name]: value }, accountDir).includes(name), 'the session');
      assert.ok(!readSignInEnvironmentNames({ [name]: value }, accountDir).includes(name), 'the sign-in and the probe');
      assert.ok(buildConfigDirEnvPrefix(accountDir).includes(name), 'the terminal-based session unsets it too');
    });
  }

  it('a chosen model and everything else stay', () => {
    const names = readLaunchEnvironmentNames({ ...replacements, ...addressing, ANTHROPIC_MODEL: 'opus', EDITOR: 'vi' }, accountDir);
    assert.ok(names.includes('ANTHROPIC_MODEL') && names.includes('EDITOR'));
  });
});

describe('a named account runs on its own sign-in: the settings files, outranked by the settings of its launch', () => {
  it('a gateway split in two — the address in the user\'s settings.json, the credential in the environment — gets nothing: the address is Anthropic\'s own', () => {
    const files = { user: { env: { ANTHROPIC_BASE_URL: foreignAddress } } };
    assert.deepEqual(buildSessionSettings(files, { ANTHROPIC_AUTH_TOKEN: 'made-up' }), { env: { ANTHROPIC_BASE_URL: ownAddress } });
    assert.ok(!readLaunchEnvironmentNames({ ANTHROPIC_AUTH_TOKEN: 'made-up' }, accountDir).includes('ANTHROPIC_AUTH_TOKEN'));
  });

  it('the address is written out with nothing set anywhere: one added while the session runs is read at once', () => {
    assert.deepEqual(buildSessionSettings({}), { env: { ANTHROPIC_BASE_URL: ownAddress } });
  });

  for (const place of ['user', 'project', 'local'] as const) {
    it(`everything that replaces its sign-in is emptied when the ${place} settings set it, the key helper too`, () => {
      const { ANTHROPIC_BASE_URL, ...emptied } = buildSessionSettings({ [place]: { env: { ...replacements, ...addressing }, apiKeyHelper: 'echo made-up' } }).env;
      assert.equal(ANTHROPIC_BASE_URL, ownAddress);
      // Claude Code itself ignores this one in a project's files.
      const expected = Object.keys({ ...replacements, ANTHROPIC_CUSTOM_HEADERS: '' }).filter((name) => place === 'user' || name !== 'CLAUDE_CODE_OAUTH_TOKEN');
      assert.deepEqual(Object.keys(emptied).sort(), expected.sort());
      assert.ok(Object.values(emptied).every((value) => value === ''));
      assert.equal(buildSessionSettings({ [place]: { apiKeyHelper: 'echo made-up' } }).apiKeyHelper, '');
    });
  }

  it('only what a file really sets is emptied: the agent\'s own commands inherit it, and an empty key hides the one of a project\'s own .env', () => {
    assert.deepEqual(buildSessionSettings({ user: { env: { ANTHROPIC_AUTH_TOKEN: 'made-up', EDITOR: 'vi' } } }, { ANTHROPIC_API_KEY: 'made-up' }).env, { ANTHROPIC_BASE_URL: ownAddress, ANTHROPIC_AUTH_TOKEN: '' });
  });

  it('an account with a pasted key keeps its own helper over a shared one', () => {
    writeClaudeProfileApiKey(tempDir, 'sk-ant-api03-made-up');
    const settings = buildSessionSettings({ user: { apiKeyHelper: 'echo made-up' } }, {}, tempDir);
    assert.equal(settings.apiKeyHelper, buildClaudeApiKeyHelperCommand(tempDir));
  });

  it('a gateway\'s model names mean nothing to Anthropic and go with it, wherever each half stands; without a gateway a chosen model stays', () => {
    const inEnvironment = { ANTHROPIC_AUTH_TOKEN: 'made-up', ANTHROPIC_MODEL: 'gateway/model' };
    assert.equal(buildSessionSettings({ user: { env: { ANTHROPIC_BASE_URL: foreignAddress } } }, inEnvironment).env.ANTHROPIC_MODEL, '');
    assert.equal(buildSessionSettings({ project: { env: { CLAUDE_CODE_USE_BEDROCK: 1, ANTHROPIC_DEFAULT_OPUS_MODEL: 'cloud.opus' } } }).env.ANTHROPIC_DEFAULT_OPUS_MODEL, '');
    assert.equal(buildSessionSettings({ user: { env: { ANTHROPIC_MODEL: 'opus', ANTHROPIC_AUTH_TOKEN: 'made-up' } } }).env.ANTHROPIC_MODEL, undefined);
    assert.equal(buildSessionSettings({ user: { env: { ANTHROPIC_BASE_URL: foreignAddress } } }, { ANTHROPIC_MODEL: 'opus' }).env.ANTHROPIC_MODEL, undefined, 'a proxy that only passes the sign-in on');
  });

  it('a worker an agent starts itself keeps the machine\'s environment, so its settings empty that too', () => {
    const { sources } = createSettings({ user: { env: { ANTHROPIC_AUTH_TOKEN: 'made-up' } } });
    const environment = { CLAUDE_CODE_OAUTH_TOKEN: 'made-up', ANTHROPIC_BASE_URL: foreignAddress, EDITOR: 'vi' };
    assert.deepEqual(buildClaudeAccountSettings({ configDir: accountDir, sources, environment, isEnvironmentInherited: true }), {
      env: { ANTHROPIC_BASE_URL: ownAddress, ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '' },
    });
  });
});

describe('a worker an agent starts itself: what it leaves out and the settings it gets', () => {
  /** A home folder of a throwaway user, where the main account and the project of the worker stand. */
  function createHome(userSettings: SettingsText) {
    const homeDir = fs.mkdtempSync(path.join(tempDir, 'home-'));
    fs.mkdirSync(path.join(homeDir, '.claude'));
    fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify(userSettings));
    return {
      homeDir,
      launch: (configDir: string | null, askerConfigDir: string | null, environment: Record<string, string> = {}) =>
        buildClaudeWorkerLaunch({ configDir, askerConfigDir, workDir: null, environment }, path.join(homeDir, '.claude')),
    };
  }

  it('from an agent on an added account to the main one: its folder is taken out, and the main account\'s sign-in goes to Anthropic, for the gateway\'s token is gone from that environment', () => {
    const { launch } = createHome({ env: { ANTHROPIC_BASE_URL: foreignAddress } });
    assert.deepEqual(launch(null, accountDir), { unsetEnv: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY'], settings: { env: { ANTHROPIC_BASE_URL: ownAddress } } });
    assert.deepEqual(createHome({}).launch(null, accountDir).settings, { env: { ANTHROPIC_BASE_URL: ownAddress } }, 'an address added later is read at once');
  });

  it('a main account that settings files sign in stays on that sign-in', () => {
    assert.deepEqual(createHome({ apiKeyHelper: 'echo made-up' }).launch(null, accountDir), { unsetEnv: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY'], settings: null });
    assert.deepEqual(createHome({ env: { ANTHROPIC_BASE_URL: foreignAddress, ANTHROPIC_AUTH_TOKEN: 'made-up' } }).launch(null, accountDir), { unsetEnv: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY'], settings: null });
  });

  it('from an agent on the main account to the main one: as the machine is set up; to an added account: its settings, whoever asks', () => {
    const { launch } = createHome({});
    assert.deepEqual(launch(null, null), { unsetEnv: ['ANTHROPIC_API_KEY'], settings: null });
    for (const askerConfigDir of [null, accountDir]) assert.deepEqual(launch(accountDir, askerConfigDir), { unsetEnv: ['ANTHROPIC_API_KEY'], settings: { env: { ANTHROPIC_BASE_URL: ownAddress } } });
  });

  it('a gateway\'s own key stays for a worker on the main account; a key of Anthropic\'s own, or one with no gateway beside it, never pays for a worker', () => {
    const inSettings = createHome({ env: { ANTHROPIC_BASE_URL: foreignAddress } }).launch;
    const inEnvironment = (key: string) => createHome({}).launch(null, null, { ANTHROPIC_BASE_URL: foreignAddress, ANTHROPIC_API_KEY: key });
    assert.deepEqual(inSettings(null, null, { ANTHROPIC_API_KEY: 'made-up' }).unsetEnv, []);
    assert.deepEqual(inEnvironment('made-up').unsetEnv, []);
    assert.deepEqual(inSettings(null, null, { ANTHROPIC_API_KEY: 'sk-ant-made-up' }).unsetEnv, ['ANTHROPIC_API_KEY']);
    assert.deepEqual(inEnvironment('sk-ant-made-up').unsetEnv, ['ANTHROPIC_API_KEY']);
    assert.deepEqual(createHome({}).launch(null, null, { ANTHROPIC_API_KEY: 'made-up' }).unsetEnv, ['ANTHROPIC_API_KEY']);
    assert.deepEqual(inSettings(accountDir, null, { ANTHROPIC_API_KEY: 'made-up' }).unsetEnv, ['ANTHROPIC_API_KEY'], 'an added account pays with its own sign-in alone');
  });

  it('beside a gateway, with no key in sight: the key is named all the same, for the agent may hold one of Anthropic\'s own that the bot does not see', () => {
    const inSettings = createHome({ env: { ANTHROPIC_BASE_URL: foreignAddress } }).launch;
    const inEnvironment = createHome({}).launch;
    for (const key of [undefined, '', '  ']) {
      const seen: Record<string, string> = key === undefined ? {} : { ANTHROPIC_API_KEY: key };
      assert.deepEqual(inSettings(null, null, seen).unsetEnv, ['ANTHROPIC_API_KEY'], JSON.stringify(key));
      assert.deepEqual(inEnvironment(null, null, { ANTHROPIC_BASE_URL: foreignAddress, ...seen }).unsetEnv, ['ANTHROPIC_API_KEY'], JSON.stringify(key));
    }
  });

  it('the main account is out of reach of an agent on an added one when it holds no sign-in of its own and no settings file gives it one', { skip: process.platform === 'darwin' }, () => {
    const checkIsOutOfReach = (homeDir: string, askerConfigDir: string | null) => checkIsMainAccountOutOfReach({ askerConfigDir, workDir: null }, homeDir);
    const { homeDir } = createHome({ env: { ANTHROPIC_BASE_URL: foreignAddress } });
    assert.equal(checkIsOutOfReach(homeDir, accountDir), true, 'the machine\'s environment alone signs it in, and that agent\'s processes do not have it');
    assert.equal(checkIsOutOfReach(homeDir, null), false, 'an agent on the main account has it');
    assert.equal(checkIsOutOfReach(createHome({ apiKeyHelper: 'echo made-up' }).homeDir, accountDir), false);
    fs.writeFileSync(path.join(homeDir, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'made-up' } }));
    assert.equal(checkIsOutOfReach(homeDir, accountDir), false);
  });
});

describe('the settings file of a named account\'s launch', () => {
  const launchOptions = { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: { tokens: 400_000, perModelTokens: {} } };
  const dataDirOf = (): string => path.join(tempDir, 'data');
  const readSettings = (flags: string[]): { env?: Record<string, string>; hooks?: unknown } => JSON.parse(fs.readFileSync(flags[1], 'utf8'));

  it('carries them beside the hooks, in a file of the account\'s own; the main account\'s shared file has none', () => {
    const flags = prepareClaudeCompactHookFlags(dataDirOf(), { configDir: tempDir, settings: buildSessionSettings({}) }, launchOptions);
    assert.equal(path.dirname(flags[1]), tempDir);
    assert.deepEqual(readSettings(flags).env, { ANTHROPIC_BASE_URL: ownAddress });
    assert.ok(readSettings(flags).hooks);
    assert.equal(readSettings(prepareClaudeCompactHookFlags(dataDirOf(), null, launchOptions)).env, undefined);
  });

  it('two projects whose settings differ never share a file, so one launch cannot take the other\'s; the name still tells the window', () => {
    const plain = prepareClaudeCompactHookFlags(dataDirOf(), { configDir: tempDir, settings: buildSessionSettings({}) }, launchOptions);
    const withToken = prepareClaudeCompactHookFlags(dataDirOf(), { configDir: tempDir, settings: buildSessionSettings({ project: { env: { ANTHROPIC_AUTH_TOKEN: 'made-up' } } }) }, launchOptions);
    assert.notEqual(plain[1], withToken[1]);
    assert.equal(readSettings(plain).env?.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(readSettings(withToken).env?.ANTHROPIC_AUTH_TOKEN, '');
    assert.match(withToken[1], /-window-400000\.json$/);
  });

  it('go inline when the file cannot be written: an account is never started without them', () => {
    const blocker = path.join(tempDir, 'file');
    fs.writeFileSync(blocker, '');
    const { warn } = console;
    console.warn = () => {};
    try {
      const [flag, value] = prepareClaudeCompactHookFlags(dataDirOf(), { configDir: path.join(blocker, 'work'), settings: buildSessionSettings({}) }, launchOptions);
      assert.equal(flag, '--settings');
      assert.deepEqual(JSON.parse(value).env, { ANTHROPIC_BASE_URL: ownAddress });
    } finally {
      console.warn = warn;
    }
  });
});

describe('the main account keeps what the machine was given on purpose', () => {
  it('its sessions and its probe see the gateway with its token AND its key: without the key the gateway would get the account\'s own token', () => {
    const machine = { ...replacements, ...addressing };
    for (const names of [readLaunchEnvironmentNames(machine, null), readSignInEnvironmentNames(machine, null)]) {
      for (const name of Object.keys(machine)) assert.ok(names.includes(name), name);
    }
    assert.deepEqual(buildConfigDirEnvPrefix(null), []);
  });

  it('a gateway whose address stands in a settings file keeps the key of the environment too', () => {
    const { sources } = createSettings({ project: { env: { ANTHROPIC_BASE_URL: foreignAddress } } });
    const settingsAddress = readClaudeSettingsAddress(sources);
    assert.ok(readLaunchEnvironmentNames({ ANTHROPIC_API_KEY: 'made-up' }, null, settingsAddress).includes('ANTHROPIC_API_KEY'));
    assert.ok(readSignInEnvironmentNames({ ANTHROPIC_API_KEY: 'made-up' }, null, settingsAddress).includes('ANTHROPIC_API_KEY'));
  });

  for (const [title, machine, settingsAddress] of [
    ['no address', {}, null],
    ['an empty one', { ANTHROPIC_BASE_URL: '' }, null],
    ['Anthropic\'s own', { ANTHROPIC_BASE_URL: ownAddress }, null],
    ['Anthropic\'s own with a path', { ANTHROPIC_BASE_URL: `${ownAddress}/` }, null],
    ['Anthropic\'s own in the settings, over a gateway\'s in the environment', { ANTHROPIC_BASE_URL: foreignAddress }, ownAddress],
  ] as const) {
    it(`with ${title} a metered key never pays in place of the subscription`, () => {
      const names = { ...machine, ANTHROPIC_API_KEY: 'made-up' };
      assert.ok(!readLaunchEnvironmentNames(names, null, settingsAddress).includes('ANTHROPIC_API_KEY'), 'the session');
      assert.ok(!readSignInEnvironmentNames(names, null, settingsAddress).includes('ANTHROPIC_API_KEY'), 'the probe');
    });
  }

  it('Anthropic\'s own key beside a foreign address never pays in place of the subscription either: a gateway\'s key is another one', () => {
    const machine = { ANTHROPIC_API_KEY: 'sk-ant-api03-made-up', ANTHROPIC_BASE_URL: foreignAddress };
    assert.ok(!readLaunchEnvironmentNames(machine, null).includes('ANTHROPIC_API_KEY'), 'the session');
    assert.ok(!readSignInEnvironmentNames(machine, null).includes('ANTHROPIC_API_KEY'), 'the probe');
    assert.equal(findClaudeMachineSignIn({ configDir: null, sources: [], environment: machine }), null, 'the screens');
  });

  it('an address that only begins like Anthropic\'s own is a foreign one', () => {
    const machine = { ANTHROPIC_API_KEY: 'made-up', ANTHROPIC_BASE_URL: `${ownAddress}.gateway.example` };
    assert.ok(readLaunchEnvironmentNames(machine, null).includes('ANTHROPIC_API_KEY'), 'the session');
    assert.ok(readSignInEnvironmentNames(machine, null).includes('ANTHROPIC_API_KEY'), 'the probe');
  });
});

describe('the setting that wins over an account\'s sign-in, for the screens', () => {
  it('of the environment: each one for the main account, a key only with a foreign address; none for a named account', () => {
    for (const [name, value] of Object.entries(replacements)) {
      const environment = name === 'ANTHROPIC_FEDERATION_RULE_ID' ? { [name]: value, ANTHROPIC_ORGANIZATION_ID: 'made-up' } : { [name]: value };
      const expected = name === 'ANTHROPIC_API_KEY' ? null : { variable: name, filePath: null };
      assert.deepEqual(findClaudeMachineSignIn({ configDir: null, sources: [], environment }), expected, name);
      assert.equal(findClaudeMachineSignIn({ configDir: accountDir, sources: [], environment }), null, `${name}, a named account`);
    }
    assert.deepEqual(findClaudeMachineSignIn({ configDir: null, sources: [], environment: { ANTHROPIC_API_KEY: 'made-up', ANTHROPIC_BASE_URL: foreignAddress } }), { variable: 'ANTHROPIC_API_KEY', filePath: null });
  });

  it('nothing wins with an empty value, a switch that is off, a rule without its organization, or plain headers', () => {
    const { sources } = createSettings({ user: { env: { ANTHROPIC_MODEL: 'opus' }, apiKeyHelper: '' } });
    const environment = { ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_USE_BEDROCK: '0', ANTHROPIC_FEDERATION_RULE_ID: 'made-up', ...addressing };
    assert.equal(findClaudeMachineSignIn({ configDir: null, sources, environment }), null);
  });

  for (const place of ['user', 'project', 'local', 'managed'] as const) {
    it(`of the ${place} settings: named with its file for the main account, a key and a key helper too; for a named account only the managed ones are out of the bot's reach`, () => {
      for (const [text, variable] of [
        [{ env: { CLAUDE_CODE_USE_BEDROCK: 1 } }, 'CLAUDE_CODE_USE_BEDROCK'],
        [{ env: { ANTHROPIC_API_KEY: 'made-up' } }, 'ANTHROPIC_API_KEY'],
        [{ apiKeyHelper: 'echo made-up' }, 'apiKeyHelper'],
      ] as const) {
        const { sources, paths } = createSettings({ [place]: text });
        const expected = { variable, filePath: paths[place] };
        assert.deepEqual(findClaudeMachineSignIn({ configDir: null, sources, environment: {} }), expected);
        assert.deepEqual(findClaudeMachineSignIn({ configDir: accountDir, sources, environment: {} }), place === 'managed' ? expected : null);
      }
    });
  }

  it('a named account that goes around a foreign address says so, wherever the address stands; the main one, and one with no such address, do not', () => {
    const around = { variable: 'ANTHROPIC_BASE_URL', filePath: null, isAddressBypassed: true };
    const { sources } = createSettings({ project: { env: { ANTHROPIC_BASE_URL: foreignAddress } } });
    assert.deepEqual(findClaudeMachineSignIn({ configDir: accountDir, sources, environment: {} }), around);
    assert.deepEqual(findClaudeMachineSignIn({ configDir: accountDir, sources: [], environment: { ANTHROPIC_BASE_URL: foreignAddress } }), around);
    assert.equal(findClaudeMachineSignIn({ configDir: null, sources, environment: {} }), null);
    assert.equal(findClaudeMachineSignIn({ configDir: accountDir, sources: [], environment: { ANTHROPIC_BASE_URL: ownAddress } }), null);
  });

  it('a managed address alone is said for a named account: its sign-in goes there', () => {
    const { sources, paths } = createSettings({ managed: { env: { ANTHROPIC_BASE_URL: foreignAddress } } });
    assert.deepEqual(findClaudeMachineSignIn({ configDir: accountDir, sources, environment: {} }), { variable: 'ANTHROPIC_BASE_URL', filePath: paths.managed });
  });

  it('a later file has the last word: a project that empties the user\'s token leaves the sign-in in force', () => {
    const { sources } = createSettings({ user: { env: { ANTHROPIC_AUTH_TOKEN: 'made-up' } }, project: { env: { ANTHROPIC_AUTH_TOKEN: '' } } });
    assert.equal(findClaudeMachineSignIn({ configDir: null, sources, environment: {} }), null);
  });
});

describe('whether a session talks to another address than Anthropic\'s own', () => {
  it('the main account goes where the settings files say, else the environment; Anthropic\'s own address is no other', () => {
    const { sources } = createSettings({ user: { env: { ANTHROPIC_BASE_URL: foreignAddress } } });
    assert.equal(checkIsClaudeAtOtherAddress({ configDir: null, sources, environment: {} }), true);
    assert.equal(checkIsClaudeAtOtherAddress({ configDir: null, sources: [], environment: { ANTHROPIC_BASE_URL: foreignAddress } }), true);
    assert.equal(checkIsClaudeAtOtherAddress({ configDir: null, sources: [], environment: {} }), false);
    assert.equal(checkIsClaudeAtOtherAddress({ configDir: null, sources: [], environment: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }), false);
  });

  it('a named account is taken there by an administrator\'s settings alone', () => {
    const { sources } = createSettings({ user: { env: { ANTHROPIC_BASE_URL: foreignAddress } } });
    assert.equal(checkIsClaudeAtOtherAddress({ configDir: accountDir, sources, environment: { ANTHROPIC_BASE_URL: foreignAddress } }), false);
    const managed = createSettings({ managed: { env: { ANTHROPIC_BASE_URL: foreignAddress } } });
    assert.equal(checkIsClaudeAtOtherAddress({ configDir: accountDir, sources: managed.sources, environment: {} }), true);
  });
});

describe('the environment an agent\'s session inherits from the running tmux server', () => {
  it('is read off its listing: a value of several lines whole, a removed variable left out', () => {
    const listing = 'ANTHROPIC_CUSTOM_HEADERS=X-Team: a\nAuthorization: Bearer made-up\n-CLAUDE_CODE_OAUTH_TOKEN\nEMPTY=\nURL=https://gateway.example/?a=b';
    assert.deepEqual(parseTmuxEnvironment(listing), {
      ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a\nAuthorization: Bearer made-up',
      EMPTY: '',
      URL: 'https://gateway.example/?a=b',
    });
  });
});
