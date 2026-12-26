/**
 * @description A Claude conversation whose file is longer than Node can hold in one piece: no string is longer than 512 MB
 * (`ERR_STRING_TOO_LONG`), and no file over 2 GB is read in one call (`ERR_FS_FILE_TOO_LARGE`). After a restart the bot still reminds the topic
 * of what was said last, and reads no more than the end of the file for it. The other places that read the conversation's file answer too: the
 * last messages of a conversation that is resumed, the list of conversations, the summary of the last compaction.
 *
 * Nobody writes half a gigabyte in a test: {@link scaleNodeLimits} makes Node refuse in the same way at 8 and 16 MB.
 *
 * What counts as a message, a missed one, and the files that are no conversation: `claudeReattachRecap.test.ts`, `claudeRecentTurns.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, afterEach, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getClaudeProjectSlug } from '../adapters/claudeCliAdapter';
import { ClaudeJsonStreamAdapter } from '../adapters/claudeJsonStreamAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import type { RecentTurn } from '../types';

const mb = 1024 * 1024;
/** Stands in for the 512 MB of Node's longest string. */
const maxStringBytes = 8 * mb;
/** Stands in for the 2 GB of the longest file Node reads in one call. */
const maxFileReadBytes = 16 * mb;

const key = makeTelegramKey(-1001111111111, 42);
const workDir = '/home/user/projects/long-talk';
const sessionId = '11111111-2222-4333-8444-555555555555';
const limit = 3;

function createUserEntry(text: string): object {
  return { type: 'user', cwd: workDir, timestamp: '2026-01-02T03:04:05.000Z', message: { role: 'user', content: text } };
}

