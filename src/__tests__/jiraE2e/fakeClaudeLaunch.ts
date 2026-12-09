import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  checkHasFlag,
  fakeClaudeAuthStatusDelayFileName,
  fakeClaudeExpiredLoginMethod,
  fakeClaudeLogFileNames,
  fakeClaudeLoginFileName,
  fakeClaudeLoginUrl,
  fakeClaudeVersion,
  fakeClaudeVersionDelayFileName,
  fakeClaudeVersionRefusalFileName,
  fakeConsoleLogin,
  getFlagValues,
} from './fakeClaudeContract';

/**
 * @description The light half of the fake `claude` (`fakeClaude.ts` is its entry): what every call needs — the logs, the state
 * dir, the launch's settings and API key source, the launch record — and the whole answer to a call that is not a session
 * launch (`--version`, `auth status`, `auth login`). It imports no MCP client and none of the agent's modules: such a call
 * must not pay for the session's module load. A bot asks `--version` and `auth status` at boot and before launches, and on a
 * loaded host (a CI runner booting many instances at once) the full load made those calls time out.
 */

/** An Anthropic API key, as the helper of a launch's settings must print it. */
const plausibleApiKeyRe = /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,}$/;

/** Where a launch takes its API key from, as the real CLI would decide it; `isHelperKeyPlausible` is `null` without a helper. */
export interface FakeLaunchApiKey {
  source: 'apiKeyHelper' | 'none';
  isHelperKeyPlausible: boolean | null;
}

/** Whether the call is a session launch (stream-json on stdin) rather than a one-shot CLI call. */
export function checkIsFakeClaudeSessionLaunch(argv: readonly string[]): boolean {
  return checkHasFlag(argv, ['--input-format', 'stream-json']);
}

export function appendJsonLine(fileName: string, record: object): void {
  const logDir = process.env.FAKE_CLAUDE_LOG_DIR;
  if (!logDir) throw new Error('FAKE_CLAUDE_LOG_DIR is not set');
  fs.appendFileSync(path.join(logDir, fileName), `${JSON.stringify(record)}\n`);
}

export function getStateDir(): string {
  const stateDir = process.env.FAKE_CLAUDE_STATE_DIR;
  if (!stateDir) throw new Error('FAKE_CLAUDE_STATE_DIR is not set');
  return stateDir;
}

