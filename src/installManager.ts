import { execFileSync, exec, spawn, spawnSync } from 'child_process';
import type { ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { checkIsDataDirHeldByOtherInstance, getOtherInstanceLockHolder, resolveOwnDataDirectory } from './instanceLock';
import { checkIsOpenCodeV2ActivationUnreadableOf } from './openCodeV2/selectOpenCodeVersion';
import { getProcessStartToken } from './processIdentity';
import { sleep } from './utils';
import { getChildProcessEnvironment } from './utils/agentEnvironment';
import { installOpenCodeCompactPlugin } from './utils/openCodeCompactPlugin';
import { checkIsBotSkillsEnabled } from './utils/botSkills';
import { checkIsOpenCodeServeCommand, getOpenCodeAgentConfigEnv, getPidlessServerLaunchReading, parseOpenCodeServerLaunch, type OpenCodeServerLaunchReading } from './utils/agentPlugin';
import {
  hotReloadEnvName,
  openCodeProcessFileEnvName,
  readRenamedEnv,
  resolveDefaultDataDir,
} from './legacyNames';
import { dataDirFs } from './dataDirFs';
import { readCliVersionOnce, type CliVersionLaunch, type CliVersionReading } from './utils/cliVersionRead';

/**
 * The OpenCode server URL when `OPENCODE_URL` is unset — also every OTHER
 * instance's default on this host, which is why a Jira instance refuses it.
 */
export const defaultOpenCodeUrl = 'http://localhost:4096';
const defaultOpenCodePort = new URL(defaultOpenCodeUrl).port;

/** The port an OpenCode URL names; a URL without one means the default port (as `opencode serve` binds it). */
export function getOpenCodePort(serverUrl: URL): string {
  return serverUrl.port || defaultOpenCodePort;
}

// Windows rarely sets HOME: the user's profile directory, as Node reads it.
const npmPrefix = path.join(process.env.HOME || os.homedir(), '.npm-global');

/** The PATH a tool's child process gets: the npm-global prefix's shims first (`<prefix>/bin`; on Windows `<prefix>`). */
function getNpmGlobalSearchPath(): string {
  const binDir = process.platform === 'win32' ? npmPrefix : path.join(npmPrefix, 'bin');
  return `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
}

/** Map of tool name → npm package name */
const toolPackages: Record<string, string> = {
  claude: '@anthropic-ai/claude-code',
  opencode: 'opencode-ai',
};

/**
 * @description Get custom binary path for a tool if configured via env var.
 * E.g. OPENCODE_BIN=/path/to/opencode for custom opencode binary.
 */
function getCustomBinaryPath(toolName: string): string | null {
  const envVar = `${toolName.toUpperCase()}_BIN`;
  const customPath = process.env[envVar];
  if (customPath && fs.existsSync(customPath)) {
    return customPath;
  }
  return null;
}

/**
 * @description Where {@link installTool} puts a tool's binary (`~/.npm-global/bin/<tool>`), when it is there.
 * The spawns look there too — the OpenCode server and version probe put that directory first on PATH, the
 * Claude binary falls back to it — so a binary that lives only there is installed, not missing.
 */
function getNpmGlobalBinaryPath(toolName: string): string | null {
  // npm puts a prefix's shims in `<prefix>/bin` on POSIX and in `<prefix>` itself on Windows (`opencode.cmd`).
  const binDir = process.platform === 'win32' ? npmPrefix : path.join(npmPrefix, 'bin');
  return findToolOnPath(toolName, { platform: process.platform, pathValue: binDir, pathExtValue: process.env.PATHEXT });
}

/** What a PATH lookup reads of its host: the process's own by default; a test hands it another platform's. */
export interface PathLookupEnvironment {
  platform: NodeJS.Platform;
  pathValue: string;
  /** Windows' `PATHEXT` (`.COM;.EXE;.BAT;.CMD`, …); unread elsewhere. */
  pathExtValue: string | undefined;
}

/** The extensions a Windows shell tries when `PATHEXT` is unset. */
const defaultWindowsPathExt = '.COM;.EXE;.BAT;.CMD';

function getProcessPathLookupEnvironment(): PathLookupEnvironment {
  return { platform: process.platform, pathValue: process.env.PATH ?? '', pathExtValue: process.env.PATHEXT };
}

/** @description Whether `candidatePath` is a file the platform would run: on POSIX also executable. */
function checkIsRunnableFile(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(candidatePath).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(candidatePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @description The first file on PATH that runs as `toolName`, or `null` — what `which` (POSIX) and `where` (Windows)
 * find, without spawning either: Windows has no `which`, so every tool read as missing there. POSIX: the bare name, if
 * executable. Windows: the name with each `PATHEXT` extension (npm installs `opencode.cmd`), as `where` does.
 */
export function findToolOnPath(toolName: string, environment: PathLookupEnvironment = getProcessPathLookupEnvironment()): string | null {
  const isWindows = environment.platform === 'win32';
  const directories = environment.pathValue.split(isWindows ? ';' : ':').filter((directory) => directory !== '');
  const extensions = isWindows
    ? (environment.pathExtValue || defaultWindowsPathExt).split(';').filter((extension) => extension !== '')
      // Windows matches the extension case-insensitively; the lower-case spelling is how npm writes its shims.
      .flatMap((extension) => [...new Set([extension.toLowerCase(), extension])])
    : [''];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidatePath = path.join(directory, `${toolName}${extension}`);
      if (checkIsRunnableFile(candidatePath, environment.platform)) return candidatePath;
    }
  }
  return null;
}

/** @description Whether the tool is on the process PATH ({@link findToolOnPath}). */
function checkIsOnPath(toolName: string): boolean {
  return findToolOnPath(toolName) !== null;
}

/**
 * @description Check if a CLI tool is installed: a custom binary (TOOL_BIN env var), the tool on PATH, or the
 * copy {@link installTool} left in `~/.npm-global/bin`. Checking PATH alone read that copy as missing, so every
 * start re-ran `npm install -g`.
 */
export function checkIsInstalled(toolName: string): boolean {
  return getCustomBinaryPath(toolName) !== null || checkIsOnPath(toolName) || getNpmGlobalBinaryPath(toolName) !== null;
}

/**
 * @description Get the command/path to run a tool: the custom binary (TOOL_BIN env var), else the bare name when
 * it is on PATH, else the `~/.npm-global/bin` copy by its full path — so a spawn that does not put that directory on
 * PATH (`opencode models`) runs the same binary {@link checkIsInstalled} found.
 */
export function getToolCommand(toolName: string): string {
  const customPath = getCustomBinaryPath(toolName);
  if (customPath) {
    return customPath;
  }
  if (process.platform === 'win32') {
    // Windows: the file itself (npm's `opencode.cmd`): `spawn` tries no PATHEXT, and a shim needs {@link getToolLaunch}.
    return findToolOnPath(toolName) ?? getNpmGlobalBinaryPath(toolName) ?? toolName;
  }
  if (checkIsOnPath(toolName)) return toolName;
  return getNpmGlobalBinaryPath(toolName) ?? toolName;
}

/**
 * @name ToolLaunch
 * @description What to spawn for a tool and its arguments. `windowsVerbatimArguments`: the arguments are a `cmd.exe`
 * command line quoted by {@link getToolLaunch}, which Node must pass as they are.
 */
export interface ToolLaunch {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/** What {@link getToolLaunch} reads of its host — the process's own by default; a test hands it Windows'. */
export interface ToolLaunchHost {
  platform: NodeJS.Platform;
  /** The Node that runs an npm shim's script: the one running the bot. */
  nodePath: string;
  /** `%ComSpec%`, the shell a non-npm `.cmd` / `.bat` runs in. */
  comSpec: string;
  readFile: (filePath: string) => string;
}

function getProcessToolLaunchHost(): ToolLaunchHost {
  return {
    platform: process.platform,
    nodePath: process.execPath,
    comSpec: process.env.ComSpec || 'cmd.exe',
    readFile: (filePath) => fs.readFileSync(filePath, 'utf8'),
  };
}

/** Windows batch files: `spawn` cannot run one without a shell (Node refuses it since the 2024 batch-file fix). */
const windowsBatchExtensionRe = /\.(?:cmd|bat)$/i;
/**
 * The target an npm `.cmd` shim runs (npm's cmd-shim: `"%dp0%\node_modules\…\bin\opencode" %*`, older ones `%~dp0`),
 * relative to the shim's folder. A shim for a native binary runs the target itself; one for a script runs it with
 * `"%_prog%"`, the program its shebang names — `node` for a Node script, but `sh`, `python`, … for others.
 */
const npmCmdShimTargetRe = /"%(?:dp0%|~dp0)\\([^"]+)"\s*%\*/i;
const npmCmdShimProgramMarker = '%_prog%';
/** The program assignment of a shim whose script is Node's: `SET "_prog=node"`, `SET "_prog=%dp0%\node.exe"`. */
const npmCmdShimNodeProgramRe = /SET\s+"_prog=(?:%dp0%\\)?node(?:\.exe)?"/i;
/** What `cmd.exe` would read as an operator or an expansion: never put into a command line it parses. */
const cmdUnsafeCharsRe = /[&|<>^%!"\r\n]/;

/**
 * @description How to launch the tool at `toolPath` with `toolArgs`. A plain executable runs as it is. A Windows `.cmd`
 * / `.bat` — what npm installs (`opencode.cmd`) — cannot be spawned without a shell: npm's own shim is read and the
 * Node script it wraps runs on this Node (or the native binary it names runs directly), no shell at all; any other
 * batch file — npm's shim of a script for another interpreter (`sh`, `python`) included — runs through `cmd.exe /d /s
 * /c` with a command line quoted here, refused when a part holds a character `cmd.exe` would interpret (the bot's own
 * arguments never do).
 */
export function getToolLaunch(toolPath: string, toolArgs: readonly string[], host: ToolLaunchHost = getProcessToolLaunchHost()): ToolLaunch {
  if (host.platform !== 'win32' || !windowsBatchExtensionRe.test(toolPath)) {
    return { command: toolPath, args: [...toolArgs], windowsVerbatimArguments: false };
  }
  let shimText = '';
  try {
    shimText = host.readFile(toolPath);
  } catch {
    // Unreadable: the shell path below still runs it.
  }
  const shimTarget = npmCmdShimTargetRe.exec(shimText)?.[1];
  const isScriptShim = shimText.includes(npmCmdShimProgramMarker);
  if (shimTarget !== undefined && (!isScriptShim || npmCmdShimNodeProgramRe.test(shimText))) {
    const targetPath = path.win32.join(path.win32.dirname(toolPath), shimTarget);
    return isScriptShim
      ? { command: host.nodePath, args: [targetPath, ...toolArgs], windowsVerbatimArguments: false }
      : { command: targetPath, args: [...toolArgs], windowsVerbatimArguments: false };
  }
  // A shim of another interpreter's script (`sh`, `python`, …) runs as npm wrote it: through cmd.exe, below.
  const parts = [toolPath, ...toolArgs];
  const unsafePart = parts.find((part) => cmdUnsafeCharsRe.test(part));
  if (unsafePart !== undefined) throw new Error(`cannot run ${toolPath} through cmd.exe: ${JSON.stringify(unsafePart)} holds a character cmd.exe interprets`);
  const commandLine = parts.map((part) => `"${part}"`).join(' ');
  return { command: host.comSpec, args: ['/d', '/s', '/c', `"${commandLine}"`], windowsVerbatimArguments: true };
}

/**
 * @description Install a CLI tool via npm global install.
 * Installs to ~/.npm-global/bin/ which is persisted in docker volume.
 */
export async function installTool(toolName: string): Promise<void> {
  const packageName = toolPackages[toolName];
  if (!packageName) {
    throw new Error(`Unknown tool: ${toolName}. Available: ${Object.keys(toolPackages).join(', ')}`);
  }

  console.log(`[Install] Installing ${toolName} (${packageName})...`);

  return new Promise((resolve, reject) => {
    exec(
      `npm install -g ${packageName}`,
      // The prefix rides the environment: a `NAME=value command` prefix is POSIX shell syntax, which Windows' cmd lacks.
      // The package's install scripts are not the bot's code: they never see its secrets.
      { timeout: 120000, encoding: 'utf-8', env: { ...getChildProcessEnvironment(), NPM_CONFIG_PREFIX: npmPrefix } },
      (error, stdout, stderr) => {
        if (error) {
          console.error(`[Install] Failed to install ${toolName}:`, stderr);
          reject(new Error(`Failed to install ${toolName}: ${error.message}`));
          return;
        }
        console.log(`[Install] ${toolName} installed successfully`);
        if (stdout.trim()) console.log(stdout.trim());
        resolve();
      },
    );
  });
}

/**
 * @description Ensure a tool is installed. Install if missing.
 * Returns true if tool was already installed, false if it had to be installed.
 */
export async function ensureInstalled(toolName: string): Promise<boolean> {
  if (checkIsInstalled(toolName)) {
    return true;
  }
  await installTool(toolName);
  return false;
}

// ═══════════════════════════════════════════
//  OpenCode server process management
// ═══════════════════════════════════════════

let openCodeProcess: ChildProcess | null = null;

export interface ExternalProcessIdentity {
  pid: number;
  startToken: string;
}

interface ExternalProcessHostOptions {
  hostScript?: string;
  prepareProcessIdentity?: (processIdentity: ExternalProcessIdentity) => void;
  resolveProcessIdentity?: (pid: number) => ExternalProcessIdentity | null;
  timeoutMs?: number;
}

interface OpenCodeProcessOwnership extends ExternalProcessIdentity {
  endpoint: string;
  signalProcessGroup: boolean;
  state: 'starting' | 'ready';
}

let ownedOpenCodeProcess: OpenCodeProcessOwnership | null = null;
let openCodeServerLifecycleTail = Promise.resolve();

/**
 * The hot-mode handshake between the supervisor and its worker. The supervisor
 * may be a process started before the rename, which sets only the legacy names
 * (`TELEGRAMCODE_*`), so every read goes through {@link checkIsOpenCodeExternalHost}
 * / {@link readOpenCodeOwnershipFilePath}, and every write sets both names.
 */
export const openCodeExternalHostEnvName = hotReloadEnvName.current;
export const openCodeExternalHostEnvValue = '1';
export const openCodeOwnershipFileEnvName = openCodeProcessFileEnvName.current;

/** @description Is this process a hot worker, whose OpenCode generations are hosted outside its tree? */
export function checkIsOpenCodeExternalHost(env: NodeJS.ProcessEnv = process.env): boolean {
  return readRenamedEnv(env, hotReloadEnvName) === openCodeExternalHostEnvValue;
}

/** @description The persisted OpenCode ownership file the supervisor named, if any. */
export function readOpenCodeOwnershipFilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readRenamedEnv(env, openCodeProcessFileEnvName);
}

/** @description Unmark the process as a hot worker (the supervisor owns its OpenCode server directly). */
export function clearOpenCodeExternalHostEnv(env: NodeJS.ProcessEnv = process.env): void {
  delete env[hotReloadEnvName.current];
  delete env[hotReloadEnvName.legacy];
}

/** @description Name the ownership file for this process and the workers it starts, under both names. */
export function setOpenCodeOwnershipFileEnv(filePath: string, env: NodeJS.ProcessEnv = process.env): void {
  env[openCodeProcessFileEnvName.current] = filePath;
  env[openCodeProcessFileEnvName.legacy] = filePath;
}

/**
 * @description The environment of every OpenCode process the bot starts (the server, `--version`, `models`, a sign-in):
 * `baseEnv` without the bot's own secrets and its hot-mode handshake ({@link getChildProcessEnvironment}) — the server runs
 * the agents' tools.
 */
export function getOpenCodeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return getChildProcessEnvironment(baseEnv);
}

// ═══════════════════════════════════════════
//  OpenCode server password
// ═══════════════════════════════════════════

/**
 * OpenCode's variables that make `opencode serve` require HTTP Basic auth on every route, `/global/health` included (its
 * `server/auth.ts`); an empty password is none, an unset user name is {@link defaultOpenCodeUsername}.
 */
const openCodeServerPasswordEnvName = 'OPENCODE_SERVER_PASSWORD';
const openCodeServerUsernameEnvName = 'OPENCODE_SERVER_USERNAME';
const defaultOpenCodeUsername = 'opencode';
/** The file in `DATA_DIR` that holds the user name and password of the server generation the bot started last (mode 0600). */
export const openCodeServerCredentialFileName = '.opencode-server-credential';
/** 32 random bytes: 43 characters of base64url, which never contains the `:` Basic auth splits on. */
const openCodeServerPasswordByteCount = 32;
const generatedOpenCodeServerPasswordRe = /^[\w-]{43}$/;

interface OpenCodeServerCredential {
  /** The origin of the server the password belongs to: a credential is never sent to another endpoint. */
  endpoint: string;
  username: string;
  password: string;
}

let cachedOpenCodeServerCredential: { filePath: string; stamp: string; credential: OpenCodeServerCredential | null } | null = null;

/**
 * @description Where the credential of the bot's server lives: beside the ownership file the hot supervisor names (the
 * supervisor and its workers resolve a relative `DATA_DIR` against different folders, the file path they share does not
 * differ), else in `DATA_DIR` — a plain instance re-adopts its server after a cold restart (D5) and needs it there too.
 */
export function getOpenCodeServerCredentialFilePath(): string {
  const ownershipFilePath = readOpenCodeOwnershipFilePath();
  const directory = ownershipFilePath
    ? path.dirname(ownershipFilePath)
    : resolveOwnDataDirectory();
  return path.join(directory, openCodeServerCredentialFileName);
}

/** @description The operator's own credential (`OPENCODE_PASSWORD`, user `OPENCODE_USERNAME`), or null when no password is set. */
function readOperatorOpenCodeCredential(): Omit<OpenCodeServerCredential, 'endpoint'> | null {
  const password = process.env.OPENCODE_PASSWORD;
  if (!password) return null;
  return { username: process.env.OPENCODE_USERNAME || defaultOpenCodeUsername, password };
}

function checkIsOpenCodeServerCredential(value: unknown): value is OpenCodeServerCredential {
  if (typeof value !== 'object' || value === null) return false;
  const endpoint: unknown = Reflect.get(value, 'endpoint');
  const username: unknown = Reflect.get(value, 'username');
  const password: unknown = Reflect.get(value, 'password');
  return typeof endpoint === 'string' && typeof username === 'string' && username !== '' && typeof password === 'string' && password !== '';
}

/** @description The saved credential, re-read only when the file changed (it is read on every request to the server). */
function readOpenCodeServerCredential(): OpenCodeServerCredential | null {
  const filePath = getOpenCodeServerCredentialFilePath();
  let stamp: string;
  try {
    const stats = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stats) return null;
    stamp = `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch {
    return null;
  }
  if (cachedOpenCodeServerCredential?.filePath === filePath && cachedOpenCodeServerCredential.stamp === stamp) {
    return cachedOpenCodeServerCredential.credential;
  }
  let credential: OpenCodeServerCredential | null = null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (checkIsOpenCodeServerCredential(parsed)) credential = { endpoint: parsed.endpoint, username: parsed.username, password: parsed.password };
    else console.warn(`[OpenCode] ${filePath} holds no server credential; it is not sent`);
  } catch (error) {
    console.warn(`[OpenCode] Failed to read ${filePath}:`, error instanceof Error ? error.message : error);
  }
  cachedOpenCodeServerCredential = { filePath, stamp, credential };
  return credential;
}

