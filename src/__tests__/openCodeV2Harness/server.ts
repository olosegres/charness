/**
 * @description The ONE real-binary harness for OpenCode 2 (shared by all work on it: the adapter, the plugin, the accounts, the switch):
 * `startOpenCodeV2Server` runs the PINNED binary (`binary.ts`) as `opencode serve` in a throwaway store — its own `HOME` and
 * four XDG folders under a fresh temp folder, an empty environment apart from what is listed here, a random server password,
 * a free loopback port — with the scripted model (`scriptedModel.ts`) as its default model. Nothing it does reaches the real
 * account's OpenCode data, the live server or the network (`offlineEnvironment`), `~/.claude` is not read
 * (`OPENCODE_DISABLE_CLAUDE_CODE`), updates are off.
 *
 * What a test gets: `request` (JSON over HTTP with the server's Basic credential), one `events` stream opened at start,
 * the `model` (enqueue turns, read captured requests), project folders to use as session locations, `restart` (same store,
 * same port — a server restart between two steps of a test), `stop` (the whole process group, then any process still
 * running on this store, e.g. the PTY daemon). A test of an OpenCode plugin passes `plugins` and `config`.
 *
 * Nothing outlives a test: a start that fails stops what it had started before it rejects, and a run that is killed (a timeout,
 * Ctrl+C) kills the servers it still has and deletes their stores on its way out (`liveStores`).
 *
 * Matches neither runner glob.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getIsolatedHomeEnvironment, offlineEnvironment } from './binary';
import { exitOnSignal } from '../e2e/isolatedCharness';
import { openEventStream, type OpenCodeV2EventStream } from './eventStream';
import { openHttpResponse, readResponseBody } from './httpRequest';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';

/** The provider and model id the scripted model is registered under. */
export const scriptedProviderId = 'scripted';
export const scriptedModelId = 'scripted-model';

const serverUsername = 'opencode';
const listenTimeoutMs = 60_000;
const stopGraceMs = 10_000;
const storeProcessesGoneTimeoutMs = 5_000;
const storeProcessesPollMs = 50;
const cleanupSignals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const listeningPattern = /server listening on (http:\/\/\S+)/;

/** A plugin entry of the V2 config: a path / package, or one with options. */
export type OpenCodeV2PluginEntry = string | { package: string; options?: Record<string, unknown> };

export interface OpenCodeV2ServerOptions {
  binaryPath: string;
  /** Project folders made under the store's root, one per name (default `['project']`); each is a git repository. */
  projects?: string[];
  /** Merged over the harness's config (top-level keys replace; `providers` entries are added beside `scripted`). */
  config?: Record<string, unknown>;
  plugins?: OpenCodeV2PluginEntry[];
  /** Extra environment for the server (never secrets of the real account). */
  environment?: Record<string, string>;
  /** Reuse a scripted model (e.g. across two servers); by default the harness starts its own and closes it at `stop`. */
  model?: ScriptedModelServer;
}

export interface OpenCodeV2Response<T = unknown> {
  status: number;
  /** The parsed body, or `undefined` when it was not JSON. */
  json: T | undefined;
  text: string;
  contentType: string;
}

export interface OpenCodeV2Server {
  readonly baseUrl: string;
  /** The `authorization` header value every request needs. */
  readonly authorization: string;
  /** The server's password (`OPENCODE_PASSWORD`), for a client that builds its own credential. */
  readonly password: string;
  readonly root: string;
  /** Absolute paths of the project folders, in the order of `options.projects`. */
  readonly projects: readonly string[];
  readonly model: ScriptedModelServer;
  /** The event stream of the CURRENT server process (replaced by `restart`). */
  readonly events: OpenCodeV2EventStream;
  /** stdout + stderr of the server processes so far. */
  log(): string;
  request<T = unknown>(method: string, pathAndQuery: string, body?: unknown): Promise<OpenCodeV2Response<T>>;
  /** Give the running server another list of plugins: it loads every folder anew, as after an update of a plugin. */
  changePlugins(plugins: OpenCodeV2PluginEntry[]): void;
  /** Stop the server process and start it again on the same store and port; a new event stream is opened. */
  restart(): Promise<void>;
  /** The server process dies at once, as in a crash; `restart` brings it back on the same store and port. */
  kill(): Promise<void>;
  /** Stop everything and delete the store. */
  stop(): Promise<void>;
}

