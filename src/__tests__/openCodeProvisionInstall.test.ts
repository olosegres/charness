/**
 * @description The download of the pinned OpenCode 2 binary (`opencodeProvision/`): what it installs, and that a download that
 * broke off, a wrong hash, a wrong `--version`, a full disk or a cancel leaves nothing at the binary's place and a new try works.
 * A loopback HTTP server serves the archive; the binary in it is a shell script.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { getProcessLibc, pickAsset, releaseSumsVersion, type OpenCodeAsset } from '../opencodeProvision/releaseAssets';
import {
  checkIsOpenCodeBinaryUnusable, forgetOpenCodeBinaryFailure, forgetOpenCodeBinaryFailureForRetry, mendOpenCodeBinary, OpenCodeBinaryDownloadingError, watchOpenCodeBinaryDownload,
} from '../opencodeProvision/mendBinary';
import { AgentBackendNoticeError } from '../adapters/backendUnavailableError';
import { installOpenCodeBinary, OpenCodeInstallError, type InstallOpenCodeBinaryInput, type OpenCodeInstallFailure } from '../opencodeProvision/installBinary';
import { getOpenCodeV2BinaryPath } from '../openCodeV2/openCodeV2Server';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-provision-'));
const seenEnvFile = path.join(root, 'seen-env');
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** An archive as the release makes it: the single member `opencode`. */
function packArchive(binary: string): Buffer {
  const folder = fs.mkdtempSync(path.join(root, 'pack-'));
  fs.writeFileSync(path.join(folder, 'opencode'), binary, { mode: 0o755 });
  execFileSync('tar', ['-czf', path.join(folder, 'archive.tar.gz'), '-C', folder, 'opencode']);
  return fs.readFileSync(path.join(folder, 'archive.tar.gz'));
}

/** A binary that prints `version` and records the environment it was asked in. */
function getFakeBinary(version: string): string {
  return `#!/bin/sh\nenv > '${seenEnvFile}'\necho "opencode v${version}"\n`;
}

const goodArchive = packArchive(getFakeBinary(pinnedOpenCodeV2Version));

type Route = (response: http.ServerResponse) => void;

const serve = (body: Buffer): Route => (response) => {
  response.writeHead(200, { 'content-length': body.length });
  response.end(body);
};

let server: http.Server;
let serverUrl = '';
let routes: Record<string, Route> = {};
let requested: string[] = [];