/** @description Save the credential of a server generation about to start, atomically, readable by the bot's user only. */
function saveOpenCodeServerCredential(credential: OpenCodeServerCredential): void {
  const filePath = getOpenCodeServerCredentialFilePath();
  assertMayManageOpenCodeServer();
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  dataDirFs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  dataDirFs.writeFileSync(temporaryPath, `${JSON.stringify(credential)}\n`, { mode: 0o600 });
  dataDirFs.renameSync(temporaryPath, filePath);
}

/**
 * @description The credential a new server generation for `endpoint` is started with — the operator's `OPENCODE_PASSWORD` when
 * set (their other clients keep working), else a fresh random password — saved BEFORE the start, the operator's too: the
 * readiness probe, a hot worker that takes over and the next cold start all send what the RUNNING server was started with,
 * so an `OPENCODE_PASSWORD` added, changed or removed later takes effect at the next server start, never as a lockout.
 */
function prepareOpenCodeServerCredential(endpoint: string): OpenCodeServerCredential {
  const credential = {
    endpoint,
    ...(readOperatorOpenCodeCredential() ?? {
      username: defaultOpenCodeUsername,
      password: randomBytes(openCodeServerPasswordByteCount).toString('base64url'),
    }),
  };
  saveOpenCodeServerCredential(credential);
  return credential;
}

