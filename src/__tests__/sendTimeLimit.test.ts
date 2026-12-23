/**
 * The two moments of a send tool's call (`utils/sendTimeLimit.ts`). What a batch, a file and an answer do at them:
 * `messageSendService.test.ts`, `schedulerMcp.test.ts`, `telegramAnswerSink.test.ts`.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getSendTimeLimits } from '../utils/sendTimeLimit';

test('sending stops 25 s before the client gives up and the answer is due 5 s before, for both waits a real client has; a shorter wait scales them down', () => {
  assert.deepEqual(getSendTimeLimits(60_000), { stopSendingAtMs: 35_000, answerDueAtMs: 55_000 });
  assert.deepEqual(getSendTimeLimits(290_000), { stopSendingAtMs: 265_000, answerDueAtMs: 285_000 });
  assert.deepEqual(getSendTimeLimits(6_000), { stopSendingAtMs: 3_500, answerDueAtMs: 5_500 });
});