before(async () => {
  server = http.createServer((request, response) => {
    requested.push(request.url ?? '');
    const route = routes[request.url ?? ''];
    if (route) route(response);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  serverUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(() => {
  routes = {};
  requested = [];
  server.closeAllConnections();
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function createDataDirectory(): string {
  return fs.mkdtempSync(path.join(root, 'data-'));
}

function getAsset(route: Route, expected: Buffer = goodArchive): OpenCodeAsset {
  routes['/archive'] = route;
  return { fileName: 'opencode-linux-test.tar.gz', url: `${serverUrl}/archive`, sha256: createHash('sha256').update(expected).digest('hex') };
}

/** Fails with `kind`, leaves no binary and no staging, and the next try installs. */
async function assertFailsAndRecovers(kind: OpenCodeInstallFailure, input: Omit<InstallOpenCodeBinaryInput, 'dataDirectory'>): Promise<void> {
  const dataDirectory = createDataDirectory();
  await assert.rejects(installOpenCodeBinary({ dataDirectory, ...input }), (error: unknown) => {
    assert.ok(error instanceof OpenCodeInstallError, `${error}`);
    assert.equal(error.kind, kind, error.message);
    return true;
  });
  assert.equal(fs.existsSync(getOpenCodeV2BinaryPath(dataDirectory)), false);
  assert.equal(fs.existsSync(path.join(dataDirectory, 'tools', '.staging')), false);

  server.closeAllConnections();
  const binary = await installOpenCodeBinary({ dataDirectory, asset: getAsset(serve(goodArchive)) });
  assert.equal(fs.readFileSync(binary, 'utf8'), getFakeBinary(pinnedOpenCodeV2Version));
}

/** Half of the archive, then `then`. */
function serveHalf(then: (response: http.ServerResponse) => void): Route {
  return (response) => {
    response.writeHead(200, { 'content-length': goodArchive.length });
    response.write(goodArchive.subarray(0, goodArchive.length / 2), () => then(response));
  };
}

describe('the archive of this system', () => {
  test('Linux with glibc on x64 and arm64 has one, of the pinned release', () => {
    assert.equal(releaseSumsVersion, pinnedOpenCodeV2Version);
    for (const arch of ['x64', 'arm64']) {
      const asset = pickAsset('linux', arch, 'glibc');
      assert.equal(asset?.fileName, `opencode-linux-${arch}.tar.gz`);
      assert.equal(asset.url, `https://github.com/anomalyco/opencode/releases/download/v${pinnedOpenCodeV2Version}/${asset.fileName}`);
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    }
  });

  test('every other system has none', () => {
    assert.equal(pickAsset('linux', 'x64', 'other'), null);
    assert.equal(pickAsset('linux', 'arm', 'glibc'), null);
    assert.equal(pickAsset('darwin', 'arm64', 'other'), null);
    assert.equal(pickAsset('win32', 'x64', 'other'), null);
  });

  // Before every other question about the libc: the answer is kept once read.
  test('the report is asked without its name lookups, and the setting is put back', (context) => {
    const former = process.report.excludeNetwork;
    // The real report, so that the answer kept from here on is this system's own.
    const realReport = process.report.getReport();
    assert.ok('header' in realReport);
    const libc = 'glibcVersionRuntime' in Object(realReport.header) ? 'glibc' : 'other';
    const seen: boolean[] = [];
    context.mock.method(process.report, 'getReport', () => {
      seen.push(process.report.excludeNetwork);
      if (seen.length === 1) throw new Error('no report');
      return realReport;
    });
    assert.throws(() => getProcessLibc(), /no report/);
    assert.equal(process.report.excludeNetwork, former);
    assert.equal(getProcessLibc(), libc);
    assert.equal(getProcessLibc(), libc);
    assert.deepEqual(seen, [true, true]);
    assert.equal(process.report.excludeNetwork, former);
  });
});

describe('mending the binary of the OpenCode 2 in use', () => {
  afterEach(forgetOpenCodeBinaryFailure);

  /** The start of a server is refused at once; settles as the download does. */
  async function getDownloadEnd(mending: Promise<void>): Promise<void> {
    const refusal = await mending.then(() => null, (error: unknown) => error);
    assert.ok(refusal instanceof OpenCodeBinaryDownloadingError, `${refusal}`);
    assert.equal(refusal.notice, 'OpenCode 2 is not ready yet: its program file is being downloaded again.');
    await refusal.ended;
  }

  function writeBinary(dataDirectory: string, script: string): string {
    const binary = getOpenCodeV2BinaryPath(dataDirectory);
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, script, { mode: 0o755 });
    return binary;
  }

  test('a lost one is downloaded apart from the starts, once for all of them: each is told so at once, however slow the host is', async () => {
    const dataDirectory = createDataDirectory();
    let answer = (): void => {};
    const asset = getAsset((response) => { answer = () => serve(goodArchive)(response); });
    let begun = 0;
    const unwatch = watchOpenCodeBinaryDownload(() => { begun += 1; });
    const refusals = await Promise.all([mendOpenCodeBinary(dataDirectory, asset), mendOpenCodeBinary(dataDirectory, asset)].map((mending) => mending.then(() => null, (error: unknown) => error)));
    for (const refusal of refusals) assert.ok(refusal instanceof OpenCodeBinaryDownloadingError, `${refusal}`);
    assert.equal(checkIsOpenCodeBinaryUnusable(dataDirectory), true);
    while (requested.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    answer();
    for (const refusal of refusals) if (refusal instanceof OpenCodeBinaryDownloadingError) await refusal.ended;
    assert.equal(fs.readFileSync(getOpenCodeV2BinaryPath(dataDirectory), 'utf8'), getFakeBinary(pinnedOpenCodeV2Version));
    assert.equal(checkIsOpenCodeBinaryUnusable(dataDirectory), false);
    await mendOpenCodeBinary(dataDirectory, asset);
    assert.equal(requested.length, 1);
    assert.equal(begun, 1);
    unwatch();
  });

  test('one of another version is downloaded', async () => {
    const dataDirectory = createDataDirectory();
    const binary = writeBinary(dataDirectory, getFakeBinary('1.0.0'));
    await getDownloadEnd(mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive))));
    assert.equal(fs.readFileSync(binary, 'utf8'), getFakeBinary(pinnedOpenCodeV2Version));
  });

  // Measured on 2.5.1: cut short it ends with code 1 or SIGBUS, emptied it prints nothing, zeroed in the middle it ends with SIGILL.
  for (const [damage, script, reason] of [
    ['ends with a code', 'exit 1', 'exit 1'],
    ['prints nothing', '', 'printed nothing'],
    ['ends on a fault', 'kill -s BUS $$', 'ended by SIGBUS'],
  ] as const) {
    test(`a damaged one that ${damage} is downloaded, and the log says why and which file`, async (context) => {
      const warn = context.mock.method(console, 'warn', () => {});
      const dataDirectory = createDataDirectory();
      const binary = writeBinary(dataDirectory, `#!/bin/sh\n${script}\n`);
      await getDownloadEnd(mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive))));
      assert.equal(fs.readFileSync(binary, 'utf8'), getFakeBinary(pinnedOpenCodeV2Version));
      const line = warn.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
      assert.ok(line.includes(reason) && line.includes(binary), line);
    });
  }

  test('one that was stopped from outside or could not be started is not judged: the server is tried from it, and the log says why and which file', async (context) => {
    const warn = context.mock.method(console, 'warn', () => {});
    for (const [script, reason] of [['#!/bin/sh\nkill -s KILL $$\n', 'ended by SIGKILL'], ['#!/nowhere/sh\n', 'exit ENOENT']] as const) {
      const dataDirectory = createDataDirectory();
      const binary = writeBinary(dataDirectory, script);
      await mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive)));
      const line = warn.mock.calls.at(-1)?.arguments.join(' ') ?? '';
      assert.ok(line.includes(reason) && line.includes(binary), line);
    }
    assert.deepEqual(requested, []);
  });

  test('where the download does not run either, the file is not downloaded again every few minutes: the server is tried, and a download comes an hour later', async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const dataDirectory = createDataDirectory();
    writeBinary(dataDirectory, '#!/bin/sh\nexit 1\n');
    const unrunnable = packArchive('#!/bin/sh\nexit 1\n');
    const asset = getAsset(serve(unrunnable), unrunnable);
    await assert.rejects(getDownloadEnd(mendOpenCodeBinary(dataDirectory, asset)), AgentBackendNoticeError);
    forgetOpenCodeBinaryFailure();
    await mendOpenCodeBinary(dataDirectory, asset);
    assert.equal(requested.length, 1);
    context.mock.timers.tick(60 * 60_000);
    await getDownloadEnd(mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive))));
    assert.equal(requested.length, 2);
  });

  test('a good one is good also where nothing can be written beside it', async () => {
    const dataDirectory = createDataDirectory();
    const binary = writeBinary(dataDirectory, getFakeBinary(pinnedOpenCodeV2Version));
    const tools = path.join(dataDirectory, 'tools');
    fs.chmodSync(tools, 0o500);
    try {
      await mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive)));
      assert.equal(await installOpenCodeBinary({ dataDirectory, asset: getAsset(serve(goodArchive)) }), binary);
      assert.deepEqual(requested, []);
    } finally {
      fs.chmodSync(tools, 0o700);
    }
  });

  test('a download that failed is not begun again for a while: the next starts are told why at once, until somebody tries again', async () => {
    const dataDirectory = createDataDirectory();
    const asset = getAsset(serveHalf((response) => response.destroy()));
    const checkIsTold = (error: unknown): boolean => {
      assert.ok(error instanceof AgentBackendNoticeError && !(error instanceof OpenCodeBinaryDownloadingError), `${error}`);
      assert.equal(error.notice, 'The program file of OpenCode 2 is missing or damaged, and it could not be downloaded again: the download broke off.');
      return true;
    };
    await assert.rejects(getDownloadEnd(mendOpenCodeBinary(dataDirectory, asset)), checkIsTold);
    await assert.rejects(mendOpenCodeBinary(dataDirectory, asset), checkIsTold);
    assert.equal(requested.length, 1);
    assert.equal(checkIsOpenCodeBinaryUnusable(dataDirectory), true);
    forgetOpenCodeBinaryFailure();
    await getDownloadEnd(mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive))));
    assert.equal(fs.existsSync(getOpenCodeV2BinaryPath(dataDirectory)), true);
  });

  test('a full disk is remembered for an hour: the bot\'s own next try does not download 135 MB every few minutes, a person\'s does', async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const dataDirectory = createDataDirectory();
    const tools = path.join(dataDirectory, 'tools');
    fs.mkdirSync(tools, { mode: 0o500 });
    const asset = getAsset(serve(goodArchive));
    const checkIsTold = (error: unknown): boolean => error instanceof AgentBackendNoticeError && !(error instanceof OpenCodeBinaryDownloadingError);
    await assert.rejects(getDownloadEnd(mendOpenCodeBinary(dataDirectory, asset)), checkIsTold);
    for (let passed = 5; passed < 60; passed += 5) {
      context.mock.timers.tick(5 * 60_000);
      forgetOpenCodeBinaryFailureForRetry();
      await assert.rejects(mendOpenCodeBinary(dataDirectory, asset), checkIsTold, `after ${passed} minutes`);
      assert.equal(checkIsOpenCodeBinaryUnusable(dataDirectory), true);
    }
    forgetOpenCodeBinaryFailure();
    await assert.rejects(getDownloadEnd(mendOpenCodeBinary(dataDirectory, asset)), checkIsTold, 'a person tried again');
    context.mock.timers.tick(60 * 60_000);
    fs.chmodSync(tools, 0o700);
    await getDownloadEnd(mendOpenCodeBinary(dataDirectory, asset));
    assert.equal(fs.existsSync(getOpenCodeV2BinaryPath(dataDirectory)), true);
  });

  test('the bot\'s own next try forgets any other failure', async () => {
    const dataDirectory = createDataDirectory();
    await assert.rejects(getDownloadEnd(mendOpenCodeBinary(dataDirectory, getAsset(serveHalf((response) => response.destroy())))));
    forgetOpenCodeBinaryFailureForRetry();
    await getDownloadEnd(mendOpenCodeBinary(dataDirectory, getAsset(serve(goodArchive))));
    assert.equal(fs.existsSync(getOpenCodeV2BinaryPath(dataDirectory)), true);
  });

  test('a file that is back by itself ends the wait for the next try', async () => {
    const dataDirectory = createDataDirectory();
    const asset = getAsset(serveHalf((response) => response.destroy()));
    await assert.rejects(getDownloadEnd(mendOpenCodeBinary(dataDirectory, asset)));
    writeBinary(dataDirectory, getFakeBinary(pinnedOpenCodeV2Version));
    await mendOpenCodeBinary(dataDirectory, asset);
    assert.equal(checkIsOpenCodeBinaryUnusable(dataDirectory), false);
  });

  test('a system the bot has no build for keeps the binary a person put there', async () => {
    await mendOpenCodeBinary(createDataDirectory(), null);
    assert.deepEqual(requested, []);
  });
});

