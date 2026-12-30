/**
 * @description The bot's OpenCode 2 server: where its binary and store are, the environment it runs in, and its life — start,
 * adopt after a bot restart, replace when its settings change, restart after a crash.
 *
 *   binary  `DATA_DIR/tools/opencode/<pin>/opencode`; absent = «not installed» (the bot never takes an `opencode` from PATH), unless
 *           `mendBinary` refuses the start first, as it brings it back
 *   store   `DATA_DIR/opencode2/stores/<name>/{data,state,config,cache,tmp}` (0700; `default` or a named account's id,
 *           `storePaths.ts`), its four `XDG_*_HOME` and `TMPDIR`, the database named by `OPENCODE_DB` — with only a password OpenCode 2 opens OpenCode 1's `opencode.db`, so a store path
 *           equal to or inside an OpenCode 1 folder refuses the start
 *   record  `<store>/server.json` {pid, startToken, port, pin, configHash, startedAt, claudeAccount?}; the password alone in `<store>/server-password`
 *   config  the person's own, linked and copied into `<store>/config` before every start (`userConfig.ts`); of the bot's provider
 *           key variables the server keeps those of no withheld provider
 *   plugin  `DATA_DIR/opencode2/plugin`, the bot's copy of the Charness plugin (`opencodePlugin/`), written before every start
 *           and adoption; one that cannot be written leaves the server without it, and only what calls it fails
 *
 * The server is started outside the bot's process tree (hot mode kills that tree on every reload) and outlives the bot: the
 * next bot adopts it when the process, the pin and the password match. One that is alive but gives no answer (busy, still
 * starting) is waited for and never killed: its running turns would be lost. Only a definite answer (another version, a refused
 * password), another pin or a missing password replaces it, and other settings once no work runs in it. Only the instance
 * that holds `DATA_DIR` may start, adopt or stop it. With `externalUrl` (an operator's own server) nothing is started: the
 * server is only checked.
 */

