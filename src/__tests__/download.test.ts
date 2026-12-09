/**
 * @description The voice-download path must survive a flaky link: a transient
 * stall (timeout / 5xx / reset) should recover automatically on a retry so the
 * user never has to re-send the voice note, while a permanent failure (4xx)
 * must fail fast. These tests drive the real `downloadFile` against a local
 * HTTP server whose behaviour we script per-attempt.
 */

import { test, before, after, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { Telegram } from 'telegraf';
import {
  downloadFile,
  DownloadError,
  checkIsRetryableDownloadError,
  getLocalBotApiFilePath,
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
// Such a server answers `getFile` with the ABSOLUTE path of the file on its own disk (the path holds the bot token), and
// telegraf's `getFileLink` turns that into a `file:` link. The plain-words reply the bot builds from these failures is
// `localBotApiFile.test.ts`'s; the whole voice / file path is `telegramLocalBotApiE2e.test.ts`'s.

/** A file as a `--local` server keeps it: under a folder named after the bot token, which must never be echoed. */
async function createLocalServerFile(bytes: string): Promise<{ filePath: string; tokenDir: string }> {
  // A space in the server's folder: the link carries it percent-encoded.
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dl local api '));
  localServerDirs.push(workDir);
  const tokenDir = '1000000001~SECRET-token-part';
  const filePath = path.join(workDir, tokenDir, 'voice', 'file_7.oga');
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, bytes);
  return { filePath, tokenDir };
}

/** A local Bot API server's address, as `TELEGRAM_API_ROOT` names it. */
const localApiRoot = 'http://127.0.0.1:8081';

/**
 * The link the real telegraf's `getFileLink` makes of a `getFile` answer, by this process's path rules — no request is sent, the
 * answer is given. For an absolute `file_path` it is the API root with the port dropped, the path set and the protocol switched
 * to `file:` — so it keeps the root's host (`file://127.0.0.1/…`), which Node's own `fileURLToPath` refuses.
 */
async function getTelegrafFileLink(filePath: string, apiRoot = localApiRoot): Promise<string> {
  const telegram = new Telegram('1000000001:fake-token-for-the-link', { apiRoot });
  const link = await telegram.getFileLink({ file_id: 'file-id', file_unique_id: 'file-unique-id', file_path: filePath });
  return link.toString();
}

async function checkIsPresent(filePath: string): Promise<boolean> {
  return fsp.stat(filePath).then(() => true, () => false);
}

test('a file: link of a --local Bot API server is copied from the local disk, and the server keeps its file', async () => {
  const { filePath } = await createLocalServerFile('local-voice-bytes');
  const dest = tmpPath();
  await downloadFile(await getTelegrafFileLink(filePath), dest);
  assert.equal(await fsp.readFile(dest, 'utf-8'), 'local-voice-bytes');
  assert.equal(await fsp.readFile(filePath, 'utf-8'), 'local-voice-bytes', 'the server\'s own file is left where it is');
  await fsp.unlink(dest).catch(() => {});
});

test('a file: link this machine cannot see fails at once, as a local-file failure that names neither the path nor the token', async () => {
  const { filePath, tokenDir } = await createLocalServerFile('gone');
  await fsp.unlink(filePath);
  const dest = tmpPath();
  const link = await getTelegrafFileLink(filePath);
  let retries = 0;
  await assert.rejects(
    () => downloadFile(link, dest, { retries: 2, onRetry: () => { retries++; } }),
    (err: unknown) => {
      assert.ok(err instanceof DownloadError, `a DownloadError, got ${err instanceof Error ? `${err.name}: ${err.message}` : typeof err}`);
      assert.equal(err.retryable, false);
      assert.equal(err.localFileFailure, 'missing');
      assert.ok(!err.message.includes(tokenDir) && !err.message.includes(filePath), `no path in «${err.message}»`);
      return true;
    },
  );
  assert.equal(retries, 0, 'a file that is not there is not there on a retry either');
  assert.equal(await checkIsPresent(dest), false, 'nothing is left at the destination');
});

test('a local read failure is classified by its errno code', () => {
  assert.equal(getLocalFileFailure('ENOENT'), 'missing');
  assert.equal(getLocalFileFailure('ENOTDIR'), 'missing');
  assert.equal(getLocalFileFailure('EACCES'), 'noAccess');
  assert.equal(getLocalFileFailure('EPERM'), 'noAccess');
  assert.equal(getLocalFileFailure('EIO'), 'unreadable');
  assert.equal(getLocalFileFailure(undefined), 'unreadable');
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

test('a destination the bot cannot write to fails the download, never the whole bot', async () => {
  // The folder is missing: the write fails at once, long before the answer comes. The voice's temp folder was `/tmp` for every
  // platform, and on Windows that is `<drive>:\tmp`, which is usually not there.
  handlers = [(_req, res) => { setTimeout(() => { res.statusCode = 200; res.end('late bytes'); }, 200); }];
  const dest = path.join(os.tmpdir(), `dl_no_such_dir_${process.pid}`, 'voice.ogg');
  await assert.rejects(
    () => downloadFile(`${baseUrl}/f`, dest, { retries: 2 }),
    (err: unknown) => err instanceof DownloadError && err.retryable === false && /^Write failed: .*ENOENT/.test(err.message),
  );
});

// ─── on Windows ──────────────────────────────────────────────────────────────
// Telegraf tells a local path from a relative one with Node's `path.isAbsolute`, which follows the platform. These tests give it
// Windows' rules (`path.win32`) and read our path by Windows' rules, so they hold on any machine; the cross-platform workflow also
// runs this whole file on a real Windows runner, where the copies above read `C:\…` paths.

/** `run` with Node's own `path.isAbsolute` following Windows' rules, as in a bot on Windows (telegraf reads it at call time). */
async function withWindowsPathRules<Value>(run: () => Promise<Value>): Promise<Value> {
  const nodePath: typeof path = createRequire(__filename)('path');
  const isAbsoluteMock = mock.method(nodePath, 'isAbsolute', path.win32.isAbsolute);
  try {
    return await run();
  } finally {
    isAbsoluteMock.mock.restore();
  }
}

test('on Windows, a file of api.telegram.org still gets an https link: its relative path never becomes a file: link', async () => {
  for (const filePath of ['voice/file_12.oga', 'documents/file_3.pdf', 'photos/file_1.jpg', 'video_notes/file_4.mp4']) {
    const link = await withWindowsPathRules(() => getTelegrafFileLink(filePath, 'https://api.telegram.org'));
    assert.equal(new URL(link).protocol, 'https:', link);
    assert.ok(link.endsWith(`/${filePath}`), link);
  }
});

test('on Windows, a --local server names a drive path, and the bot reads exactly that path', async () => {
  const serverPath = 'C:\\Users\\Пользователь\\telegram-bot-api\\1000000001~SECRET-token-part\\voice\\file_12.oga';
  const link = await withWindowsPathRules(() => getTelegrafFileLink(serverPath));
  assert.equal(new URL(link).protocol, 'file:', link);
  assert.equal(getLocalBotApiFilePath(new URL(link), { isWindows: true }), serverPath);
});
