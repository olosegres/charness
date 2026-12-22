/**
 * @description The ONE real-binary harness for OpenCode 2 (TGC-83: used by the adapter, plugin, accounts and switch work):
 * `startOpenCodeV2Server` runs the PINNED binary (`binary.ts`) as `opencode serve` in a throwaway store — its own `HOME` and
 * four XDG folders under a fresh temp folder, an empty environment apart from what is listed here, a random server password,
 * a free loopback port — with the scripted model (`scriptedModel.ts`) as its only provider and default model. Nothing it does
 * reaches the real account's OpenCode data, the live server or the network: models.dev is not fetched (`OPENCODE_DISABLE_MODELS_FETCH`),
 * `~/.claude` is not read (`OPENCODE_DISABLE_CLAUDE_CODE`), updates are off.
 *
 * What a test gets: `request` (JSON over HTTP with the server's Basic credential), one `events` stream opened at start,
 * the `model` (enqueue turns, read captured requests), project folders to use as session locations, `restart` (same store,
 * same port — a server restart between two steps of a test), `stop` (the whole process group, then any process still
 * running on this store, e.g. the PTY daemon). An extension (P2's plugin) passes `plugins` and `config`.
 *
 * Matches neither runner glob.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getIsolatedHomeEnvironment } from './binary';
import { connectWithRetry, openEventStream, type OpenCodeV2EventStream } from './eventStream';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';

/** The provider and model id the scripted model is registered under. */
export const scriptedProviderId = 'scripted';
export const scriptedModelId = 'scripted-model';

const serverUsername = 'opencode';
const listenTimeoutMs = 60_000;
const stopGraceMs = 10_000;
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
  /** Stop the server process and start it again on the same store and port; a new event stream is opened. */
  restart(): Promise<void>;
  /** Stop everything and delete the store. */
  stop(): Promise<void>;
}

/** @description `?location[directory]=<directory>` — how the V2 API takes a location in a query. */
export function locationQuery(directory: string): string {
  return `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
}

/** @description Start the pinned binary on a fresh store with the scripted model. */
export async function startOpenCodeV2Server(options: OpenCodeV2ServerOptions): Promise<OpenCodeV2Server> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-')));
  const homeEnvironment = getIsolatedHomeEnvironment(root);
  for (const directory of Object.values(homeEnvironment)) fs.mkdirSync(directory, { recursive: true });
  const projects = (options.projects ?? ['project']).map((name) => {
    const directory = path.join(root, 'projects', name);
    fs.mkdirSync(directory, { recursive: true });
    execFileSync('git', ['init', '--quiet', directory], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...homeEnvironment }, stdio: 'ignore' });
    return directory;
  });
  const ownModel = options.model === undefined;
  const model = options.model ?? await startScriptedModel();
  writeConfig(homeEnvironment.XDG_CONFIG_HOME, model.baseUrl, options);

  const password = randomBytes(24).toString('base64url');
  const authorization = `Basic ${Buffer.from(`${serverUsername}:${password}`).toString('base64')}`;
  const environment: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    TMPDIR: path.join(root, 'tmp'),
    ...homeEnvironment,
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    ...options.environment,
  };
  fs.mkdirSync(environment.TMPDIR, { recursive: true });

  let logText = '';
  let child: ChildProcess | undefined;
  let port = 0;
  let baseUrl = '';
  let events: OpenCodeV2EventStream | undefined;

  const launch = async () => {
    const started = spawn(options.binaryPath, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: projects[0],
      env: environment,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = started;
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
      started.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`opencode serve exited (${code ?? signal}) before listening:\n${launchOutput.slice(-2000)}`));
      });
    });
    let url: string;
    try {
      url = await listening;
    } catch (error) {
      if (started.pid !== undefined) signalGroup(started.pid, 'SIGKILL');
      throw error;
    }
    baseUrl = url;
    port = Number(new URL(url).port);
    events = await openEventStream(baseUrl, authorization);
  };

  const stopProcess = async () => {
    events?.close();
    const running = child;
    child = undefined;
    if (running?.pid !== undefined && running.exitCode === null && running.signalCode === null) {
      const exited = new Promise<void>((resolve) => running.once('exit', () => resolve()));
      signalGroup(running.pid, 'SIGTERM');
      const inTime = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), stopGraceMs))]);
      if (!inTime) signalGroup(running.pid, 'SIGKILL');
      await exited;
    }
    await killStoreProcesses(root);
  };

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
      const response = await connectWithRetry(() => fetch(`${baseUrl}${pathAndQuery}`, {
        method,
        headers: { authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }));
      const text = await response.text();
      const contentType = response.headers.get('content-type') ?? '';
      let json: T | undefined;
      if (contentType.includes('json')) json = JSON.parse(text) as T;
      return { status: response.status, json, text, contentType };
    },
    restart: async () => {
      await stopProcess();
      await launch();
    },
    stop: async () => {
      await stopProcess();
      if (ownModel) await model.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** @description The store's global config: the scripted provider as the default model, updates off, plus the test's own. */
function writeConfig(configHome: string, modelBaseUrl: string, options: OpenCodeV2ServerOptions): void {
  const extra = options.config ?? {};
  const extraProviders = typeof extra.providers === 'object' && extra.providers !== null ? extra.providers : {};
  const config: Record<string, unknown> = {
    update: 'disable',
    ...extra,
    model: extra.model ?? `${scriptedProviderId}/${scriptedModelId}`,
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
  fs.writeFileSync(path.join(directory, 'opencode.json'), JSON.stringify(config, null, 2));
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone already.
  }
}

/**
 * @description Stop every process still running on this store (a daemon the server started in a session of its own,
 * such as the PTY host): found by `XDG_DATA_HOME=<root>/data` in its environment — only this harness's processes carry it.
 */
async function killStoreProcesses(root: string): Promise<void> {
  const marker = `XDG_DATA_HOME=${path.join(root, 'data')}`;
  const pids = listProcessesWithEnvironmentEntry(marker);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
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