import { randomBytes, createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentBackendNoticeError, AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { writeJsonFileAtomically, writeTextFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import {
  checkIsProcessIdentityCurrent,
  getOpenCodeChildEnv,
  signalExternallyHostedProcess,
  startExternallyParentedProcess,
  type ExternalProcessIdentity,
} from '../installManager';
import { getOtherInstanceLockHolder } from '../instanceLock';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { sleep } from '../utils';
import { agentPluginSkillsDirName, resolveAgentPluginDir } from '../utils/agentPlugin';
import { checkIsBotSkillsEnabled } from '../utils/botSkills';
import { getValidatedOpenCodeUrl } from '../utils/getValidatedOpenCodeUrl';
import { getOpenCodePluginDirectory, installOpenCodePlugin, shippedOpenCodePluginDirectory } from '../utils/installOpenCodePlugin';
import { pendingWorkHoldDefaultMs } from '../utils/jsonStreamPendingWork';
import { getOpenCodeV1ProfilesRoot, listAllOpenCodeProviderKeyVariables } from '../utils/openCodeProfiles';
import {
  getOpenCodeServerRestartRetryDelayMs,
  mislaunchedServerRecheckDelayMs,
  openCodeServerRestartRetryBudgetMs,
  openCodeServerRestartRetryDelaysMs,
} from '../utils/openCodeServerRestartRetry';
import { reserveLoopbackPort } from '../utils/reserveLoopbackPort';
import { checkIsOpenCodeV2Command } from './backgroundJobs';
import { installClaudeAgentLauncher, openCodeClaudePathVariableName, planClaudeAgentLaunch, type ClaudeAgentLaunch, type ClaudeAgentTarget } from './claudeAgentLaunch';
import { getOpenCodeV2Authorization, OpenCodeV2Client } from './client';
import { pinnedOpenCodeV2Version } from './pin';
import { checkOpenCodeServer, type OpenCodeServerCheck } from './serverCheck';
import { getOpenCodeV2Store, type OpenCodeV2Store } from './storePaths';
import { installOpenCodeV2UserConfig, planOpenCodeV2UserConfig, type OpenCodeV2UserConfig } from './userConfig';

const storeDirectoryMode = 0o700;
const secretFileMode = 0o600;
const passwordByteCount = 32;
const probeIntervalMs = 250;
const defaultCrashCheckIntervalMs = 2_000;

/** The waits of the server's life. */
export interface OpenCodeV2ServerTimings {
  /** How long one attempt waits for a started or found server to answer. */
  readyTimeoutMs: number;
  /** How long a stopped process may take to go after each of SIGTERM and SIGKILL. */
  stopGraceMs: number;
  /** The pause before the next look at a server that must be replaced and cannot be yet. */
  recheckDelayMs: number;
  /** How often the server is looked for, to see that it died with no call to tell it. */
  crashCheckIntervalMs: number;
}

const defaultTimings: OpenCodeV2ServerTimings = {
  crashCheckIntervalMs: defaultCrashCheckIntervalMs,
  readyTimeoutMs: 30_000,
  stopGraceMs: 10_000,
  recheckDelayMs: mislaunchedServerRecheckDelayMs,
};

/** What `server.json` says of the server process that was started on the store. */
export interface OpenCodeV2ServerRecord extends ExternalProcessIdentity {
  port: number;
  pin: string;
  configHash: string;
  /** What the store lists as running and began before it died with an earlier server. */
  startedAt?: number;
  /** Of a Claude Agent account: the Claude account every Claude Code of this server runs on. */
  claudeAccount?: string;
}

/** A server that answered the version check: how to call it. */
export interface OpenCodeV2Connection {
  baseUrl: string;
  password: string;
  client: OpenCodeV2Client;
}

/** A server that will never do: another program answers, or it refuses the password. Its check says which. */
export class OpenCodeV2ServerRefusedError extends Error {
  constructor(readonly check: OpenCodeServerCheck, baseUrl: string) {
    super(`the server at ${baseUrl} is not usable: ${JSON.stringify(check)}`);
    this.name = 'OpenCodeV2ServerRefusedError';
  }
}

/** A start that no retry can help: no binary, a store inside an OpenCode 1 folder, another instance's data dir. */
export class OpenCodeV2SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenCodeV2SetupError';
  }
}

/** @description The managed path of the pinned binary. */
export function getOpenCodeV2BinaryPath(dataDirectory: string): string {
  return path.join(dataDirectory, 'tools', 'opencode', pinnedOpenCodeV2Version, 'opencode');
}

/** @description The folders OpenCode 1 keeps its files in, for the environment the bot runs in. */
export function listOpenCodeV1Homes(env: NodeJS.ProcessEnv, dataDirectory: string): string[] {
  const home = env.HOME || os.homedir();
  const getXdgHome = (name: string, fallback: string) => path.join(env[name] || path.join(home, fallback), 'opencode');
  const homes = [
    getXdgHome('XDG_DATA_HOME', '.local/share'),
    getXdgHome('XDG_CONFIG_HOME', '.config'),
    getXdgHome('XDG_STATE_HOME', '.local/state'),
    getXdgHome('XDG_CACHE_HOME', '.cache'),
    getOpenCodeV1ProfilesRoot(dataDirectory),
  ];
  if (env.OPENCODE_CONFIG_DIR) homes.push(env.OPENCODE_CONFIG_DIR);
  if (env.OPENCODE_DB && path.isAbsolute(env.OPENCODE_DB)) homes.push(env.OPENCODE_DB);
  return homes;
}

/** `target` with the symlinks of its existing part resolved (the rest may not be made yet). */
function resolveRealPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(resolveRealPath(parent), path.basename(resolved));
  }
}