/**
 * @description The `Authorization` header for every call to the OpenCode server at `OPENCODE_URL` (the adapter's API calls and
 * event stream, the health probes): HTTP Basic with the credential of the server generation the bot started there, else —
 * a server the bot never started, the operator's own — with `OPENCODE_PASSWORD`; empty when there is neither (a server
 * started before the bot set passwords answers without one).
 */
export function getOpenCodeServerAuthHeaders(): Record<string, string> {
  const endpoint = new URL(process.env.OPENCODE_URL || defaultOpenCodeUrl).origin;
  const savedCredential = readOpenCodeServerCredential();
  const credential = savedCredential?.endpoint === endpoint ? savedCredential : readOperatorOpenCodeCredential();
  if (!credential) return {};
  return { Authorization: `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}` };
}

const externalProcessHostStartTimeoutMs = 5_000;
const externalProcessHostAbortTimeoutMs = 2_000;
/** How long a `ps` / `lsof` / `ss` / PowerShell probe of a process or a port may take. */
const processProbeTimeoutMs = 3_000;
const externalProcessHostScript = `
const { spawn } = require('node:child_process');
const command = process.argv[1];
const args = JSON.parse(process.argv[2]);
let isReleased = false;
let shouldAbort = false;
let isAborting = false;
const child = spawn(command, args, {
  env: process.env,
  detached: true,
  windowsHide: true,
  stdio: 'inherit',
});
const finishAbort = () => {
  process.disconnect?.();
  process.exitCode = 1;
};
const abortChild = () => {
  shouldAbort = true;
  if (isAborting || !child.pid) return;
  isAborting = true;
  child.once('exit', finishAbort);
  try {
    process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      finishAbort();
    }
  }
};
process.on('message', (message) => {
  if (message?.action === 'release' && !shouldAbort) {
    isReleased = true;
    child.unref();
    process.disconnect?.();
    return;
  }
  if (message?.action === 'abort') abortChild();
});
process.on('disconnect', () => {
  if (!isReleased) abortChild();
});
child.once('error', (error) => {
  process.send?.({ error: error.message });
  process.disconnect?.();
  process.exitCode = 1;
});
child.once('spawn', () => {
  process.send?.({ pid: child.pid });
  if (shouldAbort) abortChild();
});
`;

/** Callback invoked when the OpenCode server process exits unexpectedly (not via stopOpenCodeServer) */
let onServerExitCallback: ((code: number | null, signal: string | null) => void) | null = null;
const intentionallyStoppedProcesses = new WeakSet<ChildProcess>();
const relinquishedProcesses = new WeakSet<ChildProcess>();

/**
 * @description Start a process through a one-shot Node host. The host exits
 * before this promise resolves, so the long-lived process is reparented outside
 * the caller's process tree. Hot-mode workers use this because nodemon kills a
 * snapshot of every descendant on reload, including ordinary detached children.
 */
