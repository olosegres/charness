/**
 * @description The voice-download path must survive a flaky link: a transient
 * stall (timeout / 5xx / reset) should recover automatically on a retry so the
 * user never has to re-send the voice note, while a permanent failure (4xx)
 * must fail fast. These tests drive the real `downloadFile` against a local
 * HTTP server whose behaviour we script per-attempt.
 */

import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { execFileSync } from 'child_process';
import { promises as fsp, openSync, closeSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
  copyLocalBotApiFile,
  createPrivateDownloadFolder,
  downloadFile,
  DownloadError,
  checkIsRetryableDownloadError,
  getLocalFileFailure,
} from '../utils/download';

// A scriptable server: each connection consumes the next handler from a queue.
let server: http.Server;
let baseUrl = '';
let handlers: Array<(req: http.IncomingMessage, res: http.ServerResponse) => void> = [];

before(async () => {
  server = http.createServer((req, res) => {
    const handler = handlers.shift();
    if (!handler) {
      res.statusCode = 500;
      res.end('no handler queued');
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
});

/** The "server disks" the local-mode tests create: removed when the file ends. */
const localServerDirs: string[] = [];

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all(localServerDirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

function tmpPath(): string {
  return path.join(os.tmpdir(), `dl_test_${process.pid}_${Math.random().toString(36).slice(2)}.bin`);
}

const ok = (body: string) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.statusCode = 200;
  res.end(body);
};

test('classifier: timeouts and 5xx/429 are retryable, 4xx and unknown are not', () => {
  assert.equal(checkIsRetryableDownloadError(new DownloadError('boom', { retryable: true })), true);
  assert.equal(checkIsRetryableDownloadError(new DownloadError('nope', { retryable: false })), false);
  assert.equal(checkIsRetryableDownloadError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true);
  assert.equal(checkIsRetryableDownloadError(new Error('socket hang up')), true);
  assert.equal(checkIsRetryableDownloadError(new Error('totally unknown')), false);
});

test('succeeds on the first attempt and writes the body', async () => {
  handlers = [ok('hello-voice')];
  const dest = tmpPath();
  await downloadFile(`${baseUrl}/f`, dest, { retries: 2 });
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'hello-voice');
  await fsp.unlink(dest).catch(() => {});
});

test('recovers on the SECOND attempt after a transient 503', async () => {
  let attempts = 0;
  handlers = [
    (_req, res) => { attempts++; res.statusCode = 503; res.end('try later'); },
    (_req, res) => { attempts++; res.statusCode = 200; res.end('recovered'); },
  ];
  const dest = tmpPath();
  await downloadFile(`${baseUrl}/f`, dest, { retries: 2 });
  assert.equal(attempts, 2);
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'recovered');
  await fsp.unlink(dest).catch(() => {});
});

test('recovers after a per-attempt TIMEOUT (the original symptom)', async () => {
  let attempts = 0;
  handlers = [
    // First attempt: never respond → forces the socket timeout to fire.
    (_req, _res) => { attempts++; /* hang */ },
    (_req, res) => { attempts++; res.statusCode = 200; res.end('after-timeout'); },
  ];
  const dest = tmpPath();
  await downloadFile(`${baseUrl}/f`, dest, { retries: 2, timeoutMs: 300 });
  assert.equal(attempts, 2);
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'after-timeout');
  await fsp.unlink(dest).catch(() => {});
});

test('fails FAST on a 4xx without retrying', async () => {
  let attempts = 0;
  handlers = [
    (_req, res) => { attempts++; res.statusCode = 404; res.end('nope'); },
    ok('should-not-be-reached'),
  ];
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile(`${baseUrl}/f`, dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.statusCode === 404 && err.retryable === false,
  );
  assert.equal(attempts, 1); // no retry burned on a permanent error
});

test('gives up after exhausting retries and reports the last error', async () => {
  let attempts = 0;
  const fail = (_req: http.IncomingMessage, res: http.ServerResponse) => { attempts++; res.statusCode = 500; res.end('down'); };
  handlers = [fail, fail, fail];
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile(`${baseUrl}/f`, dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.statusCode === 500,
  );
  assert.equal(attempts, 3); // initial + 2 retries
});

/** Sends the head and half of the body it promised, then closes the connection. */
const cutMidBody = (isLengthNamed: boolean, onAttempt: () => void) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
  onAttempt();
  res.writeHead(200, isLengthNamed ? { 'content-length': '20' } : {});
  res.write('half-a-bod', () => { setTimeout(() => res.socket?.end(), 50); });
};

