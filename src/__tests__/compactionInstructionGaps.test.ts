/**
 * @description The self-review section of a compaction summary, through the REAL compaction module
 * (`connectors/telegram/commands/compaction.ts`) wired to ports (`commandModuleHarness.ts`: a real telegraf instance against
 * the fake Bot API, the real state store, recording topic sends) and a stub adapter whose summary the test chooses. The
 * section is shown even when `/compact_summary` hides the full summary — each way a compaction can reach the topic:
 *
 *   • `/compact` (the same seam the agent's `compact_conversation` runs): hide mode posts the section ALONE, show mode only
 *     the full summary (the section is inside it, never twice), an empty or «none» section posts nothing, a backend that
 *     streams its own summary is not read at all;
 *   • the idle compaction: notice → section → the re-asked question, LAST, in hide mode;
 *   • the CLI's own overflow compaction (`postOwnCompactionInstructionGaps`): posted in both modes, a compaction the bot is
 *     running itself is left to its caller;
 *   • a backend that streams its own summary (OpenCode) with the summary hidden: the section is taken out of the tails the
 *     topic does not get, once per summary, and posted when the end marker has arrived;
 *   • an item the topic was already shown is not posted again, whichever of these ways it comes back (what counts as the same
 *     item: `selfReviewPost.test.ts`; across a restart: `state.test.ts` › "postedSelfReviewItems");
 *   • `/compact_self_review` OFF: the instruction every kind of bot-issued compaction sends no longer asks for the section, and
 *     nothing of it is posted, whatever the summary holds — back ON, both work again.
 *
 * And how long the `/compact` command itself keeps the topic's next messages waiting: to the end of the compaction on Claude, a
 * bounded time on OpenCode, whose compaction then goes on and reports by itself.
 *
 * What the end-to-end flow covers instead: the same through a real bot and a fake `claude` (`compactionInstructionGapsE2e.test.ts`).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { EventEmitter } from 'node:events';
import { after, before, beforeEach, afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import { MAX_MESSAGE_LEN } from '../connectors/telegram/messageSplit';
import type { AgentAdapter, AgentSession, CompactionResult, OpenCodeQuestion, PendingQuestionState } from '../types';
import type { OutboundHints } from '../platform/outbound';
import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { enDict } from '../i18n/en';
import {
  compactionClosingEndMarker,
  compactionClosingStartMarker,
  formatTokenCount,
} from '../utils/compactOnIdle';
import {
  compactionChecklistGuidance,
  compactionGapsEndMarker,
  compactionGapsGuidance,
  compactionGapsStartMarker,
  compactionNoGapsLine,
  compactionSkillsGuidance,
} from '../opencodePlugin/compactionGuidance';
import { botSource, getSourceSlice } from './botSource';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

const waitStepMs = 10;
const waitTimeoutMs = 10_000;
/** The idle window of the module under test: the fire comes this long after the last activity. */
const idleWindowMs = 20;
/** How long an OpenCode `/compact` holds the topic here. */
const openCodeCompactHoldMs = 30;
const holdWaitTimeoutMs = 1_000;
const stubAdapterName = 'stub-json-stream';

const instructionGapsText = '1. Mistake (repeated): pushed without asking. Change: add a never-push-without-permission rule to CLAUDE.md.\n2. Mistake: skipped the lint step. Change: a lint line in the commit skill.';
const question: OpenCodeQuestion = { question: 'Which way?', header: 'Way', options: [{ label: 'Short' }, { label: 'Long' }] };

/** A summary as a model writes it with the instruction followed: the body, the section in its markers, the closing section. */
function buildSummary(sectionBody: string): string {
  return [
    '## Goals',
    '- finish the refactor',
    compactionGapsStartMarker,
    sectionBody,
    compactionGapsEndMarker,
    compactionClosingStartMarker,
    'Next: run the suite.',
    compactionClosingEndMarker,
  ].join('\n');
}

async function waitUntil(description: string, check: () => boolean, timeoutMs = waitTimeoutMs): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, waitStepMs));
  }
}

const successfulCompaction: CompactionResult = { ok: true, preTokens: 25_600, postTokens: 2_800 };

/** A conversation that compacts and hands back the summary the test set; counts the reads of that summary. */
class StubAdapter extends EventEmitter implements AgentAdapter {
  name = stubAdapterName;
  readonly label = 'Stub';
  isActive = true;
  streamsCompactionSummary = false;
  tellsStoppedCompaction = false;
  summary: string | null = null;
  summaryReads = 0;
  /** The instruction the last compaction was started with. */
  lastInstruction: string | undefined;
  /** Set by a test: the adapter then reports that its own compaction prompt already carries the resume guidance (OpenCode with the plugin). */
  checkHasCompactionResumeHook?: (key: SessionKey) => Promise<boolean>;

  async startSession(): Promise<void> {}
  async resumeSession(): Promise<void> {}
  stopSession(): void {}
  async suspendSession(): Promise<void> {}
  checkIsActive(): boolean { return this.isActive; }
  /** Set by a test: what the process wrote says that a background task ended, and its turn has not opened yet; seen once that is read. */
  isTaskTurnOnItsWay = false;
  private isTaskTurnSeen = false;
  refreshWorkingState(): void { this.isTaskTurnSeen = this.isTaskTurnOnItsWay; }
  checkIsTurnOnItsWay(): boolean { return this.isTaskTurnSeen; }
  sendInput(): void {}
  sendSignal(): void {}
  async getSessions(): Promise<AgentSession[]> { return []; }
  rejectQuestion(): void {}
  /** Set by a test: the compaction runs until this settles. */
  compactionEnd: Promise<void> = Promise.resolve();
  compactionResult: CompactionResult = successfulCompaction;
  compactions = 0;
  /** Set by a test: why no compaction can start now. */
  refusal: string | null = null;
  getCompactionRefusal(): string | null { return this.refusal; }
  async compactContext(_key: SessionKey, instruction?: string): Promise<CompactionResult> {
    if (this.refusal !== null) return { ok: false, error: this.refusal };
    this.compactions += 1;
    this.lastInstruction = instruction;
    await this.compactionEnd;
    return this.compactionResult;
  }
  async getLatestCompactionSummary(): Promise<string | null> {
    this.summaryReads += 1;
    return this.summary;
  }
}