/** @description Throws when a path of the store is equal to or inside an OpenCode 1 folder. */
export function assertStoreOutsideOpenCodeV1Homes(store: OpenCodeV2Store, env: NodeJS.ProcessEnv, dataDirectory: string): void {
  const homes = listOpenCodeV1Homes(env, dataDirectory).map(resolveRealPath);
  for (const storePath of [store.data, store.state, store.config, store.cache, store.tmp, store.databasePath]) {
    const resolved = resolveRealPath(storePath);
    const home = homes.find((entry) => resolved === entry || resolved.startsWith(`${entry}${path.sep}`));
    if (home) throw new OpenCodeV2SetupError(`OpenCode 2 would write to ${resolved}, inside the OpenCode 1 folder ${home}; it is not started`);
  }
}

/**
 * @description The settings the bot puts over the store's own config (`OPENCODE_CONFIG_CONTENT`); `plugins` and `skills` are
 * added to the user's. A background compaction is off: the plugin's prompt does not reach a summary written before its
 * compaction exists. OpenCode's own automations are off: the bot has its schedules, and an automation neither goes along with a
 * conversation to another account nor asks the bot before it starts a turn. `claudeConfigDir` is the one folder a Claude Agent account
 * runs Claude Code on: with two OpenCode would switch between them by itself.
 */
export function buildOpenCodeV2ConfigContent(pluginDirectory: string, botSkillsDirectory: string | null, claudeConfigDir?: string): string {
  return JSON.stringify({
    update: 'disable',
    compaction: { background: false },
    automations: false,
    plugins: [pluginDirectory],
    ...(botSkillsDirectory === null ? {} : { skills: [botSkillsDirectory] }),
    ...(claudeConfigDir === undefined ? {} : { providers: { [claudeAgentProviderId]: { settings: { configDir: claudeConfigDir } } } }),
  });
}

/**
 * @description The server's environment: what every OpenCode child of the bot gets, without any `OPENCODE_*`, `XDG_*_HOME` or
 * provider key variable of the bot's own, plus what `userConfig` hands over (the keys kept, the extra config copy), the store's
 * folders, the password and the bot's settings. The server of a Claude Agent account starts without everything that could pay in
 * place of its subscription (`claudeAgentLaunch.ts`).
 */
export function buildOpenCodeV2ServerEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  store: OpenCodeV2Store,
  password: string,
  configContent: string,
  userConfig: Pick<OpenCodeV2UserConfig, 'keyVariables' | 'environment'>,
  claudeAgentLaunch?: Pick<ClaudeAgentLaunch, 'launcherPath' | 'unsetNames'>,
): NodeJS.ProcessEnv {
  const environment = getOpenCodeChildEnv(baseEnv);
  const providerKeys = new Set(listAllOpenCodeProviderKeyVariables(baseEnv));
  for (const name of Object.keys(environment)) {
    if (name.startsWith('OPENCODE_') || /^XDG_.+_HOME$/.test(name) || providerKeys.has(name)) delete environment[name];
  }
  Object.assign(environment, userConfig.keyVariables);
  for (const name of claudeAgentLaunch?.unsetNames ?? []) delete environment[name];
  return {
    ...environment,
    ...userConfig.environment,
    XDG_DATA_HOME: store.data,
    XDG_STATE_HOME: store.state,
    XDG_CONFIG_HOME: store.config,
    XDG_CACHE_HOME: store.cache,
    TMPDIR: store.tmp,
    OPENCODE_DB: store.databasePath,
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_CONTENT: configContent,
    ...(claudeAgentLaunch === undefined ? {} : { [openCodeClaudePathVariableName]: claudeAgentLaunch.launcherPath }),
  };
}

export interface OpenCodeV2ServerOptions {
  dataDirectory: string;
  /** The store the server runs on: a named account's id; absent: the default one. */
  storeName?: string;
  /** The providers whose login must come from the store (`listOpenCodeV2WithheldProviders`). */
  withheldProviders?: readonly string[];
  /** A Claude Agent account only: the Claude account it runs on now (`readClaudeAgentTarget`). */
  readClaudeAgentTarget?: () => ClaudeAgentTarget | null;
  /** An operator's own server: nothing is started. */
  externalUrl?: string;
  /** The bot's environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** The instance's «Bot skills» value. */
  checkAreBotSkillsEnabled?: () => boolean;
  /** The built plugin that is copied for the server; default: the one the running package ships. A test seam. */
  pluginSourceDirectory?: string;
  /** Look at the binary before a start, and wait for no download; a rejection with an {@link AgentBackendNoticeError} is what the topic is told. */
  mendBinary?: () => Promise<void>;
  /** The server the bot started died; a restart is under way. */
  onCrash?: () => void;
  /** Test seam: a test shortens the waits. */
  timings?: Partial<OpenCodeV2ServerTimings>;
}

