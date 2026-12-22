/**
 * @description `connectors/telegram/bootTelegramCall.ts`: a Bot API call the bot makes while it starts. One dropped connection must not
 * stop the bot (TGC-95: the first `getMe` after an update met ECONNRESET, the process exited and was down for about a minute): a network
 * failure, a 429 and a 5xx are tried again after a growing pause; a refused token (401 / 404) stops at once with a message that names the
 * setting to fix; any other answer is final and rethrown as before.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  BotTokenRefusedError,
  bootRetryInitialDelayMs,
  bootRetryMaxDelayMs,
  callTelegramAtBoot,
} from '../connectors/telegram/bootTelegramCall';

function createBotApiError(code: number, description: string, retryAfterSec?: number): Error {
  return Object.assign(new Error(`${code}: ${description}`), {
    response: { error_code: code, description, ...(retryAfterSec === undefined ? {} : { parameters: { retry_after: retryAfterSec } }) },
  });
}

function createConnectionReset(): Error {
  return Object.assign(new Error('request to https://api.telegram.org/bot123:[REDACTED]/getMe failed, reason: read ECONNRESET'), {
    name: 'FetchError',
    code: 'ECONNRESET',
  });
}

/** A call that fails with each of `failures` in turn, then answers `answer`; counts its attempts. */
function createScriptedCall<T>(failures: unknown[], answer: T): { call: () => Promise<T>; getAttempts: () => number } {
  let attempts = 0;
  return {
    call: async () => {
      const failure = failures[attempts];
      attempts += 1;
      if (failure !== undefined) throw failure;
      return answer;
    },
    getAttempts: () => attempts,
  };
}

function createDeps(): { sleep: (ms: number) => Promise<void>; log: (line: string) => void; sleeps: number[]; lines: string[] } {
  const sleeps: number[] = [];
  const lines: string[] = [];
  return {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (line) => {
      lines.push(line);
    },
    sleeps,
    lines,
  };
}

describe('callTelegramAtBoot', () => {
  it('TGC-95: the first getMe meets a dropped connection, the second answers — the bot starts instead of exiting', async () => {
    const deps = createDeps();
    const getMe = createScriptedCall([createConnectionReset()], { id: 1, username: 'example_bot' });
    const botInfo = await callTelegramAtBoot('getMe', getMe.call, deps);
    assert.deepEqual(botInfo, { id: 1, username: 'example_bot' });
    assert.equal(getMe.getAttempts(), 2);
    assert.deepEqual(deps.sleeps, [bootRetryInitialDelayMs]);
    assert.equal(deps.lines.length, 1);
    assert.match(deps.lines[0], /getMe.*ECONNRESET.*retrying in 1 s/);
  });

  it('a network that stays down is tried again and again, each pause twice the one before, up to the cap', async () => {
    const deps = createDeps();
    const failures = Array.from({ length: 8 }, createConnectionReset);
    const call = createScriptedCall(failures, true);
    assert.equal(await callTelegramAtBoot('setMyCommands', call.call, deps), true);
    assert.equal(call.getAttempts(), 9);
    assert.deepEqual(deps.sleeps, [1_000, 2_000, 4_000, 8_000, 16_000, bootRetryMaxDelayMs, bootRetryMaxDelayMs, bootRetryMaxDelayMs]);
  });

  it('a 5xx and a 429 are Telegram asking to come back later: tried again; a 429 waits at least the retry_after it names', async () => {
    const deps = createDeps();
    const call = createScriptedCall([createBotApiError(502, 'Bad Gateway'), createBotApiError(429, 'Too Many Requests: retry after 7', 7)], true);
    assert.equal(await callTelegramAtBoot('getMe', call.call, deps), true);
    assert.deepEqual(deps.sleeps, [1_000, 7_000]);
  });

  for (const [code, description] of [[401, 'Unauthorized'], [404, 'Not Found']] as const) {
    it(`a refused token (${code}) stops at once, never tried again, with a message that names the setting to fix`, async () => {
      const deps = createDeps();
      const call = createScriptedCall([createBotApiError(code, description)], true);
      await assert.rejects(callTelegramAtBoot('getMe', call.call, deps), (error: unknown) => {
        assert.ok(error instanceof BotTokenRefusedError);
        assert.match(error.message, /TELEGRAM_BOT_TOKEN/);
        assert.match(error.message, new RegExp(`${code}`));
        return true;
      });
      assert.equal(call.getAttempts(), 1);
      assert.deepEqual(deps.sleeps, []);
    });
  }

  it('any other answer is final and comes back as it was: a 400 (a command menu Telegram refuses), a bug of ours', async () => {
    for (const failure of [createBotApiError(400, 'Bad Request: BOT_COMMAND_INVALID'), new TypeError('x is not a function')]) {
      const deps = createDeps();
      const call = createScriptedCall([failure], true);
      await assert.rejects(callTelegramAtBoot('setMyCommands', call.call, deps), (error: unknown) => error === failure);
      assert.equal(call.getAttempts(), 1);
      assert.deepEqual(deps.sleeps, []);
    }
  });
});

describe('the boot wiring in bot.ts', () => {
  const botSource = readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');

  it('every Bot API call made before polling goes through callTelegramAtBoot: getMe, the command menu and the webhook reset of launch', () => {
    assert.match(botSource, /callTelegramAtBoot\('getMe', \(\) => bot\.telegram\.getMe\(\)\)/);
    assert.match(botSource, /callTelegramAtBoot\('setMyCommands', \(\) => bot\.telegram\.setMyCommands\(COMMANDS_MENU\)\)/);
    assert.match(botSource, /callTelegramAtBoot\('deleteWebhook', \(\) => bot\.telegram\.deleteWebhook\(/);
  });

  it('the getMe answer is handed to Telegraf, so launch does not ask for it again outside the retry', () => {
    assert.match(botSource, /bot\.botInfo = botInfo;/);
  });
});
