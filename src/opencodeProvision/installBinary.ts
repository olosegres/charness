/**
 * @description Download the pinned OpenCode 2 binary into `DATA_DIR/tools`: the archive goes to `tools/.staging`, its sha256 is
 * checked, the one file in it is unpacked and asked its `--version`, and only then renamed to the place the server is started
 * from. A failure or a cancel leaves nothing there. One caller at a time: staging is one folder.
 *
 * The download uses `node:https` and not `fetch`, whose connect limit of 10 s cannot be raised: a host's firewall may hold a new
 * connection longer than that.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dataDirFs } from '../dataDirFs';
import { getOpenCodeV2BinaryPath } from '../openCodeV2/openCodeV2Server';
import { parseOpenCodeVersionOutput, pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { runCommand } from '../selfUpdate/commandRunner';
import { getCaughtErrnoCode } from '../utils/errnoCode';
import type { OpenCodeAsset } from './releaseAssets';

const connectLimitMs = 120_000;
const totalLimitMs = 15 * 60_000;
const unpackTimeoutMs = 5 * 60_000;
const versionTimeoutMs = 60_000;
/** About four times the archive of 2.5.1: a host that sends without end does not fill the disk. */
const maxArchiveBytes = 512 * 1024 * 1024;
const maxRedirects = 5;
const binaryName = 'opencode';
/** Error codes of a write that the disk, not the network, refused. */
const storageErrorCodes: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EIO']);
const noSpaceOutputRe = /No space left on device|Disk quota exceeded/;

export type OpenCodeInstallFailure = 'download' | 'checksum' | 'unpack' | 'version' | 'disk' | 'cancelled';

export class OpenCodeInstallError extends Error {
  constructor(readonly kind: OpenCodeInstallFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpenCodeInstallError';
  }
}

export interface InstallOpenCodeBinaryInput {
  dataDirectory: string;
  asset: OpenCodeAsset;
  /** Cancels the download; a step already running ends first. */
  signal?: AbortSignal;
  /** Test seams: the limits (120 s to the first answer, 15 min for the whole download) and the archive's file. */
  connectTimeoutMs?: number;
  totalTimeoutMs?: number;
  createWriteStream?: (file: string) => Writable;
}

/** @description The path of the installed pin, downloaded now unless it is there and runs. Rejects with {@link OpenCodeInstallError}. */
export async function installOpenCodeBinary(input: InstallOpenCodeBinaryInput): Promise<string> {
  const { dataDirectory, asset, signal } = input;
  assertNotCancelled(signal);
  const binary = getOpenCodeV2BinaryPath(dataDirectory);
  const staging = path.join(dataDirectory, 'tools', '.staging');
  try {
    // What a killed run left.
    dataDirFs.rmSync(staging, { recursive: true, force: true });
    dataDirFs.mkdirSync(path.join(staging, 'home'), { recursive: true, mode: 0o700 });
    dataDirFs.mkdirSync(path.join(staging, 'tmp'), { mode: 0o700 });
    if (fs.existsSync(binary) && (await readBinaryVersion(binary, staging)) === pinnedOpenCodeV2Version) return binary;

    const archive = path.join(staging, asset.fileName);
    await downloadArchive(input, archive);
    assertNotCancelled(signal);
    await unpackArchive(archive, staging);
    assertNotCancelled(signal);
    const unpacked = path.join(staging, binaryName);
    const version = await readBinaryVersion(unpacked, staging);
    if (version !== pinnedOpenCodeV2Version) {
      throw new OpenCodeInstallError('version', `the downloaded binary is not OpenCode ${pinnedOpenCodeV2Version}: ${version || 'it does not run'}`);
    }
    assertNotCancelled(signal);
    dataDirFs.mkdirSync(path.dirname(binary), { recursive: true, mode: 0o700 });
    dataDirFs.renameSync(unpacked, binary);
    return binary;
  } catch (error) {
    throw getInstallError(error, signal);
  } finally {
    removeStaging(staging);
  }
}

function assertNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new OpenCodeInstallError('cancelled', 'the download was cancelled');
}

function getInstallError(error: unknown, signal: AbortSignal | undefined): OpenCodeInstallError {
  if (signal?.aborted) return new OpenCodeInstallError('cancelled', 'the download was cancelled', { cause: error });
  if (error instanceof OpenCodeInstallError) return error;
  // What is left are the bot's own file operations.
  return new OpenCodeInstallError('disk', `the download folder cannot be written (${getCaughtErrnoCode(error)})`, { cause: error });
}