/** @description `?location[directory]=<directory>` — how the V2 API takes a location in a query. */
export function getLocationQuery(directory: string): string {
  return `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
}

/** A store that still has to be removed, and the server process running on it, if any. */
interface LiveStore {
  root: string;
  child?: ChildProcess;
}

/** The stores this test process has not removed yet: what its end, however it comes, must take along. */
const liveStores = new Set<LiveStore>();

/** The last resort, from `process.on('exit')`, where nothing asynchronous runs: kill the servers and delete the stores. */
function removeLiveStoresSync(): void {
  for (const { root, child } of liveStores) {
    if (child?.pid !== undefined) signalGroup(child.pid, 'SIGKILL');
    killStoreProcesses(root);
    try {
      removeStoreFolder(root);
    } catch (error) {
      console.error(`[openCodeV2Harness] the store ${root} could not be deleted:`, error);
    }
  }
}

function trackStore(store: LiveStore): void {
  if (liveStores.size === 0) {
    process.on('exit', removeLiveStoresSync);
    for (const signal of cleanupSignals) process.on(signal, exitOnSignal);
  }
  liveStores.add(store);
}

function untrackStore(store: LiveStore): void {
  if (!liveStores.delete(store) || liveStores.size > 0) return;
  process.off('exit', removeLiveStoresSync);
  for (const signal of cleanupSignals) process.off(signal, exitOnSignal);
}

/** A process killed a moment ago may still be writing into the folder, hence the retries. */
function removeStoreFolder(root: string): void {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** @description Start the pinned binary on a fresh store with the scripted model; a start that fails leaves nothing behind. */
export async function startOpenCodeV2Server(options: OpenCodeV2ServerOptions): Promise<OpenCodeV2Server> {
  const store: LiveStore = { root: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-'))) };
  trackStore(store);
  const cleanups: Array<() => Promise<void>> = [];
  /**
   * Undo what was started, last first, then delete the store; safe to call again. A cleanup that fails does not stop the others; the store
   * is then kept and stays tracked, and the next call, or the process's exit, tries again.
   */
  const stop = async () => {
    const failed: Array<{ cleanup: () => Promise<void>; error: unknown }> = [];
    for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) {
      try {
        await cleanup();
      } catch (error) {
        failed.push({ cleanup, error });
      }
    }
    if (failed.length > 0) {
      cleanups.push(...failed.map(({ cleanup }) => cleanup));
      throw failed[0].error;
    }
    removeStoreFolder(store.root);
    untrackStore(store);
  };
  try {
    return await startOnStore(store, options, cleanups, stop);
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      // The start's own error is the one to report; the store stays tracked, so the process's exit tries again.
      console.error('[openCodeV2Harness] the cleanup of a failed start failed too:', cleanupError);
    }
    throw error;
  }
}

/** The start itself; everything it leaves running is registered in `cleanups` the moment it exists. */
async function startOnStore(store: LiveStore, options: OpenCodeV2ServerOptions, cleanups: Array<() => Promise<void>>, stop: () => Promise<void>): Promise<OpenCodeV2Server> {
  const { root } = store;
  const homeEnvironment = getIsolatedHomeEnvironment(root);
  for (const directory of Object.values(homeEnvironment)) fs.mkdirSync(directory, { recursive: true });
  const projects = (options.projects ?? ['project']).map((name) => {
    const directory = path.join(root, 'projects', name);
    fs.mkdirSync(directory, { recursive: true });
    execFileSync('git', ['init', '--quiet', directory], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...homeEnvironment }, stdio: 'ignore' });
    return directory;
  });
  let model = options.model;
  if (!model) {
    model = await startScriptedModel();
    cleanups.push(model.close);
  }
  const { baseUrl: modelBaseUrl } = model;
  writeConfig(homeEnvironment.XDG_CONFIG_HOME, modelBaseUrl, options);

  const password = randomBytes(24).toString('base64url');
  const authorization = `Basic ${Buffer.from(`${serverUsername}:${password}`).toString('base64')}`;
  const environment: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    TMPDIR: path.join(root, 'tmp'),
    ...homeEnvironment,
    OPENCODE_PASSWORD: password,
    ...offlineEnvironment,
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    ...options.environment,
  };
  fs.mkdirSync(environment.TMPDIR, { recursive: true });

  let logText = '';
  let port = 0;
  let baseUrl = '';
  let events: OpenCodeV2EventStream | undefined;

  const launch = async () => {
    const started = spawn(options.binaryPath, ['serve', '--hostname', '127.0.0.1', '--port', port.toString()], {
      cwd: projects[0],
      env: environment,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    store.child = started;
    // Only THIS process's output can say it listens: after a restart the log still holds the previous process's line.
    let launchOutput = '';
    const listening = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`opencode serve did not listen within ${listenTimeoutMs} ms:\n${launchOutput.slice(-2000)}`)), listenTimeoutMs);
      const onOutput = (chunk: Buffer) => {
        logText += chunk.toString();
        launchOutput += chunk.toString();
        const match = listeningPattern.exec(launchOutput.slice(-4000));
        if (match) {
          clearTimeout(timer);
          resolve(match[1].replace(/\/$/, ''));
        }
      };
      started.stdout?.on('data', onOutput);
      started.stderr?.on('data', (chunk: Buffer) => {
        logText += chunk.toString();
        launchOutput += chunk.toString();
      });
      started.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      started.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`opencode serve exited (${code ?? signal}) before listening:\n${launchOutput.slice(-2000)}`));
      });
    });
    const url = await listening;
    baseUrl = url;
    port = Number(new URL(url).port);
    events = await openEventStream(baseUrl, authorization);
  };

  const killProcess = async () => {
    events?.close();
    const running = store.child;
    store.child = undefined;
    if (running?.pid === undefined || running.exitCode !== null || running.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => running.once('exit', () => resolve()));
    signalGroup(running.pid, 'SIGKILL');
    await exited;
  };

  const stopProcess = async () => {
    events?.close();
    const running = store.child;
    store.child = undefined;
    if (running?.pid !== undefined && running.exitCode === null && running.signalCode === null) {
      const exited = new Promise<void>((resolve) => running.once('exit', () => resolve()));
      signalGroup(running.pid, 'SIGTERM');
      const inTime = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), stopGraceMs).unref())]);
      if (!inTime) signalGroup(running.pid, 'SIGKILL');
      await exited;
    }
    await killUntilGone(() => listProcessesWithEnvironmentEntry(getStoreMarker(root)), storeProcessesGoneTimeoutMs);
  };

  cleanups.push(stopProcess);
  await launch();

  return {
    get baseUrl() {
      return baseUrl;
    },
    authorization,
    password,
    root,
    projects,
    model,
    get events() {
      if (!events) throw new Error('the server has no event stream (stopped?)');
      return events;
    },
    log: () => logText,
    request: async <T>(method: string, pathAndQuery: string, body?: unknown): Promise<OpenCodeV2Response<T>> => {
      const response = await openHttpResponse({
        method,
        url: `${baseUrl}${pathAndQuery}`,
        headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await readResponseBody(response);
      const contentType = response.headers['content-type'] ?? '';
      let json: T | undefined;
      if (contentType.includes('json')) json = JSON.parse(text) as T;
      return { status: response.statusCode ?? 0, json, text, contentType };
    },
    changePlugins: (plugins) => writeConfig(homeEnvironment.XDG_CONFIG_HOME, modelBaseUrl, { ...options, plugins }),
    restart: async () => {
      await stopProcess();
      await launch();
    },
    kill: killProcess,
    stop,
  };
}

/** @description The store's global config: the scripted provider as the default model, updates off, plus the test's own. */
export function writeConfig(configHome: string, modelBaseUrl: string, options: Pick<OpenCodeV2ServerOptions, 'config' | 'plugins'> = {}): void {
  const extra = options.config ?? {};
  const extraProviders = typeof extra.providers === 'object' && extra.providers !== null ? extra.providers : {};
  // `null`: the config names no model.
  const { model = `${scriptedProviderId}/${scriptedModelId}`, ...others } = extra;
  const config: Record<string, unknown> = {
    update: 'disable',
    ...others,
    ...(model === null ? {} : { model }),
    providers: {
      [scriptedProviderId]: {
        name: 'Scripted',
        package: '@ai-sdk/openai',
        settings: { baseURL: modelBaseUrl, apiKey: 'scripted-key' },
        models: { [scriptedModelId]: { name: 'Scripted model', limit: { context: 200_000, output: 32_000 } } },
      },
      ...extraProviders,
    },
    ...(options.plugins ? { plugins: options.plugins } : {}),
  };
  const directory = path.join(configHome, 'opencode');
  fs.mkdirSync(directory, { recursive: true });
  // In one step: a server that runs reads it the moment it changes.
  const file = path.join(directory, 'opencode.json');
  fs.writeFileSync(`${file}.new`, JSON.stringify(config, null, 2));
  fs.renameSync(`${file}.new`, file);
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone already.
  }
}

function getStoreMarker(root: string): string {
  return `XDG_DATA_HOME=${path.join(root, 'data')}`;
}

/**
 * @description Kill every process still running on this store (a daemon the server started in a session of its own,
 * such as the PTY host): found by `XDG_DATA_HOME=<root>/data` in its environment — only this harness's processes carry it.
 */
function killStoreProcesses(root: string): void {
  killProcesses(listProcessesWithEnvironmentEntry(getStoreMarker(root)));
}

function killProcesses(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
  }
}

/**
 * @description SIGKILL what `listPids` finds, look again, and go on until it finds nothing: a process forked between a look and its kill
 * is caught by the next one. Throws with the pids still there after `timeoutMs`.
 */
export async function killUntilGone(listPids: () => number[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let pids = listPids();
  while (pids.length > 0) {
    if (Date.now() >= deadline) throw new Error(`still running ${timeoutMs} ms after the first kill: pids ${pids.join(', ')}`);
    killProcesses(pids);
    await new Promise((resolve) => setTimeout(resolve, storeProcessesPollMs));
    pids = listPids();
  }
}

/** @description PIDs of this user's processes whose environment holds `entry` exactly (Linux `/proc`; elsewhere none). */
export function listProcessesWithEnvironmentEntry(entry: string): number[] {
  if (process.platform !== 'linux') return [];
  const found: number[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (fs.readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(entry)) found.push(pid);
    } catch {
      // Another user's process, or one that just ended.
    }
  }
  return found;
}
