import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeJsonFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import {
  checkIsOpenCodeServerStale,
  checkIsProcessIdentityCurrent,
  extractOpenCodeVersion,
  getInstalledOpenCodeVersion,
  getOpenCodeChildEnv,
  getOpenCodeServeEnv,
  getToolCommand,
  getToolLaunch,
  signalExternallyHostedProcess,
  startExternallyParentedProcess,
  type ExternalProcessIdentity,
} from '../installManager';
import { openCodeConfigDirEnvName } from '../utils/agentPlugin';
import { sleep } from '../utils';
import { installOpenCodeCompactPlugin } from '../utils/openCodeCompactPlugin';
import { getOpenCodeProfileEnv, type OpenCodeProfile } from '../utils/openCodeProfiles';

const startupTimeoutMs = 15_000;
const probeIntervalMs = 250;
const healthTimeoutMs = 1_000;
const processCheckIntervalMs = 2_000;
const username = 'opencode';
const execFileAsync = promisify(execFile);

interface ProfileServerRecord extends ExternalProcessIdentity {
  port: number;
  password: string;
  /**
   * The skills folder (`OPENCODE_CONFIG_DIR`) it was launched with, `''` for none: OpenCode reads it once, at start, so a server
   * launched under another «Bot skills» value keeps offering the wrong skills until it is replaced. Absent in a record from before.
   */
  configDir?: string;
}

/** Why a server an earlier bot run left is not what a launch now gives (an older binary, another skills folder), `null` when it is current. */
export type ProfileServerStaleness = 'version' | 'skills' | null;

/** What an ADOPTED server can still be: one on an older binary is never adopted (it is replaced at once), so only its skills folder. */
export type AdoptedProfileServerStaleness = Exclude<ProfileServerStaleness, 'version'>;

/** @description Whether an adopted server is still what the bot would launch now: its version, then its skills folder. Pure. */
export function getProfileServerStaleness(input: { runningVersion: string | null; installedVersion: string | null; launchedConfigDir: string | undefined; currentConfigDir: string }): ProfileServerStaleness {
  if (checkIsOpenCodeServerStale(input.runningVersion, input.installedVersion)) return 'version';
  return (input.launchedConfigDir ?? '') === input.currentConfigDir ? null : 'skills';
}

/** The skills folder a server launched now gets (`getOpenCodeServeEnv`), `''` for none. */
function readCurrentConfigDir(env: NodeJS.ProcessEnv): string {
  return env[openCodeConfigDirEnvName] ?? '';
}

function readServerRecord(file: string): ProfileServerRecord | null {
  try {
    const record: Partial<ProfileServerRecord> = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!record || typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 1 ||
        typeof record.startToken !== 'string' || typeof record.port !== 'number' || !Number.isInteger(record.port) ||
        record.port <= 0 || record.port > 65535 || typeof record.password !== 'string' || !/^[\w-]{43}$/.test(record.password)) return null;
    return { pid: record.pid, startToken: record.startToken, port: record.port, password: record.password, ...(typeof record.configDir === 'string' ? { configDir: record.configDir } : {}) };
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) return null;
    throw error;
  }
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('No OpenCode port')));
    });
  });
}

function getEndpoint(record: ProfileServerRecord): string {
  return `http://127.0.0.1:${record.port}`;
}

function getHeaders(record: ProfileServerRecord): Record<string, string> {
  return { Authorization: `Basic ${Buffer.from(`${username}:${record.password}`).toString('base64')}` };
}

/** Kill a server process and wait until it is gone; throws when it outlives the wait. A process already gone is a no-op. */
async function killServerProcess(record: ProfileServerRecord): Promise<void> {
  signalExternallyHostedProcess(record, 'SIGKILL');
  const deadline = Date.now() + healthTimeoutMs;
  while (Date.now() < deadline && checkIsProcessIdentityCurrent(record)) await sleep(probeIntervalMs);
  if (checkIsProcessIdentityCurrent(record)) throw new Error('OpenCode account server did not stop');
}

/**
 * @description A named login's own OpenCode server: the same external process host as the default server, owned per profile.
 * `onStaleAdopted`: a server an earlier bot run left was adopted with another skills setting — the adapter replaces it once idle
 * (`replaceMislaunchedServer`). One on an older OpenCode is never adopted: it is replaced at once, as the shared server is.
 */
