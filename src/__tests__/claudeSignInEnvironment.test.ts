/**
 * @description A Claude account chosen in Telegram runs on its OWN sign-in (`utils/claudeSignInEnvironment.ts`).
 *
 * Claude Code takes a credential from its environment before the sign-in kept in the account's folder. What it does was measured on
 * 2.1.358 with made-up tokens, a throwaway folder and a local stand-in for the API:
 *  - `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, an `Authorization` line of `ANTHROPIC_CUSTOM_HEADERS` and an existing `ANTHROPIC_PROFILE`
 *    are sent in place of the folder's token; each cloud switch and the federation pair leave the folder unused;
 *  - `0`, an empty value and a federation rule without its organization leave the folder's sign-in in force;
 *  - with the credential gone, whatever `ANTHROPIC_BASE_URL` names gets the FOLDER's token — so a gateway's address goes with its credential.
 *
 * The launch is checked by running the bot's own wrapper script with a stand-in `claude` that writes down the names it was given.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildConfigDirEnvPrefix } from '../adapters/claudeCliAdapter';
import { getClaudeAuthCommandEnvironment } from '../utils/claudeProfiles';
import { findClaudeMachineSignIn, listClaudeSignInNamesToUnset } from '../utils/claudeSignInEnvironment';
import { buildWrapperScript, getJsonStreamSessionPaths } from '../utils/jsonStreamHost';
import { parseTmuxEnvironment } from '../utils/tmuxExec';

const accountDir = '/data/dir/claude-profiles/work';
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
const gateway = { ANTHROPIC_AUTH_TOKEN: 'made-up', ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_MODEL: 'gateway/model', ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a' };

/** The variables a stand-in `claude` started by the bot's wrapper script gets, on a machine with `machine` set. */
function readLaunchEnvironmentNames(machine: Record<string, string>, configDir: string | null): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sign-in-env-'));
  try {
    const paths = getJsonStreamSessionPaths(dir);
    const claudePath = path.join(dir, 'claude');
    fs.writeFileSync(claudePath, '#!/bin/sh\nenv | cut -d= -f1\n', { mode: 0o755 });
    execFileSync('mkfifo', [paths.stdinFifo]);
    const environment = { PATH: process.env.PATH ?? '/usr/bin:/bin', ...machine };
    fs.writeFileSync(paths.wrapperFile, buildWrapperScript(claudePath, [], dir, paths, null, configDir, null, null, environment), { mode: 0o755 });
    execFileSync(paths.wrapperFile, [], { env: environment, timeout: 10_000 });
    return fs.readFileSync(paths.stdoutFile, 'utf8').split('\n').filter((name) => name !== '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The names left in `machine` for a sign-in or a status probe of the account. */
function readSignInEnvironmentNames(machine: Record<string, string>, configDir: string | null): string[] {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, machine);
    return Object.keys(getClaudeAuthCommandEnvironment(configDir));
  } finally {
    for (const name of Object.keys(machine)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

describe('a named account runs on its own sign-in', () => {
  for (const [name, value] of Object.entries(replacements)) {
    it(`${name} of the machine reaches neither its sessions nor its sign-in and status probe`, () => {
      assert.ok(!readLaunchEnvironmentNames({ [name]: value }, accountDir).includes(name), 'the session');
      assert.ok(!readSignInEnvironmentNames({ [name]: value }, accountDir).includes(name), 'the sign-in and the probe');
      assert.ok(buildConfigDirEnvPrefix(accountDir, { [name]: value }).includes(name), 'the terminal-based session unsets it too');
    });
  }

  it('a gateway goes as a whole: its address would otherwise be sent the account\'s own sign-in', () => {
    const names = readLaunchEnvironmentNames(gateway, accountDir);
    for (const name of Object.keys(gateway)) assert.ok(!names.includes(name), name);
    const signInNames = readSignInEnvironmentNames(gateway, accountDir);
    for (const name of Object.keys(gateway)) assert.ok(!signInNames.includes(name), name);
  });

  it('a credential inside the custom headers goes, with the address it is for', () => {
    const machine = { ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a\nauthorization: Bearer made-up', ANTHROPIC_BASE_URL: 'https://gateway.example' };
    const names = readLaunchEnvironmentNames(machine, accountDir);
    for (const name of Object.keys(machine)) assert.ok(!names.includes(name), name);
  });

  it('a proxy that only passes the sign-in on, plain headers and a chosen model stay', () => {
    const machine = { ANTHROPIC_BASE_URL: 'https://proxy.example', ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a', ANTHROPIC_MODEL: 'opus' };
    const names = readLaunchEnvironmentNames(machine, accountDir);
    for (const name of Object.keys(machine)) assert.ok(names.includes(name), name);
    assert.ok(readLaunchEnvironmentNames({ CLAUDE_CODE_OAUTH_TOKEN: 'made-up', ANTHROPIC_MODEL: 'opus' }, accountDir).includes('ANTHROPIC_MODEL'), 'a token with no gateway takes no model along');
  });
});

describe('the main account keeps what the machine was given on purpose', () => {
  it('its sessions and its probe see the gateway and the token, never the metered API key', () => {
    const machine = { ...replacements, ...gateway };
    for (const names of [readLaunchEnvironmentNames(machine, null), readSignInEnvironmentNames(machine, null)]) {
      for (const name of Object.keys(machine)) assert.equal(names.includes(name), name !== 'ANTHROPIC_API_KEY', name);
    }
    assert.deepEqual(buildConfigDirEnvPrefix(null, machine), []);
  });
});

describe('the setting of the machine that wins over an account\'s sign-in', () => {
  /** A `~/.claude` whose `settings.json` holds `env`. */
  function withClaudeDir<T>(env: Record<string, unknown> | null, run: (homeClaudeDir: string) => T): T {
    const homeClaudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sign-in-settings-'));
    try {
      if (env !== null) fs.writeFileSync(path.join(homeClaudeDir, 'settings.json'), JSON.stringify({ env }));
      return run(homeClaudeDir);
    } finally {
      fs.rmSync(homeClaudeDir, { recursive: true, force: true });
    }
  }

  it('of the environment: each one for the main account, but the metered key the bot drops; none for a named account', () => {
    withClaudeDir(null, (homeClaudeDir) => {
      for (const [name, value] of Object.entries(replacements)) {
        const environment = name === 'ANTHROPIC_FEDERATION_RULE_ID' ? { [name]: value, ANTHROPIC_ORGANIZATION_ID: 'made-up' } : { [name]: value };
        const expected = name === 'ANTHROPIC_API_KEY' ? null : { variable: name, place: 'environment' };
        assert.deepEqual(findClaudeMachineSignIn({ configDir: null, homeClaudeDir, environment }), expected, name);
        assert.equal(findClaudeMachineSignIn({ configDir: accountDir, homeClaudeDir, environment }), null, `${name}, a named account`);
      }
    });
  });

  it('nothing wins with an empty value, a switch that is off, a rule without its organization, or plain headers', () => {
    withClaudeDir({ ANTHROPIC_MODEL: 'opus' }, (homeClaudeDir) => {
      const environment = { ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_USE_BEDROCK: '0', ANTHROPIC_FEDERATION_RULE_ID: 'made-up', ANTHROPIC_CUSTOM_HEADERS: 'X-Team: a', ANTHROPIC_BASE_URL: 'https://proxy.example' };
      assert.equal(findClaudeMachineSignIn({ configDir: null, homeClaudeDir, environment }), null);
    });
  });

  it('of Claude Code\'s own settings.json: for a named account too, whose folder links to it; it is named ahead of the environment', () => {
    withClaudeDir({ CLAUDE_CODE_USE_BEDROCK: 1, ANTHROPIC_API_KEY: 'made-up' }, (homeClaudeDir) => {
      const expected = { variable: 'CLAUDE_CODE_USE_BEDROCK', place: 'settings' };
      assert.deepEqual(findClaudeMachineSignIn({ configDir: null, homeClaudeDir, environment: { ANTHROPIC_AUTH_TOKEN: 'made-up' } }), expected);
      assert.deepEqual(findClaudeMachineSignIn({ configDir: homeClaudeDir, homeClaudeDir: '/nowhere', environment: {} }), expected);
    });
  });

  it('a worker an agent starts on a named account is told what to leave out: only what this machine holds', () => {
    assert.deepEqual(listClaudeSignInNamesToUnset({ PATH: '/bin' }), []);
    assert.deepEqual(listClaudeSignInNamesToUnset({ PATH: '/bin', ...gateway }).sort(), Object.keys(gateway).sort());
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