// A download that never settles is the bug itself: each of these ends by its own limit instead of holding the file.
for (const isLengthNamed of [true, false]) {
  const bodyKind = isLengthNamed ? 'of a named length' : 'sent in chunks';
  test(`a body ${bodyKind} cut in the middle is tried again, and the whole file is saved`, { timeout: 10_000 }, async () => {
    let cutCount = 0;
    handlers = [cutMidBody(isLengthNamed, () => { cutCount++; }), ok('the-whole-file')];
    const dest = tmpPath();
    await downloadFile(`${baseUrl}/f`, dest, { retries: 2, timeoutMs: 1_000 });
    assert.equal(cutCount, 1);
    assert.equal(await fsp.readFile(dest, 'utf-8'), 'the-whole-file');
    await fsp.unlink(dest);
  });
}

test('a body cut in the middle on every attempt fails the download, and the half that came is not left behind', { timeout: 10_000 }, async () => {
  let cutCount = 0;
  const cut = cutMidBody(true, () => { cutCount++; });
  handlers = [cut, cut];
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile(`${baseUrl}/f`, dest, { retries: 1, timeoutMs: 1_000 }),
    (err: unknown) => err instanceof DownloadError && err.retryable && /cut/.test(err.message),
  );
  assert.equal(cutCount, 2);
  await assert.rejects(() => fsp.stat(dest), { code: 'ENOENT' });
});

test('a body that stops coming in the middle, the connection still open, is a timeout and is tried again', { timeout: 10_000 }, async () => {
  const errors: string[] = [];
  handlers = [(_req, res) => { res.writeHead(200, { 'content-length': '20' }); res.write('half-a-bod'); }, ok('after-the-stall')];
  const dest = tmpPath();
  await downloadFile(`${baseUrl}/f`, dest, { retries: 1, timeoutMs: 300, onRetry: (_attempt, err) => { errors.push(err.message); } });
  assert.deepEqual(errors, ['Download timed out after 300ms']);
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'after-the-stall');
  await fsp.unlink(dest);
});

test('fires onRetry once per retry with increasing backoff', async () => {
  handlers = [
    (_req, res) => { res.statusCode = 500; res.end('x'); },
    ok('done'),
  ];
  const seen: number[] = [];
  const dest = tmpPath();
  await downloadFile(`${baseUrl}/f`, dest, {
    retries: 2,
    onRetry: (_attempt, _err, delayMs) => seen.push(delayMs),
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0] >= 500, `expected backoff >= 500ms, got ${seen[0]}`);
  await fsp.unlink(dest).catch(() => {});
});

// ─── a Bot API server run with `--local` ─────────────────────────────────────
// Such a server answers `getFile` with the ABSOLUTE path of the file on its own disk (the path holds the bot token); the
// Telegram side hands that path to `copyLocalBotApiFile` as it is (`telegramFileSource.test.ts`), never through a link. The
// plain-words reply the bot builds from these failures is `localBotApiFile.test.ts`'s; the whole voice / file path is
// `telegramLocalBotApiE2e.test.ts`'s.

/**
 * A file as a `--local` server keeps it: under a folder named after the bot token, which must never be echoed. The folder and
 * the file carry what a link would mangle — a space, a `%` and a percent-escape look-alike — and must be read exactly as named.
 */
async function createLocalServerFile(bytes: string, fileName = 'report%20Q4 50%.oga'): Promise<{ filePath: string; tokenDir: string }> {
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl local api 100%25 '));
  localServerDirs.push(workDir);
  const tokenDir = '1000000001~SECRET-token-part';
  const filePath = path.join(workDir, tokenDir, 'documents', fileName);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, bytes);
  return { filePath, tokenDir };
}

async function checkIsPresent(filePath: string): Promise<boolean> {
  return fsp.stat(filePath).then(() => true, () => false);
}

/** Asserts a {@link DownloadError} of a local read: final, of `failure`, naming neither the path nor the token. */
function assertLocalReadFailure(err: unknown, failure: string, filePath: string, tokenDir: string): true {
  assert.ok(err instanceof DownloadError, `a DownloadError, got ${err instanceof Error ? `${err.name}: ${err.message}` : typeof err}`);
  assert.equal(err.retryable, false);
  assert.equal(err.localFileFailure, failure);
  assert.ok(!err.message.includes(tokenDir) && !err.message.includes(filePath), `no path in «${err.message}»`);
  return true;
}

test('a --local server\'s file is copied from the local disk by its exact path, and the server keeps its file', async () => {
  const { filePath } = await createLocalServerFile('local-document-bytes');
  const dest = tmpPath();
  await copyLocalBotApiFile(filePath, dest);
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'local-document-bytes');
  assert.equal(await fsp.readFile(filePath, 'utf-8'), 'local-document-bytes', 'the server\'s own file is left where it is');
  await fsp.unlink(dest).catch(() => {});
});

