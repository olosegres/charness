/**
 * @description `createOpenCodeMessageId`: the id the bot posts every prompt with (a note too) must have OpenCode's ascending shape
 * (`msg_` + 12 hex digits of `ms · 4096 + counter` + 14 base62 characters), sort after every id made before it, and never sort before
 * the newest id the session has shown — a server clock ahead of the bot's would otherwise put the prompt before messages it follows.
 * How the watch uses the id is `midTurnAnswerWatch.test.ts` (OpenCode adapter) and `midTurnAnswerReminderOpenCodeE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { checkIsOpenCodeMessageId, createOpenCodeMessageId } from '../utils/openCodeMessageId';
import { createServerOpenCodeMessageId } from './openCodeServerMessageId';

const openCodeIdRe = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const fixedNowMs = 1_800_000_000_000;

describe('createOpenCodeMessageId', () => {
  it('has OpenCode\'s shape, its time part is ms · 4096 + a counter, and ids made in one millisecond still ascend', () => {
    const first = createOpenCodeMessageId(null, fixedNowMs);
    const second = createOpenCodeMessageId(null, fixedNowMs);
    assert.match(first, openCodeIdRe);
    assert.ok(second > first, 'the counter orders ids of the same millisecond');
    const timePart = BigInt(`0x${first.slice(4, 16)}`);
    assert.equal(timePart, (BigInt(fixedNowMs) * 4096n) % (1n << 48n), 'the first id made: the millisecond, counter 0, 48 bits');
    assert.ok(createOpenCodeMessageId(null, fixedNowMs + 1) > second, 'a later millisecond sorts later');
  });

  it('never sorts before the newest id the session showed (a server clock ahead of the bot\'s); an id of another shape is no bound', () => {
    const serverId = createServerOpenCodeMessageId(fixedNowMs + 60_000);
    const id = createOpenCodeMessageId(serverId, fixedNowMs);
    assert.match(id, openCodeIdRe);
    assert.ok(id > serverId);
    assert.match(createOpenCodeMessageId('msg_OC-2_b', fixedNowMs), openCodeIdRe);
  });

  it('ids made one after another always ascend — also while one future id bumps them all (they never fall back to the random suffix)', () => {
    const futureServerId = createServerOpenCodeMessageId(fixedNowMs + 3_600_000);
    const ids = Array.from({ length: 20 }, () => createOpenCodeMessageId(futureServerId, fixedNowMs + 1));
    for (let index = 1; index < ids.length; index += 1) {
      assert.ok(ids[index].slice(4, 16) > ids[index - 1].slice(4, 16), `time part ${index} after ${index - 1}`);
    }
    assert.ok(ids[0] > futureServerId);
  });

  it('checkIsOpenCodeMessageId tells its own shape from other ids', () => {
    assert.equal(checkIsOpenCodeMessageId(createOpenCodeMessageId(null)), true);
    for (const id of ['msg_OC-2_b', 'msg_reminder_b', 'ses_0123456789ab', '']) assert.equal(checkIsOpenCodeMessageId(id), false, id);
  });
});
