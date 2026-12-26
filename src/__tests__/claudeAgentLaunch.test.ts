/**
 * How OpenCode 2 starts Claude Code for an account that runs on a Claude subscription (`openCodeV2/claudeAgentLaunch.ts`): the
 * launcher is really run here, against a script that prints its environment. On the real pin:
 * `openCodeV2Harness/openCodeV2ClaudeAgentLive.test.ts`.
 *
 * Test case: N/A; Charness has no Jira tracker.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { askClaudeAgentTarget, installClaudeAgentLauncher, planClaudeAgentLaunch, readClaudeAgentTarget, type ClaudeAgentTarget } from '../openCodeV2/claudeAgentLaunch';
import { buildOpenCodeV2ConfigContent, buildOpenCodeV2ServerEnvironment } from '../openCodeV2/openCodeV2Server';
import { getOpenCodeV2Store } from '../openCodeV2/storePaths';
import { writeLinkedClaudeAccount } from '../utils/claudeAgentAccounts';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { claudeGatewayModelNames, claudeNamedAccountUnsetNames } from '../utils/claudeSignInEnvironment';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agent-launch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const fakeClaudePath = path.join(root, "it's claude");
fs.writeFileSync(fakeClaudePath, '#!/bin/sh\nprintf "%s\\n" "$@"\necho ---\nenv\n', { mode: 0o755 });

/** Runs the launcher for `target` in `processEnv`, as OpenCode does, and reads back what Claude Code was given. */
function runLauncher(target: ClaudeAgentTarget | null, botEnv: NodeJS.ProcessEnv, processEnv: Record<string, string>) {
  const store = { root: fs.mkdtempSync(path.join(root, 'store-')) };
  const launch = planClaudeAgentLaunch(store, target, botEnv);
  installClaudeAgentLauncher(launch);
  const run = spawnSync(launch.launcherPath, ['--resume', 'a b'], { env: { PATH: process.env.PATH, HOME: '/home/user', ...processEnv }, encoding: 'utf8' });
  const [args, environment = ''] = run.stdout.split('---\n');
  const variables = Object.fromEntries(environment.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { ...run, mode: fs.statSync(launch.launcherPath).mode & 0o777, args: args.split('\n').filter(Boolean), variables };
}

const everyOverride = Object.fromEntries(claudeNamedAccountUnsetNames.map((name) => [name, '1']));

test('Claude Code starts in the account\'s folder with nothing that could pay or answer in its place, whatever OpenCode adds', () => {
  const { args, variables, status, mode } = runLauncher(
    { name: 'work', configDir: "/data/claude-profiles/it's work", claudePath: fakeClaudePath }, {},
    { ...everyOverride, CLAUDE_CONFIG_DIR: '/from/a/project', CLAUDE_CODE_ENTRYPOINT: 'opencode', GH_TOKEN: 'kept' },
  );
  assert.equal(status, 0);
  assert.equal(mode, 0o700);
  assert.deepEqual(args, ['--resume', 'a b']);
  assert.equal(variables.CLAUDE_CONFIG_DIR, "/data/claude-profiles/it's work");
  assert.deepEqual(claudeNamedAccountUnsetNames.filter((name) => name in variables), []);
  assert.deepEqual([variables.CLAUDE_CODE_ENTRYPOINT, variables.GH_TOKEN], ['opencode', 'kept']);
});

test('the main account loses them too, and names no folder but the one the bot itself was given', () => {
  const main = { name: 'work', configDir: null, claudePath: fakeClaudePath };
  const plain = runLauncher(main, { HOME: '/home/user' }, { ...everyOverride, CLAUDE_CONFIG_DIR: '/from/a/project' });
  assert.deepEqual(['CLAUDE_CONFIG_DIR', ...claudeNamedAccountUnsetNames].filter((name) => name in plain.variables), []);
  const moved = runLauncher(main, { CLAUDE_CONFIG_DIR: '/moved/claude' }, {});
  assert.equal(moved.variables.CLAUDE_CONFIG_DIR, '/moved/claude');
});

test('a gateway\'s names of the models go with the gateway, the person\'s own choice of models stays', () => {
  const target = { name: 'work', configDir: null, claudePath: fakeClaudePath };
  const models = Object.fromEntries(claudeGatewayModelNames.map((name) => [name, 'gateway-model']));
  const throughGateway = runLauncher(target, { CLAUDE_CODE_USE_BEDROCK: '1' }, models);
  assert.deepEqual(claudeGatewayModelNames.filter((name) => name in throughGateway.variables), []);
  const direct = runLauncher(target, {}, models);
  assert.deepEqual(claudeGatewayModelNames.filter((name) => name in direct.variables), [...claudeGatewayModelNames]);
});

test('no Claude account is chosen, or it is gone: Claude Code does not start on whichever login the machine has', () => {
  const { status, variables, stderr } = runLauncher(null, {}, {});
  assert.equal(status, 1);
  assert.deepEqual(variables, {});
  assert.match(stderr, /No Claude account/);

  const dataDirectory = fs.mkdtempSync(path.join(root, 'data-'));
  const dataHome = fs.mkdtempSync(path.join(root, 'home-'));
  assert.equal(readClaudeAgentTarget(dataDirectory, dataHome), null);
  writeLinkedClaudeAccount(dataHome, 'work');
  assert.equal(readClaudeAgentTarget(dataDirectory, dataHome), null, 'its folder is gone');
  const configDir = createClaudeProfileLayout({ dataDir: dataDirectory, name: 'work', homeClaudeDir: fs.mkdtempSync(path.join(root, 'claude-')) });
  assert.equal(readClaudeAgentTarget(dataDirectory, dataHome)?.configDir, configDir);
  writeLinkedClaudeAccount(dataHome, 'default');
  assert.equal(readClaudeAgentTarget(dataDirectory, dataHome)?.configDir, null);
});

test('the server itself starts without them, is told of the launcher, and its config names that one folder', () => {
  const store = getOpenCodeV2Store('/data', 'agent');
  const baseEnv = { ...everyOverride, HOME: '/home/user', PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/moved/claude' };
  const launch = planClaudeAgentLaunch(store, { name: 'work', configDir: '/data/claude-profiles/work', claudePath: fakeClaudePath }, baseEnv);
  const keyVariables = { ANTHROPIC_API_KEY: 'key', OPENCODE_API_KEY: 'zen' };
  const environment = buildOpenCodeV2ServerEnvironment(baseEnv, store, 'pw', '{}', { keyVariables, environment: {} }, launch);
  assert.deepEqual([...claudeNamedAccountUnsetNames, 'CLAUDE_CONFIG_DIR'].filter((name) => name in environment), []);
  assert.equal(environment.OPENCODE_CLAUDE_PATH, path.join(store.root, 'claude'));
  assert.equal(environment.OPENCODE_API_KEY, 'zen', 'other providers keep their keys');
  assert.equal(buildOpenCodeV2ServerEnvironment(baseEnv, store, 'pw', '{}', { keyVariables, environment: {} }).ANTHROPIC_API_KEY, 'key', 'any other account keeps them');

  const readFolder = (content: string) => JSON.parse(content).providers?.[claudeAgentProviderId].settings.configDir;
  assert.equal(readFolder(buildOpenCodeV2ConfigContent('/plugin', null, launch.configDir)), '/data/claude-profiles/work');
  assert.equal(readFolder(buildOpenCodeV2ConfigContent('/plugin', null)), undefined);
  const main = planClaudeAgentLaunch(store, { name: 'work', configDir: null, claudePath: fakeClaudePath }, { HOME: '/home/user' });
  assert.equal(main.configDir, '/home/user/.claude', 'said aloud, so that a project\'s config cannot name another');
});

test('Claude Code is asked who is signed in as the launcher starts it: in the account\'s folder, with nothing else that could answer', async () => {
  const seenPath = path.join(root, 'asked.json');
  const askedPath = path.join(root, 'asked-claude');
  const script = (answer: string, exitCode: number) => `#!/bin/sh\n{ printf '%s ' "$@"; echo; env; } > '${seenPath}'\necho '${answer}'\nexit ${exitCode}\n`;
  const ask = (answer: string, exitCode: number) => {
    fs.writeFileSync(askedPath, script(answer, exitCode), { mode: 0o755 });
    return askClaudeAgentTarget({ name: 'work', configDir: '/data/claude-profiles/work', claudePath: askedPath }, { ...everyOverride, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: '/moved/claude' });
  };
  assert.equal(await ask('{"loggedIn":true}', 0), true);
  const [args, ...variables] = fs.readFileSync(seenPath, 'utf8').split('\n');
  assert.equal(args.trim(), 'auth status --json');
  assert.ok(variables.includes('CLAUDE_CONFIG_DIR=/data/claude-profiles/work'));
  assert.deepEqual(claudeNamedAccountUnsetNames.filter((name) => variables.some((line) => line.startsWith(`${name}=`))), []);
  assert.equal(await ask('{"loggedIn":false}', 1), false);
  assert.equal(await ask('Segmentation fault', 139), null, 'no answer is not a no');
});
