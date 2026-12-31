/**
 * @description The compactions OpenCode 2 did not make, through the REAL compaction module on ports (`commandModuleHarness.ts`).
 *
 * One put off because the server is gone (`CompactionResult.isPostponed`): the topic was told that the server is unavailable, and
 * gets the compaction's one reply when it is taken up again, so nothing is said of it now, whoever asked for it.
 *
 * One refused because the account is signed out (`signedOutProvider`): the topic that was told of it gets the sign-in notice; one the
 * bot started by itself says nothing and is due again.
 *
 * What the backend does: `openCodeV2CompactionAdapter.test.ts` › «a server that stays down puts the compaction off …»,
 * `openCodeV2SignIn.test.ts` › «a signed-out account is not compacted …».
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { EventEmitter } from 'node:events';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import { surfacePinnedNotice, type PinnedNoticeSlots } from '../connectors/telegram/pinnedNoticeSlot';
import { enDict } from '../i18n/en';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import type { AgentAdapter, AgentSession, CompactionRefusal, CompactionResult } from '../types';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '111' };
const postponed: CompactionResult = { ok: false, error: 'the server is gone', isPostponed: true };
const signedOut: CompactionResult = { ok: false, error: 'openai is not signed in', signedOutProvider: 'openai' };
const done: CompactionResult = { ok: true, preTokens: null, postTokens: null };

class StubAdapter extends EventEmitter implements AgentAdapter {
  readonly name = 'stub-opencode';
  readonly label = 'Stub';
  result: CompactionResult = done;
  /** What the backend knows ahead of a compaction. */
  refusal: CompactionRefusal | null = null;
  compactions = 0;

  async startSession(): Promise<void> {}
  async resumeSession(): Promise<void> {}
  stopSession(): void {}
  checkIsActive(): boolean { return true; }
  sendInput(): void {}
  sendSignal(): void {}
  async getSessions(): Promise<AgentSession[]> { return []; }
  async getCompactionRefusal(): Promise<CompactionRefusal | null> { return this.refusal; }
  async compactContext(): Promise<CompactionResult> {
    this.compactions += 1;
    return this.result;
  }
}

describe('a compaction the backend put off', () => {
  let harness: CommandHarness;
  let compaction: ReturnType<typeof createCompaction>;
  const adapter = new StubAdapter();
  /** The bot's own pinned notice, on its real slot. */
  const noticeSlots: PinnedNoticeSlots = new Map();
  const signInNotices: string[] = [];
  const signInText = 'openai needs signing in again: /login';
  const getReplyTexts = () => harness.replies.map((reply) => reply.text);

  before(async () => {
    harness = await createCommandHarness();
    compaction = createCompaction({
      ...harness.core,
      compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      ...harness.compactionSettingsPorts,
      startTypingLoader: () => {},
      forwardPromptToAgent: async () => {},
      idleWindowMs: 60_000,
      checkIsLimitWaitArmed: () => false,
      surfaceOpenCodeSignInNeeded: async (noticeKey, provider) => {
        const isPosted = await surfacePinnedNotice(noticeSlots, keyToString(noticeKey), {
          send: async () => {
            signInNotices.push(provider);
            return { kind: 'sent', messageId: 1 };
          },
          pin: async () => {},
        });
        return { isPosted, text: signInText };
      },
      suspendThreadSession: async () => {},
      readSleepingContext: async () => null,
      checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => false,
      getThreadAdapter: () => adapter,
      checkIsStarting: () => false,
    });
    compaction.registerCompactionCommands();
  });

  after(async () => {
    compaction.clearThreadCompaction(key);
    await harness.stop();
  });

  beforeEach(() => {
    harness.replies.length = 0;
    signInNotices.length = 0;
    noticeSlots.clear();
    adapter.refusal = null;
  });

  it('`/compact` on an account known to be signed out says only that: no start is announced, and nothing is compacted', async () => {
    adapter.refusal = { error: 'openai is not signed in', signedOutProvider: 'openai' };
    const asked = adapter.compactions;
    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts(), []);
    assert.deepEqual(signInNotices, ['openai']);

    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts(), [signInText], 'with the notice up already, the same sentence');
    assert.deepEqual(signInNotices, ['openai']);
    assert.equal(adapter.compactions, asked);
  });

  it('`/compact` on an account found signed out only after the start ends with the sign-in notice in place of a reason, also one taken up after a restart', async () => {
    adapter.result = signedOut;
    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts(), [enDict['compact.started']]);
    assert.deepEqual(signInNotices, ['openai']);
    noticeSlots.clear();
    await compaction.narrateRecoveredCompaction(key, Promise.resolve(signedOut));
    assert.equal(getReplyTexts().length, 1);
    assert.deepEqual(signInNotices, ['openai', 'openai']);
  });

  it('with the notice pinned already, as by a message sent before, `/compact` is answered with the same sentence, unpinned', async () => {
    noticeSlots.set(keyToString(key), 7);
    adapter.result = signedOut;
    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts(), [enDict['compact.started'], signInText]);
    assert.deepEqual(signInNotices, [], 'no second pin');
  });

  it('one the bot starts by itself on a signed-out account says nothing', async () => {
    adapter.result = signedOut;
    const asked = adapter.compactions;
    await compaction.compactAndStopForPause(key, { contextThresholdTokens: -1 });
    assert.equal(adapter.compactions, asked + 1);
    assert.deepEqual(getReplyTexts(), []);
    assert.deepEqual(signInNotices, []);
  });

  it('`/compact` says no more than that it started', async () => {
    adapter.result = postponed;
    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts(), [enDict['compact.started']]);
  });

  it('a real failure is still told', async () => {
    adapter.result = { ok: false, error: 'it failed' };
    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts(), [enDict['compact.started'], 'it failed']);
  });

  it('taken up after a restart and put off again it says nothing; taken up once more it is told once', async () => {
    await compaction.narrateRecoveredCompaction(key, Promise.resolve(postponed));
    assert.deepEqual(getReplyTexts(), []);
    await compaction.narrateRecoveredCompaction(key, Promise.resolve(done));
    assert.deepEqual(getReplyTexts(), [enDict['compact.done']]);
  });

  it('taken up after a restart and stopped by a person: it is told as stopped, and the next one that fails with its own reason', async () => {
    let fail: (result: CompactionResult) => void = () => {};
    const recovered = compaction.narrateRecoveredCompaction(key, new Promise((resolve) => { fail = resolve; }));
    compaction.noteCompactionStoppedByPerson(key);
    fail({ ok: false, error: 'aborted' });
    await recovered;
    assert.deepEqual(getReplyTexts(), [enDict['compact.stopped']]);

    adapter.result = { ok: false, error: 'it failed' };
    await harness.runCommand('compact');
    assert.deepEqual(getReplyTexts().slice(1), [enDict['compact.started'], 'it failed']);
  });
});