test('a --local server\'s file this machine cannot see fails at once, as a local-file failure that names neither the path nor the token', async () => {
  const { filePath, tokenDir } = await createLocalServerFile('gone');
  await fsp.unlink(filePath);
  const dest = tmpPath();
  await assert.rejects(() => copyLocalBotApiFile(filePath, dest), (err: unknown) => assertLocalReadFailure(err, 'missing', filePath, tokenDir));
  assert.equal(await checkIsPresent(dest), false, 'nothing is left at the destination');
});

/** A FIFO stands in for a file on a network mount: its reader gets bytes only as the test writes them. */
const fifoSkip = process.platform === 'win32' ? 'a FIFO stands in for the network mount; Windows has none' : false;

async function createServerFifo(name: string): Promise<{ filePath: string; tokenDir: string }> {
  const { filePath, tokenDir } = await createLocalServerFile('placeholder', name);
  await fsp.unlink(filePath);
  execFileSync('mkfifo', [filePath]);
  return { filePath, tokenDir };
}

function waitMs(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

test('a local copy that stalls (a dead network or Docker mount) gives up after the idle limit, and refuses the next one at once while that read is stuck', { skip: fifoSkip }, async () => {
  // Opening a FIFO for reading blocks until something opens it for writing: the read never starts, as on a dead mount. A blocked
  // read holds one of Node's few thread-pool threads until it returns; a second stalled copy would hold another.
  const { filePath, tokenDir } = await createServerFifo('stalled.oga');
  const { filePath: healthyPath } = await createLocalServerFile('healthy bytes', 'healthy.oga');
  const dest = tmpPath();
  const idleLimitMs = 300;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => copyLocalBotApiFile(filePath, dest, { timeoutMs: idleLimitMs }),
      (err: unknown) => assertLocalReadFailure(err, 'unreadable', filePath, tokenDir) && /nothing came for 300ms/.test((err as Error).message),
    );
    assert.ok(Date.now() - startedAt < idleLimitMs + 2_000, `gave up in ${Date.now() - startedAt}ms`);
    assert.equal(await checkIsPresent(dest), false, 'nothing is left at the destination');

    const refusedDest = tmpPath();
    const refusedAt = Date.now();
    await assert.rejects(
      () => copyLocalBotApiFile(healthyPath, refusedDest, { timeoutMs: idleLimitMs }),
      (err: unknown) => assertLocalReadFailure(err, 'unreadable', healthyPath, tokenDir) && /still stuck/.test((err as Error).message),
    );
    assert.ok(Date.now() - refusedAt < idleLimitMs, `refused at once, took ${Date.now() - refusedAt}ms`);
    assert.equal(await checkIsPresent(refusedDest), false, 'the refused copy opened nothing');
  } finally {
    // Let the blocked open finish (a read-write open of a FIFO never blocks), so nothing hangs past the test.
    closeSync(openSync(filePath, 'r+'));
  }

  // The stuck read returned: local copies work again.
  const recoveredDest = tmpPath();
  const recoveryDeadline = Date.now() + 2_000;
  let lastError: unknown = null;
  for (let isCopied = false; !isCopied && Date.now() < recoveryDeadline;) {
    try {
      await copyLocalBotApiFile(healthyPath, recoveredDest, { timeoutMs: idleLimitMs });
      isCopied = true;
    } catch (err) {
      lastError = err;
      await waitMs(50);
    }
  }
  assert.equal(await fsp.readFile(recoveredDest, 'utf-8').catch(() => `not copied: ${lastError instanceof Error ? lastError.message : 'no error'}`), 'healthy bytes');
  await fsp.unlink(recoveredDest).catch(() => {});
});

test('a local copy that keeps moving is not cut off, however long the whole file takes', { skip: fifoSkip }, async () => {
  // A slow mount: a chunk every 100 ms, 8 chunks, so the whole copy takes ~800 ms against an idle limit of 300 ms.
  const { filePath } = await createServerFifo('slow.oga');
  const dest = tmpPath();
  const chunk = 'x'.repeat(1024);
  const chunkCount = 8;
  const writeSlowly = async (): Promise<void> => {
    const writer = await fsp.open(filePath, 'w');
    try {
      for (let index = 0; index < chunkCount; index++) {
        await writer.write(chunk);
        await waitMs(100);
      }
    } finally {
      await writer.close();
    }
  };
  const startedAt = Date.now();
  await Promise.all([copyLocalBotApiFile(filePath, dest, { timeoutMs: 300 }), writeSlowly()]);
  assert.ok(Date.now() - startedAt > 300, `the copy outlasted the idle limit (${Date.now() - startedAt}ms), or it proves nothing`);
  assert.equal(await fsp.readFile(dest, 'utf-8'), chunk.repeat(chunkCount));
  await fsp.unlink(dest).catch(() => {});
});

