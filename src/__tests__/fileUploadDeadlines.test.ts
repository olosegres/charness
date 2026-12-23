/**
 * @description The deadlines of a file upload (`connectors/telegram/fileSendGateway.ts`, `uploadRequestWatch.ts`) with REAL sockets:
 * Telegraf's own client uploads through the production agent and gateway to a loopback server that reads slowly, stops reading, or
 * drops the connection. A fake sender cannot show these bugs: Telegraf reads the whole file into memory at once, so the file's stream
 * has «ended» long before the server has a byte of it.
 *
 * The rules on fake senders (cancellation, albums, recording) are `fileSendTelegram.test.ts`'s.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Telegram } from 'telegraf';
import { createBotApiHttpAgent, wireBotApiClient } from '../connectors/telegram/botApiConnection';
import {
  createTelegramFileSendGateway,
  getTelegramResponseDeadlineMs,
  getTelegramUploadDeadlineMs,
  telegramPostUploadResponseDeadlineMs,
  telegramUploadStallLimitMs,
  type StartUploadTimer,
} from '../connectors/telegram/fileSendGateway';
import { FileSendDeliveryUnknownError, FileUploadUnfinishedError, type FileSendGateway } from '../utils/fileSendService';

/** Not a Telegram token: the loopback server accepts any path. */
const testBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const chatId = -1001111111111;
const mebibyte = 1024 * 1024;
/** A screenshot: the OS takes it whole at once. */
const photoBytes = 3 * mebibyte;
/** More than the OS takes at once: part of it waits in the process. */
const videoBytes = 24 * mebibyte;
/** The production deadlines run this many times faster here, so their proportions hold. */
const timeScale = 20;
const readTickMs = 20;
const acceptedMessageId = 4242;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fileUploadDeadlines-'));
const openDescriptors: number[] = [];

/** How the server treats the one request of a test. */
interface UploadFate {
  /** Bytes it reads per second; 0 reads nothing. */
  readBytesPerSecond: number;
  /** What it does once it has `fileBytes`. */
  end: 'answer' | 'hold' | 'reset';
  fileBytes: number;
  /** Drop the connection after this many bytes. */
  resetAfterBytes?: number;
}

let fate: UploadFate = { readBytesPerSecond: 0, end: 'hold', fileBytes: 0 };
let receivedBytes = 0;
const openSockets = new Set<net.Socket>();

const server = net.createServer((socket) => {
  const { readBytesPerSecond, end, fileBytes, resetAfterBytes } = fate;
  openSockets.add(socket);
  socket.on('error', () => {});
  socket.pause();
  const readTimer = setInterval(() => {
    const chunkBytes = Math.min(socket.readableLength, Math.ceil((readBytesPerSecond * readTickMs) / 1000));
    // A read of nothing still tells the paused socket to take more from the OS.
    const chunk: Buffer | null = socket.read(chunkBytes);
    if (readBytesPerSecond === 0 || chunk === null) return;
    receivedBytes += chunk.length;
    if (resetAfterBytes !== undefined && receivedBytes >= resetAfterBytes) {
      clearInterval(readTimer);
      socket.resetAndDestroy();
      return;
    }
    if (receivedBytes < fileBytes) return;
    clearInterval(readTimer);
    if (end === 'reset') socket.resetAndDestroy();
    if (end !== 'answer') return;
    const body = JSON.stringify({ ok: true, result: { message_id: acceptedMessageId } });
    socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
  }, readTickMs);
  socket.on('close', () => {
    clearInterval(readTimer);
    openSockets.delete(socket);
  });
});

let apiRoot = '';

before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  apiRoot = `http://127.0.0.1:${address.port}`;
});

afterEach(() => {
  for (const socket of openSockets) socket.destroy();
  for (const fd of openDescriptors.splice(0)) fs.closeSync(fd);
  receivedBytes = 0;
});

after(() => {
  server.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function createSource(sizeBytes: number) {
  const filePath = path.join(tempDir, `${sizeBytes}.bin`);
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, 1));
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
  openDescriptors.push(fd);
  return { fd, filename: 'shot.png', sizeBytes };
}

/** A timer {@link timeScale} times faster than asked, recording what was asked. */
function createScaledTimer(): { start: StartUploadTimer; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    start: (callback, delayMs) => {
      delays.push(delayMs);
      const timer = setTimeout(callback, delayMs / timeScale);
      return () => clearTimeout(timer);
    },
  };
}

/** The production gateway over Telegraf's client; every method uploads as a photo. */
function createGateway(root: string) {
  const telegram = new Telegram(testBotToken, { apiRoot: root });
  wireBotApiClient(telegram, createBotApiHttpAgent());
  const response = createScaledTimer();
  const upload = createScaledTimer();
  const stall = createScaledTimer();
  const sendPhoto: Parameters<typeof createTelegramFileSendGateway<string>>[0]['sendPhoto'] = (_target, input, _caption, signal) =>
    telegram.callApi('sendPhoto', { chat_id: chatId, photo: input }, { signal });
  const gateway: FileSendGateway<string> = createTelegramFileSendGateway<string>({
    sendPhoto,
    sendAnimation: sendPhoto,
    sendVideo: sendPhoto,
    sendDocument: sendPhoto,
    sendMediaGroup: async () => [],
    startPostUploadResponseDeadline: response.start,
    startUploadDeadline: upload.start,
    startUploadStallDeadline: stall.start,
  });
  return { gateway, response, upload, stall };
}