let harness: CommandHarness;
let compaction: ReturnType<typeof createCompaction>;
const adapter = new StubAdapter();
const pendingQuestions = new Map<string, PendingQuestionState>();
/** Set by a test: Telegram refuses every self-review message. */
let isSelfReviewRefused = false;
/** Set by a test: a message of the topic is recorded at once, but its send is over only when this settles (the send queue's wait). */
let holdReplies: Promise<void> = Promise.resolve();
let idleFireFinished = createDeferredFlag();
/** Set by a test: what the agent wrote is on its way to the topic, and lands when this is run. */
let landAnswer: () => Promise<void> = async () => {};

function createDeferredFlag(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolveFn) => { resolve = resolveFn; });
  return { promise, resolve };
}

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '111' };
const keyString = keyToString(key);
const trackerKey: SessionKey = { platform: 'jira', space: 'PROJ', thread: 'PROJ-1' };

function getReplyTexts(): string[] {
  return harness.replies.map((reply) => reply.text);
}

/** The topic's messages that carry the section's text (the section alone, or the full summary it is inside). */
function countRepliesWith(text: string): number {
  return getReplyTexts().filter((reply) => reply.includes(text)).length;
}

async function setSummaryVisible(isVisible: boolean): Promise<void> {
  await harness.runCommand('compact_summary', isVisible ? 'on' : 'off');
  harness.replies.length = 0;
}

