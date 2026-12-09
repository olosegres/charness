/**
 * @description Where the bytes of a Telegram file are: a `--local` Bot API server answers `getFile` with the ABSOLUTE path of
 * the file on its own disk, which the bot reads exactly as named; any other answer is a relative path behind telegraf's https
 * link. The path never travels through a link: telegraf's `file:` link percent-decodes back into ANOTHER path when the
 * server's folder or the file's name holds a `%`. The copy itself, its failures and its time limit are `download.test.ts`'s;
 * the whole voice / file path through a `--local` server is `telegramLocalBotApiE2e.test.ts`'s.
 *
 * The Windows tests give Node's own `path.isAbsolute` Windows' rules, the rules both this module and telegraf read at call time,
 * so they hold on any machine; the cross-platform workflow also runs this file on a real Windows runner.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, mock, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { Telegram } from 'telegraf';
import type { File } from 'telegraf/typings/core/types/typegram';
import { fetchTelegramFile, getTelegramFileSource } from '../connectors/telegram/telegramFileSource';

const botToken = '1000000001:fake-token-for-the-link';
const fileId = 'file-id';

/** The folders the tests create: removed when the file ends. */
const createdDirs: string[] = [];

after(async () => {
  await Promise.all(createdDirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

/** A telegraf client whose `getFile` answers `filePath` — no request is sent. */
function createTelegram(filePath: string, apiRoot: string): Telegram {
  const telegram = new Telegram(botToken, { apiRoot });
  const file: File = { file_id: fileId, file_unique_id: 'file-unique-id', file_path: filePath };
  mock.method(telegram, 'getFile', async () => file);
  return telegram;
}

/** `run` with Node's own `path.isAbsolute` following Windows' rules, as in a bot on Windows. */
async function withWindowsPathRules<Value>(run: () => Promise<Value>): Promise<Value> {
  const nodePath: typeof path = createRequire(__filename)('path');
  const isAbsoluteMock = mock.method(nodePath, 'isAbsolute', path.win32.isAbsolute);
  try {
    return await run();
  } finally {
    isAbsoluteMock.mock.restore();
  }
}

test('a --local server\'s absolute path is the source as it is: a space, a % and a percent-escape look-alike stay exactly as named', async () => {
  const serverPath = '/srv/telegram bot api 100%25/1000000001~SECRET-token-part/documents/report%20Q4 50%.pdf';
  const source = await getTelegramFileSource(createTelegram(serverPath, 'http://127.0.0.1:8081'), fileId);
  assert.deepEqual(source, { kind: 'localPath', filePath: serverPath });
});

test('a relative path of api.telegram.org is the https link telegraf builds', async () => {
  const source = await getTelegramFileSource(createTelegram('voice/file_12.oga', 'https://api.telegram.org'), fileId);
  assert.deepEqual(source, { kind: 'link', link: `https://api.telegram.org/file/bot${botToken}/voice/file_12.oga` });
});

test('a --local server\'s file is fetched from the exact path it named, even where a link would decode it into another one', async () => {
  const serverDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tg source 100%25 '));
  createdDirs.push(serverDir);
  const serverPath = path.join(serverDir, 'report%20Q4.pdf');
  await fsp.writeFile(serverPath, 'the exact file');
  // What a decoded link would read instead: a sibling the bot must not pick up.
  await fsp.writeFile(path.join(serverDir, 'report Q4.pdf'), 'a sibling file');
  const destPath = path.join(serverDir, 'copy.pdf');
  await fetchTelegramFile(await getTelegramFileSource(createTelegram(serverPath, 'http://127.0.0.1:8081'), fileId), destPath, {});
  assert.equal(await fsp.readFile(destPath, 'utf-8'), 'the exact file');
});

test('on Windows, a file of api.telegram.org still gets an https link: its relative path never becomes a local path', async () => {
  for (const filePath of ['voice/file_12.oga', 'documents/file_3.pdf', 'photos/file_1.jpg', 'video_notes/file_4.mp4']) {
    const source = await withWindowsPathRules(() => getTelegramFileSource(createTelegram(filePath, 'https://api.telegram.org'), fileId));
    assert.deepEqual(source, { kind: 'link', link: `https://api.telegram.org/file/bot${botToken}/${filePath}` });
  }
});

test('on Windows, a --local server names a drive path, and the bot reads exactly that path', async () => {
  const serverPath = 'C:\\Users\\Пользователь\\telegram-bot-api\\1000000001~SECRET-token-part\\voice\\file_12.oga';
  const source = await withWindowsPathRules(() => getTelegramFileSource(createTelegram(serverPath, 'http://127.0.0.1:8081'), fileId));
  assert.deepEqual(source, { kind: 'localPath', filePath: serverPath });
});