/** Wait the milliseconds the state dir's `fileName` holds; at once without the file. */
export async function waitForDelayFile(fileName: string): Promise<void> {
  const delayPath = path.join(getStateDir(), fileName);
  if (!fs.existsSync(delayPath)) return;
  const delayMs = Number(fs.readFileSync(delayPath, 'utf8').trim());
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

/** The launch's settings as the real CLI reads them: its LAST `--settings` (a JSON string or a file); `null` without one. */
export function readLaunchSettings(argv: readonly string[]): unknown {
  const settingsArg = getFlagValues(argv, '--settings').at(-1);
  if (settingsArg === undefined) return null;
  try {
    return JSON.parse(settingsArg.trimStart().startsWith('{') ? settingsArg : fs.readFileSync(settingsArg, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @description The API key source of a launch: the `apiKeyHelper` of its LAST `--settings` (a JSON string or a file), run
 * through `/bin/sh`. The key itself never leaves this function.
 */
export function readLaunchApiKeySource(argv: readonly string[]): FakeLaunchApiKey {
  const settings = readLaunchSettings(argv);
  if (settings === null) return { source: 'none', isHelperKeyPlausible: null };
  const helper = settings && typeof settings === 'object' ? (settings as { apiKeyHelper?: unknown }).apiKeyHelper : undefined;
  if (typeof helper !== 'string') return { source: 'none', isHelperKeyPlausible: null };
  const output = spawnSync('/bin/sh', ['-c', helper], { encoding: 'utf8' }).stdout?.trim() ?? '';
  const isHelperKeyPlausible = plausibleApiKeyRe.test(output);
  return { source: isHelperKeyPlausible ? 'apiKeyHelper' : 'none', isHelperKeyPlausible };
}

/**
 * The `autoCompactWindow` of the launch's settings (its last `--settings`), `null` without one: the window the real CLI
 * compacts by itself at when neither its environment nor a managed file names one (`utils/claudeAutoCompactWindow.ts`).
 */
function readLaunchSettingsAutoCompactWindow(argv: readonly string[]): unknown {
  const settings = readLaunchSettings(argv);
  if (!settings || typeof settings !== 'object' || !('autoCompactWindow' in settings)) return null;
  return settings.autoCompactWindow;
}

/**
 * @description Record a call in the launches log — every call, a session launch or not. Variable NAMES only: a test checks
 * what reached the agent, never a value. `overlapsPid`: an earlier process of the same conversation still running.
 */
export function appendFakeClaudeLaunchRecord(argv: readonly string[], overlapsPid: number | null, apiKey: FakeLaunchApiKey): void {
  appendJsonLine(fakeClaudeLogFileNames.launches, {
    argv, isSessionLaunch: checkIsFakeClaudeSessionLaunch(argv), pid: process.pid, overlapsPid, envNames: Object.keys(process.env), home: process.env.HOME,
    path: process.env.PATH, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null, isHelperKeyPlausible: apiKey.isHelperKeyPlausible,
    launchSettingsAutoCompactWindow: readLaunchSettingsAutoCompactWindow(argv),
  });
}

/** The login `auth login` recorded in a config directory (`fakeClaudeLoginFileName`), `null` when there is none. */
function readFakeLogin(): { method: 'console' | 'claudeai' | typeof fakeClaudeExpiredLoginMethod } | null {
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (!configDir) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(configDir, fakeClaudeLoginFileName), 'utf8')) as { method: 'console' | 'claudeai' | typeof fakeClaudeExpiredLoginMethod };
  } catch {
    return null;
  }
}

/** `auth status --json` the way the real CLI words it: the helper's key outranks a login's; `null` = no sign-in known. */
function getFakeAuthStatus(apiKeySource: FakeLaunchApiKey['source']): Record<string, unknown> | null {
  if (apiKeySource === 'apiKeyHelper') return { loggedIn: true, authMethod: 'api_key_helper', apiProvider: 'firstParty', apiKeySource: 'apiKeyHelper' };
  const login = readFakeLogin();
  if (login?.method === 'console') return { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: '/login managed key', ...fakeConsoleLogin };
  if (login?.method === 'claudeai') return { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: fakeConsoleLogin.email, subscriptionType: 'max' };
  if (login?.method === fakeClaudeExpiredLoginMethod) return { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' };
  return null;
}

/**
 * @description `claude auth login` in the bot's pty: the link and the paste prompt, then ONE line — the code — recorded
 * as the directory's login, and exit 0 (the bot reads the outcome from `auth status`). A stopped login records nothing.
 */
async function runFakeAuthLogin(argv: readonly string[]): Promise<void> {
  const method = argv.includes('--console') ? 'console' : 'claudeai';
  process.stdout.write(`Opening browser to sign in…\nIf the browser didn't open, visit: ${fakeClaudeLoginUrl}&method=${method}\nPaste code here if prompted > `);
  const code = await new Promise<string>((resolve) => {
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (line: string) => resolve(line.trim()));
  });
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir && code !== '') fs.writeFileSync(path.join(configDir, fakeClaudeLoginFileName), JSON.stringify({ method }));
  process.stdout.write('\nLogin successful.\n');
  process.exit(0);
}

/**
 * @description Answer a call that is not a session launch, as the real CLI does: `auth login` signs in, `auth status` of a
 * directory with a key or a login the fake knows prints its JSON (exit 0; exit 1 for a signed-out one, its JSON still on
 * stdout), every other call the version line it always got (a status the bot cannot parse is "unknown", never "signed out").
 * `auth status` and the version line each wait for their delay file first; the version line is refused (exit 1, nothing
 * printed) while the refusal file exists.
 */
export async function runFakeClaudeCliCall(argv: readonly string[]): Promise<void> {
  const apiKey = readLaunchApiKeySource(argv);
  appendFakeClaudeLaunchRecord(argv, null, apiKey);
  if (argv.includes('auth') && argv.includes('login')) {
    await runFakeAuthLogin(argv);
    return;
  }
  const isAuthStatus = argv.includes('auth') && argv.includes('status');
  await waitForDelayFile(isAuthStatus ? fakeClaudeAuthStatusDelayFileName : fakeClaudeVersionDelayFileName);
  if (!isAuthStatus && fs.existsSync(path.join(getStateDir(), fakeClaudeVersionRefusalFileName))) {
    process.exitCode = 1;
    return;
  }
  const status = isAuthStatus ? getFakeAuthStatus(apiKey.source) : null;
  process.stdout.write(status === null ? `${fakeClaudeVersion}\n` : `${JSON.stringify(status)}\n`);
  if (status?.loggedIn === false) process.exitCode = 1;
}