export function startExternallyParentedProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  options: ExternalProcessHostOptions = {},
): Promise<ExternalProcessIdentity> {
  return new Promise((resolve, reject) => {
    const host = spawn(
      process.execPath,
      ['-e', options.hostScript ?? externalProcessHostScript, command, JSON.stringify(args)],
      {
        env,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      },
    );
    let hostedProcess: ExternalProcessIdentity | null = null;
    let hostError: string | null = null;
    let pendingError: Error | null = null;
    let isSettled = false;
    let abortTimeout: NodeJS.Timeout | null = null;

    const settleWithError = (error: Error): void => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timeout);
      if (abortTimeout) clearTimeout(abortTimeout);
      if (hostedProcess) {
        signalExternallyHostedProcess(hostedProcess, 'SIGKILL');
      }
      reject(error);
    };
    const requestAbort = (error: Error): void => {
      if (isSettled || pendingError) return;
      pendingError = error;
      clearTimeout(timeout);
      if (hostedProcess) {
        signalExternallyHostedProcess(hostedProcess, 'SIGKILL');
      }
      if (host.connected) host.send({ action: 'abort' });
      abortTimeout = setTimeout(() => {
        host.kill('SIGKILL');
        settleWithError(error);
      }, externalProcessHostAbortTimeoutMs);
    };
    const timeout = setTimeout(() => {
      requestAbort(new Error('External process host did not exit after starting its child'));
    }, options.timeoutMs ?? externalProcessHostStartTimeoutMs);

    host.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if ('pid' in message && typeof message.pid === 'number') {
        const processIdentity = (options.resolveProcessIdentity ?? getProcessIdentity)(message.pid);
        if (processIdentity) {
          hostedProcess = processIdentity;
          if (!pendingError) {
            try {
              options.prepareProcessIdentity?.(processIdentity);
              host.send({ action: 'release' }, (error) => {
                if (error) requestAbort(error);
              });
            } catch (error) {
              requestAbort(error instanceof Error ? error : new Error(error?.toString() ?? 'unknown error'));
            }
          }
        } else {
          hostError = `could not identify child process ${message.pid}`;
          requestAbort(new Error(`External process host failed: ${hostError}`));
        }
      }
      if ('error' in message && typeof message.error === 'string') {
        hostError = message.error;
        requestAbort(new Error(`External process host failed: ${hostError}`));
      }
    });
    host.once('error', settleWithError);
    host.once('exit', (code, signal) => {
      if (isSettled) return;
      clearTimeout(timeout);
      if (abortTimeout) clearTimeout(abortTimeout);
      if (pendingError) {
        settleWithError(pendingError);
        return;
      }
      if (hostError) {
        settleWithError(new Error(`External process host failed: ${hostError}`));
        return;
      }
      // A child the host identified and released has STARTED, even if it has already exited again (a sidecar start
      // that found another start holding the record leaves at once): whether it still runs is the caller's question —
      // each one checks it. Under load the host's exit could come after the child's, and the start read as failed.
      if (code !== 0 || !hostedProcess) {
        settleWithError(
          new Error(
            `External process host exited before starting its child ` +
              `(code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
          ),
        );
        return;
      }
      isSettled = true;
      resolve(hostedProcess);
    });
  });
}

export function getProcessIdentity(pid: number): ExternalProcessIdentity | null {
  const startToken = getProcessStartToken(pid);
  return startToken ? { pid, startToken } : null;
}

export function getDefaultOpenCodeOwnershipFilePath(baseDirectory = process.cwd()): string {
  // Not `resolveDataDir()` (`state.ts`): the hot supervisor runs this before any state is loaded and must not import that
  // module. The value is made absolute right below, against the base the supervisor and the worker agree on.
  const dataDirectory = process.env.DATA_DIR || resolveDefaultDataDir();
  return path.join(path.resolve(baseDirectory, dataDirectory), '.opencode-server-process');
}

function saveOpenCodeServerProcessOwnership(processOwnership: OpenCodeProcessOwnership): void {
  const ownershipFilePath = readOpenCodeOwnershipFilePath();
  if (!ownershipFilePath) return;
  assertMayManageOpenCodeServer();
  const ownershipDirectory = path.dirname(ownershipFilePath);
  const temporaryPath = `${ownershipFilePath}.tmp-${process.pid}`;
  dataDirFs.mkdirSync(ownershipDirectory, { recursive: true, mode: 0o700 });
  dataDirFs.writeFileSync(
    temporaryPath,
    `${processOwnership.pid}\n${processOwnership.startToken}\n` +
      `${processOwnership.endpoint}\n${processOwnership.signalProcessGroup ? 'group' : 'process'}\n` +
      `${processOwnership.state}\n`,
    { mode: 0o600 },
  );
  dataDirFs.renameSync(temporaryPath, ownershipFilePath);
}

const loopbackHostnames = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** @description Whether `url` (`OPENCODE_URL`) names this machine; one that is no address names none. */
export function checkIsOpenCodeUrlOnThisMachine(url: string): boolean {
  return URL.canParse(url) && loopbackHostnames.has(new URL(url).hostname);
}

function saveHealthyOpenCodeServerOwnership(endpoint: string, hostname: string, port: string): void {
  if (!readOpenCodeOwnershipFilePath() || !loopbackHostnames.has(hostname)) return;
  const processOwnership = getOwnedOpenCodeProcessOwnership(endpoint);
  if (processOwnership) {
    const readyProcessOwnership: OpenCodeProcessOwnership = {
      ...processOwnership,
      state: 'ready',
    };
    ownedOpenCodeProcess = readyProcessOwnership;
    saveOpenCodeServerProcessOwnership(readyProcessOwnership);
    return;
  }
  const listenerPid = getPidListeningOnEndpoint(hostname, port);
  const listenerIdentity = listenerPid ? getProcessIdentity(listenerPid) : null;
  if (!listenerIdentity) return;
  ownedOpenCodeProcess = {
    ...listenerIdentity,
    endpoint,
    signalProcessGroup: false,
    state: 'ready',
  };
  saveOpenCodeServerProcessOwnership(ownedOpenCodeProcess);
}

function getPersistedOpenCodeProcessOwnership(
  expectedEndpoint?: string,
): OpenCodeProcessOwnership | null {
  const ownershipFilePath = readOpenCodeOwnershipFilePath();
  if (!ownershipFilePath || !fs.existsSync(ownershipFilePath)) return null;
  // Another running instance's record names ITS server: never adopted (nor stopped, nor cleared) from here.
  if (checkIsDataDirHeldByOtherInstance(path.dirname(ownershipFilePath))) return null;
  try {
    const [pidText, startToken, endpoint, signalScope, persistedState = 'ready'] = fs
      .readFileSync(ownershipFilePath, 'utf8')
      .trim()
      .split('\n');
    const pid = Number.parseInt(pidText, 10);
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !startToken ||
      !endpoint ||
      (signalScope !== 'group' && signalScope !== 'process') ||
      (persistedState !== 'starting' && persistedState !== 'ready')
    ) {
      dataDirFs.rmSync(ownershipFilePath, { force: true });
      return null;
    }
    if (expectedEndpoint && endpoint !== expectedEndpoint) return null;
    const processOwnership: OpenCodeProcessOwnership = {
      pid,
      startToken,
      endpoint,
      signalProcessGroup: signalScope === 'group',
      state: persistedState,
    };
    if (
      checkIsProcessIdentityCurrent(processOwnership) &&
      (!expectedEndpoint || checkIsOpenCodeProcessOwnershipCurrent(processOwnership))
    ) {
      return processOwnership;
    }
    dataDirFs.rmSync(ownershipFilePath, { force: true });
    return null;
  } catch (error) {
    console.warn(
      `[OpenCode] Failed to read process ownership file ${ownershipFilePath}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

function clearPersistedOpenCodeProcessOwnership(processOwnership: OpenCodeProcessOwnership): void {
  const ownershipFilePath = readOpenCodeOwnershipFilePath();
  if (!ownershipFilePath || !fs.existsSync(ownershipFilePath)) return;
  try {
    const persistedOwnership = getPersistedOpenCodeProcessOwnership();
    if (
      persistedOwnership?.pid === processOwnership.pid &&
      persistedOwnership.startToken === processOwnership.startToken &&
      persistedOwnership.endpoint === processOwnership.endpoint
    ) {
      dataDirFs.rmSync(ownershipFilePath, { force: true });
    }
  } catch (error) {
    console.warn(
      `[OpenCode] Failed to clear process ownership file ${ownershipFilePath}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * @description The directories an OpenCode server's owner writes into: the credential's (beside the hot supervisor's ownership
 * file, else `DATA_DIR`) and `DATA_DIR` (the bot's OpenCode config folder).
 */
function getOpenCodeServerFileDirectories(): string[] {
  const directories = [path.dirname(getOpenCodeServerCredentialFilePath()), resolveOwnDataDirectory()];
  return [...new Set(directories)];
}

/**
 * @description Refuse to start an OpenCode 1 server while `opencode2/ACTIVE.json` cannot be read: the instance may be one of OpenCode 2,
 * whose conversations version 1 does not know.
 */
export function assertOpenCodeVersionKnown(): void {
  if (checkIsOpenCodeV2ActivationUnreadableOf(resolveOwnDataDirectory())) {
    throw new Error('[OpenCode] opencode2/ACTIVE.json in the data folder cannot be read, so no OpenCode server is started: mend the file and restart the bot');
  }
}

/**
 * @description Refuse, before anything is probed, adopted, stopped, started or written, to manage the OpenCode server of a
 * data dir that another running instance holds (`instance.lock`). A shell an agent runs in inherits the bot's `DATA_DIR` (and,
 * from a tmux server an older bot started, its hot-mode handshake); a test or a script started there that brings an OpenCode
 * server up would otherwise adopt the live bot's server, overwrite its credential — locking the bot out of its own server — or
 * stop it.
 */
function assertMayManageOpenCodeServer(): void {
  for (const directory of getOpenCodeServerFileDirectories()) {
    const holder = getOtherInstanceLockHolder(directory);
    if (!holder) continue;
    throw new Error(
      `[OpenCode] ${directory} belongs to the running instance ${holder.isOnThisHost ? `pid ${holder.pid}` : 'on another host'} ` +
        `(its instance.lock); this process (pid ${process.pid}) is not that instance and does not start, adopt or stop its ` +
        'OpenCode server or write its files. Run it with a DATA_DIR and an XDG_CONFIG_HOME of its own, without ' +
        'CHARNESS_OPENCODE_PROCESS_FILE / TELEGRAMCODE_OPENCODE_PROCESS_FILE.',
    );
  }
}

export function checkIsProcessIdentityCurrent(processIdentity: ExternalProcessIdentity): boolean {
  return getProcessStartToken(processIdentity.pid) === processIdentity.startToken;
}

function checkIsOpenCodeProcessOwnershipCurrent(
  processOwnership: OpenCodeProcessOwnership,
): boolean {
  if (!checkIsProcessIdentityCurrent(processOwnership)) return false;
  if (processOwnership.state === 'starting' && processOwnership.signalProcessGroup) {
    return true;
  }
  const serverUrl = new URL(processOwnership.endpoint);
  const port = getOpenCodePort(serverUrl);
  return getPidListeningOnEndpoint(serverUrl.hostname, port) === processOwnership.pid;
}

export function signalExternallyHostedProcess(
  processIdentity: ExternalProcessIdentity,
  signal: NodeJS.Signals,
): boolean {
  return signalProcessIdentity(processIdentity, signal, true);
}

function signalProcessIdentity(
  processIdentity: ExternalProcessIdentity,
  signal: NodeJS.Signals,
  signalProcessGroup: boolean,
): boolean {
  if (!checkIsProcessIdentityCurrent(processIdentity)) return false;
  try {
    const targetPid = signalProcessGroup && process.platform !== 'win32'
      ? -processIdentity.pid
      : processIdentity.pid;
    process.kill(targetPid, signal);
    return true;
  } catch (error) {
    if (checkIsProcessIdentityCurrent(processIdentity)) {
      console.warn(
        `[OpenCode] Failed to signal process ${processIdentity.pid}:`,
        error instanceof Error ? error.message : error,
      );
    }
    return false;
  }
}

function getOwnedOpenCodeProcessOwnership(endpoint: string): OpenCodeProcessOwnership | null {
  if (ownedOpenCodeProcess) {
    if (ownedOpenCodeProcess.endpoint !== endpoint) {
      if (openCodeProcess?.pid === ownedOpenCodeProcess.pid) {
        relinquishedProcesses.add(openCodeProcess);
        openCodeProcess = null;
      }
      ownedOpenCodeProcess = null;
    } else if (checkIsOpenCodeProcessOwnershipCurrent(ownedOpenCodeProcess)) {
      return ownedOpenCodeProcess;
    } else {
      clearPersistedOpenCodeProcessOwnership(ownedOpenCodeProcess);
      ownedOpenCodeProcess = null;
    }
  }
  const persistedOwnership = getPersistedOpenCodeProcessOwnership(endpoint);
  if (persistedOwnership) {
    ownedOpenCodeProcess = persistedOwnership;
  }
  return persistedOwnership;
}

function checkHasOwnedOpenCodeProcess(endpoint: string): boolean {
  return getOwnedOpenCodeProcessOwnership(endpoint) !== null;
}

function clearOwnedOpenCodeProcessOwnership(processOwnership: OpenCodeProcessOwnership): void {
  if (openCodeProcess?.pid === processOwnership.pid) {
    openCodeProcess = null;
  }
  if (
    ownedOpenCodeProcess?.pid === processOwnership.pid &&
    ownedOpenCodeProcess.startToken === processOwnership.startToken &&
    ownedOpenCodeProcess.endpoint === processOwnership.endpoint
  ) {
    ownedOpenCodeProcess = null;
  }
  clearPersistedOpenCodeProcessOwnership(processOwnership);
}

/** How long a server may take to go after each of SIGTERM and SIGKILL, and how often it is looked for meanwhile. */
const ownServerStopGraceMs = 10_000;
const ownServerStopPollMs = 100;

/** The OpenCode 1 server at `OPENCODE_URL`, as far as the bot may stop it. */
export interface OpenCodeServerProof {
  own: ExternalProcessIdentity | null;
  /** Something holds the address and is not proven the bot's: it is never stopped. */
  unprovenEndpoint: string | null;
}

/**
 * @description Is the server at `OPENCODE_URL` one the bot started? Proof is this process's own handle or a saved record of a
 * start (both lead a process group of their own; a record of an ADOPTED server does not, and proves nothing), or the bot's own
 * random password: the server refuses a call without it and takes the saved one. With `OPENCODE_PASSWORD` set that last proof
 * is void, since the operator's own servers would take it too. For the move between OpenCode versions, which stops the servers
 * of the version it leaves.
 */
export async function findOwnOpenCodeServer(): Promise<OpenCodeServerProof> {
  assertMayManageOpenCodeServer();
  const address = process.env.OPENCODE_URL || defaultOpenCodeUrl;
  // A bot on OpenCode 2 may carry any value here, nothing validates it: one that is no address names no server.
  if (!URL.canParse(address)) return { own: null, unprovenEndpoint: null };
  const serverUrl = new URL(address);
  if (!loopbackHostnames.has(serverUrl.hostname)) return { own: null, unprovenEndpoint: null };
  const started = findStartedOpenCodeServer(serverUrl.origin);
  if (started) return { own: { pid: started.pid, startToken: started.startToken }, unprovenEndpoint: null };
  const health = await getOpenCodeServerHealth();
  // Only a refused connection says that nothing is there: a slow or failing server may be the bot's, and is named.
  if (health.outcome === 'unreachable') return { own: null, unprovenEndpoint: null };
  const listener = health.healthy ? await findListenerOfGeneratedPassword(serverUrl) : null;
  return listener === null ? { own: null, unprovenEndpoint: serverUrl.origin } : { own: listener, unprovenEndpoint: null };
}

function findStartedOpenCodeServer(endpoint: string): ExternalProcessIdentity | null {
  const records = [ownedOpenCodeProcess, getPersistedOpenCodeProcessOwnership(endpoint)];
  return records.find((record) =>
    record !== null && record.endpoint === endpoint && record.signalProcessGroup && checkIsProcessIdentityCurrent(record)) ?? null;
}

/** For a server that has answered the health check. */
async function findListenerOfGeneratedPassword(serverUrl: URL): Promise<ExternalProcessIdentity | null> {
  if (process.env.OPENCODE_PASSWORD) return null;
  const saved = readOpenCodeServerCredential();
  if (saved?.endpoint !== serverUrl.origin || saved.username !== defaultOpenCodeUsername || !generatedOpenCodeServerPasswordRe.test(saved.password)) return null;
  if ((await readOpenCodeServerExposure({ timeoutRetries: openCodeHealthTimeoutRetries })) !== 'protected') return null;
  const pid = getPidListeningOnEndpoint(serverUrl.hostname, getOpenCodePort(serverUrl));
  return pid === null ? null : getProcessIdentity(pid);
}

/**
 * @description Stop a server process that is proven the bot's ({@link findOwnOpenCodeServer}, a server record): its group, or
 * the process alone when it leads none (a server found by its port may be a launcher's child). Throws when it outlives
 * SIGKILL; one already gone, or whose pid another process has now, is left alone.
 */
export async function stopOwnOpenCodeProcess(server: ExternalProcessIdentity, stopGraceMs = ownServerStopGraceMs): Promise<void> {
  // A group signal to pid 1 reaches every process of the user; no record of a server says that.
  if (server.pid <= 1) return;
  if (openCodeProcess?.pid === server.pid) intentionallyStoppedProcesses.add(openCodeProcess);
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!checkIsProcessIdentityCurrent(server)) return;
    if (!signalExternallyHostedProcess(server, signal)) signalProcessIdentity(server, signal, false);
    const deadline = Date.now() + stopGraceMs;
    while (Date.now() < deadline && checkIsProcessIdentityCurrent(server)) await sleep(ownServerStopPollMs);
  }
  if (checkIsProcessIdentityCurrent(server)) throw new Error(`OpenCode server process ${server.pid} did not stop`);
}

function runOpenCodeServerLifecycle(operation: () => Promise<void>): Promise<void> {
  const currentOperation = openCodeServerLifecycleTail.then(operation, operation);
  openCodeServerLifecycleTail = currentOperation.catch(() => undefined);
  return currentOperation;
}

/**
 * @description Register a callback for unexpected server process exits.
 * Called when the server crashes or is OOM-killed (e.g. exit code 137).
 * NOT called when stopOpenCodeServer() is used.
 */
export function onOpenCodeServerExit(callback: (code: number | null, signal: string | null) => void): void {
  onServerExitCallback = callback;
}

/** The server answers its health probe (a silent probe is asked again before it counts as down: see {@link getOpenCodeServerHealth}). */
export async function checkIsOpenCodeServerRunning(): Promise<boolean> {
  return (await getOpenCodeServerHealth()).healthy;
}

/**
 * @name OpenCodeServerHealthOutcome
 * @description How a health probe ended — what the bot may conclude from it:
 *  - `healthy`     — answered 200;
 *  - `unauthorized` — answered 401: a server protected by a password the bot does not hold ({@link getOpenCodeServerAuthHeaders});
 *  - `unhealthy`   — answered, but not OK (a 503 while the server is not ready): asking again would get the same answer;
 *  - `unreachable` — nothing took the connection (refused, reset, no route): no server listens, asking again changes nothing;
 *  - `unanswered`  — the connection was taken and no answer came in time, on every attempt: a server that is busy, starved of
 *    CPU or hung. NOT "no server": something holds the port.
 */
export type OpenCodeServerHealthOutcome = 'healthy' | 'unauthorized' | 'unhealthy' | 'unreachable' | 'unanswered';

const okStatus = 200;
const unauthorizedStatus = 401;

export interface OpenCodeServerHealth {
  healthy: boolean;
  /** Version the running server reports, or null if unreachable / field absent. */
  version: string | null;
  outcome: OpenCodeServerHealthOutcome;
}

/** How long one health probe waits for an answer. */
export const openCodeHealthAttemptTimeoutMs = 2000;

/**
 * How many more times a probe that got no answer in time is asked. A server that answers 2.6 s late is busy, not gone: reading
 * the first silence as "no server" made the bot start a duplicate on a port that was served (it died of EADDRINUSE and the
 * start was reported as failed) or stop a server it owns that was merely slow. A server silent on every attempt (3 × 2 s) is
 * taken for hung, which is handled as it always was: an owned one is stopped and replaced.
 */
export const openCodeHealthTimeoutRetries = 2;

export interface OpenCodeServerHealthOptions {
  /** Test seam; production keeps {@link openCodeHealthAttemptTimeoutMs}. */
  attemptTimeoutMs?: number;
  /** Retries after a silent first attempt; 0 for a read that only shows the version (`/status`). Default {@link openCodeHealthTimeoutRetries}. */
  timeoutRetries?: number;
}

/**
 * @description Extract a bare semver (`1.17.11`; drops a leading `v`) from a
 * version string — used for BOTH `opencode --version` output AND the
 * `/global/health` `version` field, so the two comparison sides are normalized
 * through the SAME rule. Without this, a future `v1.17.11` from one source vs
 * `1.17.11` from the other would read as a false mismatch and churn the server
 * once per boot. Returns null if no semver is present.
 */
export function extractOpenCodeVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/\d+\.\d+\.\d+\S*/);
  return match ? match[0] : null;
}

/**
 * @description Probe /global/health for liveness AND the version the running
 * server is actually executing. Detects a server still running an OLD binary
 * after opencode was updated on disk: replacing the binary file does not change
 * a live process (it keeps the old code in memory), and a newer opencode run
 * can migrate the shared opencode.db underneath the old server — which then
 * dies on every prompt (e.g. `no such column: replacement_seq`).
 *
 * A probe that gets no answer within the attempt time is asked again ({@link openCodeHealthTimeoutRetries} more times) and
 * ends as `unanswered` only when every attempt was silent; the `outcome` tells that, a refusal (`unreachable`) and an error
 * answer (`unhealthy`) apart, since only the first means "something holds the port".
 */
export async function getOpenCodeServerHealth(options: OpenCodeServerHealthOptions = {}): Promise<OpenCodeServerHealth> {
  const url = process.env.OPENCODE_URL || defaultOpenCodeUrl;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? openCodeHealthAttemptTimeoutMs;
  const timeoutRetries = options.timeoutRetries ?? openCodeHealthTimeoutRetries;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${url}/global/health`, { headers: getOpenCodeServerAuthHeaders(), signal: AbortSignal.timeout(attemptTimeoutMs) });
      if (response.status === unauthorizedStatus) return { healthy: false, version: null, outcome: 'unauthorized' };
      if (!response.ok) return { healthy: false, version: null, outcome: 'unhealthy' };
      const body = (await response.json().catch(() => null)) as { version?: string } | null;
      return { healthy: true, version: extractOpenCodeVersion(body?.version), outcome: 'healthy' };
    } catch (error) {
      // Only silence is asked again; a refused or reset connection is a definite "nobody there".
      if (!(error instanceof Error && error.name === 'TimeoutError')) return { healthy: false, version: null, outcome: 'unreachable' };
      if (attempt >= timeoutRetries) return { healthy: false, version: null, outcome: 'unanswered' };
    }
  }
}

/** How long the connect check of the server's port waits for an answer. */
const portProbeTimeoutMs = 1000;

/** The address `opencode serve` is started on: the one a start would bind, and so the one to ask about. */
const openCodeListenHost = '127.0.0.1';

/**
 * @name OpenCodePortState
 * @description What a plain TCP connect proves about a port:
 *  - `inUse`   — the connection was accepted: a listener holds it;
 *  - `free`    — the connection was REFUSED: nothing listens. The only answer that proves a port free;
 *  - `unknown` — no answer in time (a hung or overloaded listener whose accept queue is full looks exactly like this) or any
 *    other failure: nothing is proven, and the port must not be taken for free.
 */
export type OpenCodePortState = 'inUse' | 'free' | 'unknown';

export interface OpenCodePortProbe {
  state: OpenCodePortState;
  /** What the connect did, for the message that refuses a start. */
  detail: string;
}

export interface OpenCodePortProbeOptions {
  /** Test seams; production keeps {@link openCodeListenHost} and {@link portProbeTimeoutMs}. */
  host?: string;
  timeoutMs?: number;
}

/**
 * @description Probe the port `opencode serve` is about to be started on, with a plain TCP connect — the answer to "may a server
 * be started here". Only a refusal says yes: a listener whose accept queue is full drops the connect (it times out) while it
 * still owns the port, so a timeout, or an error that is not a refusal, is `unknown`, never `free`.
 */
export function probeOpenCodePort(port: string, options: OpenCodePortProbeOptions = {}): Promise<OpenCodePortProbe> {
  const timeoutMs = options.timeoutMs ?? portProbeTimeoutMs;
  return new Promise((resolve) => {
    const socket = net.connect({ host: options.host ?? openCodeListenHost, port: Number.parseInt(port, 10) });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.destroy();
      resolve({ state: 'inUse', detail: 'the connection was accepted' });
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve({ state: 'unknown', detail: `the connection timed out after ${timeoutMs} ms` });
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      resolve(error.code === 'ECONNREFUSED'
        ? { state: 'free', detail: 'the connection was refused' }
        : { state: 'unknown', detail: `the connection failed with ${error.code ?? error.message}` });
    });
  });
}

/** Why a server is not started onto a port that is not proven free: who holds it, as far as the probes could tell. */
function describeNotFreeOpenCodePort(port: string, portProbe: OpenCodePortProbe, health: OpenCodeServerHealth): string {
  if (portProbe.state === 'unknown') {
    return `OpenCode server port ${port} is not known to be free (${portProbe.detail}), and the bot did not start what may hold it: it will not start another server on the port`;
  }
  const holder = health.outcome === 'unanswered'
    ? `by a process that did not answer its health probe (${1 + openCodeHealthTimeoutRetries} attempts of ${openCodeHealthAttemptTimeoutMs} ms)`
    : health.outcome === 'unauthorized'
      ? 'by a server that requires a password the bot does not hold'
      : health.outcome === 'unhealthy'
        ? 'by a process whose health probe answers with an error'
        : 'by a process that takes connections';
  return `OpenCode server port ${port} is in use ${holder}, and the bot did not start it: it will not start another server on the port`;
}

/** Cache so a boot-time reattach burst doesn't spawn `opencode --version` per call. */
let installedOpenCodeVersionCache: { value: string | null; at: number } | null = null;
export const installedVersionCacheTtlMs = 10_000;

/** How `opencode --version` is started: the binary the server runs, the server's environment and its npm-global search path. */
function getOpenCodeVersionLaunch(): CliVersionLaunch {
  const versionLaunch = getToolLaunch(getToolCommand('opencode'), ['--version']);
  return { ...versionLaunch, env: { ...getOpenCodeChildEnv(), PATH: getNpmGlobalSearchPath() } };
}

/**
 * @description Version of the opencode binary currently on disk
 * (`opencode --version`). Short-TTL cached to coalesce bursts. Returns null if
 * it can't be determined — an unknown version never forces a restart.
 */
export function getInstalledOpenCodeVersion(): string | null {
  const now = Date.now();
  if (installedOpenCodeVersionCache && now - installedOpenCodeVersionCache.at < installedVersionCacheTtlMs) {
    return installedOpenCodeVersionCache.value;
  }
  let value: string | null = null;
  try {
    const versionLaunch = getOpenCodeVersionLaunch();
    const probe = spawnSync(versionLaunch.command, versionLaunch.args, {
      encoding: 'utf8',
      timeout: 5000,
      env: versionLaunch.env,
      windowsVerbatimArguments: versionLaunch.windowsVerbatimArguments,
    });
    value = probe.status === 0 ? extractOpenCodeVersion(probe.stdout) : null;
  } catch {
    value = null;
  }
  installedOpenCodeVersionCache = { value, at: now };
  return value;
}

/**
 * How long `/version` and `/doctor` let `opencode --version` take. It took 1.5 s on a loaded host (measured), and the commands'
 * former 1.5 s cut read a slow but installed OpenCode as «not found in PATH».
 */
export const openCodeVersionReadTimeoutMs = 5_000;

/**
 * @description `opencode --version` of the binary the bot runs, for `/version` and `/doctor`, without blocking the bot: missing
 * when no binary is found where the server looks for one (`OPENCODE_BIN`, PATH, `~/.npm-global/bin`), else what the read gave —
 * never missing then: a found binary that fails to start with ENOENT (a dangling link, a script whose interpreter is gone) is
 * there and silent, and auto-install would not run for it.
 */
export async function readOpenCodeVersion(timeoutMs: number = openCodeVersionReadTimeoutMs): Promise<CliVersionReading> {
  if (!checkIsInstalled('opencode')) return { version: null, failureReason: 'not installed', isBinaryMissing: true, isEndedByItself: false };
  let launch: CliVersionLaunch;
  try {
    launch = getOpenCodeVersionLaunch();
  } catch (e) {
    // A Windows shim cmd.exe could not run safely (`getToolLaunch`): there, but it cannot be asked.
    console.warn(`[opencode] cannot ask the installed binary for its version: ${e instanceof Error ? e.message : e}`);
    return { version: null, failureReason: 'cannot be started', isBinaryMissing: false, isEndedByItself: false };
  }
  const reading = await readCliVersionOnce(launch, timeoutMs, extractOpenCodeVersion);
  return reading.version === null ? { ...reading, isBinaryMissing: false } : reading;
}

/**
 * @description Stale IFF BOTH versions are known AND differ. An unknown running
 * or installed version is treated as "not stale" (adopt the server) so a
 * transient probe failure never churns a working server.
 */
export function checkIsOpenCodeServerStale(runningVersion: string | null, installedVersion: string | null): boolean {
  return !!runningVersion && !!installedVersion && runningVersion !== installedVersion;
}

/**
 * @description How the server listening on `OPENCODE_URL` was launched (`utils/agentPlugin.ts`): `none` when no
 * listener PID is found AND no server answers its health check (no server to replace, and nothing to log on every boot
 * of an instance that never started OpenCode — a PID that cannot be read with a server answering stays `unknown`);
 * else read from its `/proc/<pid>` entries, so it is `unknown` off Linux, for a server on another host, and for a
 * listener that is not an `opencode … serve` process — the bot never replaces such a server for its skills. `isOwnedByBot`: the bot holds a
 * process record for the endpoint — the server it spawned, or the loopback listener it adopted on its own port, which
 * it already stops on a stale version or a credential reload. No record (another host, no ownership file) = not
 * owned.
 */
export async function readOpenCodeServerLaunch(): Promise<OpenCodeServerLaunchReading> {
  const serverUrl = new URL(process.env.OPENCODE_URL || defaultOpenCodeUrl);
  if (!loopbackHostnames.has(serverUrl.hostname)) return { kind: 'unknown' };
  const pid = getPidListeningOnEndpoint(serverUrl.hostname, getOpenCodePort(serverUrl));
  if (pid === null) return getPidlessServerLaunchReading(await checkIsOpenCodeServerRunning());
  let environ: string;
  try {
    environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    return { kind: 'unknown' };
  }
  const argv = readProcessArgv(pid);
  if (argv === null) return { kind: 'unknown' };
  const processReading = parseOpenCodeServerLaunch(argv, environ);
  if (processReading.kind === 'unknown') return processReading;
  const isOwnedByBot = checkHasOwnedOpenCodeProcess(serverUrl.origin);
  return { ...processReading, isOwnedByBot };
}

/**
 * @name OpenCodeServerExposure
 * @description Whether the server at `OPENCODE_URL` answers a caller that sends no password — read the way another account of
 * the machine would, with one health request without the header, so it holds on every platform (not from `/proc`):
 *  - `none`            — no server answers that request with a verdict (down, starting, an error): nothing to judge;
 *  - `protected`       — it refuses the request (401);
 *  - `openStoppable`   — it answers it, and its listener on the loopback endpoint is an `opencode … serve` process the bot may
 *    signal (its own user's): one the bot can stop and start again with a password;
 *  - `openUnstoppable` — it answers it, but the bot cannot tell its listener is such a process, or may not signal it (a test's
 *    stand-in, a runner holding a fixture server, another account's process, a remote server, a platform whose listeners the
 *    bot cannot read — Windows): never stopped.
 */
export type OpenCodeServerExposure = 'none' | 'protected' | 'openStoppable' | 'openUnstoppable';

/**
 * @description {@link OpenCodeServerExposure} of the server at `OPENCODE_URL`. `timeoutRetries`: how often a silent server is
 * asked again before it counts as `none`.
 */
export async function readOpenCodeServerExposure({ timeoutRetries = 0 }: { timeoutRetries?: number } = {}): Promise<OpenCodeServerExposure> {
  const url = process.env.OPENCODE_URL || defaultOpenCodeUrl;
  let status: number | null = null;
  for (let attempt = 0; status === null; attempt++) {
    try {
      const response = await fetch(`${url}/global/health`, { signal: AbortSignal.timeout(openCodeHealthAttemptTimeoutMs) });
      await response.body?.cancel();
      status = response.status;
    } catch (error) {
      if (!(error instanceof Error && error.name === 'TimeoutError') || attempt >= timeoutRetries) return 'none';
    }
  }
  if (status === unauthorizedStatus) return 'protected';
  if (status !== okStatus) return 'none';
  return checkCanStopOpenCodeServeListener(new URL(url)) ? 'openStoppable' : 'openUnstoppable';
}

/** @description The argv of process `pid` (`/proc` on Linux, `ps` elsewhere off Windows), or null when it cannot be read. */
function readProcessArgv(pid: number): string[] | null {
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (process.platform === 'win32') return null;
    // `ps` joins argv with spaces: a path with a space reads as another name, so such a process is not identified (never stopped).
    const command = execFileSync('ps', ['-o', 'command=', '-p', pid.toString()], { encoding: 'utf8', timeout: processProbeTimeoutMs }).trim();
    return command ? command.split(/\s+/) : null;
  } catch {
    return null;
  }
}

/** @description Whether the listener of a loopback `serverUrl` is an `opencode … serve` process the bot may signal (its own user's). */
function checkCanStopOpenCodeServeListener(serverUrl: URL): boolean {
  if (!loopbackHostnames.has(serverUrl.hostname)) return false;
  const pid = getPidListeningOnEndpoint(serverUrl.hostname, getOpenCodePort(serverUrl));
  if (pid === null) return false;
  const argv = readProcessArgv(pid);
  if (!argv || !checkIsOpenCodeServeCommand(argv)) return false;
  try {
    // Signal 0 only asks the kernel whether a signal would be allowed: another account's process answers EPERM.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Find the PID LISTENING on one endpoint (lsof, with an ss fallback). */
function getPidListeningOnEndpoint(hostname: string, port: string): number | null {
  const normalizedHostname = hostname.replace(/^\[|\]$/g, '');
  const listenerAddresses = normalizedHostname === 'localhost'
    ? ['127.0.0.1', '::1']
    : [normalizedHostname];
  for (const listenerAddress of listenerAddresses) {
    // lsof wants IPv6 bracketed (`-iTCP@[::1]:4096`); unbracketed it rejects the
    // address and prints its usage into the bot's log.
    const lsofAddress = listenerAddress.includes(':') ? `[${listenerAddress}]` : listenerAddress;
    try {
      const output = execFileSync(
        'lsof',
        ['-nP', `-iTCP@${lsofAddress}:${port}`, '-sTCP:LISTEN', '-t'],
        { encoding: 'utf8', timeout: processProbeTimeoutMs, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      const pid = Number.parseInt(output.split('\n')[0], 10);
      if (Number.isFinite(pid)) return pid;
    } catch {
      // lsof missing / no match — try the next address, then ss
    }
  }
  try {
    const output = execFileSync('ss', ['-ltnpH', `sport = :${port}`], {
      encoding: 'utf8',
      timeout: processProbeTimeoutMs,
    });
    for (const line of output.split('\n')) {
      const isExpectedAddress = listenerAddresses.some((listenerAddress) =>
        line.includes(`${listenerAddress}:${port}`) ||
        line.includes(`[${listenerAddress}]:${port}`));
      if (!isExpectedAddress) continue;
      const match = line.match(/pid=(\d+)/);
      if (match) return Number.parseInt(match[1], 10);
    }
  } catch {
    // Caller refuses to replace a server it cannot identify safely.
  }
  return null;
}

/** Server stop: poll process identity every {@link staleServerKillPollMs};
 * escalate to SIGKILL halfway and refuse replacement if it remains alive. */
const staleServerKillPollMs = 500;
const staleServerKillPollIterations = 16;
const staleServerSigkillAfterIterations = 8;

async function stopOpenCodeProcessOwnership(
  processOwnership: OpenCodeProcessOwnership,
  checkIsStillOwned: () => boolean,
): Promise<void> {
  if (
    !checkIsStillOwned() ||
    !signalProcessIdentity(processOwnership, 'SIGTERM', processOwnership.signalProcessGroup)
  ) {
    if (!checkIsProcessIdentityCurrent(processOwnership)) {
      clearOwnedOpenCodeProcessOwnership(processOwnership);
      return;
    }
    throw new Error(`OpenCode server process ${processOwnership.pid} could not be stopped`);
  }

  for (let i = 0; i < staleServerKillPollIterations; i++) {
    await sleep(staleServerKillPollMs);
    if (!checkIsProcessIdentityCurrent(processOwnership)) {
      clearOwnedOpenCodeProcessOwnership(processOwnership);
      return;
    }
    if (i === staleServerSigkillAfterIterations && checkIsStillOwned()) {
      signalProcessIdentity(processOwnership, 'SIGKILL', processOwnership.signalProcessGroup);
    }
  }
  throw new Error(
    `OpenCode server process ${processOwnership.pid} did not exit after SIGTERM and SIGKILL`,
  );
}

/**
 * @description Stop an OpenCode server that may have been ADOPTED at boot (so the
 * bot holds no child handle for it). Every signal is guarded by the process
 * start token captured for that PID, so PID reuse cannot target another process.
 * Waits for the exact process to exit, escalating SIGTERM → SIGKILL.
 */
async function stopAdoptedOpenCodeServer(serverUrl: URL): Promise<void> {
  // The listener on the port may be another running instance's server: only an owner of these files stops one.
  assertMayManageOpenCodeServer();
  const endpoint = serverUrl.origin;
  const port = getOpenCodePort(serverUrl);
  const ownedProcessOwnership = getOwnedOpenCodeProcessOwnership(endpoint);
  const listenerPid = ownedProcessOwnership
    ? null
    : getPidListeningOnEndpoint(serverUrl.hostname, port);
  const listenerIdentity = listenerPid ? getProcessIdentity(listenerPid) : null;
  const processOwnership = ownedProcessOwnership ?? (listenerIdentity
    ? { ...listenerIdentity, endpoint, signalProcessGroup: false, state: 'ready' }
    : null);
  if (!processOwnership) {
    if (await checkIsOpenCodeServerRunning()) {
      throw new Error(`OpenCode server on port ${port} is healthy but its process could not be identified`);
    }
    return;
  }

  if (openCodeProcess?.pid === processOwnership.pid) {
    intentionallyStoppedProcesses.add(openCodeProcess);
  }
  await stopOpenCodeProcessOwnership(
    processOwnership,
    () => checkIsOpenCodeProcessOwnershipCurrent(processOwnership),
  );
}

/**
 * @description Start opencode serve as a background process. A normal bot owns
 * the child directly; a replaceable hot worker uses a one-shot host so every
 * replacement generation is reparented outside nodemon's kill tree.
 * Waits until server responds to health check (up to 15s).
 *
 * A health probe that gets no answer in time is asked again ({@link openCodeHealthTimeoutRetries}) before it is read as
 * anything: a slow server is adopted, not started over. Whatever the probe said, a server is never started onto a port that is
 * not proven free (a refused connection — {@link probeOpenCodePort}) — an owned server that is down or hung is stopped first,
 * any other holder, or a port that does not answer a connect at all, makes this throw.
 *
 * If a server is already up but running an OUTDATED binary (version reported by
 * /global/health differs from the on-disk `opencode --version`), it is restarted
 * onto the current binary instead of being adopted — otherwise a stale server
 * lingers across bot restarts (boot would adopt it on a bare liveness check) and
 * keeps failing prompts after an opencode update.
 */
async function ensureOpenCodeServerUnlocked(): Promise<void> {
  assertMayManageOpenCodeServer();
  assertOpenCodeVersionKnown();
  const serverUrl = new URL(process.env.OPENCODE_URL || defaultOpenCodeUrl);
  const port = getOpenCodePort(serverUrl);
  const endpoint = serverUrl.origin;

  const health = await getOpenCodeServerHealth();
  if (health.healthy) {
    const installedVersion = getInstalledOpenCodeVersion();
    if (checkIsOpenCodeServerStale(health.version, installedVersion)) {
      console.log(
        `[OpenCode] Adopted server is stale (running v${health.version}, on-disk v${installedVersion}) — restarting onto current binary`,
      );
      await stopAdoptedOpenCodeServer(serverUrl);
      // fall through to spawn a fresh server on the current binary
    } else {
      saveHealthyOpenCodeServerOwnership(endpoint, serverUrl.hostname, port);
      return; // healthy and current (or version unknown) → adopt as-is
    }
  } else if (checkHasOwnedOpenCodeProcess(endpoint)) {
    // A persisted identity lets a fresh hot worker recover the supervisor's
    // initial server or a replacement started by an earlier worker generation.
    // This is also what becomes of an owned server that stayed silent on every health attempt: a hung one is replaced.
    await stopAdoptedOpenCodeServer(serverUrl);
  }

  // Never start a server onto a port that is not PROVEN free: the new one would die of EADDRINUSE and the start would be reported
  // as failed, with the real holder (a server that is only slow, one the bot does not own, one that does not even accept a
  // connection) none the wiser. Only a refused connection proves a port free.
  const portProbe = await probeOpenCodePort(port);
  if (portProbe.state !== 'free') {
    throw new Error(describeNotFreeOpenCodePort(port, portProbe, health));
  }

  const opencodeCmd = getToolCommand('opencode');
  console.log(`[OpenCode] Starting server on port ${port}... (${opencodeCmd})`);

  const serverLaunch = getToolLaunch(opencodeCmd, ['serve', '--hostname', '127.0.0.1', '--port', port]);
  const serverCredential = prepareOpenCodeServerCredential(endpoint);
  const serverEnv = getOpenCodeServeEnv(serverCredential);
  // The bot's compaction plugin, so an overflow compaction (which never gets the
  // bot's per-invocation instruction) still gets the resume guidance. Installed
  // before the spawn so the new server's first folder instance already loads it.
  installOpenCodeCompactPlugin();
  let startupChild: ChildProcess | null = null;
  let startupHostedProcess: OpenCodeProcessOwnership | null = null;
  let startupDirectProcessOwnership: OpenCodeProcessOwnership | null = null;
  let startupError: Error | null = null;
  let hasServerBecomeReady = false;
  const checkIsStartupProcessRunning = (): boolean => {
    if (startupChild && (startupError !== null || startupChild.exitCode !== null)) {
      return false;
    }
    const startupProcessOwnership = startupDirectProcessOwnership ?? startupHostedProcess;
    return !startupProcessOwnership || checkIsProcessIdentityCurrent(startupProcessOwnership);
  };

  if (checkIsOpenCodeExternalHost()) {
    const hostedProcessIdentity = await startExternallyParentedProcess(
      serverLaunch.command,
      serverLaunch.args,
      serverEnv,
      {
        prepareProcessIdentity: (processIdentity) => {
          saveOpenCodeServerProcessOwnership({
            ...processIdentity,
            endpoint,
            signalProcessGroup: true,
            state: 'starting',
          });
        },
      },
    );
    startupHostedProcess = {
      ...hostedProcessIdentity,
      endpoint,
      signalProcessGroup: true,
      state: 'starting',
    };
    ownedOpenCodeProcess = startupHostedProcess;
    openCodeProcess = null;
    console.log(
      `[OpenCode] Server process ${startupHostedProcess.pid} is hosted outside the hot worker tree`,
    );
  } else {
    const child = spawn(serverLaunch.command, serverLaunch.args, {
      env: serverEnv,
      windowsVerbatimArguments: serverLaunch.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    startupChild = child;
    const directProcessIdentity = child.pid ? getProcessIdentity(child.pid) : null;
    startupDirectProcessOwnership = directProcessIdentity
      ? { ...directProcessIdentity, endpoint, signalProcessGroup: true, state: 'starting' }
      : null;
    openCodeProcess = child;
    ownedOpenCodeProcess = startupDirectProcessOwnership;

    child.stdout?.on('data', (data: Buffer) => {
      console.log(`[OpenCode Server] ${data.toString().trim()}`);
    });
    child.stderr?.on('data', (data: Buffer) => {
      console.error(`[OpenCode Server] ${data.toString().trim()}`);
    });
    child.once('error', (error) => {
      startupError = error;
    });
    child.on('exit', (code, signal) => {
      console.log(`[OpenCode Server] Process exited with code ${code}, signal ${signal}`);
      if (openCodeProcess === child) {
        openCodeProcess = null;
      }
      if (
        !intentionallyStoppedProcesses.has(child) &&
        !relinquishedProcesses.has(child) &&
        hasServerBecomeReady &&
        onServerExitCallback
      ) {
        onServerExitCallback(code, signal);
      }
      if (startupDirectProcessOwnership) {
        clearOwnedOpenCodeProcessOwnership(startupDirectProcessOwnership);
      }
    });
    if (readOpenCodeOwnershipFilePath()) {
      if (!startupDirectProcessOwnership) {
        intentionallyStoppedProcesses.add(child);
        child.kill('SIGKILL');
        throw new Error('OpenCode server process identity could not be captured');
      }
      const directProcessOwnership = startupDirectProcessOwnership;
      try {
        saveOpenCodeServerProcessOwnership(directProcessOwnership);
      } catch (error) {
        intentionallyStoppedProcesses.add(child);
        await stopOpenCodeProcessOwnership(
          directProcessOwnership,
          () => checkIsProcessIdentityCurrent(directProcessOwnership),
        );
        throw error;
      }
    }
  }

  try {
    // Wait for server to become ready
    const healthUrl = `${process.env.OPENCODE_URL || defaultOpenCodeUrl}/global/health`;
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      try {
        const response = await fetch(healthUrl, { headers: getOpenCodeServerAuthHeaders(), signal: AbortSignal.timeout(2000) });
        if (response.ok) {
          if (!checkIsStartupProcessRunning()) {
            throw startupError ?? new Error('OpenCode server failed during readiness');
          }
          const startupProcessOwnership = startupDirectProcessOwnership ?? startupHostedProcess;
          if (startupProcessOwnership) {
            const readyProcessOwnership: OpenCodeProcessOwnership = {
              ...startupProcessOwnership,
              state: 'ready',
            };
            saveOpenCodeServerProcessOwnership(readyProcessOwnership);
            if (!checkIsStartupProcessRunning()) {
              throw startupError ?? new Error('OpenCode server failed during readiness');
            }
            ownedOpenCodeProcess = readyProcessOwnership;
          }
          hasServerBecomeReady = true;
          console.log(`[OpenCode] Server ready`);
          return;
        }
      } catch {
        // not ready yet
      }
      if (!checkIsStartupProcessRunning()) {
        throw startupError ?? new Error('OpenCode server failed to start');
      }
    }

    throw new Error('OpenCode server did not become ready within 15 seconds');
  } catch (error) {
    const doesOwnFailedStartup = startupChild
      ? openCodeProcess === startupChild
      : ownedOpenCodeProcess === startupHostedProcess;
    const failedStartupOwnership = startupDirectProcessOwnership ?? startupHostedProcess;
    if (doesOwnFailedStartup && failedStartupOwnership) {
      await stopOpenCodeProcessOwnership(
        failedStartupOwnership,
        () => checkIsProcessIdentityCurrent(failedStartupOwnership),
      );
    }
    throw error;
  }
}

export function ensureOpenCodeServer(): Promise<void> {
  return runOpenCodeServerLifecycle(ensureOpenCodeServerUnlocked);
}

/**
 * @description The environment of an `opencode serve` the bot starts — the shared server and every named login's own
 * (`adapters/openCodeProfileServer.ts`).
 */
export function getOpenCodeServeEnv(credential: Pick<OpenCodeServerCredential, 'username' | 'password'>): NodeJS.ProcessEnv {
  return {
    ...getOpenCodeChildEnv(),
    PATH: getNpmGlobalSearchPath(),
    // Every route requires this password (Basic auth): loopback is shared by every account of the machine, and the API
    // drives agents that run as the bot's user. A new one per generation (or the operator's `OPENCODE_PASSWORD`).
    [openCodeServerUsernameEnvName]: credential.username,
    [openCodeServerPasswordEnvName]: credential.password,
    // Enable OpenCode's background-subagents (experimental in 1.17.11): lets the
    // bot detach a synchronous sub-agent that is blocking a session via
    // `POST /experimental/session/:id/background` so a new message can be
    // answered while the sub-agent keeps running (its result is auto-injected
    // back when it finishes). Without this the whole session is locked for the
    // entire sub-agent run and the topic looks hung.
    OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'true',
    // The skills the bot gives its agents (`utils/agentPlugin.ts`) while the instance's «Bot skills» switch is on; OpenCode reads the
    // folder once, at start. Not `resolveDataDir()` (`state.ts`, which the hot supervisor must not import): resolved against the folder
    // the supervisor and its workers agree on.
    ...getOpenCodeAgentConfigEnv(process.env, resolveOwnDataDirectory(), checkIsBotSkillsEnabled(null)),
  };
}

/**
 * @description Force the current OpenCode server generation to stop and start
 * again. Unlike {@link ensureOpenCodeServer}, this NEVER adopts a healthy
 * process: provider OAuth performed by `opencode auth login` writes auth.json
 * out-of-band, while a live server keeps the old credential in memory. The
 * caller owns restoring active sessions after this controlled restart.
 */
export function restartOpenCodeServer(): Promise<void> {
  return runOpenCodeServerLifecycle(async () => {
    const serverUrl = new URL(process.env.OPENCODE_URL || defaultOpenCodeUrl);
    await stopAdoptedOpenCodeServer(serverUrl);
    await ensureOpenCodeServerUnlocked();
  });
}

export function stopOpenCodeServer(): void {
  const child = openCodeProcess;
  const endpoint = new URL(process.env.OPENCODE_URL || defaultOpenCodeUrl).origin;
  const inMemoryOwnership = ownedOpenCodeProcess;
  const directlyOwnedProcess = child && inMemoryOwnership &&
    inMemoryOwnership.pid === child.pid &&
    inMemoryOwnership.endpoint === endpoint &&
    checkIsProcessIdentityCurrent(inMemoryOwnership)
    ? inMemoryOwnership
    : null;
  const processOwnership = directlyOwnedProcess ?? getOwnedOpenCodeProcessOwnership(endpoint);
  if (child) {
    intentionallyStoppedProcesses.add(child);
  }
  if (processOwnership) {
    console.log(`[OpenCode] Stopping server process ${processOwnership.pid}...`);
    if (
      directlyOwnedProcess ||
      checkIsOpenCodeProcessOwnershipCurrent(processOwnership)
    ) {
      signalProcessIdentity(
        processOwnership,
        'SIGTERM',
        processOwnership.signalProcessGroup,
      );
    }
    if (!checkIsProcessIdentityCurrent(processOwnership)) {
      clearOwnedOpenCodeProcessOwnership(processOwnership);
    }
  } else if (child && !child.killed) {
    child.kill('SIGTERM');
  }
}