test('a local copy whose destination cannot be written is a write failure, never a failure to read the server\'s file', async () => {
  // A read failure tells the user to fix the server's folder; here the bot's own folder is at fault.
  const { filePath } = await createLocalServerFile('fine bytes');
  const dest = path.join(os.tmpdir(), `dl_no_such_dir_${process.pid}`, 'copy.oga');
  await assert.rejects(
    () => copyLocalBotApiFile(filePath, dest),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && err.localFileFailure === undefined && err.message === 'Write failed: ENOENT',
  );
});

test('a private download folder is made inside the given folder, readable by the bot\'s user only', async () => {
  const folder = await createPrivateDownloadFolder(path.join(os.tmpdir(), 'dl-private-'));
  localServerDirs.push(folder);
  assert.equal(path.dirname(folder), os.tmpdir());
  if (process.platform !== 'win32') assert.equal((await fsp.stat(folder)).mode & 0o777, 0o700);
});

test('a private download folder that cannot be made is a write failure naming its errno code only', async () => {
  const missingParent = path.join(os.tmpdir(), `dl_no_such_parent_${process.pid}`);
  await assert.rejects(
    () => createPrivateDownloadFolder(path.join(missingParent, 'voice-')),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && err.message === 'Write failed: ENOENT',
  );
});

test('a local read failure is classified by its errno code', () => {
  assert.equal(getLocalFileFailure('ENOENT'), 'missing');
  assert.equal(getLocalFileFailure('ENOTDIR'), 'missing');
  assert.equal(getLocalFileFailure('EACCES'), 'noAccess');
  assert.equal(getLocalFileFailure('EPERM'), 'noAccess');
  assert.equal(getLocalFileFailure('EIO'), 'unreadable');
  assert.equal(getLocalFileFailure(undefined), 'unreadable');
});

test('a file: link is refused like any other non-http link: a download never reads the local disk', async () => {
  const { filePath } = await createLocalServerFile('a local secret');
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile(pathToFileURL(filePath).toString(), dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && err.localFileFailure === undefined && /file:/.test(err.message),
  );
  assert.equal(await checkIsPresent(dest), false, 'the local file was not copied');
});

test('a link of another protocol is refused at once, before anything is written', async () => {
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile('ftp://files.example.com/voice.oga', dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && /ftp:/.test(err.message),
  );
  assert.equal(await checkIsPresent(dest), false, 'no empty file (and no open write stream) is left behind');
});

test('a redirect never leads to the local disk', async () => {
  const { filePath } = await createLocalServerFile('a local secret');
  handlers = [(_req, res) => { res.statusCode = 302; res.setHeader('location', pathToFileURL(filePath).toString()); res.end(); }];
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile(`${baseUrl}/f`, dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && err.localFileFailure === undefined,
  );
  assert.equal(await checkIsPresent(dest), false, 'the local file was not copied');
});

test('a relative redirect is followed from the link it came from', async () => {
  handlers = [
    (_req, res) => { res.statusCode = 302; res.setHeader('location', '/moved'); res.end(); },
    (req, res) => { res.statusCode = 200; res.end(`served ${req.url}`); },
  ];
  const dest = tmpPath();
  await downloadFile(`${baseUrl}/f`, dest, { retries: 0 });
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'served /moved');
  await fsp.unlink(dest).catch(() => {});
});

test('a redirect loop is reported without the link, which holds the bot token', async () => {
  const tokenPath = '/file/bot1000000001:SECRET-token-part/voice/file_7.oga';
  const loop = (_req: http.IncomingMessage, res: http.ServerResponse) => { res.statusCode = 302; res.setHeader('location', tokenPath); res.end(); };
  handlers = Array.from({ length: 10 }, () => loop);
  const dest = tmpPath();
  await assert.rejects(
    () => downloadFile(`${baseUrl}${tokenPath}`, dest, { retries: 0 }),
    (err: unknown) => err instanceof DownloadError && /redirects/.test(err.message) && !err.message.includes('SECRET'),
  );
  handlers = [];
});

test('a destination the bot cannot write to fails the download with its errno code only, never the whole bot', async () => {
  // The folder is missing: the write fails at once, long before the answer comes. The voice's temp folder was `/tmp` for every
  // platform, and on Windows that is `<drive>:\tmp`, which is usually not there. The answer is shown in the topic: the errno code
  // says enough, the path would show the OS user's name.
  handlers = [(_req, res) => { setTimeout(() => { res.statusCode = 200; res.end('late bytes'); }, 200); }];
  const missingFolder = `dl_no_such_dir_${process.pid}`;
  const dest = path.join(os.tmpdir(), missingFolder, 'voice.ogg');
  await assert.rejects(
    () => downloadFile(`${baseUrl}/f`, dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && err.message === 'Write failed: ENOENT',
  );
});
