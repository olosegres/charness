/**
 * @description The top-priority pause (S4b) on a Jira-only instance, at PROCESS level: the BUILT charness, started the way an isolated
 * instance is started, against the fake Jira and the fake `claude` (`jiraE2e/jiraFlowKit.ts`); `settings.json` caps the task agents at
 * TWO; the wind-down and the 30-min protection are shortened (`CHARNESS_TEST_TIMINGS`), the 200 000-token rule is read off the fake's
 * reported context (its `context-tokens` file), never a test value. One flow, in order:
 *
 *   the boot (a trusted group, so a comment on a handed issue reaches its agent; projects PROJ, DEF and GHI)
 *   → PROJ-1 (Medium) and PROJ-2 (Low, its agent reads the pause's in-turn notice) fill both slots; a Highest hand-over (PROJ-3) pauses
 *     PROJ-2 — the newest of the two below the top — and starts in the same poll: PROJ-2 gets ONE pause comment (no hand-back), its
 *     running turn takes the notice and ends, its 260k context is compacted once, its process stops; its place is in the wait list
 *   → while paused, the requester's comment on PROJ-2 starts no turn and the place survives the polls
 *   → a slot frees (PROJ-1 answers): PROJ-2 resumes in the SAME conversation with ONE continue prompt that carries the held comment
 *     under the pause's own header, no comment is posted at the resume, and the agent answers
 *   → a victim that ignores the notice (PROJ-4) is interrupted when the wind-down is up and stopped; re-assigned while paused, one
 *     request opens when a slot frees, the pause lifted with no continue prompt
 *   → a victim whose turn leaves its own background task running is force-stopped FIRST, then resumed once for its compaction and
 *     stopped again; its resume's prompt carries the lost-work note
 *   → the crowded project first: PROJ runs three, DEF one (Low); a Highest GHI hand-over pauses PROJ's newest Medium, DEF keeps running
 *   → the instance invariants
 *
 * The pick and the slots' step are `priorityPause.test.ts` / `taskAgentSlots.test.ts`; the wind-down, resume, end and boot paths over
 * ports `taskPause.test.ts`; the Jira resume pass `jiraInbound.test.ts`. Nothing leaves the machine; everything the test starts is stopped
 * in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { fakeJiraSearchRequest } from './jiraE2e/fakeJira';
import { isolatedBaselineSettings, isolatedSettingsFileName } from './e2e/isolatedCharness';
import { fakeClaudeContextTokensFileName, fakeClaudeLogFileNames, getLaunchSessionId } from './jiraE2e/fakeClaudeContract';
import { pauseHeldPromptsHeader } from '../utils/limitHeldPrompts';
import { taskPauseInTurnNoticeMarker } from '../trackers/taskPauseText';
import type { OpenRequestState } from '../requests/types';
import type { TaskAgentWaitEntry } from '../trackers/types';
import {
  aiAccount,
  answerTimeoutMs,
  bootJiraOnly,
  checkIsProcessAlive,
  createIssue,
  fakeJira,
  getCharness,
  getCommentTexts,
  getLayout,
  getPrompts,
  getPromptsOfRequest,
  getSessionLaunchOf,
  getTurns,
  handIssueToAi,
  itHoldsIsolationBeforeBoot,
  itHoldsTheInstanceInvariants,
  readFakeLog,
  registerJiraFlowHooks,
  releaseHeldTurn,
  requester,
  colleague,
  restartPollWaitMs,
  trustedGroupName,
  waitFor,
  type FakeCompaction,
} from './jiraE2e/jiraFlowKit';

const maxConcurrent = 2;
/** The wind-down a victim's running turn gets before it is interrupted, shortened for the flow. */
const windDownMs = 8_000;
/** The protection after a person's word or a resume, shortened: the flow's own hand-overs are long past it when a pause picks. */
const protectionMs = 3_000;
/** What every turn of the fake reports as its context: over the 200 000 tokens a paused conversation is compacted above. */
const reportedContextTokens = 260_000;
/** How many polls a paused issue must stay untouched through: a poll is 2 s here. */
const quietPollCount = 3;
const pauseCommentPrefix = '⏸ The AI paused this issue to make room for a Highest-priority issue';

function getSettingsFilePath(): string {
  return path.join(path.dirname(getLayout().envFile), isolatedSettingsFileName);
}

/** A hand edit the way an editor saves it: a new file renamed over the old, so the bot's change stamp moves. */
function writeSettingsFileByHand(settings: object): void {
  const tempPath = `${getSettingsFilePath()}.by-hand`;
  fs.writeFileSync(tempPath, `${JSON.stringify(settings)}\n`);
  fs.renameSync(tempPath, getSettingsFilePath());
}

