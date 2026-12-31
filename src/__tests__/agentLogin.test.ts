/**
 * @description The out-of-band sign-in drivers (`agentLogin/agentLogin.ts`) against
 * their ports, with a real pty and stand-in `claude` / `opencode` CLIs: the sign-in
 * link goes out once the "paste the code" prompt is up, the pasted code reaches the
 * CLI and its message is deleted, the outcome is read from the CLI's own status, and
 * a cancel ends the pty without a report.
 *
 * The stand-ins are tiny node scripts behind `sh` launchers (the bot resolves the
 * binaries through `CLAUDE_BIN` / `OPENCODE_BIN`); each records its pid and the code
 * it was given, so a test can see the process end and what reached it.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendLimitsListNote, createAgentLogin, type AgentLoginPorts, type ClaudeLoginProfile } from '../agentLogin/agentLogin';
import type { ClaudeAuthStatus } from '../utils/claudeProfiles';
import { createOpenCodeProfile, removeOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import type { SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { checkIsProcessAlive, killRecordedProcess } from './recordedProcess';

const key: SessionKey = makeTelegramKey(-1001111111111, 4242);
const pastedCode = 'fake-oauth-code-4711';
const claudeLoginUrl = 'https://claude.example.test/oauth/authorize?code=true';
const openCodeLoginUrl = 'https://auth.example.test/authorize?client=opencode';
const loopbackState = 'st4t3-9d2f';
const openCodeRelayNotice = '🔐 Login code relayed to OpenCode — the token message was deleted from history.';
const secretMessageId = 901;
const strayMessageId = 902;
/** The localized shortcut line under every "paste the code" prompt. */
const escToCancelHint = '/esc to cancel';
const stepMs = 50;
const waitTimeoutMs = 15_000;

/** `claude auth login` prints the link and the paste prompt, then takes the code and exits 0. */
const fakeClaudeSource = `
const fs = require('fs');
const dir = process.env.FAKE_LOGIN_DIR;
fs.writeFileSync(dir + '/claude.pid', String(process.pid));
fs.writeFileSync(dir + '/claude.configdir', process.env.CLAUDE_CONFIG_DIR || '');
fs.writeFileSync(dir + '/claude.argv', JSON.stringify(process.argv.slice(2)));
process.stdout.write('If the browser did not open, visit: ${claudeLoginUrl}\\n\\nPaste code here if prompted > ');
process.stdin.setEncoding('utf8');
process.stdin.once('data', (line) => { fs.writeFileSync(dir + '/claude.code', line.trim()); process.exit(0); });
`;

/**
 * `opencode auth login` FAILS (exit 1) after it got its code, whichever way. Paste mode prints the link and a paste
 * prompt and takes the code on its terminal; loopback mode prints a link whose redirect is a local callback server
 * and takes the code as a request on that server (what a remote browser could not deliver).
 */
const fakeOpenCodeSource = `
const fs = require('fs');
const http = require('http');
const path = require('path');
const dir = process.env.FAKE_LOGIN_DIR;
fs.writeFileSync(dir + '/opencode.pid', String(process.pid));
fs.writeFileSync(dir + '/opencode.argv', JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(dir + '/opencode.datahome', process.env.XDG_DATA_HOME || '');
if (process.env.FAKE_OPENCODE_MODE === 'fail') {
  process.stdout.write('\\u001b[31m■\\u001b[39m  Failed to authorize: Error: listen EADDRINUSE: address already in use :::1455\\n');
  setTimeout(() => process.exit(1), 50);
} else if (process.env.FAKE_OPENCODE_MODE === 'loopback') {
  const server = http.createServer((request, response) => {
    fs.writeFileSync(dir + '/opencode.callback', request.url);
    const token = process.env.FAKE_OPENCODE_TOKEN;
    if (token) {
      const authDir = path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share'), 'opencode');
      fs.mkdirSync(authDir, { recursive: true });
      fs.writeFileSync(path.join(authDir, 'auth.json'), JSON.stringify({ openai: { type: 'oauth', access: token, refresh: 'r', expires: Date.now() + 3600000 } }));
    }
    response.end('ok', () => process.exit(token ? 0 : 1));
  });
  server.listen(0, '127.0.0.1', () => {
    const redirect = encodeURIComponent('http://localhost:' + server.address().port + '/auth/callback');
    process.stdout.write('Go to: https://auth.example.test/authorize?redirect_uri=' + redirect + '&state=${loopbackState}\\n\\nWaiting for authorization...');
  });
} else {
  process.stdout.write('Go to: ${openCodeLoginUrl}\\n\\nPaste the code here: ');
  process.stdin.setEncoding('utf8');
  process.stdin.once('data', (line) => { fs.writeFileSync(dir + '/opencode.code', line.trim()); process.exit(1); });
}
`;

interface RecordedPorts {
  ports: AgentLoginPorts;
  replies: string[];
  deletedMessageIds: number[];
  clearedAuthNoticeKeys: SessionKey[];
  /** The `CLAUDE_CONFIG_DIR` each `claude auth status` probe ran with (`undefined` = not set). */
  statusProbeConfigDirs: Array<string | undefined>;
  /** What a profile sign-in reported at its end. */
  profileReports: Array<{ profile: ClaudeLoginProfile; status: ClaudeAuthStatus | null }>;
}

let workDir = '';
const savedEnv: Record<string, string | undefined> = {};

function writeLauncher(name: string, source: string): string {
  const scriptPath = path.join(workDir, `${name}.js`);
  fs.writeFileSync(scriptPath, source);
  const launcherPath = path.join(workDir, name);
  fs.writeFileSync(launcherPath, `#!/bin/sh\nexec '${process.execPath}' '${scriptPath}' "$@"\n`, { mode: 0o755 });
  return launcherPath;
}

/** A named OpenAI login «Second» on disk, in a data dir of its own (a sign-in re-reads its login before it starts and when it ends). */
function createNamedLogin(): OpenCodeProfile {
  return createOpenCodeProfile(fs.mkdtempSync(path.join(workDir, 'data-')), 'second', 'Second', 'openai');
}