describe('the self-review section of a compaction summary, through the compaction module', () => {
  before(async () => {
    harness = await createCommandHarness();
    compaction = createCompaction({
      ...harness.core,
      replyToThread: async (replyKey, text, extra, options) => {
        if (isSelfReviewRefused && text.includes(enDict['compact.selfReviewHeader'])) return null;
        const messageId = await harness.core.replyToThread(replyKey, text, extra, options);
        await holdReplies;
        return messageId;
      },
      compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      ...harness.compactionSettingsPorts,
      startTypingLoader: () => {},
      landStreamedOutput: () => landAnswer(),
      forwardPromptToAgent: async () => {},
      pendingQuestions,
      clearPendingQuestion: (clearedKey) => { pendingQuestions.delete(keyToString(clearedKey)); },
      closeQuestionMessage: async () => true,
      setQuestionAsideAtIdle: async () => false,
      idleWindowMs,
      openCodeCompactHoldMs,
      checkIsLimitWaitArmed: () => false,
      // The last step of the idle fire (after the compaction and the posts): the stop of the conversation.
      surfaceOpenCodeSignInNeeded: async () => ({ isPosted: true, text: '' }),
      suspendThreadSession: async () => { idleFireFinished.resolve(); },
      readSleepingContext: async () => null,
      checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => false,
      getThreadAdapter: () => adapter,
      deliverLabel: async () => 'forwarded',
      resumeSleepingSessionForPrompt: async () => false,
      checkIsStarting: () => false,
      closeOrphanQuestionMessage: async () => true,
      notePersonActivity: (activeKey) => { compaction.noteThreadActivity(activeKey); },
    });
    compaction.registerCompactionCommands();
    compaction.registerCompactionCallbacks();
  });

  after(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    isSelfReviewRefused = false;
    holdReplies = Promise.resolve();
    landAnswer = async () => {};
    adapter.refusal = null;
    adapter.name = stubAdapterName;
    adapter.compactionEnd = Promise.resolve();
    adapter.compactionResult = successfulCompaction;
    adapter.compactions = 0;
    adapter.isActive = true;
    adapter.streamsCompactionSummary = false;
    adapter.tellsStoppedCompaction = false;
    adapter.summary = null;
    adapter.summaryReads = 0;
    adapter.lastInstruction = undefined;
    idleFireFinished = createDeferredFlag();
    pendingQuestions.clear();
    harness.replies.length = 0;
    await harness.state.setCompactSummaryOverride(key, false);
    await harness.state.setCompactSelfReviewOverride(key, true);
    await harness.state.setCompactSelfReviewGlobalDefault(true);
    await harness.state.setPostedSelfReviewItems(key, []);
    await harness.state.clearCompactIdleTracking(key);
    await harness.state.setAgent(key, { name: adapter.name, claudeSessionId: 'session-gaps' });
  });

  afterEach(async () => {
    compaction.clearThreadCompaction(key);
    await harness.state.clearReAskedQuestion(key);
  });

  describe('how long `/compact` keeps the topic\'s next messages waiting', () => {
    const slowCompactionMs = openCodeCompactHoldMs * 5;

    function getNoticeMarks(): string[] {
      return getReplyTexts().map((text) => Array.from(text)[0]);
    }

    it('OpenCode: a slow compaction lets the topic go after the hold, and still reports its end', async () => {
      adapter.name = openCodeAdapterName;
      const compactionEnd = createDeferredFlag();
      adapter.compactionEnd = compactionEnd.promise;
      let isCommandOver = false;
      void harness.runCommand('compact').then(() => { isCommandOver = true; });
      await waitUntil('the command to let the topic go', () => isCommandOver, holdWaitTimeoutMs);
      assert.deepEqual(getNoticeMarks(), ['🧹'], 'the command is over, the compaction is not: `/esc` and the next messages get through');
      assert.equal(compaction.checkIsThreadCompacting(key), true, 'it is still shown as working');
      compactionEnd.resolve();
      await waitUntil('the completion notice', () => getNoticeMarks().length === 2);
      assert.deepEqual(getNoticeMarks(), ['🧹', '✅']);
    });

    it('OpenCode: a quick compaction is over before the next message is read', async () => {
      adapter.name = openCodeAdapterName;
      await harness.runCommand('compact');
      assert.deepEqual(getNoticeMarks(), ['🧹', '✅']);
    });

    it('Claude: the next message waits for the end of the compaction, however slow', async () => {
      adapter.compactionEnd = new Promise((resolve) => setTimeout(resolve, slowCompactionMs));
      await harness.runCommand('compact');
      assert.deepEqual(getNoticeMarks(), ['🧹', '✅']);
    });
  });

  describe('a second compaction is asked for while one runs', () => {
    it('`/compact` again: one line says the first still runs, and the topic stays marked as compacting until that one ends', async () => {
      adapter.name = openCodeAdapterName;
      const compactionEnd = createDeferredFlag();
      adapter.compactionEnd = compactionEnd.promise;
      await harness.runCommand('compact');
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts(), [enDict['compact.started'], enDict['compact.still_running']], 'no second start line, no failure');
      assert.equal(compaction.checkIsThreadCompacting(key), true, 'its summary is still no turn, and the topic still shows work');
      compactionEnd.resolve();
      await waitUntil('the completion notice', () => getReplyTexts().length === 3);
      assert.equal(adapter.compactions, 1);
      assert.equal(compaction.checkIsThreadCompacting(key), false);
    });

    it('`/compact` again while the first one\'s start line still waits to be sent: the same', async () => {
      adapter.name = openCodeAdapterName;
      const startLineSent = createDeferredFlag();
      holdReplies = startLineSent.promise;
      const first = harness.runCommand('compact');
      await waitUntil('the start line', () => getReplyTexts().length === 1);
      const second = harness.runCommand('compact');
      await waitUntil('the second answer', () => getReplyTexts().length === 2);
      startLineSent.resolve();
      await Promise.all([first, second]);
      assert.deepEqual(getReplyTexts().slice(0, 2), [enDict['compact.started'], enDict['compact.still_running']]);
      assert.equal(adapter.compactions, 1);
    });

    it('`/compact` while one taken up after a bot restart still runs: the same line, and that one ends as usual', async () => {
      const compactionEnd = createDeferredFlag();
      const told = compaction.narrateRecoveredCompaction(key, compactionEnd.promise.then(() => ({ ok: true, preTokens: null, postTokens: null })));
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts(), [enDict['compact.still_running']]);
      assert.equal(adapter.compactions, 0);
      compactionEnd.resolve();
      await told;
      assert.deepEqual(getReplyTexts(), [enDict['compact.still_running'], enDict['compact.done']]);
      assert.equal(compaction.checkIsThreadCompacting(key), false);
    });

    it('one taken up while another holds the mark leaves it in place when it ends', async () => {
      adapter.name = openCodeAdapterName;
      const compactionEnd = createDeferredFlag();
      adapter.compactionEnd = compactionEnd.promise;
      await harness.runCommand('compact');
      await compaction.narrateRecoveredCompaction(key, Promise.resolve({ ok: false, error: 'the server is gone', isPostponed: true }));
      assert.equal(compaction.checkIsThreadCompacting(key), true, 'the running one is not over');
      compactionEnd.resolve();
      await waitUntil('the completion notice', () => getReplyTexts().length === 2);
      assert.equal(compaction.checkIsThreadCompacting(key), false);
    });

    it('the one the agent armed waits for the turn of a background task that has just ended, and runs after it', async () => {
      adapter.isTaskTurnOnItsWay = true;
      let looks = 0;
      const refresh = mock.method(adapter, 'refreshWorkingState', function countLooks(this: StubAdapter) {
        looks += 1;
        StubAdapter.prototype.refreshWorkingState.call(this);
      });
      try {
        compaction.armDeferredCompaction(key);
        await waitUntil('the armed one to be looked at', () => looks > 0 || !compaction.checkIsDeferredCompactionArmed(key));
        assert.equal(compaction.checkIsDeferredCompactionArmed(key), true, 'it still waits');
        assert.deepEqual([adapter.compactions, getReplyTexts()], [0, []]);
        adapter.isTaskTurnOnItsWay = false;
        await waitUntil('the compaction', () => adapter.compactions === 1);
      } finally {
        refresh.mock.restore();
        adapter.isTaskTurnOnItsWay = false;
      }
    });

    it('the one the agent armed earlier is dropped without a line: nobody asked twice', async () => {
      adapter.name = openCodeAdapterName;
      const compactionEnd = createDeferredFlag();
      adapter.compactionEnd = compactionEnd.promise;
      await harness.runCommand('compact');
      compaction.armDeferredCompaction(key);
      await waitUntil('the armed one to be looked at', () => !compaction.checkIsDeferredCompactionArmed(key));
      await new Promise((resolve) => setTimeout(resolve, waitStepMs));
      assert.deepEqual(getReplyTexts(), [enDict['compact.started']]);
      assert.equal(compaction.checkIsThreadCompacting(key), true);
      compactionEnd.resolve();
      await waitUntil('the completion notice', () => getReplyTexts().length === 2);
      assert.equal(adapter.compactions, 1);
    });
  });

  describe('the start line says that the compaction starts, so it comes only when it does (TGC-164)', () => {
    beforeEach(() => { adapter.compactionResult = { ok: true, preTokens: null, postTokens: null }; });

    it('a compaction that cannot start is refused with no start line ahead of it, asked by a person or by the agent', async () => {
      adapter.refusal = enDict['compact.busy'];
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts(), [enDict['compact.busy']]);
      harness.replies.length = 0;
      compaction.armDeferredCompaction(key);
      await waitUntil('the armed one to be answered', () => getReplyTexts().length > 0);
      assert.deepEqual(getReplyTexts(), [enDict['compact.busy']]);
      harness.replies.length = 0;
      adapter.isActive = false;
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts(), [enDict['compact.start_agent_first']]);
      assert.equal(adapter.compactions, 0);
    });

    it('what the agent wrote before it stands above the start line', async () => {
      landAnswer = async () => {
        await new Promise((resolve) => setTimeout(resolve, waitStepMs));
        await harness.core.replyToThread(key, 'the answer');
      };
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts(), ['the answer', enDict['compact.started'], enDict['compact.done']]);
    });

    it('it does not wait for its line: a turn that began in those seconds would refuse it after the topic was told', async () => {
      const startLineSent = createDeferredFlag();
      holdReplies = startLineSent.promise;
      const command = harness.runCommand('compact');
      await waitUntil('the start line', () => getReplyTexts().length === 1);
      await waitUntil('the compaction', () => adapter.compactions === 1);
      assert.deepEqual(getReplyTexts(), [enDict['compact.started']], 'its end is told after the start line went out');
      startLineSent.resolve();
      await command;
      assert.deepEqual(getReplyTexts(), [enDict['compact.started'], enDict['compact.done']]);
    });
  });

  describe('a person interrupts the compaction (`/esc`, `/c`)', () => {
    const interrupted: CompactionResult = { ok: false, error: enDict['compact.failed'].replace('{reason}', 'Aborted') };
    const completed: CompactionResult = { ok: true, preTokens: null, postTokens: null };

    /** One `/compact` that ends with `result`, stopped by the person meanwhile when asked; its lines in the topic. */
    async function getLinesOfCompaction(result: CompactionResult, options: { isStoppedByPerson: boolean }): Promise<string[]> {
      const repliesBefore = getReplyTexts().length;
      const compactionEnd = createDeferredFlag();
      adapter.compactionEnd = compactionEnd.promise;
      adapter.compactionResult = result;
      await harness.runCommand('compact');
      if (options.isStoppedByPerson) compaction.noteCompactionStoppedByPerson(key);
      compactionEnd.resolve();
      await waitUntil('the end line', () => getReplyTexts().length === repliesBefore + 2);
      return getReplyTexts().slice(repliesBefore);
    }

    it('the topic reads that it was stopped, not that it failed; the next one that fails by itself still says so', async () => {
      adapter.name = openCodeAdapterName;
      assert.deepEqual(await getLinesOfCompaction(interrupted, { isStoppedByPerson: true }), [enDict['compact.started'], enDict['compact.stopped']]);
      assert.deepEqual(await getLinesOfCompaction(interrupted, { isStoppedByPerson: false }), [enDict['compact.started'], interrupted.error]);
    });

    it('one that was done before the interrupt reached it is reported as done', async () => {
      adapter.name = openCodeAdapterName;
      assert.deepEqual(await getLinesOfCompaction(completed, { isStoppedByPerson: true }), [enDict['compact.started'], enDict['compact.done']]);
    });

    it('a backend that knows how it ended keeps its own answer: the interrupt may have stopped only the turn ahead', async () => {
      adapter.name = openCodeAdapterName;
      adapter.tellsStoppedCompaction = true;
      assert.deepEqual(await getLinesOfCompaction(interrupted, { isStoppedByPerson: true }), [enDict['compact.started'], interrupted.error]);
    });

    it('an interrupt of an ordinary turn says nothing about a compaction that starts later', async () => {
      adapter.name = openCodeAdapterName;
      compaction.noteCompactionStoppedByPerson(key);
      assert.deepEqual(await getLinesOfCompaction(interrupted, { isStoppedByPerson: false }), [enDict['compact.started'], interrupted.error]);
    });

    it('only the person\'s own `/esc` and `/c` count: the bot interrupts turns for its own reasons too', () => {
      assert.match(getSourceSlice('const adapter = getThreadAdapter(key);\n  if (adapter.sendEscape) {', '{ isTalkerAllowed: true });'), /noteCompactionStoppedByPerson\(key\);\n\s*noteInputReachesAgent\(key\);\n\s*adapter\.sendEscape\(key\);/);
      assert.match(getSourceSlice("command('c', ", "command('y', "), /noteCompactionStoppedByPerson\(key\);\n\s*noteInputReachesAgent\(key\);\n\s*adapter\.sendSignal\(key, 'SIGINT'\);/);
      assert.equal(botSource.match(/noteCompactionStoppedByPerson\(key\)/g)?.length, 2);
    });
  });

  describe('the conversation ends while its compaction runs (`/new`, `/quit`, another backend, a process that died)', () => {
    /** Start the compaction the agent asked for: nothing holds the topic's next messages meanwhile. */
    async function startAgentAskedCompaction(): Promise<void> {
      compaction.armDeferredCompaction(key);
      await waitUntil('the agent-asked compaction to start', () => compaction.checkIsThreadCompacting(key));
    }

    async function getCompactionStamp(): Promise<number> {
      return harness.state.getCompactIdleTracking(key).lastCompactionAt;
    }

    /** What a compaction that lost its conversation comes back with: OpenCode answers its call as done, Claude Code's process is gone. */
    const lateResults: Array<{ name: string; result: CompactionResult }> = [
      { name: 'reported as done', result: { ok: true, preTokens: null, postTokens: null } },
      { name: 'reported as failed', result: { ok: false, error: 'the session ended before the compaction confirmed' } },
    ];

    for (const { name, result } of lateResults) {
      it(`${name}: the topic hears nothing of it, and the next conversation does not count as compacted`, async () => {
        const compactionEnd = createDeferredFlag();
        adapter.compactionEnd = compactionEnd.promise;
        adapter.compactionResult = result;
        await startAgentAskedCompaction();
        compaction.clearThreadCompaction(key);
        await harness.state.setAgent(key, { name: adapter.name, claudeSessionId: 'session-after-new' });
        compactionEnd.resolve();
        await waitUntil('the compaction to be over', () => !compaction.checkIsThreadCompacting(key));
        await new Promise((resolve) => setTimeout(resolve, waitStepMs));
        assert.deepEqual(getReplyTexts(), [enDict['compact.started']], 'only the start line, posted while the old conversation was there');
        assert.equal(await getCompactionStamp(), 0, 'the new conversation was never compacted');
      });
    }

    for (const { name, result } of lateResults) {
      it(`one taken up after a bot restart, ${name}: the same silence`, async () => {
        const compactionEnd = createDeferredFlag();
        const told = compaction.narrateRecoveredCompaction(key, compactionEnd.promise.then(() => result));
        compaction.clearThreadCompaction(key);
        await harness.state.setAgent(key, { name: adapter.name, claudeSessionId: 'session-after-new' });
        compactionEnd.resolve();
        await told;
        assert.deepEqual(getReplyTexts(), []);
        assert.equal(await getCompactionStamp(), 0, 'the new conversation was never compacted');
      });
    }

    it('while the agent\'s last text still lands: the conversation that took its place is not compacted, and no line says so', async () => {
      const answerLanded = createDeferredFlag();
      let isLanding = false;
      landAnswer = async () => {
        isLanding = true;
        await answerLanded.promise;
      };
      const command = harness.runCommand('compact');
      await waitUntil('the text to be landing', () => isLanding);
      compaction.clearThreadCompaction(key);
      answerLanded.resolve();
      await command;
      assert.equal(adapter.compactions, 0);
      assert.deepEqual(getReplyTexts(), []);
    });

    it('a compaction that failed in a conversation that lives on still says so', async () => {
      adapter.compactionResult = { ok: false, error: 'the model is not available' };
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts(), [enDict['compact.started'], 'the model is not available']);
    });
  });

  describe('the agent carries its proposals over from one summary to the next: a topic gets each of them once', () => {
    /** The same two items as {@link instructionGapsText}, renumbered and with other markdown, and a new one between them. */
    const newItem = '2. Mistake: restarted the dev server without asking. Change: a reuse-first line in tools.md.';
    const grownSection = [
      '1. **Mistake (repeated):** pushed without asking. **Change:** add a `never-push-without-permission` rule to CLAUDE.md.',
      newItem,
      '3. Mistake: skipped the lint step. Change: a lint line in the commit skill.',
    ].join('\n');

    function getSectionMessages(): string[] {
      return getReplyTexts().filter((text) => text.includes(enDict['compact.selfReviewHeader']));
    }

    it('two compactions with the same list: one self-review message, and the second compaction ends in its short line', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      await harness.runCommand('compact');
      assert.equal(getSectionMessages().length, 1, 'the first compaction posts the list');

      harness.replies.length = 0;
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts().map((text) => Array.from(text)[0]), ['🧹', '✅'], 'nothing new: only the notices');
    });

    it('one new item in the carried-over list: only that item is posted, under the number the agent gave it', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      await harness.runCommand('compact');
      harness.replies.length = 0;

      adapter.summary = buildSummary(grownSection);
      await harness.runCommand('compact');
      assert.deepEqual(getSectionMessages(), [`${enDict['compact.selfReviewHeader']}\n\n${newItem}`]);
    });

    it('a self-review Telegram refused was not shown: the next compaction posts it', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      isSelfReviewRefused = true;
      await harness.runCommand('compact');
      assert.deepEqual(getSectionMessages(), []);

      isSelfReviewRefused = false;
      await harness.runCommand('compact');
      assert.deepEqual(getSectionMessages(), [`${enDict['compact.selfReviewHeader']}\n\n${instructionGapsText}`]);
    });

    it('every other way a self-review reaches the topic knows what was posted: the idle compaction, the CLI\'s own one, a stream (OpenCode)', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      await harness.runCommand('compact');
      harness.replies.length = 0;

      // The idle mark is measured from nothing again: it skips a conversation that has not grown since the last compaction.
      await harness.state.clearCompactIdleTracking(key);
      compaction.markThreadTurnProducedOutput(key);
      compaction.noteThreadActivity(key);
      await idleFireFinished.promise;
      assert.deepEqual(getReplyTexts(), [enDict['compactOnIdle.notice']], 'the idle compaction: the short notice alone');

      await compaction.postOwnCompactionInstructionGaps(key);
      assert.deepEqual(getSectionMessages(), [], 'the CLI\'s own compaction');

      // The repeated list and then a grown one: the second message is the barrier that shows nothing came of the first.
      compaction.routeStreamedCompactionSummaryTail(key, buildSummary(instructionGapsText), { isCompactionSummary: true, compactionSummaryMessageId: 'msg_repeat_1', isContinuation: false });
      compaction.routeStreamedCompactionSummaryTail(key, buildSummary(grownSection), { isCompactionSummary: true, compactionSummaryMessageId: 'msg_repeat_2', isContinuation: false });
      await waitUntil('the new item of the stream', () => getSectionMessages().length > 0);
      assert.deepEqual(getSectionMessages(), [`${enDict['compact.selfReviewHeader']}\n\n${newItem}`], 'the server\'s own compaction on a streaming backend');
    });
  });

  describe('a compaction the bot runs: /compact and the agent\'s own compact_conversation (one seam)', () => {
    it('summary HIDDEN: the completion line, then the section ALONE under its own header — the full summary stays out', async () => {
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      assert.ok(adapter.lastInstruction?.includes(compactionGapsGuidance), 'the agent is asked for the section while `/compact_self_review` is on (the default)');
      const texts = getReplyTexts();
      assert.equal(texts.length, 3, `started, done, the section: ${JSON.stringify(texts)}`);
      assert.equal(texts[0], enDict['compact.started']);
      assert.equal(texts[1], enDict['compact.done_tokens'].replace('{pre}', formatTokenCount(25_600)).replace('{post}', formatTokenCount(2_800)), 'the completion line, with the token counts');
      assert.equal(texts[2], `${enDict['compact.selfReviewHeader']}\n\n${instructionGapsText}`);
      assert.ok(!texts.some((text) => text.includes(enDict['compact.summaryHeader'])), 'the full summary is not posted');
      assert.ok(!texts.some((text) => text.includes('finish the refactor')), 'nothing of the summary body is posted');
      assert.ok(!texts[2].includes('<<<'), 'no marker reaches the topic');
    });

    it('summary SHOWN: the full summary carries the section — one message, markers stripped, the section not posted a second time', async () => {
      await setSummaryVisible(true);
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      const texts = getReplyTexts();
      assert.equal(texts.length, 3, `started, done, the full summary: ${JSON.stringify(texts)}`);
      assert.ok(texts[2].startsWith(enDict['compact.summaryHeader']));
      assert.equal(countRepliesWith(instructionGapsText), 1, 'the section is in exactly one message');
      assert.ok(!texts.some((text) => text.startsWith(enDict['compact.selfReviewHeader'])), 'no separate section message');
      assert.ok(texts[2].includes('finish the refactor') && texts[2].includes('Next: run the suite.'), 'the summary body and the closing section are there');
      assert.ok(!texts[2].includes('<<<'), 'the markers of both sections are stripped');
      // The proposals are labelled, so they do not blur into the numbered next steps right after them.
      assert.ok(texts[2].includes(`${enDict['compact.selfReviewHeader']}\n${instructionGapsText}\n`), `the section sits under its header: ${texts[2]}`);
      assert.equal(texts[2].split(enDict['compact.selfReviewHeader']).length - 1, 1, 'one header');
    });

    it('a section that says there were no mistakes (the none line, or nothing) posts nothing, in either mode', async () => {
      for (const body of [compactionNoGapsLine, '']) {
        for (const isVisible of [false, true]) {
          await setSummaryVisible(isVisible);
          adapter.summary = buildSummary(body);
          await harness.runCommand('compact');
          assert.ok(!getReplyTexts().some((text) => text.includes(enDict['compact.selfReviewHeader'])), `no section message and no header over an empty section (visible: ${isVisible}, body "${body}")`);
          // Neither as a section of its own nor inside the full summary: it is scaffolding, like the markers.
          assert.ok(!getReplyTexts().some((text) => text.includes(compactionNoGapsLine)), `the none line never reaches the topic (visible: ${isVisible})`);
          harness.replies.length = 0;
        }
      }
    });

    it('a summary with no section at all, or none that could be read, posts nothing with the summary hidden', async () => {
      adapter.summary = '## Goals\n- finish the refactor';
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts().map((text) => Array.from(text)[0]), ['🧹', '✅'], 'only the notices');

      harness.replies.length = 0;
      adapter.summary = null;
      await harness.runCommand('compact');
      assert.deepEqual(getReplyTexts().map((text) => Array.from(text)[0]), ['🧹', '✅'], 'only the notices');
    });

    it('a backend that streams its own summary, the summary HIDDEN: its stream is dropped, so the bot reads the section itself and posts it AFTER its notices', async () => {
      adapter.streamsCompactionSummary = true;
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      const texts = getReplyTexts();
      assert.equal(adapter.summaryReads, 1, 'the summary is read once');
      assert.equal(texts.length, 3, `started, done, the section: ${JSON.stringify(texts)}`);
      assert.equal(texts[0], enDict['compact.started']);
      assert.ok(texts[1].startsWith('✅'));
      assert.equal(texts[2], `${enDict['compact.selfReviewHeader']}\n\n${instructionGapsText}`);
    });

    it('a backend that streams its own summary, the summary SHOWN: the stream carries it, so the bot reads and posts nothing', async () => {
      adapter.streamsCompactionSummary = true;
      adapter.summary = buildSummary(instructionGapsText);
      await setSummaryVisible(true);

      await harness.runCommand('compact');

      assert.equal(adapter.summaryReads, 0, 'the summary is not read');
      assert.deepEqual(getReplyTexts().map((text) => Array.from(text)[0]), ['🧹', '✅'], 'only the notices: the summary comes by the stream');
    });

    it('a long section is SPLIT to Telegram\'s limit, never truncated, the header on the first part', async () => {
      const longSection = Array.from({ length: 400 }, (_, index) => `${index + 1}. Mistake ${index + 1}: a long line that repeats. Change: edit rule ${index + 1}.`).join('\n');
      adapter.summary = buildSummary(longSection);

      await harness.runCommand('compact');

      const parts = getReplyTexts().slice(2);
      assert.ok(parts.length >= 2, `split into several messages, got ${parts.length}`);
      assert.ok(parts.every((part) => part.length <= MAX_MESSAGE_LEN), 'every part fits one Telegram message');
      assert.ok(parts[0].startsWith(enDict['compact.selfReviewHeader']));
      const posted = parts.join('\n');
      assert.ok(posted.includes('400. Mistake 400:') && posted.includes('1. Mistake 1:'), 'nothing is cut off');
    });
  });

  describe('the idle compaction', () => {
    /** The topic goes quiet after a turn: the idle fire compacts and stops the conversation; resolves when it is done. */
    async function runIdleCompaction(): Promise<void> {
      compaction.markThreadTurnProducedOutput(key);
      compaction.noteThreadActivity(key);
      await idleFireFinished.promise;
    }

    it('summary HIDDEN: the short notice, then the section alone', async () => {
      adapter.summary = buildSummary(instructionGapsText);

      await runIdleCompaction();

      const texts = getReplyTexts();
      assert.equal(texts.length, 2, JSON.stringify(texts));
      assert.equal(texts[0], enDict['compactOnIdle.notice']);
      assert.equal(texts[1], `${enDict['compact.selfReviewHeader']}\n\n${instructionGapsText}`);
    });

    it('summary SHOWN: the notice, then the full summary only — the section is not repeated', async () => {
      await setSummaryVisible(true);
      adapter.summary = buildSummary(instructionGapsText);

      await runIdleCompaction();

      const texts = getReplyTexts();
      assert.equal(texts.length, 2, JSON.stringify(texts));
      assert.equal(texts[0], enDict['compactOnIdle.notice']);
      assert.ok(texts[1].startsWith(enDict['compact.summaryHeader']));
      assert.equal(countRepliesWith(instructionGapsText), 1);
    });

    it('with a question to ask again: notice → section → the re-asked question, which stays LAST with its buttons', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      pendingQuestions.set(keyString, { data: { requestId: 'que_1', questions: [question] }, messageId: 77, answers: [null], currentIndex: 0 });

      await runIdleCompaction();

      const texts = getReplyTexts();
      assert.equal(texts.length, 3, JSON.stringify(texts));
      assert.equal(texts[0], enDict['compactOnIdle.notice']);
      assert.ok(texts[1].startsWith(enDict['compact.selfReviewHeader']));
      assert.ok(harness.getKeyboardData(harness.replies[2]).flat().some((data) => data.startsWith('reask_')), 'the re-asked question is the last message and carries its buttons');
    });
  });

  describe('the idle compaction of a backend that streams its own summary (OpenCode), the summary hidden', () => {
    it('notice → section → the re-asked question, which stays LAST — the section is read after the compaction, not taken from a stream that may still be arriving', async () => {
      adapter.streamsCompactionSummary = true;
      adapter.summary = buildSummary(instructionGapsText);
      pendingQuestions.set(keyString, { data: { requestId: 'que_1', questions: [question] }, messageId: 77, answers: [null], currentIndex: 0 });
      compaction.markThreadTurnProducedOutput(key);
      compaction.noteThreadActivity(key);
      await idleFireFinished.promise;

      const texts = getReplyTexts();
      assert.equal(texts.length, 3, JSON.stringify(texts));
      assert.equal(texts[0], enDict['compactOnIdle.notice']);
      assert.ok(texts[1].startsWith(enDict['compact.selfReviewHeader']));
      assert.ok(harness.getKeyboardData(harness.replies[2]).flat().some((data) => data.startsWith('reask_')), 'the re-asked question is the last message and carries its buttons');
    });
  });

  describe('the CLI\'s own compaction at a context overflow (nobody posts its summary)', () => {
    it('posts the section whatever /compact_summary says', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      for (const isVisible of [false, true]) {
        await setSummaryVisible(isVisible);
        await harness.state.setPostedSelfReviewItems(key, []);
        await compaction.postOwnCompactionInstructionGaps(key);
        assert.deepEqual(getReplyTexts(), [`${enDict['compact.selfReviewHeader']}\n\n${instructionGapsText}`], `visible: ${isVisible}`);
        harness.replies.length = 0;
      }
    });

    it('a compaction the bot is running itself is left to its caller — no second post from the event that announces it', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      compaction.threadsCompacting.add(keyString);
      try {
        await compaction.postOwnCompactionInstructionGaps(key);
      } finally {
        compaction.threadsCompacting.delete(keyString);
      }
      assert.deepEqual(getReplyTexts(), []);
      assert.equal(adapter.summaryReads, 0, 'the summary is not even read');
    });

    it('posts nothing when there is no section, no readable summary, a streaming backend or a tracker issue', async () => {
      adapter.summary = buildSummary(compactionNoGapsLine);
      await compaction.postOwnCompactionInstructionGaps(key);
      adapter.summary = null;
      await compaction.postOwnCompactionInstructionGaps(key);
      adapter.summary = buildSummary(instructionGapsText);
      adapter.streamsCompactionSummary = true;
      await compaction.postOwnCompactionInstructionGaps(key);
      adapter.streamsCompactionSummary = false;
      await compaction.postOwnCompactionInstructionGaps(trackerKey);
      assert.deepEqual(getReplyTexts(), []);
    });
  });

  describe('`/compact_self_review` OFF', () => {
    beforeEach(async () => {
      await harness.runCommand('compact_self_review', 'off');
      harness.replies.length = 0;
    });

    it('/compact and the agent\'s compact_conversation (one seam): the instruction asks for no section — the skills and the checklist stay — and nothing is posted, not even a section the summary holds', async () => {
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      assert.ok(adapter.lastInstruction, 'the compaction carries an instruction');
      assert.ok(!adapter.lastInstruction.includes(compactionGapsGuidance), 'no request for the section: no tokens are spent on it');
      assert.ok(!adapter.lastInstruction.includes(compactionGapsStartMarker), 'and no marker of it');
      assert.ok(adapter.lastInstruction.includes(compactionSkillsGuidance) && adapter.lastInstruction.includes(compactionChecklistGuidance), 'the skills and the checklist are still asked for');
      assert.deepEqual(getReplyTexts().map((text) => Array.from(text)[0]), ['🧹', '✅'], 'only the notices');
      assert.equal(adapter.summaryReads, 0, 'the summary is not even read: there is nothing of it to post');
    });

    it('back ON: the same compaction asks for the section again and posts it', async () => {
      await harness.runCommand('compact_self_review', 'on');
      harness.replies.length = 0;
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      assert.ok(adapter.lastInstruction?.includes(compactionGapsGuidance));
      assert.equal(countRepliesWith(instructionGapsText), 1);
    });

    it('a backend that bakes the resume guidance into its own compaction (OpenCode with the plugin) gets none from the bot, so nothing of the section rides the instruction either', async () => {
      adapter.checkHasCompactionResumeHook = async () => true;
      try {
        await harness.runCommand('compact');
        assert.ok(!(adapter.lastInstruction ?? '').includes(compactionGapsGuidance));
        await harness.runCommand('compact_self_review', 'on');
        await harness.runCommand('compact');
        assert.ok(!(adapter.lastInstruction ?? '').includes(compactionGapsGuidance), 'the plugin, not the bot, asks for it: the bot\'s instruction stays without it while the plugin is loaded');
      } finally {
        delete adapter.checkHasCompactionResumeHook;
      }
    });

    it('the summary hidden, a backend that streams its own: nothing is read and nothing is posted', async () => {
      adapter.streamsCompactionSummary = true;
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      assert.equal(adapter.summaryReads, 0);
      assert.deepEqual(getReplyTexts().map((text) => Array.from(text)[0]), ['🧹', '✅']);
    });

    it('the idle compaction: the instruction asks for no section and the topic gets the short notice alone', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      compaction.markThreadTurnProducedOutput(key);
      compaction.noteThreadActivity(key);
      await idleFireFinished.promise;

      assert.ok(adapter.lastInstruction && !adapter.lastInstruction.includes(compactionGapsGuidance));
      assert.deepEqual(getReplyTexts(), [enDict['compactOnIdle.notice']]);
    });

    it('the CLI\'s own overflow compaction posts nothing — the summary is not even read', async () => {
      adapter.summary = buildSummary(instructionGapsText);
      for (const isVisible of [false, true]) {
        await setSummaryVisible(isVisible);
        await compaction.postOwnCompactionInstructionGaps(key);
        assert.deepEqual(getReplyTexts(), [], `visible: ${isVisible}`);
      }
      assert.equal(adapter.summaryReads, 0);
    });

    it('a streaming backend\'s own compaction, the summary hidden: the section that arrives is not posted', async () => {
      const hints: OutboundHints = { isCompactionSummary: true, compactionSummaryMessageId: 'msg_off_1', isContinuation: false };
      assert.equal(compaction.routeStreamedCompactionSummaryTail(key, buildSummary(instructionGapsText), hints), null);
      await new Promise((resolve) => setTimeout(resolve, waitStepMs * 3));
      assert.deepEqual(getReplyTexts(), []);
    });

    it('a topic\'s own choice beats the default in both directions: ON in a topic under an OFF default asks and posts', async () => {
      await harness.runCommand('compact_self_review', 'on');
      harness.isGeneral = true;
      try {
        await harness.runCommand('compact_self_review', 'off');
      } finally {
        harness.isGeneral = false;
      }
      assert.equal(harness.state.getCompactSelfReviewGlobalDefault(), false);
      assert.equal(harness.state.checkIsCompactSelfReviewEnabled(key), true, 'this topic\'s override ON wins over the OFF default');
      harness.replies.length = 0;
      adapter.summary = buildSummary(instructionGapsText);

      await harness.runCommand('compact');

      assert.ok(adapter.lastInstruction?.includes(compactionGapsGuidance));
      assert.equal(countRepliesWith(instructionGapsText), 1);
    });
  });

  describe('a backend that streams its own summary (OpenCode): the tails of a summary the bot did not issue', () => {
    const streamedSummary = buildSummary(instructionGapsText);
    const firstId = 'msg_summary_1';
    const secondId = 'msg_summary_2';

    function tailHints(overrides: OutboundHints = {}): OutboundHints {
      return { isCompactionSummary: true, compactionSummaryMessageId: firstId, isContinuation: false, ...overrides };
    }

    async function settle(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, waitStepMs * 3));
    }

    describe('with the summary HIDDEN', () => {
      it('posts the section once its end marker has arrived — however the tails cut the markers — and once per summary', async () => {
        // Cut the summary in the middle of the start marker and of the end marker: no tail holds a whole marker line.
        const cutAt = [streamedSummary.indexOf(compactionGapsStartMarker) + 6, streamedSummary.indexOf(compactionGapsEndMarker) + 9];
        const tails = [streamedSummary.slice(0, cutAt[0]), streamedSummary.slice(cutAt[0], cutAt[1]), streamedSummary.slice(cutAt[1])];

        assert.equal(compaction.routeStreamedCompactionSummaryTail(key, tails[0], tailHints()), null, 'a hidden summary shows nothing');
        assert.equal(compaction.routeStreamedCompactionSummaryTail(key, tails[1], tailHints({ isContinuation: true })), null);
        await settle();
        assert.deepEqual(getReplyTexts(), [], 'the section is not complete yet: nothing is posted');
        assert.equal(compaction.routeStreamedCompactionSummaryTail(key, tails[2], tailHints({ isContinuation: true })), null);
        await waitUntil('the section to be posted', () => harness.replies.length === 1);
        assert.equal(harness.replies[0].text, `${enDict['compact.selfReviewHeader']}\n\n${instructionGapsText}`);

        compaction.routeStreamedCompactionSummaryTail(key, '\n1. load these skills: commit', tailHints({ isContinuation: true }));
        await settle();
        assert.equal(harness.replies.length, 1, 'more tails of the same summary post nothing more');
      });

      it('a second section in the SAME summary (the model restates it) is not posted again', async () => {
        compaction.routeStreamedCompactionSummaryTail(key, streamedSummary, tailHints());
        await waitUntil('the section', () => harness.replies.length === 1);
        compaction.routeStreamedCompactionSummaryTail(key, `\n${compactionGapsStartMarker}\n1. Mistake: restated. Change: restated.\n${compactionGapsEndMarker}`, tailHints({ isContinuation: true }));
        await settle();
        assert.equal(harness.replies.length, 1, 'one summary, one section message');
      });

      it('a LATER summary of the session is a new one — its section is posted even when every one of its tails is a continuation', async () => {
        // The server compacts again mid-turn, after the agent already streamed text: the adapter marks every tail of that
        // summary a continuation, so only the summary message's id tells it from the first one.
        compaction.routeStreamedCompactionSummaryTail(key, streamedSummary, tailHints());
        await waitUntil('the first section', () => harness.replies.length === 1);
        compaction.routeStreamedCompactionSummaryTail(key, buildSummary('1. Mistake: another one. Change: another rule.'), tailHints({ compactionSummaryMessageId: secondId, isContinuation: true }));
        await waitUntil('the second section', () => harness.replies.length === 2);
        assert.ok(harness.replies[1].text.endsWith('1. Mistake: another one. Change: another rule.'));
      });

      it('a summary whose section says there were no mistakes posts nothing', async () => {
        compaction.routeStreamedCompactionSummaryTail(key, buildSummary(compactionNoGapsLine), tailHints());
        await settle();
        assert.deepEqual(getReplyTexts(), []);
      });

      it('a summary of a compaction the BOT issued posts nothing from the stream — the bot reads its section itself, in order', async () => {
        compaction.routeStreamedCompactionSummaryTail(key, streamedSummary, tailHints({ isBotIssuedCompaction: true }));
        await settle();
        assert.deepEqual(getReplyTexts(), []);
      });

      it('a continuation with no first tail before it (the bot started mid-summary) never posts a half section', async () => {
        compaction.routeStreamedCompactionSummaryTail(key, `${instructionGapsText}\n${compactionGapsEndMarker}`, tailHints({ isContinuation: true }));
        await settle();
        assert.deepEqual(getReplyTexts(), []);
      });

      it('a tracker issue has no topic to post into', async () => {
        compaction.routeStreamedCompactionSummaryTail(trackerKey, streamedSummary, tailHints());
        await settle();
        assert.deepEqual(getReplyTexts(), []);
      });

      it('a thread that ends mid-summary forgets it: the next summary starts clean', async () => {
        compaction.routeStreamedCompactionSummaryTail(key, `${compactionGapsStartMarker}\n${instructionGapsText}`, tailHints());
        compaction.clearThreadCompaction(key);
        compaction.routeStreamedCompactionSummaryTail(key, `\n${compactionGapsEndMarker}`, tailHints({ isContinuation: true }));
        await settle();
        assert.deepEqual(getReplyTexts(), [], 'the end marker alone completes nothing');
      });
    });

    describe('with the summary SHOWN', () => {
      beforeEach(async () => {
        await setSummaryVisible(true);
      });

      it('what goes on to the topic has no marker line and no none line, the section sits under its header, and nothing is posted on the side', async () => {
        const shown = [] as string[];
        for (const [index, slice] of [streamedSummary.slice(0, 40), streamedSummary.slice(40, 130), streamedSummary.slice(130)].entries()) {
          const routed = compaction.routeStreamedCompactionSummaryTail(key, slice, tailHints({ isContinuation: index > 0 }));
          if (routed !== null) shown.push(routed.text);
        }
        const text = shown.join('');
        assert.ok(!text.includes('<<<'), `no marker reaches the topic: ${text}`);
        assert.ok(text.includes(`${enDict['compact.selfReviewHeader']}\n${instructionGapsText}\n`), `the section sits under its header: ${text}`);
        assert.ok(text.includes('finish the refactor'), 'the rest of the summary is shown');
        await settle();
        assert.deepEqual(getReplyTexts(), [], 'the bot posts nothing of its own: the stream is the summary');
      });

      it('a section that says «none» leaves no trace in what is shown', () => {
        const routed = compaction.routeStreamedCompactionSummaryTail(key, buildSummary(compactionNoGapsLine), tailHints());
        assert.ok(routed);
        assert.ok(!routed.text.includes(compactionNoGapsLine) && !routed.text.includes(enDict['compact.selfReviewHeader']) && !routed.text.includes('<<<'), routed.text);
      });

      it('a tail whose whole text is scaffolding is not shown, and the next one that is shown does not continue a message that was never started', () => {
        assert.equal(compaction.routeStreamedCompactionSummaryTail(key, `${compactionGapsStartMarker}\n`, tailHints()), null);
        const next = compaction.routeStreamedCompactionSummaryTail(key, '1. Mistake: a.\n', tailHints({ isContinuation: true }));
        assert.ok(next);
        assert.equal(next.isContinuation, false);
      });

      it('a tracker issue\'s summary passes through as it is', () => {
        assert.deepEqual(
          compaction.routeStreamedCompactionSummaryTail(trackerKey, streamedSummary, tailHints({ isContinuation: true })),
          { text: streamedSummary, isContinuation: true },
        );
      });
    });
  });
});