/** A staging that cannot be removed now is removed by the next run; it must not replace the failure that is being reported. */
function removeStaging(staging: string): void {
  try {
    dataDirFs.rmSync(staging, { recursive: true, force: true });
  } catch (error) {
    console.warn('[OpenCode 2] the download folder cannot be removed:', getCaughtErrnoCode(error));
  }
}

async function downloadArchive(input: InstallOpenCodeBinaryInput, archive: string): Promise<void> {
  const { asset, connectTimeoutMs = connectLimitMs, totalTimeoutMs = totalLimitMs } = input;
  const deadline = AbortSignal.timeout(totalTimeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  let response: http.IncomingMessage;
  try {
    response = await requestArchive(asset.url, signal, connectTimeoutMs);
  } catch (error) {
    throw new OpenCodeInstallError('download', `${asset.fileName} cannot be downloaded: ${error instanceof Error ? error.message : error}`, { cause: error });
  }

  const hash = createHash('sha256');
  let size = 0;
  let output: Writable;
  try {
    output = input.createWriteStream?.(archive) ?? dataDirFs.createWriteStream(archive, { mode: 0o600 });
  } catch (error) {
    // No pipeline yet to close the answer: it would hold its connection until the host closed it.
    response.destroy();
    throw error;
  }
  try {
    await pipeline(
      response,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > maxArchiveBytes) throw new Error('the file is larger than expected');
          hash.update(chunk);
          yield chunk;
        }
      },
      output,
      { signal },
    );
  } catch (error) {
    if (storageErrorCodes.has(getCaughtErrnoCode(error))) throw error;
    throw new OpenCodeInstallError('download', `the download of ${asset.fileName} broke off: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  if (hash.digest('hex') !== asset.sha256) throw new OpenCodeInstallError('checksum', `${asset.fileName} does not have the release's sha256`);
}

/** The answer that carries the file, the release host's redirects followed; never from `https` to plain `http`. */
async function requestArchive(address: string, signal: AbortSignal, connectTimeoutMs: number): Promise<http.IncomingMessage> {
  let url = new URL(address);
  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const response = await requestUrl(url, signal, connectTimeoutMs);
    const status = response.statusCode ?? 0;
    if (status === 200) return response;
    response.resume();
    const { location } = response.headers;
    if (status < 300 || status >= 400 || location === undefined) throw new Error(`HTTP ${status}`);
    const next = new URL(location, url);
    if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('redirected away from https');
    url = next;
  }
  throw new Error('too many redirects');
}

function requestUrl(url: URL, signal: AbortSignal, connectTimeoutMs: number): Promise<http.IncomingMessage> {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.get(url, { signal, agent: false }, (response) => {
      clearTimeout(connectTimer);
      resolve(response);
    });
    const connectTimer = setTimeout(() => request.destroy(new Error('no answer within the connect limit')), connectTimeoutMs);
    request.on('error', (error) => {
      clearTimeout(connectTimer);
      reject(error);
    });
  });
}

async function unpackArchive(archive: string, staging: string): Promise<void> {
  const result = await runCommand('tar', ['-xzf', archive, '-C', staging, binaryName], {
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
    timeoutMs: unpackTimeoutMs,
  });
  if (result.ok) return;
  if (noSpaceOutputRe.test(result.stderr)) throw new OpenCodeInstallError('disk', 'no space left to unpack the download');
  throw new OpenCodeInstallError('unpack', 'the download cannot be unpacked');
}

/**
 * The version a binary prints, `''` when it does not run. Asked with folders of its own and no `OPENCODE_*` variable: it must not
 * open the data of the OpenCode 1 in use.
 */
async function readBinaryVersion(binary: string, staging: string): Promise<string> {
  const home = path.join(staging, 'home');
  const result = await runCommand(binary, ['--version'], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_DATA_HOME: path.join(home, 'data'),
      XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_STATE_HOME: path.join(home, 'state'),
      TMPDIR: path.join(staging, 'tmp'),
    },
    timeoutMs: versionTimeoutMs,
  });
  return result.ok ? parseOpenCodeVersionOutput(result.stdout) : '';
}