function readPersistedState(): { taskAgentWaitList?: TaskAgentWaitEntry[]; openRequests?: Record<string, OpenRequestState> } {
  return JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
}

/** The pause place of the issue in `state.json`'s wait list, or `undefined`. */
function readPausePlace(issueKey: string): TaskAgentWaitEntry | undefined {
  return (readPersistedState().taskAgentWaitList ?? []).find((entry) => entry.conversationKey.endsWith(`:${issueKey}`) && (entry.pausedRequestIds?.length ?? 0) > 0);
}

/** The issue's open requests as `state.json` holds them. */
function readOpenRequestsOf(issueKey: string): OpenRequestState[] {
  return Object.values(readPersistedState().openRequests ?? {}).filter((request) => request.origin.attributes.issueKey === issueKey);
}

function countSearches(): number {
  return fakeJira.requestLog.filter((request) => request === fakeJiraSearchRequest).length;
}

/** Wait until the instance polled `pollCount` more times. */
function waitForPolls(pollCount: number): Promise<void> {
  const searchesBefore = countSearches();
  return waitFor(`${pollCount} more polls`, restartPollWaitMs + pollCount * 5_000, () => countSearches() >= searchesBefore + pollCount);
}

/** The conversation id the issue's first session was launched with. */
function getFirstSessionId(issueKey: string): string {
  const [firstTurn] = getTurns(issueKey);
  const launch = firstTurn === undefined ? undefined : getSessionLaunchOf(firstTurn.pid);
  const sessionId = launch === undefined ? undefined : getLaunchSessionId(launch.argv);
  assert.ok(sessionId, `${issueKey}: its first session's id`);
  return sessionId;
}

/** Hand a new issue to the AI with a priority, and wait until its first turn runs. */
async function startWorkingIssue(issueKey: string, mode: string, priority: 'Highest' | 'High' | 'Medium' | 'Low'): Promise<void> {
  createIssue(issueKey, mode);
  fakeJira.setPriority(issueKey, priority, requester);
  handIssueToAi(issueKey, requester);
  await waitFor(`${issueKey}: its first turn under way`, answerTimeoutMs, () => getTurns(issueKey).length === 1);
}

function checkHasPauseComment(issueKey: string): boolean {
  return getCommentTexts(fakeJira.getIssue(issueKey)).some((text) => text.startsWith(pauseCommentPrefix));
}