/** @description The server a store's `server.json` names (only the bot writes one); `null` when there is none. */
export function readOpenCodeV2ServerRecord(recordFile: string): OpenCodeV2ServerRecord | null {
  try {
    const record: Partial<OpenCodeV2ServerRecord> = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    const { pid, startToken, port, pin, configHash, startedAt, claudeAccount } = record ?? {};
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || typeof startToken !== 'string' ||
        typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65535 ||
        typeof pin !== 'string' || typeof configHash !== 'string') return null;
    return { pid, startToken, port, pin, configHash, ...(typeof startedAt === 'number' ? { startedAt } : {}), ...(typeof claudeAccount === 'string' ? { claudeAccount } : {}) };
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) return null;
    throw error;
  }
}

function readPassword(passwordFile: string): string | null {
  try {
    return fs.readFileSync(passwordFile, 'utf8').trim() || null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function createConnection(baseUrl: string, password: string, serverStartedAt?: number): OpenCodeV2Connection {
  return { baseUrl, password, client: new OpenCodeV2Client({ baseUrl, password, serverStartedAt }) };
}

function getServerUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** Stop a server process and its group; throws when it outlives the kill. One already gone is a no-op. */
async function stopServerProcess(identity: ExternalProcessIdentity, stopGraceMs: number): Promise<void> {
  const checkIsGoneWithin = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && checkIsProcessIdentityCurrent(identity)) await sleep(probeIntervalMs);
    return !checkIsProcessIdentityCurrent(identity);
  };
  signalExternallyHostedProcess(identity, 'SIGTERM');
  const isTerminated = await checkIsGoneWithin(stopGraceMs);
  if (isTerminated) return;
  signalExternallyHostedProcess(identity, 'SIGKILL');
  const isKilled = await checkIsGoneWithin(stopGraceMs);
  if (!isKilled) throw new Error(`the OpenCode 2 server (pid ${identity.pid}) did not stop`);
}

/** @description Stop the server a record file names, when it still runs; for a store no server object looks after any more. */
export async function stopRecordedOpenCodeV2Server(recordFile: string): Promise<void> {
  const record = readOpenCodeV2ServerRecord(recordFile);
  if (record !== null) await stopServerProcess(record, defaultTimings.stopGraceMs);
}

/** @description The Claude account the server a record file names was started on; `null`: on none, or it does not run. */
export function readClaudeAccountOfOpenCodeV2Server(recordFile: string): string | null {
  const record = readOpenCodeV2ServerRecord(recordFile);
  return record !== null && checkIsProcessIdentityCurrent(record) ? record.claudeAccount ?? null : null;
}