describe('the deadlines of a file upload', () => {
  it('a photo on a slow link that needs longer than Telegram\'s own response time is delivered, not «outcome unknown» (TGC-58)', async () => {
    const flatLimitMs = telegramPostUploadResponseDeadlineMs / timeScale;
    const uploadMs = flatLimitMs * 1.6;
    fate = { readBytesPerSecond: (photoBytes * 1000) / uploadMs, end: 'answer', fileBytes: photoBytes };
    const { gateway, response } = createGateway(apiRoot);

    const startedAtMs = Date.now();
    assert.deepEqual(await gateway.sendPhoto('topic', createSource(photoBytes)), { messageIds: [acceptedMessageId] });

    assert.ok(Date.now() - startedAtMs > flatLimitMs, 'the upload did outlast a wait that ignores the file\'s size');
    assert.deepEqual(response.delays, [getTelegramResponseDeadlineMs(photoBytes)]);
  });

  it('an upload the server stops reading ends at the stall limit as «not delivered», safe to send again (TGC-41)', async () => {
    fate = { readBytesPerSecond: 0, end: 'hold', fileBytes: videoBytes };
    const { gateway, response, upload } = createGateway(apiRoot);

    await assert.rejects(gateway.sendVideo('topic', createSource(videoBytes)), (error) => {
      assert.ok(error instanceof FileUploadUnfinishedError, String(error));
      assert.match(error.message, /the upload stalled: nothing was sent for 60000 ms; Telegram never had the whole file/);
      return true;
    });

    assert.deepEqual(upload.delays, [getTelegramUploadDeadlineMs(videoBytes)]);
    assert.ok(telegramUploadStallLimitMs < getTelegramUploadDeadlineMs(videoBytes), 'a stall ends a big upload before its size-based deadline');
    assert.deepEqual(response.delays, [], 'the wait for the answer never began: the body never left whole');
  });

  it('an upload that keeps moving is not a stall: every bit of progress starts the wait anew', async () => {
    const uploadMs = (telegramUploadStallLimitMs / timeScale) * 1.3;
    fate = { readBytesPerSecond: (videoBytes * 1000) / uploadMs, end: 'answer', fileBytes: videoBytes };
    const { gateway, stall } = createGateway(apiRoot);

    const startedAtMs = Date.now();
    assert.deepEqual(await gateway.sendVideo('topic', createSource(videoBytes)), { messageIds: [acceptedMessageId] });

    assert.ok(Date.now() - startedAtMs > telegramUploadStallLimitMs / timeScale, 'the upload outlasted one stall limit');
    assert.ok(stall.delays.length > 1, 'progress restarted the wait');
  });

  it('a connection that breaks before the whole file was sent, or never opens, is «not delivered», safe to send again', async () => {
    fate = { readBytesPerSecond: 100 * mebibyte, end: 'hold', fileBytes: videoBytes, resetAfterBytes: mebibyte };
    await assert.rejects(createGateway(apiRoot).gateway.sendVideo('topic', createSource(videoBytes)), FileUploadUnfinishedError);

    const closedServer = net.createServer();
    await new Promise<void>((resolve) => { closedServer.listen(0, '127.0.0.1', resolve); });
    const address = closedServer.address();
    assert.ok(address !== null && typeof address === 'object');
    await new Promise<void>((resolve) => { closedServer.close(() => resolve()); });
    await assert.rejects(createGateway(`http://127.0.0.1:${address.port}`).gateway.sendPhoto('topic', createSource(1000)), FileUploadUnfinishedError);
  });

  it('once the whole file was sent, silence or a broken connection leaves the outcome unknown: Telegram may have it', async () => {
    fate = { readBytesPerSecond: 100 * mebibyte, end: 'hold', fileBytes: 1000 };
    await assert.rejects(createGateway(apiRoot).gateway.sendPhoto('topic', createSource(1000)), (error) => {
      assert.ok(error instanceof FileSendDeliveryUnknownError, String(error));
      assert.match(error.message, new RegExp(`Telegram did not respond within ${getTelegramResponseDeadlineMs(1000)} ms after the file was sent`));
      return true;
    });

    receivedBytes = 0;
    fate = { readBytesPerSecond: 100 * mebibyte, end: 'reset', fileBytes: 1000 };
    await assert.rejects(createGateway(apiRoot).gateway.sendPhoto('topic', createSource(1000)), FileSendDeliveryUnknownError);
  });

  it('a cancelled call aborts an upload still on its way, although the file was already read into memory', async () => {
    fate = { readBytesPerSecond: 0, end: 'hold', fileBytes: videoBytes };
    const controller = new AbortController();
    const { gateway, stall } = createGateway(apiRoot);
    const send = gateway.sendVideo('topic', createSource(videoBytes), undefined, controller.signal);
    setTimeout(() => controller.abort(), 300);

    await assert.rejects(send, { name: 'AbortError' });
    assert.ok(stall.delays.length > 0);
  });
});