function createAgentEntry(text: string): object {
  return { type: 'assistant', cwd: workDir, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}

const toolResultEntry = { type: 'user', cwd: workDir, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x'.repeat(16 * 1024) }] } };
const compactionSummaryEntry = { type: 'user', isCompactSummary: true, cwd: workDir, message: { role: 'user', content: 'The summary of the last compaction' } };

function serialize(entries: readonly object[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');
}

/** What tools printed, `bytes` of it or a little more: most of a long conversation's file. */
function createToolOutput(bytes: number): string {
  const line = serialize([toolResultEntry]);
  return line.repeat(Math.ceil(bytes / line.length));
}

const lastTurns: RecentTurn[] = [
  { role: 'assistant', text: 'The first missed answer' },
  { role: 'user', text: 'And the second?' },
  { role: 'assistant', text: 'The second missed answer' },
];
const lastEntries = serialize([createAgentEntry(lastTurns[0].text), createUserEntry(lastTurns[1].text), createAgentEntry(lastTurns[2].text)]);

function createNodeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Node refuses a string and a file read as it does at 512 MB and 2 GB, with the same errors, only sooner. */
function scaleNodeLimits(): void {
  const readBufferAsString = Buffer.prototype.toString;
  const refuseString = (): never => { throw createNodeError('ERR_STRING_TOO_LONG', `Cannot create a string longer than ${maxStringBytes} characters`); };
  mock.method(Buffer.prototype, 'toString', function (this: Buffer, encoding?: BufferEncoding, start = 0, end = this.length): string {
    if (end - start > maxStringBytes) refuseString();
    return readBufferAsString.call(this, encoding, start, end);
  });
  const readFileSync = fs.readFileSync;
  mock.method(fs, 'readFileSync', (target: fs.PathLike, options?: BufferEncoding) => {
    const { size } = fs.statSync(target);
    if (size > maxFileReadBytes) throw createNodeError('ERR_FS_FILE_TOO_LARGE', `File size (${size}) is greater than ${maxFileReadBytes}`);
    if (options !== undefined && size > maxStringBytes) refuseString();
    return readFileSync(target, options);
  });
}

describe('a Claude conversation longer than Node holds in one piece', () => {
  let home = '';
  let transcriptPath = '';
  const originalHome = process.env.HOME;
  const adapter = new ClaudeJsonStreamAdapter();

  /** Writes the conversation; returns where the last messages start: the bot had read up to there before it stopped. */
  function writeTranscript(oldBytes: number, toolOutputAfterLastTurnsBytes = 0): number {
    const start = serialize([createUserEntry('Plan the long talk'), createAgentEntry('An old answer'), compactionSummaryEntry]);
    const old = start + createToolOutput(oldBytes);
    fs.writeFileSync(transcriptPath, old + lastEntries + createToolOutput(toolOutputAfterLastTurnsBytes));
    return Buffer.byteLength(old);
  }

  function getExpectedReminder(missedCount: number, isWatermarkKnown = true) {
    return { missedCount, turns: lastTurns, isWatermarkKnown, isActive: false, headWatermark: { sessionId, claudeTranscriptOffset: fs.statSync(transcriptPath).size } };
  }

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'long-transcript-'));
    process.env.HOME = home;
    transcriptPath = path.join(home, '.claude', 'projects', getClaudeProjectSlug(workDir), `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  });
  afterEach(() => { mock.restoreAll(); });
  after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  describe('the reminder of what was said last comes after a restart', () => {
    for (const { what, bytes } of [
      { what: 'a file longer than a string can be', bytes: maxStringBytes + mb },
      { what: 'a file longer than Node reads in one call', bytes: maxFileReadBytes + mb },
    ]) {
      it(what, async () => {
        const claudeTranscriptOffset = writeTranscript(bytes);
        scaleNodeLimits();
        assert.deepEqual(await adapter.getReattachRecap(key, workDir, sessionId, { sessionId, claudeTranscriptOffset }), getExpectedReminder(2));
      });
    }

    it('also when the bot does not know how far it had read', async () => {
      writeTranscript(maxStringBytes + mb);
      scaleNodeLimits();
      assert.deepEqual(await adapter.getReattachRecap(key, workDir, sessionId, null), getExpectedReminder(0, false));
    });

    it('also when megabytes of tool output follow the last message', async () => {
      const claudeTranscriptOffset = writeTranscript(maxStringBytes, 3 * mb);
      scaleNodeLimits();
      assert.deepEqual(await adapter.getReattachRecap(key, workDir, sessionId, { sessionId, claudeTranscriptOffset }), getExpectedReminder(2));
    });

    it('and only the end of the file is read for it', { skip: process.platform === 'linux' ? false : 'the kernel counts the bytes a process reads on Linux only (the CI runs there)' }, async () => {
      const getReadBytes = (): number => Number(/^rchar: (\d+)$/m.exec(fs.readFileSync('/proc/self/io', 'utf8'))?.[1]);
      const claudeTranscriptOffset = writeTranscript(maxStringBytes * 2);
      const readBefore = getReadBytes();
      const reminder = await adapter.getReattachRecap(key, workDir, sessionId, { sessionId, claudeTranscriptOffset });
      const readBytes = getReadBytes() - readBefore;
      assert.deepEqual(reminder, getExpectedReminder(2));
      assert.ok(readBytes < maxStringBytes, `${readBytes} bytes were read of a file of ${fs.statSync(transcriptPath).size}`);
    });
  });

  describe('the other readers of the file answer too', () => {
    before(() => { writeTranscript(maxStringBytes + mb); });

    it('the last messages of the conversation that is resumed', async () => {
      scaleNodeLimits();
      assert.deepEqual(await adapter.getRecentTurns(key, workDir, sessionId, limit), lastTurns);
    });

    it('the list of the folder\'s conversations', async () => {
      scaleNodeLimits();
      const sessions = await adapter.getSessions(key, workDir);
      assert.deepEqual(sessions.map(({ id, title }) => ({ id, title })), [{ id: sessionId, title: 'Plan the long talk' }]);
    });

    it('the summary of the last compaction', async () => {
      scaleNodeLimits();
      assert.equal(await adapter.getSessionCompactionSummary(key, workDir, sessionId), 'The summary of the last compaction');
    });
  });
});