/** @description One OpenCode 2 server on one store, owned by this instance (see the file's header). */
export function createOpenCodeV2Server(options: OpenCodeV2ServerOptions) {
  const env = options.env ?? process.env;
  const { dataDirectory, externalUrl, withheldProviders = [] } = options;
  const { readyTimeoutMs, stopGraceMs, recheckDelayMs, crashCheckIntervalMs } = { ...defaultTimings, ...options.timings };
  const store = getOpenCodeV2Store(dataDirectory, options.storeName);
  const pluginDirectory = getOpenCodePluginDirectory(path.resolve(dataDirectory));
  const pluginSourceDirectory = options.pluginSourceDirectory ?? shippedOpenCodePluginDirectory;
  const checkAreBotSkillsEnabled = options.checkAreBotSkillsEnabled ?? (() => checkIsBotSkillsEnabled(null));
  let retryDelaysMs = openCodeServerRestartRetryDelaysMs;
  let retryBudgetMs = openCodeServerRestartRetryBudgetMs;
  /** The server in use; `record` is null for an external one. */
  let running: { connection: OpenCodeV2Connection; record: OpenCodeV2ServerRecord | null } | null = null;
  let startup: Promise<OpenCodeV2Connection> | null = null;
  let recheckTimer: NodeJS.Timeout | null = null;
  let isClosed = false;

  function buildConfigContent(claudeConfigDir: string | undefined): string {
    const agentPluginDirectory = checkAreBotSkillsEnabled() ? resolveAgentPluginDir() : null;
    return buildOpenCodeV2ConfigContent(pluginDirectory, agentPluginDirectory === null ? null : path.join(agentPluginDirectory, agentPluginSkillsDirName), claudeConfigDir);
  }

  /** A server that runs picks a changed copy up by itself. Never throws: conversations go on without the plugin. */
  function installPlugin(): void {
    try {
      const { isWritten, buildHash } = installOpenCodePlugin({ sourceDirectory: pluginSourceDirectory, targetDirectory: pluginDirectory });
      if (isWritten) console.log(`[OpenCode 2] the Charness plugin is written (build ${buildHash})`);
    } catch (error) {
      console.error('[OpenCode 2] the Charness plugin could not be written; the server runs without it:', error instanceof Error ? error.message : error);
    }
  }

  /** What a server must have been started with: the bot's settings and the person's. */
  function readSettings(): { configContent: string; userConfig: OpenCodeV2UserConfig; claudeAgentLaunch?: ClaudeAgentLaunch; claudeAccount?: string; configHash: string } {
    const claudeAgentTarget = options.readClaudeAgentTarget?.();
    const claudeAgentLaunch = claudeAgentTarget === undefined ? undefined : planClaudeAgentLaunch(store, claudeAgentTarget, env);
    const configContent = buildConfigContent(claudeAgentLaunch?.configDir);
    const userConfig = planOpenCodeV2UserConfig(store, env, withheldProviders);
    const configHash = createHash('sha256').update(configContent).update(userConfig.fingerprint).update(claudeAgentLaunch?.launcher ?? '').digest('hex');
    return { configContent, userConfig, claudeAgentLaunch, claudeAccount: claudeAgentTarget?.name, configHash };
  }

  function assertMayManage(): void {
    const holder = getOtherInstanceLockHolder(dataDirectory);
    if (!holder) return;
    throw new OpenCodeV2SetupError(
      `${dataDirectory} belongs to the running instance ${holder.isOnThisHost ? `pid ${holder.pid}` : 'on another host'} ` +
        '(its instance.lock); this process does not start, adopt or stop its OpenCode server',
    );
  }

  /** The server answers the version check; `null` when it gave no answer. Throws for one that will never do. */
  async function checkConnection(connection: OpenCodeV2Connection): Promise<OpenCodeV2Connection | null> {
    const check = await checkOpenCodeServer(connection.baseUrl, getOpenCodeV2Authorization(connection.password));
    if (check.kind === 'ok') return connection;
    if (check.kind === 'unreachable') return null;
    throw new OpenCodeV2ServerRefusedError(check, connection.baseUrl);
  }

  /** A setting no retry can mend, so a wrong one is a setup error. */
  function readExternalBaseUrl(url: string): string {
    try {
      return getValidatedOpenCodeUrl(url, 'externalUrl', env);
    } catch (error) {
      throw new OpenCodeV2SetupError(error instanceof Error ? error.message : String(error));
    }
  }

  async function connectExternal(url: string): Promise<OpenCodeV2Connection> {
    const connection = createConnection(readExternalBaseUrl(url), env.OPENCODE_PASSWORD ?? '');
    const answered = await checkConnection(connection);
    if (!answered) throw new Error(`no answer from ${connection.baseUrl}`);
    running = { connection, record: null };
    return connection;
  }

  /**
   * No session runs in the server, and no background command that counts as work: from its start, for as long as the bot holds any agent's
   * (a dev server never ends). A server that does not say counts as in use: its turns are not risked.
   */
  async function checkIsServerIdle({ client }: OpenCodeV2Connection): Promise<boolean> {
    try {
      // The commands first: one that ends between the two reads has its turn in the second.
      const jobs = await client.listJobs();
      const heldSince = Date.now() - pendingWorkHoldDefaultMs;
      if (jobs.some((job) => checkIsOpenCodeV2Command(job) && job.status === 'running' && job.time.started > heldSince)) return false;
      const activeSessions = await client.getActiveSessions();
      return Object.keys(activeSessions).length === 0;
    } catch (error) {
      console.warn('[OpenCode 2] the server does not say whether work runs in it, so it is kept for now:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  /**
   * The recorded server once it answers; `null` for one that will never do: another pin, no password to call it with, a definite
   * wrong answer, or it died meanwhile. Throws while it is alive and silent.
   */
  async function connectRecorded(record: OpenCodeV2ServerRecord): Promise<OpenCodeV2Connection | null> {
    const password = readPassword(store.passwordFile);
    if (record.pin !== pinnedOpenCodeV2Version || !password) return null;
    try {
      return await waitUntilReady(record, password);
    } catch (error) {
      if (error instanceof OpenCodeV2ServerRefusedError) {
        console.warn('[OpenCode 2]', error.message);
        return null;
      }
      if (!checkIsProcessIdentityCurrent(record)) return null;
      throw error;
    }
  }

  /**
   * The server an earlier bot left, when it is the pin's and answers our password; one that is not is stopped. A server with
   * other settings is kept while work runs in it and replaced later.
   */
  async function adopt(configHash: string): Promise<OpenCodeV2Connection | null> {
    const record = readOpenCodeV2ServerRecord(store.recordFile);
    if (!record || !checkIsProcessIdentityCurrent(record)) return null;
    const connection = await connectRecorded(record);
    if (connection && record.configHash === configHash) {
      running = { connection, record };
      return connection;
    }
    if (connection) {
      const isIdle = await checkIsServerIdle(connection);
      if (!isIdle) {
        running = { connection, record };
        scheduleRecheck();
        return connection;
      }
    }
    console.log(`[OpenCode 2] replacing the server of an earlier run (pid ${record.pid})`);
    await stopServerProcess(record, stopGraceMs);
    return null;
  }

  async function launch({ configContent, userConfig, claudeAgentLaunch, claudeAccount, configHash }: ReturnType<typeof readSettings>): Promise<OpenCodeV2Connection> {
    await options.mendBinary?.();
    const binaryPath = getOpenCodeV2BinaryPath(dataDirectory);
    try {
      fs.accessSync(binaryPath, fs.constants.X_OK);
    } catch {
      throw new OpenCodeV2SetupError(`OpenCode ${pinnedOpenCodeV2Version} is not installed: no executable ${binaryPath}`);
    }
    for (const directory of [store.root, store.data, store.state, store.config, store.cache, store.tmp, path.dirname(store.databasePath)]) {
      dataDirFs.mkdirSync(directory, { recursive: true });
      // Also a folder that was there before: the store holds logins and conversations.
      dataDirFs.chmodSync(directory, storeDirectoryMode);
    }
    installOpenCodeV2UserConfig(store, userConfig);
    if (claudeAgentLaunch) installClaudeAgentLauncher(claudeAgentLaunch);
    const startedWith = { pin: pinnedOpenCodeV2Version, configHash, startedAt: Date.now(), ...(claudeAccount === undefined ? {} : { claudeAccount }) };
    const password = randomBytes(passwordByteCount).toString('base64url');
    writeTextFileAtomically(store.passwordFile, password, secretFileMode);
    const port = await reserveLoopbackPort();
    const identity = await startExternallyParentedProcess(
      binaryPath,
      ['serve', '--hostname', '127.0.0.1', '--port', port.toString()],
      buildOpenCodeV2ServerEnvironment(env, store, password, configContent, userConfig, claudeAgentLaunch),
      {
        // Recorded before the host lets the process go: one that never answers is still found, and stopped, by the next start.
        prepareProcessIdentity: (processIdentity) => {
          writeJsonFileAtomically(store.recordFile, { ...processIdentity, port, ...startedWith }, secretFileMode);
        },
      },
    );
    const record: OpenCodeV2ServerRecord = { ...identity, port, ...startedWith };
    try {
      const connection = await waitUntilReady(record, password);
      running = { connection, record };
      return connection;
    } catch (error) {
      // Started a moment ago by this call: no session can run in it.
      await stopServerProcess(record, stopGraceMs);
      throw error;
    }
  }

  /** The server of `record` once it answers. Throws when it dies, will never do, or stays silent for `readyTimeoutMs`. */
  async function waitUntilReady(record: OpenCodeV2ServerRecord, password: string): Promise<OpenCodeV2Connection> {
    const connection = createConnection(getServerUrl(record.port), password, record.startedAt);
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline && checkIsProcessIdentityCurrent(record)) {
      const answered = await checkConnection(connection);
      if (answered) return answered;
      await sleep(probeIntervalMs);
    }
    const found = checkIsProcessIdentityCurrent(record) ? 'is running but gives no answer' : 'died before it answered';
    throw new Error(`the OpenCode 2 server (pid ${record.pid}) ${found}`);
  }

  async function connect(): Promise<OpenCodeV2Connection> {
    if (externalUrl !== undefined) return connectExternal(externalUrl);
    assertMayManage();
    assertStoreOutsideOpenCodeV1Homes(store, env, dataDirectory);
    installPlugin();
    const settings = readSettings();
    const adopted = await adopt(settings.configHash);
    return adopted ?? launch(settings);
  }

  async function connectWithRetries(): Promise<OpenCodeV2Connection> {
    const startedAt = Date.now();
    for (let retryIndex = 0; ; retryIndex++) {
      try {
        return await connect();
      } catch (error) {
        if (error instanceof OpenCodeV2ServerRefusedError || error instanceof AgentBackendNoticeError) throw error;
        const delayMs = error instanceof OpenCodeV2SetupError
          ? null
          : getOpenCodeServerRestartRetryDelayMs(retryIndex, Date.now() - startedAt, retryDelaysMs, retryBudgetMs);
        if (delayMs === null || isClosed) {
          console.error(`[OpenCode 2] the server could not be brought up after ${retryIndex + 1} attempts:`, error);
          throw new AgentBackendUnavailableError('OpenCode', error);
        }
        console.warn(`[OpenCode 2] attempt ${retryIndex + 1} to bring the server up failed, retrying in ${Math.round(delayMs / 1000)}s:`,
          error instanceof Error ? error.message : error);
        await sleep(delayMs);
      }
    }
  }

  /**
   * @description The server, up and checked: the one in use, else adopted, else started. Throws
   * {@link OpenCodeV2ServerRefusedError} for a server that will never do, {@link AgentBackendUnavailableError} otherwise.
   */
  function ensure(): Promise<OpenCodeV2Connection> {
    if (isClosed) return Promise.reject(new AgentBackendUnavailableError('OpenCode', new Error('the bot is shutting down')));
    if (startup) return startup;
    const current = running;
    // An external server can be swapped behind its URL, so it is checked on every connect.
    if (current?.record && checkIsProcessIdentityCurrent(current.record)) return Promise.resolve(current.connection);
    running = null;
    const started = trackStartup(connectWithRetries());
    // The one in use died: said once, by whoever meets it first. After the start above, so what is told can wait for it.
    if (current?.record) {
      console.warn(`[OpenCode 2] the server (pid ${current.record.pid}) died; starting it again`);
      options.onCrash?.();
    }
    return started;
  }

  /** Every caller that comes while the server is being brought up gets the same answer. */
  function trackStartup(started: Promise<OpenCodeV2Connection>): Promise<OpenCodeV2Connection> {
    startup = started.finally(() => { startup = null; });
    return startup;
  }

  /**
   * @description Replace a server whose settings are no longer the bot's, once no work runs in it. Best-effort, never rejects:
   * what fails is logged and looked at again later.
   */
  async function replaceMislaunched(): Promise<void> {
    try {
      if (startup) await startup;
      const current = running;
      if (!current?.record) return;
      if (current.record.configHash === readSettings().configHash) return;
      const isIdle = await checkIsServerIdle(current.connection);
      if (!isIdle) {
        scheduleRecheck();
        return;
      }
      running = null;
      await trackStartup(restart(current.record));
    } catch (error) {
      console.warn('[OpenCode 2] the server could not be replaced, looking again later:', error instanceof Error ? error.message : error);
      scheduleRecheck();
    }
  }

  /**
   * @description The server on the settings of now, started again for them when it runs on others. For a caller that keeps every
   * conversation at rest meanwhile: what runs in the server is not asked. Fails as {@link ensure} does.
   */
  async function startOnCurrentSettings(): Promise<OpenCodeV2Connection> {
    const connection = await ensure();
    const record = running?.record;
    if (!record || record.configHash === readSettings().configHash) return connection;
    running = null;
    return trackStartup(restart(record));
  }

  /** Stop the process and bring a server up again; fails as {@link ensure} does, whose callers wait for this too. */
  async function restart(record: OpenCodeV2ServerRecord): Promise<OpenCodeV2Connection> {
    try {
      await stopServerProcess(record, stopGraceMs);
    } catch (error) {
      throw new AgentBackendUnavailableError('OpenCode', error);
    }
    return connectWithRetries();
  }

  function scheduleRecheck(): void {
    if (recheckTimer || isClosed) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      void replaceMislaunched();
    }, recheckDelayMs);
    recheckTimer.unref();
  }

  const crashWatch = setInterval(() => {
    if (!running?.record || checkIsProcessIdentityCurrent(running.record)) return;
    // `connectWithRetries` logs why it gave up; the next call tries again.
    ensure().catch(() => undefined);
  }, crashCheckIntervalMs);
  crashWatch.unref();

  /** @description Forget the server without stopping it: it outlives the bot and the next one adopts it. */
  function close(): void {
    isClosed = true;
    clearInterval(crashWatch);
    if (recheckTimer) clearTimeout(recheckTimer);
    running = null;
  }

  return {
    ensure,
    replaceMislaunched,
    startOnCurrentSettings,
    close,
    /** @description No work runs in the server, one that is not up included. */
    async checkIsIdle(): Promise<boolean> {
      if (startup) await startup.catch(() => undefined);
      return running === null || checkIsServerIdle(running.connection);
    },
    /** @description The Claude account the running server was started on; `null`: none, or it is not known. */
    getClaudeAccount(): string | null {
      return running?.record?.claudeAccount ?? null;
    },
    /** @description Is a server up to be asked, with none started for it? An external one is taken to be. */
    checkIsRunning(): boolean {
      if (externalUrl !== undefined) return true;
      const record = running?.record ?? readOpenCodeV2ServerRecord(store.recordFile);
      return record !== null && checkIsProcessIdentityCurrent(record);
    },
    /** @description Stop the server process the bot started. */
    async stop(): Promise<void> {
      if (startup) await startup.catch(() => undefined);
      const record = running?.record ?? readOpenCodeV2ServerRecord(store.recordFile);
      close();
      if (externalUrl !== undefined || !record) return;
      assertMayManage();
      await stopServerProcess(record, stopGraceMs);
      dataDirFs.rmSync(store.recordFile, { force: true });
    },
    setRestartRetryBudgetMs(budgetMs: number, delaysMs: readonly number[] = retryDelaysMs): void {
      retryBudgetMs = budgetMs;
      retryDelaysMs = delaysMs;
    },
  };
}

export type OpenCodeV2Server = ReturnType<typeof createOpenCodeV2Server>;