export function createOpenCodeProfileServer(profile: OpenCodeProfile, onCrash: () => void, onStaleAdopted: () => void = () => {}) {
  const recordFile = path.join(profile.dataHome, '.server');
  let running: ProfileServerRecord | null = null;
  let startup: Promise<void> | null = null;
  let isStopped = false;
  /** Why the server adopted from an earlier bot run is not what a launch now gives; the adapter replaces it once idle. */
  let staleness: AdoptedProfileServerStaleness = null;

  async function start(): Promise<void> {
    const existing = readServerRecord(recordFile);
    if (existing && checkIsProcessIdentityCurrent(existing)) {
      const runningVersion = await waitForHealth(existing);
      const found = getProfileServerStaleness({
        runningVersion,
        installedVersion: getInstalledOpenCodeVersion(),
        launchedConfigDir: existing.configDir,
        currentConfigDir: readCurrentConfigDir(getOpenCodeServeEnv({ username, password: existing.password })),
      });
      if (found !== 'version') {
        running = existing;
        staleness = found;
        if (found === 'skills') {
          console.log(`[OpenCode] the server of account ${profile.id} was launched with another skills setting; it is replaced once idle`);
          // After this start is over: the replacement restarts the server, which waits for a start under way.
          setImmediate(onStaleAdopted);
        }
        return;
      }
      // An older binary may die on a database a newer OpenCode migrated: replaced now, the way the shared server is at every adopt.
      console.log(`[OpenCode] the server of account ${profile.id} runs an older OpenCode; replacing it`);
      await killServerProcess(existing);
    }
    staleness = null;

    // Let OpenCode resolve the default deployment's database (including custom build channels and overrides).
    const binary = getToolCommand('opencode');
    const dbPathLaunch = getToolLaunch(binary, ['db', 'path']);
    const { stdout } = await execFileAsync(dbPathLaunch.command, dbPathLaunch.args, {
      env: getOpenCodeChildEnv(),
      timeout: startupTimeoutMs,
      windowsVerbatimArguments: dbPathLaunch.windowsVerbatimArguments,
    });
    const dbPath = stdout.trim();
    if (!path.isAbsolute(dbPath) || /[\r\n]/.test(dbPath)) throw new Error('OpenCode accounts need a shared on-disk database');
    installOpenCodeCompactPlugin();
    const port = await reserveLoopbackPort();
    const password = randomBytes(32).toString('base64url');
    const launch = getToolLaunch(binary, ['serve', '--hostname', '127.0.0.1', '--port', port.toString()]);
    const env = { ...getOpenCodeProfileEnv(getOpenCodeServeEnv({ username, password }), profile), OPENCODE_DB: dbPath };
    const configDir = readCurrentConfigDir(env);
    const identity = await startExternallyParentedProcess(launch.command, launch.args, env, {
      prepareProcessIdentity: (processIdentity) => {
        writeJsonFileAtomically(recordFile, { ...processIdentity, port, password, configDir }, 0o600);
      },
    });
    const record = { ...identity, port, password, configDir };
    try {
      await waitForHealth(record);
    } catch (error) {
      signalExternallyHostedProcess(record, 'SIGKILL');
      throw error;
    }
    running = record;
  }

  /** Wait until the server answers its health check; resolves the version it reports (`null` when it names none). */
  async function waitForHealth(record: ProfileServerRecord): Promise<string | null> {
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline && checkIsProcessIdentityCurrent(record)) {
      const response = await fetch(`${getEndpoint(record)}/global/health`, {
        headers: getHeaders(record), signal: AbortSignal.timeout(healthTimeoutMs), redirect: 'error',
      }).catch(() => null);
      if (response) {
        const body = response.ok ? await response.json().catch(() => null) as { version?: unknown } | null : (await response.body?.cancel(), null);
        if (response.ok && checkIsProcessIdentityCurrent(record)) return extractOpenCodeVersion(typeof body?.version === 'string' ? body.version : null);
      }
      await sleep(probeIntervalMs);
    }
    throw new Error('OpenCode account server did not become ready');
  }

  function ensure(): Promise<void> {
    if (isStopped) return Promise.reject(new Error('OpenCode account was removed'));
    if (startup) return startup;
    if (running && checkIsProcessIdentityCurrent(running)) return Promise.resolve();
    running = null;
    startup = start().finally(() => { startup = null; });
    return startup;
  }

  async function restart(): Promise<void> {
    if (startup) await startup;
    const previous = running;
    if (previous) {
      running = null;
      await killServerProcess(previous);
    }
    await ensure();
  }

  /** Ends the process for good (the account is removed): never seen as a crash, the record file removed; one left by an earlier bot run too. */
  async function stop(): Promise<void> {
    isStopped = true;
    clearInterval(crashWatch);
    if (startup) await startup.catch(() => undefined);
    const record = running ?? readServerRecord(recordFile);
    running = null;
    if (record) await killServerProcess(record);
    dataDirFs.rmSync(recordFile, { force: true });
  }

  const crashWatch = setInterval(() => {
    if (!running || checkIsProcessIdentityCurrent(running)) return;
    running = null;
    onCrash();
  }, processCheckIntervalMs);
  crashWatch.unref();

  return {
    ensure,
    restart,
    stop,
    checkIsRunning: () => running !== null && checkIsProcessIdentityCurrent(running),
    /** Why the adopted server should be replaced; `null` for a current one (and after a restart). */
    getStaleness: (): AdoptedProfileServerStaleness => (running === null ? null : staleness),
    getEndpoint: () => running ? getEndpoint(running) : '',
    getHeaders: () => running ? getHeaders(running) : {},
  };
}
