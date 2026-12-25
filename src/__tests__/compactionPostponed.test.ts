/**
 * @description A compaction the backend put off because its server is gone (`CompactionResult.isPostponed`), through the REAL
 * compaction module on ports (`commandModuleHarness.ts`): the topic was told that the server is unavailable, and gets the
 * compaction's one reply when it is taken up again, so nothing is said of it now, whoever asked for it.
 *
 * What the backend does: `openCodeV2CompactionAdapter.test.ts` › «a server that stays down puts the compaction off …».
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { EventEmitter } from 'node:events';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import { enDict } from '../i18n/en';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import type { AgentAdapter, AgentSession, CompactionResult, PendingQuestionState } from '../types';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '111' };
const postponed: CompactionResult = { ok: false, error: 'the server is gone', isPostponed: true };
const done: CompactionResult = { ok: true, preTokens: null, postTokens: null };

class StubAdapter extends EventEmitter implements AgentAdapter {
  readonly name = 'stub-opencode';
  readonly label = 'Stub';
  result: CompactionResult = done;

  async startSession(): Promise<void> {}
  async resumeSession(): Promise<void> {}
  stopSession(): void {}
  checkIsActive(): boolean { return true; }
  sendInput(): void {}
  sendSignal(): void {}
  async getSessions(): Promise<AgentSession[]> { return []; }
  async compactContext(): Promise<CompactionResult> { return this.result; }
}

describe('a compaction the backend put off', () => {
  let harness: CommandHarness;
  let compaction: ReturnType<typeof createCompaction>;
  const adapter = new StubAdapter();
  const pendingQuestions = new Map<string, PendingQuestionState>();
  const getReplyTexts = () => harness.replies.map((reply) => reply.text);

  before(async () => {
    harness = await createCommandHarness();
    compaction = createCompaction({
      ...harness.core,
      compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      ...harness.compactionSettingsPorts,
      startTypingLoader: () => {},
      forwardPromptToAgent: async () => {},
      pendingQuestions,
      clearPendingQuestion: (clearedKey) => { pendingQuestions.delete(keyToString(clearedKey)); },
      closeQuestionMessage: async () => true,
      setQuestionAsideAtIdle: async () => false,
      idleWindowMs: 60_000,
      checkIsLimitWaitArmed: () => false,
      suspendThreadSession: async () => {},
      readSleepingContext: async () => null,
      checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => false,
      getThreadAdapter: () => adapter,
      deliverLabel: async () => 'forwarded',
      resumeSleepingSessionForPrompt: async () => false,
      checkIsStarting: () => false,
      closeOrphanQuestionMessage: async () => true,
      notePersonActivity: () => {},
    });
    compaction.registerCompactionCommands();
  });

  after(async () => {
    compaction.clearThreadCompaction(key);
    await harness.stop();
  });

  beforeEach(() => {
    harness.replies.length = 0;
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