describe('installing the binary', () => {
  test('it lands where the server looks for it, runnable, with nothing left in staging; a second call downloads nothing', async () => {
    const dataDirectory = createDataDirectory();
    const asset = getAsset(serve(goodArchive));
    let downloads = 0;
    const onDownload = () => downloads++;
    const binary = await installOpenCodeBinary({ dataDirectory, asset, onDownload });
    assert.equal(downloads, 1);
    assert.equal(binary, getOpenCodeV2BinaryPath(dataDirectory));
    assert.equal(execFileSync(binary, ['--version'], { encoding: 'utf8' }), `opencode v${pinnedOpenCodeV2Version}\n`);
    assert.equal(fs.existsSync(path.join(dataDirectory, 'tools', '.staging')), false);
    assert.equal(await installOpenCodeBinary({ dataDirectory, asset, onDownload }), binary);
    assert.equal(requested.length, 1);
    assert.equal(downloads, 1, 'nothing is said of a download');
  });

  test('a file that cannot be opened is a disk failure, and the answer does not stay open', async () => {
    let answerClosed: Promise<boolean> | undefined;
    const half = serveHalf(() => {});
    const asset = getAsset((response) => {
      answerClosed = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 2000);
        response.once('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      half(response);
    });
    const createWriteStream = () => {
      throw new Error('refused');
    };
    await assert.rejects(installOpenCodeBinary({ dataDirectory: createDataDirectory(), asset, createWriteStream }), { kind: 'disk' });
    assert.equal(await answerClosed, true);
  });

  test('a redirect is followed, as the release host answers', async () => {
    routes['/moved'] = serve(goodArchive);
    const asset = getAsset((response) => response.writeHead(302, { location: '/moved' }).end());
    await installOpenCodeBinary({ dataDirectory: createDataDirectory(), asset });
    assert.deepEqual(requested, ['/archive', '/moved']);
  });

  test('its --version is asked in folders of its own, with no OpenCode variable of the bot', async () => {
    const dataDirectory = createDataDirectory();
    process.env.OPENCODE_DB = '/made/up/opencode.db';
    try {
      await installOpenCodeBinary({ dataDirectory, asset: getAsset(serve(goodArchive)) });
    } finally {
      delete process.env.OPENCODE_DB;
    }
    const seen = fs.readFileSync(seenEnvFile, 'utf8').split('\n');
    const staging = path.join(dataDirectory, 'tools', '.staging');
    for (const name of ['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'TMPDIR']) {
      assert.ok(seen.find((line) => line.startsWith(`${name}=`))?.startsWith(`${name}=${staging}${path.sep}`), name);
    }
    assert.deepEqual(seen.filter((line) => line.startsWith('OPENCODE_')), []);
  });

  test('what a killed run left in staging is thrown away', async () => {
    const dataDirectory = createDataDirectory();
    const staging = path.join(dataDirectory, 'tools', '.staging');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'opencode'), 'half a binary');
    const binary = await installOpenCodeBinary({ dataDirectory, asset: getAsset(serve(goodArchive)) });
    assert.equal(fs.readFileSync(binary, 'utf8'), getFakeBinary(pinnedOpenCodeV2Version));
    assert.equal(fs.existsSync(staging), false);
  });

  test('a download that breaks off', async () => {
    await assertFailsAndRecovers('download', { asset: getAsset(serveHalf((response) => response.destroy())) });
  });

  test('an answer that is not the file', async () => {
    await assertFailsAndRecovers('download', { asset: getAsset((response) => response.writeHead(503).end()) });
  });

  test('a host that answers nothing within the connect limit', async () => {
    await assertFailsAndRecovers('download', { asset: getAsset(() => {}), connectTimeoutMs: 100 });
  });

  test('a download still running at the total limit', async () => {
    await assertFailsAndRecovers('download', { asset: getAsset(serveHalf(() => {})), totalTimeoutMs: 200 });
  });

  test('a wrong hash', async () => {
    await assertFailsAndRecovers('checksum', { asset: getAsset(serve(goodArchive), Buffer.from('another file')) });
  });

  test('an archive that cannot be unpacked', async () => {
    const garbage = Buffer.from('not an archive');
    await assertFailsAndRecovers('unpack', { asset: getAsset(serve(garbage), garbage) });
  });

  test('a binary of another version', async () => {
    const other = packArchive(getFakeBinary('2.0.0'));
    await assertFailsAndRecovers('version', { asset: getAsset(serve(other), other) });
  });

  test('a binary that does not run here', async () => {
    const broken = packArchive('#!/bin/sh\nexit 1\n');
    await assertFailsAndRecovers('version', { asset: getAsset(serve(broken), broken) });
  });

  test('no space left on the disk', async () => {
    const createWriteStream = () => new Writable({
      write: (_chunk, _encoding, callback) => callback(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })),
    });
    await assertFailsAndRecovers('disk', { asset: getAsset(serve(goodArchive)), createWriteStream });
  });

  test('a cancel in the middle of the download', async () => {
    const cancel = new AbortController();
    const asset = getAsset(serveHalf(() => setTimeout(() => cancel.abort(), 20)));
    await assertFailsAndRecovers('cancelled', { asset, signal: cancel.signal });
  });

  test('a cancel before the start asks for nothing', async () => {
    const dataDirectory = createDataDirectory();
    await assert.rejects(installOpenCodeBinary({ dataDirectory, asset: getAsset(serve(goodArchive)), signal: AbortSignal.abort() }), { kind: 'cancelled' });
    assert.deepEqual(requested, []);
  });
});