describe('The top-priority pause on a Jira-only instance: built charness, fake Jira, fake claude (S4b)', () => {
  registerJiraFlowHooks({
    layoutPrefix: 'charness-j-pause-',
    config: {
      adapter: 'claude-json-stream',
      trustedGroup: trustedGroupName,
      extraProjectKeys: ['DEF', 'GHI'],
      extraTimings: { taskPauseWindDownMs: windDownMs, taskPauseProtectionMs: protectionMs },
    },
  });

  itHoldsIsolationBeforeBoot();

  it(`boots Jira-only with settings.json capping the task agents at ${maxConcurrent}; every turn reports a ${reportedContextTokens}-token context`, async () => {
    fakeJira.addGroup(trustedGroupName, [requester, colleague]);
    writeSettingsFileByHand({ ...isolatedBaselineSettings, taskAgents: { maxConcurrent } });
    fs.mkdirSync(getLayout().fakeStateDir, { recursive: true });
    fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeContextTokensFileName), reportedContextTokens.toString());
    await bootJiraOnly();
  });

  it('a Highest hand-over with every slot in use pauses the newest issue below it and starts in the same poll: one comment, the in-turn notice, one compaction above 200k, the stop', async () => {
    await startWorkingIssue('PROJ-1', 'hold-once', 'Medium');
    await startWorkingIssue('PROJ-2', 'pause-aware', 'Low');
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    const pausedSessionId = getFirstSessionId('PROJ-2');
    const pausedPid = getTurns('PROJ-2')[0].pid;

    await startWorkingIssue('PROJ-3', 'hang-once', 'Highest');
    await waitFor('PROJ-2\'s pause comment', answerTimeoutMs, () => checkHasPauseComment('PROJ-2'));
    assert.ok(getCharness().output.includes('[tasks] jira:PROJ:PROJ-2 paused for jira:PROJ:PROJ-3 (top)'), 'paused in PROJ-3\'s own check-in');
    const pauseComments = getCommentTexts(fakeJira.getIssue('PROJ-2'));
    assert.equal(pauseComments.length, 1, 'one comment');
    assert.match(pauseComments[0], /among the first of the Low-priority issues, when a slot frees up\. Comments added meanwhile are read when it resumes\.$/);
    assert.equal(fakeJira.getIssue('PROJ-2').assignee?.accountId, aiAccount.accountId, 'no hand-back: the issue stays the AI\'s');
    assert.equal(fakeJira.getIssue('PROJ-1').comments.length, 0, 'PROJ-1, started earlier and of a higher priority, is untouched');

    await waitFor('PROJ-2\'s running turn took the notice', answerTimeoutMs, () =>
      readFakeLog<{ issueKey: string; additionalContext: string }>(fakeClaudeLogFileNames.hooks).some((hook) => hook.issueKey === 'PROJ-2' && hook.additionalContext.includes(taskPauseInTurnNoticeMarker)));
    await waitFor('PROJ-2 compacted once above 200k', answerTimeoutMs, () =>
      readFakeLog<FakeCompaction>(fakeClaudeLogFileNames.compactions).some((compaction) => compaction.sessionId === pausedSessionId));
    await waitFor('PROJ-2\'s process stopped', answerTimeoutMs, () => !checkIsProcessAlive(pausedPid));
    assert.equal(readFakeLog<FakeCompaction>(fakeClaudeLogFileNames.compactions).filter((compaction) => compaction.sessionId === pausedSessionId).length, 1);
    assert.equal(getTurns('PROJ-2').length, 1, 'the paused turn ended; nothing started another');
    assert.deepEqual(readPausePlace('PROJ-2')?.pausedRequestIds, readOpenRequestsOf('PROJ-2').map((request) => request.id));
    assert.ok(readOpenRequestsOf('PROJ-2').every((request) => request.isPriorityPaused === true), 'its request stays open, paused');
  });

  it('while paused: the requester\'s comment starts no turn, and the place survives the polls', async () => {
    fakeJira.addComment('PROJ-2', requester, 'Please also keep the old column.');
    await waitForPolls(quietPollCount);
    assert.equal(getTurns('PROJ-2').length, 1);
    assert.equal(getPrompts('PROJ-2').length, 1, 'the comment is held for the resume');
    assert.notEqual(readPausePlace('PROJ-2'), undefined, 'the place stays (its hand-over is seen at every poll)');
  });

  it('a slot frees: PROJ-2 resumes in the SAME conversation, ONE continue prompt carries the held comment, no comment at the resume', async () => {
    const pausedSessionId = getFirstSessionId('PROJ-2');
    releaseHeldTurn();
    await waitFor('PROJ-2\'s continue prompt', answerTimeoutMs, () => getPrompts('PROJ-2').length === 2);
    const continuePrompt = getPrompts('PROJ-2')[1];
    assert.ok(continuePrompt.text.includes('[Issue resumed · request'), continuePrompt.text);
    assert.ok(continuePrompt.text.includes(pauseHeldPromptsHeader), 'what was held rides it under the pause\'s own header');
    assert.ok(continuePrompt.text.includes('Please also keep the old column.'), continuePrompt.text);
    const launch = getSessionLaunchOf(continuePrompt.pid);
    assert.equal(launch === undefined ? undefined : getLaunchSessionId(launch.argv), pausedSessionId, 'the same conversation, resumed');
    await waitFor('PROJ-2 answered and handed back', answerTimeoutMs, () => fakeJira.getIssue('PROJ-2').assignee?.accountId === requester.accountId);
    const aiComments = fakeJira.getIssue('PROJ-2').comments.filter((comment) => comment.author.accountId === aiAccount.accountId);
    assert.equal(aiComments.length, 2, 'the pause comment and the answer: nothing at the resume');
    assert.ok(getCharness().output.includes('[tasks] jira:PROJ:PROJ-2 resumed'));
    assert.equal(getPrompts('PROJ-2').length, 2, 'one prompt, not one per held item');
  });

  it('a victim that ignores the notice is interrupted when the wind-down is up and stopped; re-assigned while paused, one request opens when a slot frees — no continue prompt', async () => {
    await startWorkingIssue('PROJ-4', 'pause-deaf', 'Low');
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    const deafPid = getTurns('PROJ-4')[0].pid;
    await startWorkingIssue('PROJ-5', 'hold-once', 'Highest');
    await waitFor('PROJ-4\'s pause comment', answerTimeoutMs, () => checkHasPauseComment('PROJ-4'));
    await waitFor('PROJ-4 interrupted after the wind-down', windDownMs + answerTimeoutMs, () =>
      getCharness().output.includes('[tasks] jira:PROJ:PROJ-4 paused: its turn still runs after the wind-down; it is interrupted'));
    await waitFor('PROJ-4\'s process stopped', answerTimeoutMs, () => !checkIsProcessAlive(deafPid));

    handIssueToAi('PROJ-4', requester);
    await waitForPolls(quietPollCount);
    assert.equal(getPrompts('PROJ-4').length, 1, 'no slot: the newer hand-over waits on the pause place');
    releaseHeldTurn();
    await waitFor('PROJ-4\'s new request', answerTimeoutMs, () => getPrompts('PROJ-4').length === 2);
    const prompt = getPrompts('PROJ-4')[1].text;
    assert.ok(prompt.includes('[Request req_'), 'the new hand-over\'s own prompt');
    assert.ok(!prompt.includes('[Issue resumed'), 'the lift sends no continue prompt of its own');
    await waitFor('PROJ-4 answered and handed back', answerTimeoutMs, () => fakeJira.getIssue('PROJ-4').assignee?.accountId === requester.accountId);
    // The bot saves `state.json` a moment after the change (`DEFAULT_SAVE_DEBOUNCE_MS`), so the hand-back can be seen first.
    await waitFor('PROJ-4\'s place gone from state.json', answerTimeoutMs, () => readPausePlace('PROJ-4') === undefined);
    assert.equal(getPrompts('PROJ-4').length, 2, 'exactly one request opened');
  });

  it('a victim with its own background task left running: the forced stop comes FIRST, then one compaction through a resume and the stop again; the resume carries the lost-work note', async () => {
    // PROJ-3 still hangs (Highest); PROJ-8 takes the other slot.
    await startWorkingIssue('PROJ-8', 'pause-aware-background', 'Low');
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    const backgroundSessionId = getFirstSessionId('PROJ-8');
    const firstPid = getTurns('PROJ-8')[0].pid;
    await startWorkingIssue('PROJ-9', 'hold-once', 'Highest');
    await waitFor('PROJ-8\'s pause comment', answerTimeoutMs, () => checkHasPauseComment('PROJ-8'));
    await waitFor('PROJ-8\'s background work stopped first', answerTimeoutMs, () =>
      getCharness().output.includes('[tasks] jira:PROJ:PROJ-8 paused: its own background work is stopped first'));
    await waitFor('PROJ-8 compacted through a resume', answerTimeoutMs, () =>
      readFakeLog<FakeCompaction>(fakeClaudeLogFileNames.compactions).some((compaction) => compaction.sessionId === backgroundSessionId && compaction.pid !== firstPid));
    const compaction = readFakeLog<FakeCompaction>(fakeClaudeLogFileNames.compactions).find((entry) => entry.sessionId === backgroundSessionId);
    assert.ok(compaction);
    assert.ok(!checkIsProcessAlive(firstPid), 'the process that held the background task was stopped before the compaction');
    await waitFor('the compaction\'s process stopped again', answerTimeoutMs, () => !checkIsProcessAlive(compaction.pid));
    assert.equal(getPrompts('PROJ-8').length, 1, 'no turn started in the paused issue');

    const pausedRequestId = getTurns('PROJ-8')[0].requestId ?? '';
    releaseHeldTurn();
    // The continue prompt names its request, not the issue (the lost-work note opens it): found by its request.
    await waitFor('PROJ-8\'s continue prompt', answerTimeoutMs, () => getPromptsOfRequest(pausedRequestId).length === 2);
    const continuePrompt = getPromptsOfRequest(pausedRequestId)[1].text;
    assert.ok(continuePrompt.includes('[Issue resumed · request'), continuePrompt);
    assert.ok(continuePrompt.includes('the issue was paused so another task could take your place'), 'the lost-work note rides the resume');
    await waitFor('PROJ-8 answered and handed back', answerTimeoutMs, () => fakeJira.getIssue('PROJ-8').assignee?.accountId === requester.accountId);
  });

  it('the crowded project first: PROJ runs three, DEF one (Low) — a Highest GHI hand-over pauses PROJ\'s newest Medium, DEF keeps running', async () => {
    // PROJ-3 still hangs (Highest). Two more PROJ issues and one of DEF fill a cap of four.
    writeSettingsFileByHand({ ...isolatedBaselineSettings, taskAgents: { maxConcurrent: 4 } });
    await startWorkingIssue('PROJ-6', 'pause-aware', 'Medium');
    await startWorkingIssue('DEF-1', 'pause-aware', 'Low');
    await startWorkingIssue('PROJ-7', 'pause-aware', 'Medium');
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    await startWorkingIssue('GHI-1', 'answer', 'Highest');
    await waitFor('PROJ-7\'s pause comment', answerTimeoutMs, () => checkHasPauseComment('PROJ-7'));
    assert.ok(getCharness().output.includes('[tasks] jira:PROJ:PROJ-7 paused for jira:GHI:GHI-1 (top)'));
    assert.equal(fakeJira.getIssue('DEF-1').comments.length, 0, 'DEF\'s only issue keeps running though its priority is lower');
    assert.equal(fakeJira.getIssue('PROJ-6').comments.length, 0);
    // No limit from here: the invariants below start an agent of their own.
    writeSettingsFileByHand({ ...isolatedBaselineSettings, taskAgents: { maxConcurrent: 0 } });
  });

  itHoldsTheInstanceInvariants();
});