/** Ports that record what the drivers did; `statusStdout` is what the `claude auth status` probe prints. */
function createRecordedPorts(statusStdout: string): RecordedPorts {
  const recorded: RecordedPorts = {
    replies: [],
    deletedMessageIds: [],
    clearedAuthNoticeKeys: [],
    statusProbeConfigDirs: [],
    profileReports: [],
    ports: {
      replyToThread: async (_key, text) => {
        recorded.replies.push(text);
        return recorded.replies.length;
      },
      deleteThreadMessage: async (_key, messageId) => {
        recorded.deletedMessageIds.push(messageId);
        return true;
      },
      clearAuthNotice: (clearedKey) => {
        recorded.clearedAuthNoticeKeys.push(clearedKey);
      },
      execFileAsync: async (_file, _args, options) => {
        recorded.statusProbeConfigDirs.push(options.env?.CLAUDE_CONFIG_DIR);
        return { stdout: statusStdout };
      },
      onClaudeProfileAuthStatus: async (_key, profile, status) => {
        recorded.profileReports.push({ profile, status });
      },
    },
  };
  return recorded;
}

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function readFakeFile(name: string): string {
  return fs.readFileSync(path.join(workDir, name), 'utf8');
}

describe('agentLogin: the sign-in drivers', () => {
  before(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-login-'));
    for (const name of ['CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'OPENCODE_BIN', 'FAKE_LOGIN_DIR', 'HOME', 'XDG_DATA_HOME', 'FAKE_OPENCODE_MODE', 'FAKE_OPENCODE_TOKEN']) savedEnv[name] = process.env[name];
    process.env.CLAUDE_BIN = writeLauncher('claude', fakeClaudeSource);
    process.env.OPENCODE_BIN = writeLauncher('opencode', fakeOpenCodeSource);
    process.env.FAKE_LOGIN_DIR = workDir;
    // `readOpenCodeProviderAuthed` reads `<HOME>/.local/share/opencode/auth.json`: an empty home has none.
    process.env.HOME = path.join(workDir, 'home');
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.XDG_DATA_HOME;
  });

  afterEach(() => {
    // A failed assertion must not leave a stand-in CLI behind: its pty would keep the test process alive.
    for (const pidFile of ['claude.pid', 'opencode.pid']) {
      killRecordedProcess(path.join(workDir, pidFile), 'SIGTERM');
      fs.rmSync(path.join(workDir, pidFile), { force: true });
    }
  });

  after(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('relays the link once the paste prompt is up; the code reaches the CLI, its message is deleted and the confirmed sign-in clears the logged-out notice', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);

    await login.startClaudeAuthLogin(key);
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), false, 'nothing is awaited before the CLI printed its prompt');
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), true, 'the next plain message is the code');
    assert.ok(recorded.replies[0].endsWith(escToCancelHint), 'the link message offers /esc as the way out');

    assert.equal(await login.submitClaudeAuthLoginCode(key, ` ${pastedCode} `, secretMessageId), true);
    assert.deepEqual(recorded.deletedMessageIds, [secretMessageId], 'the code message is a single-use secret');
    await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('Signed in to Claude')));

    assert.equal(readFakeFile('claude.code'), pastedCode, 'the code reached the CLI, trimmed');
    assert.equal(recorded.clearedAuthNoticeKeys.length, 1, 'the pinned logged-out notice is retired on success');
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), false, 'the finished flow is forgotten');
  });

  it('checkIsAnyLoginInProgress: true from the start of a sign-in to its end, however it ends — the updater never restarts under one', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    assert.equal(login.checkIsAnyLoginInProgress(), false);

    await login.startClaudeAuthLogin(key);
    assert.equal(login.checkIsAnyLoginInProgress(), true, 'before the link is even relayed');
    login.cancelClaudeAuthLogin(key);
    assert.equal(login.checkIsAnyLoginInProgress(), false, 'cancelled');

    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.equal(login.checkIsAnyLoginInProgress(), true);
    await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
    await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('Signed in to Claude')));
    assert.equal(login.checkIsAnyLoginInProgress(), false, 'finished');
  });

  it('reports a failed sign-in when the CLI says it is not logged in', async () => {
    const recorded = createRecordedPorts('{"loggedIn":false}');
    const login = createAgentLogin(recorded.ports);

    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
    await waitUntil('the failure notice', () => recorded.replies.some((reply) => reply.includes('sign-in failed')));

    assert.equal(recorded.clearedAuthNoticeKeys.length, 0, 'a failed sign-in leaves the logged-out notice alone');
  });

  it('a profile sign-in runs the CLI and the status probe under the profile\'s CLAUDE_CONFIG_DIR, names the account and reports it to the bot', async () => {
    const profileDir = path.join(workDir, 'claude-profiles', 'work');
    fs.mkdirSync(profileDir, { recursive: true });
    const recorded = createRecordedPorts('{"loggedIn":true,"email":"work@example.com","subscriptionType":"team","orgName":"Example Org"}');
    const login = createAgentLogin(recorded.ports);

    await login.startClaudeAuthLogin(key, { name: 'work', configDir: profileDir });
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.match(recorded.replies[0], /profile work/, 'the link message names the profile');
    assert.match(recorded.replies[0], /incognito/, 'and tells the operator to open it as the other account');
    assert.equal(readFakeFile('claude.configdir'), profileDir, 'the CLI signs THAT directory in');

    await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
    await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('work@example.com')));
    assert.match(recorded.replies.at(-1) ?? '', /Profile work signed in: work@example\.com \(team\)/);
    assert.deepEqual(recorded.statusProbeConfigDirs, [profileDir], 'the status probe reads the same directory');
    assert.deepEqual(recorded.profileReports, [{
      profile: { name: 'work', configDir: profileDir },
      status: { loggedIn: true, email: 'work@example.com', subscriptionType: 'team', orgName: 'Example Org', authMethod: null, apiKeySource: null, billing: null },
    }]);
    assert.equal(recorded.clearedAuthNoticeKeys.length, 0, 'a profile sign-in is not the ~/.claude login: the logged-out notice stays');
  });

  it('a profile sign-in confirmation tells the operator to add the account to the /limits_autoswitch list when the list names Claude accounts but not this one', async () => {
    const profileDir = path.join(workDir, 'claude-profiles', 'fresh');
    fs.mkdirSync(profileDir, { recursive: true });
    const signIn = async (isMissingFromList: boolean): Promise<string> => {
      const recorded = createRecordedPorts('{"loggedIn":true,"email":"fresh@example.com","subscriptionType":"max"}');
      const asked: string[] = [];
      const login = createAgentLogin({ ...recorded.ports, checkIsProfileMissingFromLimitsList: (name) => { asked.push(name); return isMissingFromList; } });
      await login.startClaudeAuthLogin(key, { name: 'fresh', configDir: profileDir });
      await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
      await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
      await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('fresh@example.com')));
      assert.deepEqual(asked, ['fresh'], 'the list is asked about THIS account, once');
      return recorded.replies.at(-1) ?? '';
    };
    assert.equal(
      await signIn(true),
      '✅ Profile fresh signed in: fresh@example.com (max).\n💡 Account fresh is not in the /limits_autoswitch list yet — add it there so topics and agents use it.',
    );
    assert.equal(await signIn(false), '✅ Profile fresh signed in: fresh@example.com (max).', 'a list that holds the account (or names none): nothing added');
  });

  it('the Console sign-in of an API account carries the same note, and the note is prose: no button, only the account\'s name', () => {
    assert.equal(
      appendLimitsListNote('✅ API account console signed in.', 'console', true),
      '✅ API account console signed in.\n💡 Account console is not in the /limits_autoswitch list yet — add it there so topics and agents use it.',
    );
    assert.equal(appendLimitsListNote('✅ API account console signed in.', 'console', false), '✅ API account console signed in.');
  });

  it('a subscription sign-in runs `claude auth login --claudeai`', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    await login.startClaudeAuthLogin(key, { name: 'work', configDir: path.join(workDir, 'claude-profiles', 'work') });
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.deepEqual(JSON.parse(readFakeFile('claude.argv')), ['auth', 'login', '--claudeai']);
    login.cancelClaudeAuthLogin(key);
  });

  it('an API account signs in to the Claude Console (`--console`), offers a pasted key in its link message and names the organization', async () => {
    const profileDir = path.join(workDir, 'claude-profiles', 'console');
    fs.mkdirSync(profileDir, { recursive: true });
    const recorded = createRecordedPorts(JSON.stringify({
      loggedIn: true, authMethod: 'api_key', apiKeySource: '/login managed key', email: 'ops@example.com', orgName: 'Example Org',
    }));
    const login = createAgentLogin(recorded.ports);

    await login.startClaudeAuthLogin(key, { name: 'console', configDir: profileDir, billing: 'api' });
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.deepEqual(JSON.parse(readFakeFile('claude.argv')), ['auth', 'login', '--console'], 'the Console login, never the subscription');
    assert.equal(readFakeFile('claude.configdir'), profileDir, 'into the account\'s own directory');
    assert.match(recorded.replies[0], /Claude Console for API account console/);
    assert.match(recorded.replies[0], /sk-ant-api/, 'the link message offers pasting a key instead');

    await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
    await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('ops@example.com')));
    assert.match(recorded.replies.at(-1) ?? '', /API account console signed in: ops@example\.com — Claude Console organization Example Org/);
    assert.equal(recorded.profileReports[0]?.status?.billing, 'api');
  });

  it('/login in a topic signs «Main» in to the Claude Console when Main is billed to API credits, and does not offer pasting a key it could not store', async () => {
    const recorded = createRecordedPorts(JSON.stringify({
      loggedIn: true, authMethod: 'api_key', apiKeySource: '/login managed key', email: 'ops@example.com', orgName: 'Example Org',
    }));
    const login = createAgentLogin({ ...recorded.ports, checkIsMainAccountApiBilled: () => true });

    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.deepEqual(JSON.parse(readFakeFile('claude.argv')), ['auth', 'login', '--console'], 'the Console login, never the subscription');
    assert.equal(readFakeFile('claude.configdir'), '', 'Main is the login in ~/.claude');
    assert.match(recorded.replies[0], /Claude Console for API account Main/);
    assert.doesNotMatch(recorded.replies[0], /sk-ant-api/, 'Main keeps no pasted key');

    await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
    await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('ops@example.com')));
    assert.match(recorded.replies.at(-1) ?? '', /API account Main signed in: ops@example\.com — Claude Console organization Example Org/);
    assert.deepEqual(recorded.profileReports.map(({ profile }) => profile.name), ['default'], 'the account is recorded');
    assert.equal(recorded.clearedAuthNoticeKeys.length, 1, 'the logged-out notice goes');
  });

  it('/login keeps the subscription sign-in while Main is not billed to API credits', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin({ ...recorded.ports, checkIsMainAccountApiBilled: () => false });
    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.deepEqual(JSON.parse(readFakeFile('claude.argv')), ['auth', 'login', '--claudeai']);
    login.cancelClaudeAuthLogin(key);
  });

  it('a key pasted into an API account\'s sign-in is deleted, never typed into the CLI, stops the Console login and goes to the bot', async () => {
    const profileDir = path.join(workDir, 'claude-profiles', 'keyed');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.rmSync(path.join(workDir, 'claude.code'), { force: true });
    const recorded = createRecordedPorts('{"loggedIn":false}');
    const handedKeys: Array<{ profile: string; apiKey: string }> = [];
    const login = createAgentLogin({
      ...recorded.ports,
      onClaudeProfileApiKey: async (_key, profile, apiKey) => {
        handedKeys.push({ profile: profile.name, apiKey });
        return 'stored by the bot';
      },
    });
    await login.startClaudeAuthLogin(key, { name: 'keyed', configDir: profileDir, billing: 'api' });
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    const pid = Number(readFakeFile('claude.pid'));

    // An admin key is a secret too, but it cannot run Claude Code: deleted, refused, the flow stays armed.
    assert.equal(await login.submitClaudeAuthLoginCode(key, 'sk-ant-admin01-AAAAAAAAAAAAAAAAAAAAAAAAAAAA', strayMessageId), true);
    assert.deepEqual(recorded.deletedMessageIds, [strayMessageId]);
    assert.match(recorded.replies.at(-1) ?? '', /not a Claude API key/);
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), true);
    assert.deepEqual(handedKeys, []);

    const apiKey = `sk-ant-api03-${'k'.repeat(40)}`;
    assert.equal(await login.submitClaudeAuthLoginCode(key, ` ${apiKey} `, secretMessageId), true);
    assert.deepEqual(recorded.deletedMessageIds, [strayMessageId, secretMessageId], 'the key message is deleted');
    assert.deepEqual(handedKeys, [{ profile: 'keyed', apiKey }], 'the trimmed key goes to the bot');
    assert.equal(recorded.replies.at(-1), 'stored by the bot');
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), false, 'the flow is over');
    await waitUntil('the Console login to end', () => !checkIsProcessAlive(pid));
    assert.equal(fs.existsSync(path.join(workDir, 'claude.code')), false, 'the key never reached the CLI');
    assert.ok(recorded.replies.every((reply) => !reply.includes(apiKey)), 'the key is never echoed');
    assert.deepEqual(recorded.profileReports, [], 'the stopped login reports nothing');
  });

  it('a key pasted into a SUBSCRIPTION sign-in is deleted and refused — the flow keeps waiting for its code', async () => {
    fs.rmSync(path.join(workDir, 'claude.code'), { force: true });
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const handedKeys: string[] = [];
    const login = createAgentLogin({ ...recorded.ports, onClaudeProfileApiKey: async (_key, _profile, apiKey) => { handedKeys.push(apiKey); return ''; } });
    await login.startClaudeAuthLogin(key, { name: 'work', configDir: path.join(workDir, 'claude-profiles', 'work') });
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));

    assert.equal(await login.submitClaudeAuthLoginCode(key, `sk-ant-api03-${'k'.repeat(40)}`, secretMessageId), true);
    assert.deepEqual(recorded.deletedMessageIds, [secretMessageId]);
    assert.match(recorded.replies.at(-1) ?? '', /add an API account/);
    assert.deepEqual(handedKeys, []);
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), true, 'still waiting for the code');
    assert.equal(fs.existsSync(path.join(workDir, 'claude.code')), false);
    login.cancelClaudeAuthLogin(key);
  });

  it('a key inside other text (an env line, a sentence) is a secret too: deleted, never typed into the CLI, the key alone goes to the bot', async () => {
    const profileDir = path.join(workDir, 'claude-profiles', 'envline');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.rmSync(path.join(workDir, 'claude.code'), { force: true });
    const apiKey = `sk-ant-api03-${'e'.repeat(40)}`;
    const recorded = createRecordedPorts('{"loggedIn":false}');
    const handedKeys: string[] = [];
    const login = createAgentLogin({ ...recorded.ports, onClaudeProfileApiKey: async (_key, _profile, handed) => { handedKeys.push(handed); return 'stored by the bot'; } });

    // A subscription sign-in: `key: sk-ant-…` would read as no code at all and stay in the topic.
    await login.startClaudeAuthLogin(key, { name: 'work', configDir: path.join(workDir, 'claude-profiles', 'work') });
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.equal(await login.submitClaudeAuthLoginCode(key, `my key: ${apiKey}`, strayMessageId), true);
    assert.deepEqual(recorded.deletedMessageIds, [strayMessageId], 'a key inside a sentence is deleted');
    assert.match(recorded.replies.at(-1) ?? '', /add an API account/);
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), true);
    login.cancelClaudeAuthLogin(key);

    // An API account: `ANTHROPIC_API_KEY=sk-ant-…` is shaped like an OAuth code, yet must never reach the CLI.
    await login.startClaudeAuthLogin(key, { name: 'envline', configDir: profileDir, billing: 'api' });
    await waitUntil('the second sign-in link', () => recorded.replies.filter((reply) => reply.includes(claudeLoginUrl)).length === 2);
    assert.equal(await login.submitClaudeAuthLoginCode(key, `ANTHROPIC_API_KEY=${apiKey}`, secretMessageId), true);
    assert.deepEqual(recorded.deletedMessageIds, [strayMessageId, secretMessageId]);
    assert.deepEqual(handedKeys, [apiKey], 'the key alone, without the variable name');
    assert.equal(fs.existsSync(path.join(workDir, 'claude.code')), false, 'nothing was typed into the CLI');
    assert.ok(recorded.replies.every((reply) => !reply.includes(apiKey)), 'the key is never echoed');
  });

  it('the default login still runs with no CLAUDE_CONFIG_DIR of its own', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    assert.equal(readFakeFile('claude.configdir'), process.env.CLAUDE_CONFIG_DIR ?? '');
    await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId);
    await waitUntil('the sign-in outcome', () => recorded.replies.some((reply) => reply.includes('Signed in to Claude')));
    assert.deepEqual(recorded.statusProbeConfigDirs, [process.env.CLAUDE_CONFIG_DIR]);
    assert.deepEqual(recorded.profileReports, []);
  });

  it('a cancel ends the pty, forgets the flow and the cancelled flow never reports', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);

    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    const loginPid = Number(readFakeFile('claude.pid'));
    assert.ok(checkIsProcessAlive(loginPid));

    login.cancelClaudeAuthLogin(key);
    await waitUntil('the sign-in CLI to end', () => !checkIsProcessAlive(loginPid));
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), false);
    // Give the pty's exit handler its chance to (wrongly) report.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(recorded.replies.length, 1, 'only the link was ever posted: no success, no failure');
  });

  it('a sign-in that starts ends the other questions for a typed text; a question that takes its place ends it and says so', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    let endedWaits = 0;
    const login = createAgentLogin({ ...recorded.ports, endOtherTextWaits: () => { endedWaits += 1; } });
    assert.equal(login.checkIsSignInTextDue(key), false);

    await login.startClaudeAuthLogin(key);
    assert.equal(endedWaits, 1);
    assert.equal(login.checkIsSignInTextDue(key), true, 'its link is on the way, and its code after it');
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    const loginPid = Number(readFakeFile('claude.pid'));

    const isTold = login.endSignInsForQuestion(key);
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), false, 'at once: the next text is no code');
    await isTold;
    assert.equal(recorded.replies.at(-1), '✖ The sign-in that was waiting here was cancelled: the bot waits for one typed answer at a time.');
    await waitUntil('the sign-in CLI to end', () => !checkIsProcessAlive(loginPid));
  });

  it('a cancel with no flow in progress is a no-op', () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    login.cancelClaudeAuthLogin(key);
    login.cancelOpenCodeOAuthLogin(key);
    assert.equal(login.cancelPendingLogin(key), false, 'nothing was pending, so /esc keeps its ordinary meaning');
    assert.deepEqual(recorded.replies, []);
  });

  it('a pending /login does not swallow a stray message: it is answered with the waiting hint, kept and never typed; /esc cancels the flow', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);

    await login.startClaudeAuthLogin(key);
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(claudeLoginUrl)));
    const loginPid = Number(readFakeFile('claude.pid'));

    assert.equal(await login.submitClaudeAuthLoginCode(key, 'are you still there? this is not a code', strayMessageId), false);
    const hint = recorded.replies[recorded.replies.length - 1];
    assert.match(hint, /Waiting for the login code/);
    assert.ok(hint.endsWith(escToCancelHint), 'the hint offers /esc');
    assert.deepEqual(recorded.deletedMessageIds, [], 'a stray message is not a secret and stays');
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), true, 'the flow stays armed');
    assert.ok(checkIsProcessAlive(loginPid), 'nothing was typed into the CLI');

    assert.equal(login.cancelPendingLogin(key), true, 'a pending login was cancelled');
    await waitUntil('the sign-in CLI to end', () => !checkIsProcessAlive(loginPid));
    assert.equal(login.checkIsAuthLoginAwaitingCode(key), false);
    assert.equal(await login.submitClaudeAuthLoginCode(key, pastedCode, secretMessageId), false, 'a cancelled flow takes no code');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(recorded.replies.length, 2, 'the link and the hint: a cancelled flow never reports');
  });

  it('OpenCode OAuth: the link goes out, a stray message is not taken for the code, the code is deleted and typed, a failed exit is reported', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);

    await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(openCodeLoginUrl)));
    assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), true, 'a paste flow awaits the code');
    await waitUntil('the paste prompt', () => recorded.replies.some((reply) => reply.includes('paste the code here')));
    assert.ok(recorded.replies[recorded.replies.length - 1].endsWith(escToCancelHint), 'the paste prompt offers /esc');

    const isStrayConsumed = await login.submitOpenCodeOAuthReply(key, 'not a code, just a sentence', secretMessageId);
    assert.equal(isStrayConsumed, false, 'a message that is neither a link nor a plausible code is never taken for a credential');
    assert.ok(recorded.replies[recorded.replies.length - 1].endsWith(escToCancelHint), 'the rejection offers /esc');
    assert.deepEqual(recorded.deletedMessageIds, [], 'the stray message stays');
    assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), true, 'the flow stays armed');

    const isCodeConsumed = await login.submitOpenCodeOAuthReply(key, pastedCode, secretMessageId);
    assert.equal(isCodeConsumed, true);
    assert.deepEqual(recorded.deletedMessageIds, [secretMessageId], 'the code message is a single-use secret');
    assert.ok(recorded.replies.includes(openCodeRelayNotice));
    await waitUntil('the failure notice', () => recorded.replies.some((reply) => reply === '❌ «openai» (openai) was not signed in: the sign-in did not finish. Sign in again from /accounts.'));

    assert.equal(readFakeFile('opencode.code'), pastedCode, 'the code reached the CLI');
    assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), false, 'the finished flow is forgotten');
  });

  it('OpenCode OAuth, loopback flow: the bare code is replayed on the host\'s callback server with the CLI\'s own state', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    process.env.FAKE_OPENCODE_MODE = 'loopback';
    try {
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
      await waitUntil('the loopback hint', () => recorded.replies.some((reply) => reply.endsWith(escToCancelHint)));
      assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), true, 'a loopback flow awaits the code or the callback link');

      const isCodeConsumed = await login.submitOpenCodeOAuthReply(key, pastedCode, secretMessageId);
      assert.equal(isCodeConsumed, true);
      assert.deepEqual(recorded.deletedMessageIds, [secretMessageId], 'the code message is a single-use secret');
      await waitUntil('the callback to reach the CLI', () => fs.existsSync(path.join(workDir, 'opencode.callback')));
      assert.equal(readFakeFile('opencode.callback'), `/auth/callback?code=${pastedCode}&state=${loopbackState}`);
      await waitUntil('the failure notice', () => recorded.replies.some((reply) => reply.includes('was not signed in')));
    } finally {
      delete process.env.FAKE_OPENCODE_MODE;
    }
  });

  it('OpenCode OAuth: a pasted localhost callback is deleted and the relay notice names OpenCode', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    process.env.FAKE_OPENCODE_MODE = 'loopback';
    try {
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
      await waitUntil('the loopback hint', () => recorded.replies.some((reply) => reply.endsWith(escToCancelHint)));
      const authorizeUrl = recorded.replies.join('\n').match(/https:\/\/auth\.example\.test\/authorize\?\S+/)?.[0];
      assert.ok(authorizeUrl);
      const redirectUri = new URL(authorizeUrl).searchParams.get('redirect_uri');
      assert.ok(redirectUri);
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', pastedCode);
      callback.searchParams.set('state', loopbackState);

      assert.equal(await login.submitOpenCodeOAuthReply(key, callback.href, secretMessageId), true);
      assert.deepEqual(recorded.deletedMessageIds, [secretMessageId]);
      assert.ok(recorded.replies.includes(openCodeRelayNotice));
      await waitUntil('the failure notice', () => recorded.replies.some((reply) => reply.includes('was not signed in')));
    } finally {
      login.cancelPendingLogin(key);
      delete process.env.FAKE_OPENCODE_MODE;
    }
  });

  it('OpenCode OAuth: a pasted callback pointing at another local address is deleted, refused and never called; the flow stays armed for the right one', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    const strayHits: string[] = [];
    const stray = http.createServer((request, response) => { strayHits.push(request.url ?? ''); response.end('ok'); });
    await new Promise<void>((resolve) => { stray.listen(0, '127.0.0.1', resolve); });
    const strayPort = (stray.address() as AddressInfo).port;
    fs.rmSync(path.join(workDir, 'opencode.callback'), { force: true });
    process.env.FAKE_OPENCODE_MODE = 'loopback';
    try {
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
      await waitUntil('the loopback hint', () => recorded.replies.some((reply) => reply.endsWith(escToCancelHint)));
      const authorizeUrl = recorded.replies.join('\n').match(/https:\/\/auth\.example\.test\/authorize\?\S+/)?.[0];
      assert.ok(authorizeUrl);
      const callback = new URL(new URL(authorizeUrl).searchParams.get('redirect_uri') ?? '');
      callback.searchParams.set('code', pastedCode);
      callback.searchParams.set('state', loopbackState);
      for (const foreign of [`http://localhost:${strayPort}/auth/callback?code=${pastedCode}&state=${loopbackState}`, `http://localhost:${callback.port}/admin/callback?code=${pastedCode}&state=${loopbackState}`]) {
        assert.equal(await login.submitOpenCodeOAuthReply(key, foreign, strayMessageId), false);
      }
      assert.deepEqual(recorded.deletedMessageIds, [strayMessageId, strayMessageId], 'the foreign links carry a code: they leave the chat');
      assert.equal(recorded.replies.filter((reply) => reply.includes('another sign-in')).length, 2);
      assert.equal(fs.existsSync(path.join(workDir, 'opencode.callback')), false, 'the CLI got no request from them');
      assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), true, 'still waiting for this sign-in\'s own link');

      assert.equal(await login.submitOpenCodeOAuthReply(key, callback.href, secretMessageId), true);
      await waitUntil('the CLI to get the callback', () => fs.existsSync(path.join(workDir, 'opencode.callback')));
      assert.equal(readFakeFile('opencode.callback'), `/auth/callback?code=${pastedCode}&state=${loopbackState}`);
      assert.deepEqual(strayHits, [], 'the other local service was never called');
    } finally {
      login.cancelPendingLogin(key);
      delete process.env.FAKE_OPENCODE_MODE;
      await new Promise<void>((resolve) => { stray.close(() => resolve()); });
    }
  });

  it('OpenCode OAuth of a named login by the browser method: runs in its folder, names the account, finishes on the pasted callback and confirms with the subscription\'s email and plan', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const askedTitles: Array<string | undefined> = [];
    const signedIn: string[] = [];
    const login = createAgentLogin({
      ...recorded.ports,
      getOpenCodeAccountTitle: async (providerId, profile) => {
        askedTitles.push(profile?.id);
        return { name: profile?.label ?? providerId, providerName: 'OpenAI' };
      },
      checkIsOpenCodeAccountMissingFromLimitsList: (providerId, accountId) => providerId === 'openai' && accountId === 'second',
      onOpenCodeAccountSignedIn: async ({ provider, account }) => { signedIn.push(`${provider} ${account ?? 'store'}`); },
    });
    const profile = createNamedLogin();
    const { dataHome } = profile;
    const claims = { 'https://api.openai.com/profile': { email: 'second@example.com' }, 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } };
    process.env.FAKE_OPENCODE_MODE = 'loopback';
    process.env.FAKE_OPENCODE_TOKEN = `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    try {
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
      await waitUntil('the loopback hint', () => recorded.replies.some((reply) => reply.endsWith(escToCancelHint)));
      assert.deepEqual(JSON.parse(readFakeFile('opencode.argv')), ['auth', 'login', '-p', 'openai', '-m', 'ChatGPT Pro/Plus (browser)'], 'the operator\'s method, never a forced one');
      assert.equal(readFakeFile('opencode.datahome'), dataHome, 'the sign-in lands in the login\'s own folder');
      assert.deepEqual(askedTitles, ['second'], 'the account is named once, at the start');
      assert.match(recorded.replies[0], /^🔓 To sign in «Second» \(OpenAI\): open https:\/\/auth\.example\.test\/authorize\?\S+ and sign in with the account you want here\.$/);
      assert.ok(recorded.replies[1].includes('localhost') && recorded.replies[1].endsWith(escToCancelHint));

      assert.equal(await login.submitOpenCodeOAuthReply(key, pastedCode, secretMessageId), true);
      assert.deepEqual(recorded.deletedMessageIds, [secretMessageId]);
      await waitUntil('the confirmation', () => recorded.replies.some((reply) => reply.startsWith('✅')));
      const confirmation = recorded.replies.find((reply) => reply.startsWith('✅')) ?? '';
      assert.equal(confirmation.split('\n')[0], '✅ OpenCode account «Second» signed in: OpenAI · ChatGPT plus, second@example.com.');
      assert.match(confirmation, /\n💡 Account Second is not in the \/limits_autoswitch list yet/);
      assert.ok(!confirmation.includes(process.env.FAKE_OPENCODE_TOKEN), 'the token is never echoed');
      assert.deepEqual(signedIn, ['openai second'], 'the topics the account could not take hear of it');
    } finally {
      login.cancelPendingLogin(key);
      delete process.env.FAKE_OPENCODE_MODE;
      delete process.env.FAKE_OPENCODE_TOKEN;
    }
  });

  it('OpenCode OAuth busy rule: a browser sign-in waiting for its callback in one topic refuses the same provider and method in another, naming that topic; so does the same account by any method', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    let isTopicNameKnown = true;
    const login = createAgentLogin({ ...recorded.ports, getTopicLabel: (topicKey) => (!isTopicNameKnown ? null : topicKey.thread === key.thread ? '«Research»' : '«Other»') });
    const otherKey = makeTelegramKey(-1001111111111, 4343);
    const profile = createNamedLogin();
    process.env.FAKE_OPENCODE_MODE = 'loopback';
    try {
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
      await waitUntil('the loopback hint', () => login.checkIsOpenCodeOAuthAwaitingReply(key));
      const firstPid = readFakeFile('opencode.pid');

      await login.startOpenCodeOAuthLogin(otherKey, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
      assert.equal(recorded.replies.at(-1), '⏳ Another openai sign-in in the browser is waiting (topic «Research»). OpenCode runs one at a time on this machine: finish it or /esc it there, or sign in another way.');
      assert.equal(readFakeFile('opencode.pid'), firstPid, 'no second sign-in process was started');
      assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(otherKey), false);

      await login.startOpenCodeOAuthLogin(otherKey, 'openai', 'ChatGPT Pro/Plus (headless)');
      assert.equal(recorded.replies.at(-1), '⏳ «openai» (openai) is already signing in (topic «Research»): finish it or /esc it there.', 'the store login is signing in already');
      assert.equal(readFakeFile('opencode.pid'), firstPid);
      assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), true, 'the waiting flow is left alone');

      // A topic the bot has no name for is «another topic», never a raw thread id.
      isTopicNameKnown = false;
      await login.startOpenCodeOAuthLogin(otherKey, 'openai', 'ChatGPT Pro/Plus (headless)');
      assert.equal(recorded.replies.at(-1), '⏳ «openai» (openai) is already signing in (in another topic): finish it or /esc it there.');
    } finally {
      login.cancelPendingLogin(key);
      login.cancelPendingLogin(otherKey);
      delete process.env.FAKE_OPENCODE_MODE;
    }
  });

  it('OpenCode OAuth of a removed login: an older menu starts no sign-in; removal stops a running one and frees the topic; one that ends after its login was removed keeps nothing', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    process.env.FAKE_OPENCODE_MODE = 'loopback';
    try {
      const removedBefore = createNamedLogin();
      removeOpenCodeProfile(removedBefore);
      fs.rmSync(path.join(workDir, 'opencode.pid'), { force: true });
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', removedBefore);
      assert.deepEqual(recorded.replies, ['⚠️ The account «Second» was removed — its sign-in is stopped and nothing was saved.']);
      assert.equal(fs.existsSync(path.join(workDir, 'opencode.pid')), false, 'no sign-in process was started');

      const removedDuring = createNamedLogin();
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', removedDuring);
      await waitUntil('the loopback hint', () => login.checkIsOpenCodeOAuthAwaitingReply(key));
      const pid = Number(readFakeFile('opencode.pid'));
      await login.cancelOpenCodeOAuthLoginsOfAccount('other-login');
      assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), true, 'another login\'s removal leaves this sign-in alone');
      await login.cancelOpenCodeOAuthLoginsOfAccount('second');
      assert.equal(recorded.replies.at(-1), '⚠️ The account «Second» was removed — its sign-in is stopped and nothing was saved.');
      assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), false, 'the next message is no longer taken as a code');
      await waitUntil('the sign-in process to end', () => !checkIsProcessAlive(pid));

      // The cancel missed it: the login goes while the sign-in runs, and the CLI still writes its token there.
      const removedLate = createNamedLogin();
      process.env.FAKE_OPENCODE_TOKEN = 'e30.e30.sig';
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', removedLate);
      await waitUntil('the loopback hint', () => login.checkIsOpenCodeOAuthAwaitingReply(key));
      removeOpenCodeProfile(removedLate);
      const repliesBefore = recorded.replies.length;
      assert.equal(await login.submitOpenCodeOAuthReply(key, pastedCode, secretMessageId), true);
      await waitUntil('the outcome', () => recorded.replies.slice(repliesBefore).some((reply) => reply.startsWith('⚠️') || reply.startsWith('✅') || reply.startsWith('❌')));
      assert.equal(recorded.replies.at(-1), '⚠️ The account «Second» was removed — its sign-in is stopped and nothing was saved.');
      assert.ok(!recorded.replies.some((reply) => reply.startsWith('✅')), 'no false confirmation');
      assert.equal(fs.existsSync(path.join(removedLate.dataHome, 'opencode', 'auth.json')), false, 'the token the CLI wrote went with the login');
    } finally {
      login.cancelPendingLogin(key);
      delete process.env.FAKE_OPENCODE_MODE;
      delete process.env.FAKE_OPENCODE_TOKEN;
    }
  });

  it('OpenCode OAuth: the CLI\'s own failure reason (a busy callback port) reaches the topic', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);
    process.env.FAKE_OPENCODE_MODE = 'fail';
    try {
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
      await waitUntil('the failure line', () => recorded.replies.length > 0);
      assert.deepEqual(recorded.replies, ['❌ «openai» (openai) was not signed in: listen EADDRINUSE: address already in use :::1455. Sign in again from /accounts.']);
    } finally {
      login.cancelPendingLogin(key);
      delete process.env.FAKE_OPENCODE_MODE;
    }
  });

  it('OpenCode OAuth of a login a ➕ Add just created: a failure says it is not kept and reports the end; a busy refusal and a cancel report the end too — a store login has nothing to report', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const ended: string[] = [];
    const login = createAgentLogin({ ...recorded.ports, onOpenCodeSignInEnded: (profile) => { ended.push(profile.id); }, checkIsNewOpenCodeLogin: (id) => id === 'second' });
    const profile = createNamedLogin();
    const otherKey = makeTelegramKey(-1001111111111, 4444);
    try {
      process.env.FAKE_OPENCODE_MODE = 'fail';
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
      await waitUntil('the failure line', () => recorded.replies.some((reply) => reply.includes('was not signed in')));
      assert.match(recorded.replies.at(-1) ?? '', /^❌ «Second» \(openai\) was not signed in: .*\. The new account was not kept — add it again with ➕ in \/accounts\.$/);
      assert.deepEqual(ended, ['second'], 'the failed sign-in is over');

      process.env.FAKE_OPENCODE_MODE = 'loopback';
      await login.startOpenCodeOAuthLogin(otherKey, 'openai', 'ChatGPT Pro/Plus (browser)');
      await waitUntil('the loopback hint', () => login.checkIsOpenCodeOAuthAwaitingReply(otherKey));
      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
      assert.match(recorded.replies.at(-1) ?? '', /^⏳ Another openai sign-in in the browser is waiting/);
      assert.deepEqual(ended, ['second', 'second'], 'a busy refusal ends it at once');
      login.cancelPendingLogin(otherKey);
      assert.deepEqual(ended, ['second', 'second'], 'the store login\'s cancel frees nothing');

      await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
      await waitUntil('the loopback hint of the login', () => login.checkIsOpenCodeOAuthAwaitingReply(key));
      assert.equal(login.cancelPendingLogin(key), true);
      assert.deepEqual(ended, ['second', 'second', 'second'], 'a cancel (/esc) ends it');
    } finally {
      login.cancelPendingLogin(key);
      login.cancelPendingLogin(otherKey);
      delete process.env.FAKE_OPENCODE_MODE;
    }
  });

  describe('one sign-in at a time in a topic (TGC-134)', () => {
    const replacedLine = '✖ The sign-in that was waiting here was cancelled: a new one has started.';
    const newAccountNotKeptLine = 'The new account was not kept — add it again with ➕ in /accounts.';

    it('Claude\'s sign-in ends an awaited API key and an open OpenCode sign-in, and says so before its own link', async () => {
      const recorded = createRecordedPorts('{"loggedIn":true}');
      let isKeyAwaited = true;
      const login = createAgentLogin({ ...recorded.ports, dropApiKeyStep: () => { const step = isKeyAwaited ? {} : null; isKeyAwaited = false; return step; } });
      try {
        await login.startClaudeAuthLogin(key);
        assert.equal(isKeyAwaited, false, 'the next message is no longer taken for the key');
        assert.deepEqual(recorded.replies, [replacedLine]);
        await waitUntil('the Claude link', () => login.checkIsAuthLoginAwaitingCode(key));
        login.cancelPendingLogin(key);

        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
        await waitUntil('the paste prompt', () => login.checkIsOpenCodeOAuthAwaitingReply(key));
        const openCodePid = Number(readFakeFile('opencode.pid'));
        recorded.replies.length = 0;
        await login.startClaudeAuthLogin(key);
        assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), false, 'the pasted code cannot reach OpenCode');
        await waitUntil('the OpenCode CLI to end', () => !checkIsProcessAlive(openCodePid));
        await waitUntil('the Claude link', () => login.checkIsAuthLoginAwaitingCode(key));
        assert.equal(recorded.replies.length, 2);
        assert.equal(recorded.replies[0], replacedLine);
        assert.ok(recorded.replies[1].includes(claudeLoginUrl));
      } finally {
        login.cancelPendingLogin(key);
      }
    });

    it('an OpenCode sign-in and an API-key step end Claude\'s open sign-in; another topic\'s sign-in is left alone; the first sign-in of a topic says nothing extra', async () => {
      const recorded = createRecordedPorts('{"loggedIn":true}');
      const login = createAgentLogin(recorded.ports);
      const otherKey = makeTelegramKey(-1001111111111, 4545);
      try {
        await login.startClaudeAuthLogin(otherKey);
        await waitUntil('the other topic\'s link', () => login.checkIsAuthLoginAwaitingCode(otherKey));
        await login.startClaudeAuthLogin(key);
        await waitUntil('the Claude link', () => login.checkIsAuthLoginAwaitingCode(key));
        assert.ok(!recorded.replies.includes(replacedLine), 'nothing waited in this topic');

        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
        assert.equal(login.checkIsAuthLoginAwaitingCode(key), false);
        assert.equal(recorded.replies.filter((reply) => reply === replacedLine).length, 1);

        await login.startClaudeAuthLogin(key);
        await waitUntil('the Claude link', () => login.checkIsAuthLoginAwaitingCode(key));
        const reportEnded = login.endPendingSignIns(key);
        assert.equal(login.checkIsAuthLoginAwaitingCode(key), false, 'ended at once, before anything is posted');
        await reportEnded();
        assert.equal(recorded.replies.at(-1), replacedLine);
        assert.equal(login.checkIsAuthLoginAwaitingCode(otherKey), true, 'the other topic still waits for its code');
      } finally {
        login.cancelPendingLogin(key);
        login.cancelPendingLogin(otherKey);
      }
    });

    it('a sign-in that is refused has not started: what waits in the topic goes on waiting', async () => {
      const recorded = createRecordedPorts('{"loggedIn":true}');
      const login = createAgentLogin(recorded.ports);
      const otherKey = makeTelegramKey(-1001111111111, 4646);
      const removedLogin = createNamedLogin();
      removeOpenCodeProfile(removedLogin);
      try {
        await login.startOpenCodeOAuthLogin(otherKey, 'openai', 'ChatGPT Pro/Plus (browser)');
        await login.startClaudeAuthLogin(key);
        await waitUntil('the Claude link', () => login.checkIsAuthLoginAwaitingCode(key));

        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (headless)');
        assert.match(recorded.replies.at(-1) ?? '', /^⏳ «openai» \(openai\) is already signing in/);
        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (headless)', removedLogin);
        assert.match(recorded.replies.at(-1) ?? '', /^⚠️ The account «Second» was removed/);
        assert.equal(login.checkIsAuthLoginAwaitingCode(key), true);
        assert.ok(!recorded.replies.includes(replacedLine));
      } finally {
        login.cancelPendingLogin(key);
        login.cancelPendingLogin(otherKey);
      }
    });

    it('a login a ➕ Add just created goes when another account\'s sign-in takes over, and the topic says so; another method of the SAME login keeps it', async () => {
      const recorded = createRecordedPorts('{"loggedIn":true}');
      const profile = createNamedLogin();
      /** What the bot's own check answers: is a sign-in of the login under way when its end is reported? */
      const underWayAtEnd: boolean[] = [];
      let awaitedKeyProfile: OpenCodeProfile | null = null;
      const login = createAgentLogin({
        ...recorded.ports,
        checkIsNewOpenCodeLogin: (id) => id === profile.id,
        dropApiKeyStep: () => { const step = awaitedKeyProfile === null ? null : { profile: awaitedKeyProfile }; awaitedKeyProfile = null; return step; },
        onOpenCodeSignInEnded: (ended) => { underWayAtEnd.push(awaitedKeyProfile !== null || login.checkIsOpenCodeSignInRunning('openai', ended.id)); },
      });
      try {
        // Its browser sign-in, then its API key, then its browser sign-in again: one login all along.
        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
        const reportEnded = login.endPendingSignIns(key, profile);
        awaitedKeyProfile = profile;
        await reportEnded();
        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
        assert.deepEqual(underWayAtEnd, [true, true], 'the end is reported only once the new sign-in holds the login');
        assert.deepEqual(recorded.replies.filter((reply) => reply.startsWith('✖')), [replacedLine, replacedLine], 'the account is kept, so nothing says it is not');

        await login.startClaudeAuthLogin(key);
        assert.deepEqual(underWayAtEnd, [true, true, false], 'nothing holds the login any more: the bot removes it');
        assert.equal(recorded.replies.at(-1), `${replacedLine}\n${newAccountNotKeptLine}`);

        login.cancelPendingLogin(key);
        awaitedKeyProfile = profile;
        await login.startClaudeAuthLogin(key);
        assert.equal(recorded.replies.at(-1), `${replacedLine}\n${newAccountNotKeptLine}`, 'its awaited key ends the same way');
        assert.deepEqual(underWayAtEnd, [true, true, false, false]);
      } finally {
        login.cancelPendingLogin(key);
      }
    });

    it('a just added login whose other method cannot be started at all is told as not kept, never as one to sign in again', async (t) => {
      const recorded = createRecordedPorts('{"loggedIn":true}');
      const profile = createNamedLogin();
      let isKept = true;
      const login = createAgentLogin({
        ...recorded.ports,
        checkIsNewOpenCodeLogin: () => isKept,
        // As the bot does: a login with no sign-in under way is removed.
        onOpenCodeSignInEnded: (ended) => { isKept = login.checkIsOpenCodeSignInRunning('openai', ended.id); },
      });
      try {
        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)', profile);
        t.mock.method(process, 'cwd', () => { throw new Error('no such folder'); });
        await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (headless)', profile);
        assert.equal(isKept, false, 'nothing holds the login any more');
        const failureLine = recorded.replies.find((reply) => reply.startsWith('❌')) ?? '';
        assert.ok(failureLine.startsWith('❌ «Second» (openai) was not signed in: ') && failureLine.endsWith(newAccountNotKeptLine), failureLine);
        assert.equal(recorded.replies.filter((reply) => reply === replacedLine).length, 1, 'the end of the earlier sign-in is still told, once');
      } finally {
        t.mock.restoreAll();
        login.cancelPendingLogin(key);
      }
    });
  });

  it('OpenCode OAuth: a cancel ends the pty', async () => {
    const recorded = createRecordedPorts('{"loggedIn":true}');
    const login = createAgentLogin(recorded.ports);

    await login.startOpenCodeOAuthLogin(key, 'openai', 'ChatGPT Pro/Plus (browser)');
    await waitUntil('the sign-in link', () => recorded.replies.some((reply) => reply.includes(openCodeLoginUrl)));
    const loginPid = Number(readFakeFile('opencode.pid'));

    assert.equal(login.cancelPendingLogin(key), true, 'the shared /esc cancel covers the /connect OAuth flow too');
    await waitUntil('the sign-in CLI to end', () => !checkIsProcessAlive(loginPid));
    assert.equal(login.checkIsOpenCodeOAuthAwaitingReply(key), false);
  });
});
