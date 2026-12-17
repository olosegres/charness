/**
 * @description The Jira trigger log (plan J5, D12): a decided trigger stays
 * decided after a restart, the run budget counts requests in a rolling 24 h,
 * and a line that cannot be written is reported and indexed only when the
 * caller asks it to be remembered for this process.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JiraTriggerLog, jiraHeldMentionKeepMs, jiraTriggerLogFileName } from '../connectors/jira/triggerLog';
import { compareJiraCommentIds } from '../connectors/jira/trigger';

const hourMs = 60 * 60 * 1000;
const nowMs = Date.parse('2026-10-03T12:00:00Z');

describe('JiraTriggerLog', () => {
  let dataDir = '';
  let logPath = '';

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-trigger-log-'));
    logPath = path.join(dataDir, jiraTriggerLogFileName);
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function createLoadedLog(): Promise<JiraTriggerLog> {
    const log = JiraTriggerLog.createForDataDir(logPath);
    await log.load();
    return log;
  }

  it('a recorded trigger is seen — by a fresh instance after a restart too', async () => {
    const log = await createLoadedLog();
    assert.equal(log.record({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'request', at: nowMs, requestId: 'req_1' }), true);
    assert.equal(log.checkIsSeen('PROJ-12', '100'), true);
    const reloaded = await createLoadedLog();
    assert.equal(reloaded.checkIsSeen('PROJ-12', '100'), true);
    assert.equal(reloaded.checkIsSeen('PROJ-12', '101'), false, 'another trigger of the same issue is new');
    assert.equal(reloaded.checkIsSeen('PROJ-13', '100'), false, 'trigger ids are per issue');
  });

  it('the budget counts only requests of the last 24 h, per issue', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: '1', outcome: 'request', at: nowMs - 25 * hourMs });
    log.record({ issueKey: 'PROJ-12', triggerId: '2', outcome: 'request', at: nowMs - 23 * hourMs });
    log.record({ issueKey: 'PROJ-12', triggerId: '3', outcome: 'parked', at: nowMs - hourMs });
    log.record({ issueKey: 'PROJ-12', triggerId: '4', outcome: 'covered', at: nowMs - hourMs });
    log.record({ issueKey: 'PROJ-13', triggerId: '5', outcome: 'request', at: nowMs - hourMs });
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 1);
    assert.equal((await createLoadedLog()).getRequestCountLastDay('PROJ-12', nowMs), 1, 'the same after a reload');
  });

  it('a `selfAuthored` line of an older log still reads: its trigger is seen and counts for nothing', async () => {
    fs.writeFileSync(logPath, `${JSON.stringify({ issueKey: 'PROJ-12', triggerId: '4', outcome: 'selfAuthored', at: nowMs - hourMs })}\n`);
    const log = await createLoadedLog();
    assert.equal(log.checkIsSeen('PROJ-12', '4'), true);
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 0);
    assert.equal(log.getLastDecidedAt('PROJ-12'), nowMs - hourMs);
  });

  it('a comment delivered as an issue update is seen and counts for nothing; a `covered` line of an older log still reads', async () => {
    fs.writeFileSync(logPath, `${JSON.stringify({ issueKey: 'PROJ-12', triggerId: 'mention:10239', outcome: 'covered', at: nowMs - hourMs })}\n`);
    const log = await createLoadedLog();
    assert.equal(log.record({ issueKey: 'PROJ-12', triggerId: 'comment:10240', outcome: 'update', at: nowMs, requestId: 'req_1', newestCommentId: '10240' }), true);
    const reloaded = await createLoadedLog();
    assert.equal(reloaded.checkIsSeen('PROJ-12', 'comment:10240'), true);
    assert.equal(reloaded.checkIsSeen('PROJ-12', 'mention:10239'), true);
    assert.equal(reloaded.getRequestCountLastDay('PROJ-12', nowMs), 0);
  });

  it('the newest comment a recorded prompt was built from: the greatest id of the issue\'s lines (by number, not text), kept across a restart; none recorded — null', async () => {
    const log = await createLoadedLog();
    assert.equal(log.getNewestShownCommentId('PROJ-12'), null);
    assert.equal(log.getLastDecidedAt('PROJ-12'), null);
    log.record({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'request', at: nowMs - hourMs, newestCommentId: '9990' });
    log.record({ issueKey: 'PROJ-12', triggerId: 'comment:10240', outcome: 'update', at: nowMs, newestCommentId: '10240' });
    // A line recorded later but built from an older fetch (a slow post) never moves the mark back.
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:10100', outcome: 'request', at: nowMs - 2 * hourMs, newestCommentId: '10100' });
    log.record({ issueKey: 'PROJ-13', triggerId: '200', outcome: 'request', at: nowMs, newestCommentId: '0' });
    const reloaded = await createLoadedLog();
    assert.equal(reloaded.getNewestShownCommentId('PROJ-12'), '10240', '10240 > 10100 > 9990 although "9990" > "10240" as text');
    assert.equal(reloaded.getNewestShownCommentId('PROJ-13'), '0', 'a prompt of an issue with no comment yet: any comment is newer');
    assert.equal(reloaded.getLastDecidedAt('PROJ-12'), nowMs);
  });

  it('comment ids compare as numbers of any length', () => {
    assert.ok(compareJiraCommentIds('10240', '9990') > 0);
    assert.ok(compareJiraCommentIds('9990', '10240') < 0);
    assert.equal(compareJiraCommentIds('10240', '10240'), 0);
    assert.ok(compareJiraCommentIds('5001', '0') > 0);
    assert.ok(compareJiraCommentIds('123456789012345678901', '99999999999999999999') > 0, 'beyond what a number holds exactly');
  });

  it('an untrusted trigger is seen — after a restart too — and never counts against the budget', async () => {
    const log = await createLoadedLog();
    assert.equal(log.record({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'untrusted', at: nowMs - hourMs }), true);
    assert.equal(log.checkIsSeen('PROJ-12', '100'), true);
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 0);
    const reloaded = await createLoadedLog();
    assert.equal(reloaded.checkIsSeen('PROJ-12', '100'), true, 'its line is readable, not skipped as unknown');
    assert.equal(reloaded.getRequestCountLastDay('PROJ-12', nowMs), 0);
  });

  it('a covered mention is seen — after a restart too — and never counts against the budget', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:10240', outcome: 'covered', at: nowMs });
    assert.equal(log.checkIsSeen('PROJ-12', 'mention:10240'), true);
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 0);
    const reloaded = await createLoadedLog();
    assert.equal(reloaded.checkIsSeen('PROJ-12', 'mention:10240'), true);
    assert.equal(reloaded.getRequestCountLastDay('PROJ-12', nowMs), 0);
  });

  it('a mention request counts in the run budget with the hand-overs, under its own trigger id', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'request', at: nowMs - hourMs });
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:10240', outcome: 'request', at: nowMs - hourMs, requestId: 'req_2' });
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 2);
    assert.equal((await createLoadedLog()).getRequestCountLastDay('PROJ-12', nowMs), 2, 'the same after a reload');
  });

  it('the mention park notice: posted at most once per issue per rolling 24 h — a silent park does not count as the notice', async () => {
    const log = await createLoadedLog();
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), false);
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:1', outcome: 'parked', at: nowMs - 2 * hourMs, isNoticePosted: false });
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), false, 'a record without a notice is not one');
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:2', outcome: 'parked', at: nowMs - hourMs, isNoticePosted: true });
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), true);
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-13', nowMs), false, 'per issue');
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs + 24 * hourMs), false, 'a day later it is due again');
    assert.equal((await createLoadedLog()).checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), true, 'the same after a reload');
  });

  it('a hand-over park never reads as a mention notice, and a park line without the flag reads as posted (older lines)', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: '300', outcome: 'parked', at: nowMs - hourMs });
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), false);
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:5', outcome: 'parked', at: nowMs - hourMs });
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), true);
  });

  it('the "updates paused" notice: at most once per issue per rolling 24 h — a silent pause is not one, and neither notice kind reads as the other', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: 'updates-paused:1', outcome: 'parked', at: nowMs - 2 * hourMs, isNoticePosted: false });
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'day'), false, 'a pause without a notice');
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:7', outcome: 'parked', at: nowMs - hourMs });
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'day'), false, 'a mention park notice is not this one');
    log.record({ issueKey: 'PROJ-12', triggerId: 'updates-paused:2', outcome: 'parked', at: nowMs - hourMs, isNoticePosted: true });
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'day'), true);
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-13', nowMs, 'day'), false, 'per issue');
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs + 23 * hourMs, 'day'), false, 'a day after it, due again');
    assert.equal((await createLoadedLog()).checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'day'), true, 'the same after a reload');
    log.record({ issueKey: 'PROJ-14', triggerId: 'updates-paused:3', outcome: 'parked', at: nowMs - hourMs });
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-14', nowMs), false, 'a pause is no mention park notice');
  });

  it('the "updates paused" notice is counted per window: an hourly pause\'s notice does not silence a 24 h pause\'s, nor the other way; a line without a window is the 24 h one\'s', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: 'updates-paused:1', outcome: 'parked', at: nowMs - hourMs, isNoticePosted: true, capWindow: 'hour' });
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'hour'), true);
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'day'), false, 'the ceiling is still told');
    log.record({ issueKey: 'PROJ-13', triggerId: 'updates-paused:2', outcome: 'parked', at: nowMs - hourMs, isNoticePosted: true, capWindow: 'day' });
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-13', nowMs, 'day'), true);
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-13', nowMs, 'hour'), false);
    log.record({ issueKey: 'PROJ-14', triggerId: 'updates-paused:3', outcome: 'parked', at: nowMs - hourMs, isNoticePosted: true });
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-14', nowMs, 'day'), true, 'an older line: the 24 h cap\'s');
    assert.equal(log.checkIsUpdatesPausedNoticePostedLastDay('PROJ-14', nowMs, 'hour'), false);
    const reloaded = await createLoadedLog();
    assert.equal(reloaded.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'hour'), true, 'the window survives a reload');
    assert.equal(reloaded.checkIsUpdatesPausedNoticePostedLastDay('PROJ-12', nowMs, 'day'), false);
  });

  it('issue updates are counted per window — an hour, 24 h — and a full window ends when its count drops below the cap: the oldest update\'s leaving at the cap, a later one above it', async () => {
    const log = await createLoadedLog();
    const dayMs = 24 * hourMs;
    log.record({ issueKey: 'PROJ-12', triggerId: 'comment:1', outcome: 'update', at: nowMs - 5 * hourMs, requestId: 'req_1' });
    log.record({ issueKey: 'PROJ-12', triggerId: 'comment:2', outcome: 'update', at: nowMs - 30 * 60 * 1000, requestId: 'req_1' });
    log.record({ issueKey: 'PROJ-12', triggerId: 'comment:3', outcome: 'update', at: nowMs - 10 * 60 * 1000, requestId: 'req_1' });
    log.record({ issueKey: 'PROJ-12', triggerId: 'comment:4', outcome: 'update', at: nowMs - 2 * dayMs, requestId: 'req_1' });
    assert.equal(log.getUpdateWindowEnd('PROJ-12', nowMs, hourMs, 2), nowMs - 30 * 60 * 1000 + hourMs, 'at the cap: when the oldest leaves');
    assert.equal(log.getUpdateWindowEnd('PROJ-12', nowMs, dayMs, 3), nowMs - 5 * hourMs + dayMs, 'the update 2 days ago is not counted');
    assert.equal(log.getUpdateWindowEnd('PROJ-12', nowMs, dayMs, 4), null);
    assert.equal(log.getUpdateWindowEnd('PROJ-12', nowMs, hourMs, 3), null, 'room under the cap: no end');
    assert.equal(log.getUpdateWindowEnd('PROJ-12', nowMs, dayMs, 1), nowMs - 10 * 60 * 1000 + dayMs, 'above the cap (lowered to 1): when the count drops below it, not when the oldest leaves');
    assert.equal(log.getUpdateWindowEnd('PROJ-12', nowMs, dayMs, 2), nowMs - 30 * 60 * 1000 + dayMs);
    assert.equal(log.getUpdateWindowEnd('PROJ-13', nowMs, hourMs, 1), null, 'per issue');
    assert.equal((await createLoadedLog()).getUpdateWindowEnd('PROJ-12', nowMs, dayMs, 3), nowMs - 5 * hourMs + dayMs, 'the same after a reload');
  });

  it('a held mention is listed until its comment is decided (as a mention or a comment), for two days at most, and after a reload too', async () => {
    const log = await createLoadedLog();
    log.record({ issueKey: 'PROJ-12', triggerId: 'held-mention:10240', outcome: 'parked', at: nowMs - hourMs });
    log.record({ issueKey: 'PROJ-12', triggerId: 'held-mention:10241', outcome: 'parked', at: nowMs - hourMs });
    log.record({ issueKey: 'PROJ-13', triggerId: 'held-mention:10300', outcome: 'parked', at: nowMs - hourMs });
    assert.deepEqual(log.listHeldMentionIds('PROJ-12', nowMs), ['10240', '10241']);
    assert.deepEqual(log.listHeldMentionIssueKeys(nowMs), ['PROJ-12', 'PROJ-13']);
    assert.equal(log.checkIsMentionParkNoticePostedLastDay('PROJ-12', nowMs), false, 'a held mention is no park notice');
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 0);
    log.record({ issueKey: 'PROJ-12', triggerId: 'mention:10240', outcome: 'update', at: nowMs, requestId: 'req_1' });
    log.record({ issueKey: 'PROJ-13', triggerId: 'comment:10300', outcome: 'update', at: nowMs, requestId: 'req_2' });
    assert.deepEqual(log.listHeldMentionIds('PROJ-12', nowMs), ['10241']);
    assert.deepEqual(log.listHeldMentionIssueKeys(nowMs), ['PROJ-12']);
    const reloaded = await createLoadedLog();
    assert.deepEqual(reloaded.listHeldMentionIds('PROJ-12', nowMs), ['10241'], 'decided before the reload: not held after it');
    assert.deepEqual(reloaded.listHeldMentionIssueKeys(nowMs - hourMs + jiraHeldMentionKeepMs), [], 'kept two days at most');
    // Held again after it was decided: the decision stands.
    log.record({ issueKey: 'PROJ-12', triggerId: 'held-mention:10240', outcome: 'parked', at: nowMs });
    assert.deepEqual(log.listHeldMentionIds('PROJ-12', nowMs), ['10241']);
    log.forgetHeldMention('PROJ-12', '10241');
    assert.deepEqual(log.listHeldMentionIssueKeys(nowMs), [], 'forgotten for this process');
    assert.deepEqual((await createLoadedLog()).listHeldMentionIds('PROJ-12', nowMs), ['10241'], 'a restart finds it once more');
  });

  it('unreadable lines are skipped; the rest still load', async () => {
    fs.writeFileSync(logPath, [
      '{not json',
      JSON.stringify({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'mystery', at: nowMs }),
      JSON.stringify({ issueKey: 'PROJ-12', triggerId: '101', outcome: 'request', at: nowMs }),
    ].join('\n'));
    const log = await createLoadedLog();
    assert.equal(log.checkIsSeen('PROJ-12', '100'), false);
    assert.equal(log.checkIsSeen('PROJ-12', '101'), true);
  });

  it('a line that cannot be written is reported and not indexed', async () => {
    const log = await createLoadedLog();
    // The log's own path taken by a folder: every append fails.
    fs.mkdirSync(logPath);
    assert.equal(log.record({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'request', at: nowMs }), false);
    assert.equal(log.checkIsSeen('PROJ-12', '100'), false);
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 0);
  });

  it('a decision remembered without its line counts for this process only', async () => {
    const log = await createLoadedLog();
    fs.mkdirSync(logPath);
    log.remember({ issueKey: 'PROJ-12', triggerId: '100', outcome: 'request', at: nowMs });
    assert.equal(log.checkIsSeen('PROJ-12', '100'), true);
    assert.equal(log.getRequestCountLastDay('PROJ-12', nowMs), 1);
    fs.rmdirSync(logPath);
    assert.equal((await createLoadedLog()).checkIsSeen('PROJ-12', '100'), false, 'a restart reads it as new');
  });

  it('a log that cannot be read fails the load (the start stops) instead of forgetting every trigger', async () => {
    const blocked = path.join(dataDir, 'a-file');
    fs.writeFileSync(blocked, '');
    await assert.rejects(JiraTriggerLog.createForDataDir(path.join(blocked, jiraTriggerLogFileName)).load(), /ENOTDIR/);
  });
});
