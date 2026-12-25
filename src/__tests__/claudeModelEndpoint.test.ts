/**
 * @description Which setups may give a topic's Claude model names of its own (`utils/claudeModelEndpoint.ts`), over real files in a
 * temp folder: the process environment, every settings layer, Claude Code's own config folder, and what cannot be read. The names
 * `/model` takes without any of them: `modelProviders.test.ts`; the environment as tmux hands it on: `agentEnvironment.test.ts`; the
 * wiring: `topicsFollowGeneralE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkMayClaudeTakeAnyModelName, checkNamesClaudeEndpoint } from '../utils/claudeModelEndpoint';

const gatewayEnv = { ANTHROPIC_BASE_URL: 'https://gateway.example.test/anthropic' };

describe('claudeModelEndpoint: whether a topic\'s Claude may have model names of its own', () => {
  let homeDir = '';
  let homeClaudeDir = '';
  let accountDir = '';
  let settingsPath = '';

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-endpoint-'));
    homeClaudeDir = path.join(homeDir, '.claude');
    accountDir = path.join(homeDir, 'accounts', 'work');
    settingsPath = path.join(homeDir, 'project', '.claude', 'settings.local.json');
    for (const dir of [homeClaudeDir, accountDir, path.dirname(settingsPath)]) fs.mkdirSync(dir, { recursive: true });
  });

  afterEach(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  function check(input: { environment?: Record<string, string> | null; configDir?: string | null } = {}): boolean {
    return checkMayClaudeTakeAnyModelName({
      environment: input.environment === undefined ? {} : input.environment,
      settingsFilePaths: [path.join(homeDir, 'missing', 'settings.json'), settingsPath],
      configDir: input.configDir ?? null,
      homeClaudeDir,
    });
  }

  it('the variables: a gateway, a cloud provider; not Anthropic\'s own API and not a switch that is off', () => {
    for (const variables of [
      gatewayEnv,
      { ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.example.test' },
      { ANTHROPIC_BASE_URL: 'https://api.anthropic.com.example.test' },
      { CLAUDE_CODE_USE_BEDROCK: '1' },
      { CLAUDE_CODE_USE_VERTEX: 'true' },
      { CLAUDE_CODE_USE_FOUNDRY: 1 },
    ]) assert.equal(checkNamesClaudeEndpoint(variables), true, JSON.stringify(variables));
    for (const variables of [
      {},
      { ANTHROPIC_BASE_URL: '' },
      { ANTHROPIC_BASE_URL: 'https://api.anthropic.com/' },
      { CLAUDE_CODE_USE_BEDROCK: '0' },
      { CLAUDE_CODE_USE_VERTEX: 'false' },
      { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' },
    ]) assert.equal(checkNamesClaudeEndpoint(variables), false, JSON.stringify(variables));
  });

  it('nothing set anywhere: only the names Claude Code knows', () => {
    fs.writeFileSync(settingsPath, JSON.stringify({ model: 'opus', env: { DISABLE_TELEMETRY: '1' } }));
    fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ projects: {} }));
    assert.equal(check(), false);
  });

  it('the agent\'s environment, and one that could not be read', () => {
    assert.equal(check({ environment: gatewayEnv }), true);
    assert.equal(check({ environment: null }), true);
  });

  it('a settings file: its `env`, a gateway sign-in, a program that computes settings, a file that cannot be read', () => {
    for (const settings of [{ env: gatewayEnv }, { forceLoginGatewayUrl: 'https://gateway.example.test' }, { policyHelper: { path: '/opt/policy' } }]) {
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      assert.equal(check(), true, JSON.stringify(settings));
    }
    fs.writeFileSync(settingsPath, '{ "env": ');
    assert.equal(check(), true);
  });

  it('the config folder of the account the topic runs on, and of no other', () => {
    fs.writeFileSync(path.join(accountDir, '.claude.json'), JSON.stringify({ env: gatewayEnv }));
    assert.equal(check({ configDir: accountDir }), true);
    assert.equal(check(), false);
    fs.rmSync(path.join(accountDir, '.claude.json'));
    fs.writeFileSync(path.join(homeClaudeDir, 'remote-settings.json'), JSON.stringify({ settings: { env: gatewayEnv } }));
    assert.equal(check(), true);
    assert.equal(check({ configDir: accountDir }), false);
    fs.rmSync(path.join(homeClaudeDir, 'remote-settings.json'));
    fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ env: gatewayEnv }));
    assert.equal(check(), true, 'the default account keeps it beside its folder');
  });
});
