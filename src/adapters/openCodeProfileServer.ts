import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeJsonFileAtomically } from '../configDirFile';
import { dataDirFs } from '../dataDirFs';
import { checkIsProcessIdentityCurrent, getOpenCodeChildEnv, getOpenCodeServeEnv, getToolCommand, getToolLaunch, signalExternallyHostedProcess, startExternallyParentedProcess, type ExternalProcessIdentity } from '../installManager';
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
}

function readServerRecord(file: string): ProfileServerRecord | null {
  try {
    const record: Partial<ProfileServerRecord> = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!record || typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 1 ||
        typeof record.startToken !== 'string' || typeof record.port !== 'number' || !Number.isInteger(record.port) ||
        record.port <= 0 || record.port > 65535 || typeof record.password !== 'string' || !/^[\w-]{43}$/.test(record.password)) return null;
    return { pid: record.pid, startToken: record.startToken, port: record.port, password: record.password };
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

/** Use the same external process host as the default server, but keep ownership per profile. */
export function createOpenCodeProfileServer(profile: OpenCodeProfile, onCrash: () => void) {
  const recordFile = path.join(profile.dataHome, '.server');
  let running: ProfileServerRecord | null = null;
  let startup: Promise<void> | null = null;
  let isStopped = false;

  async function start(): Promise<void> {
    const existing = readServerRecord(recordFile);
    if (existing && checkIsProcessIdentityCurrent(existing)) {
      await waitForHealth(existing);
      running = existing;
      return;
    }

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
    const identity = await startExternallyParentedProcess(launch.command, launch.args, env, {
      prepareProcessIdentity: (processIdentity) => {
        writeJsonFileAtomically(recordFile, { ...processIdentity, port, password }, 0o600);
      },
    });
    const record = { ...identity, port, password };
    try {
      await waitForHealth(record);
    } catch (error) {
      signalExternallyHostedProcess(record, 'SIGKILL');
      throw error;
    }
    running = record;
  }

  async function waitForHealth(record: ProfileServerRecord): Promise<void> {
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline && checkIsProcessIdentityCurrent(record)) {
      const response = await fetch(`${getEndpoint(record)}/global/health`, {
        headers: getHeaders(record), signal: AbortSignal.timeout(healthTimeoutMs), redirect: 'error',
      }).catch(() => null);
      if (response) {
        await response.body?.cancel();
        if (response.ok && checkIsProcessIdentityCurrent(record)) return;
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
      signalExternallyHostedProcess(previous, 'SIGKILL');
      const deadline = Date.now() + healthTimeoutMs;
      while (Date.now() < deadline && checkIsProcessIdentityCurrent(previous)) await sleep(probeIntervalMs);
      if (checkIsProcessIdentityCurrent(previous)) throw new Error('OpenCode account server did not stop');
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
    if (record && checkIsProcessIdentityCurrent(record)) {
      signalExternallyHostedProcess(record, 'SIGKILL');
      const deadline = Date.now() + healthTimeoutMs;
      while (Date.now() < deadline && checkIsProcessIdentityCurrent(record)) await sleep(probeIntervalMs);
      if (checkIsProcessIdentityCurrent(record)) throw new Error('OpenCode account server did not stop');
    }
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
    getEndpoint: () => running ? getEndpoint(running) : '',
    getHeaders: () => running ? getHeaders(running) : {},
  };
}
