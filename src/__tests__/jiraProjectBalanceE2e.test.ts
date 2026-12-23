/**
 * @description The per-project balancer (S4c) on a Jira-only instance, at PROCESS level: the BUILT charness against the fake Jira and the
 * fake `claude` (`jiraE2e/jiraFlowKit.ts`); `settings.json` caps the task agents at TWO with `taskAgents.projectBalance` on; projects PROJ
 * and DEF; a trusted group, so a reply on a waiting issue is read. One flow, in order:
 *
 *   the boot
 *   → PROJ-1 and PROJ-2 fill both slots (PROJ runs two); DEF-1 is handed over: NO queued comment — its own agent posts ONE offer naming
 *     PROJ-2 (the newest start of the crowded project), mentioning the requester; nothing is paused
 *   → the requester replies «yes, take it» in the offer's thread: the agent decides `take`, its final answer lands in that thread, PROJ-2
 *     gets the `balance` pause comment, and DEF-1's hand-over request opens in the SAME conversation — its prompt says the queue question
 *     is settled and that it is the work; PROJ-1 is untouched
 *   → PROJ-3 refills the slots; PROJ-4 waits (a plain queued comment, with the «projects with nothing running» clause); DEF-2 gets an offer,
 *     the requester answers «not urgent»: nothing is paused; the instance restarted: the «wait» is still on the place and no second offer
 *     comes; a slot frees: DEF-2 starts before PROJ-4, which queued first (the fair order)
 *   → PROJ-3 and PROJ-5 run; DEF-3 gets an offer; both PROJ issues turn High (nothing may be paused for a Medium issue); the instance
 *     restarted under a bot whose tool list changed (old tools): DEF-3's adopted process is stopped before the reply's queue run, which
 *     resumes the same conversation in a new process; the «take» finds nothing to pause and stays; restarted again with the «take» open:
 *     still recorded, nothing paused, no second offer; PROJ-5 turns Medium: the take pauses it and DEF-3 starts
 *   → the instance invariants
 *
 * The rules are `projectBalance.test.ts` / `taskAgentSlots.test.ts`; the Jira side (offer, replies, the settled line)
 * `jiraInbound.test.ts`. Nothing leaves the machine; everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { fakeJiraSearchRequest } from './jiraE2e/fakeJira';
import { isolatedBaselineSettings, isolatedSettingsFileName } from './e2e/isolatedCharness';
import { buildJiraQueuedText } from '../connectors/jira/answerSink';
import { getLaunchSessionId } from './jiraE2e/fakeClaudeContract';
import { getAdfText } from '../connectors/jira/adf';
import type { TaskAgentWaitEntry } from '../trackers/types';
import {
  aiAccount,
  answerTimeoutMs,
  bootJiraOnly,
  colleague,
  createIssue,
  fakeJira,
  getCharness,
  getCommentTexts,
  getLayout,
  getPrompts,
  getSessionLaunchOf,
  getTurns,
  checkIsProcessAlive,
  handIssueToAi,
  markToolDigestStale,
  itHoldsIsolationBeforeBoot,
  itHoldsTheInstanceInvariants,
  registerJiraFlowHooks,
  releaseHeldTurn,
  requester,
  restartPollWaitMs,
  startCharness,
  trustedGroupName,
  waitFor,
} from './jiraE2e/jiraFlowKit';

const maxConcurrent = 2;
/** The protection after a person's word or a resume, shortened: the flow's own hand-overs are long past it when an offer picks. */
const protectionMs = 3_000;
const quietPollCount = 3;
const balancePausePrefix = '⏸ The AI paused this issue so that a task of another project can start';

function getSettingsFilePath(): string {
  return path.join(path.dirname(getLayout().envFile), isolatedSettingsFileName);
}

function writeSettingsFileByHand(settings: object): void {
  const tempPath = `${getSettingsFilePath()}.by-hand`;
  fs.writeFileSync(tempPath, `${JSON.stringify(settings)}\n`);
  fs.renameSync(tempPath, getSettingsFilePath());
}

function readWaitEntry(issueKey: string): TaskAgentWaitEntry | undefined {
  const persisted: { taskAgentWaitList?: TaskAgentWaitEntry[] } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return (persisted.taskAgentWaitList ?? []).find((entry) => entry.conversationKey.endsWith(`:${issueKey}`));
}

function readTrackerPriorityLabel(issueKey: string): string | undefined {
  const persisted: { trackerPriorities?: Record<string, { label?: string }> } = JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
  return Object.entries(persisted.trackerPriorities ?? {}).find(([conversationKey]) => conversationKey.endsWith(`:${issueKey}`))?.[1].label;
}

function countSearches(): number {
  return fakeJira.requestLog.filter((request) => request === fakeJiraSearchRequest).length;
}

function waitForPolls(pollCount: number): Promise<void> {
  const searchesBefore = countSearches();
  return waitFor(`${pollCount} more polls`, restartPollWaitMs + pollCount * 5_000, () => countSearches() >= searchesBefore + pollCount);
}

/** The AI account's comments on the issue. */
function getAiComments(issueKey: string) {
  return fakeJira.getIssue(issueKey).comments.filter((comment) => comment.author.accountId === aiAccount.accountId);
}

/** Whether the AI comment `comment` stands in the thread of comment `rootId` (Jira sends the parent as a number). */
function checkIsInThread(comment: { parentId?: number }, rootId: string): boolean {
  return comment.parentId !== undefined && comment.parentId.toString() === rootId;
}

async function startWorkingIssue(issueKey: string, mode: string): Promise<void> {
  createIssue(issueKey, mode);
  fakeJira.setPriority(issueKey, 'Medium', requester);
  handIssueToAi(issueKey, requester);
  await waitFor(`${issueKey}: its first turn under way`, answerTimeoutMs, () => getTurns(issueKey).length === 1);
}

/** Hand a waiting issue over and wait for the offer comment its agent posts. */
async function handOverAndAwaitOffer(issueKey: string): Promise<string> {
  createIssue(issueKey, 'answer');
  fakeJira.setPriority(issueKey, 'Medium', requester);
  handIssueToAi(issueKey, requester);
  await waitFor(`${issueKey}: its offer comment`, answerTimeoutMs, () => getAiComments(issueKey).some((comment) => getAdfText(comment.body).includes('waits for a slot')));
  const offer = getAiComments(issueKey).find((comment) => getAdfText(comment.body).includes('waits for a slot'));
  assert.ok(offer);
  // The sink stamps the comment on the offer once Jira answered the post, and the state file is written after that.
  await waitFor(`${issueKey}: its offer comment on the place`, answerTimeoutMs, () => readWaitEntry(issueKey)?.offer?.commentId === offer.id);
  return offer.id;
}

describe('The per-project balancer on a Jira-only instance: built charness, fake Jira, fake claude (S4c)', () => {
  registerJiraFlowHooks({
    layoutPrefix: 'charness-j-balance-',
    config: {
      adapter: 'claude-json-stream',
      trustedGroup: trustedGroupName,
      extraProjectKeys: ['DEF'],
      extraTimings: { taskPauseProtectionMs: protectionMs, taskPauseWindDownMs: 8_000 },
      // DEF-3's offer process must outlive a restart and a poll, so the reply's queue run finds it live on its old tools.
      idleMinutes: '2',
    },
  });

  itHoldsIsolationBeforeBoot();

  it(`boots Jira-only with ${maxConcurrent} task agents at once and the project balance on`, async () => {
    fakeJira.addGroup(trustedGroupName, [requester, colleague]);
    writeSettingsFileByHand({ ...isolatedBaselineSettings, taskAgents: { maxConcurrent, projectBalance: true } });
    await bootJiraOnly();
  });

  it('a starved project\'s hand-over gets the offer INSTEAD of the queued comment: one comment naming the newest of the crowded project, nothing paused', async () => {
    await startWorkingIssue('PROJ-1', 'hold-once');
    await startWorkingIssue('PROJ-2', 'pause-aware');
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    await handOverAndAwaitOffer('DEF-1');
    assert.ok(getCharness().output.includes('[tasks] balance: DEF has nothing running → offer on DEF-1 (pause PROJ-2)'));
    const texts = getAiComments('DEF-1').map((comment) => getAdfText(comment.body));
    assert.equal(texts.length, 1, 'ONE comment: no queued notice beside the offer');
    assert.match(texts[0], /^@Requester\s/, 'it mentions the requester');
    assert.match(texts[0], /by pausing PROJ-2/);
    assert.equal(fakeJira.getIssue('PROJ-2').comments.length, 0, 'nothing is paused by the offer itself');
    assert.equal(readWaitEntry('DEF-1')?.offer?.state, 'open');
  });

  it('the requester\'s «take» in the offer\'s thread: PROJ-2 gets the balance pause, DEF-1 starts in the same conversation, the final lands in the reply\'s thread', async () => {
    const offerCommentId = readWaitEntry('DEF-1')?.offer?.commentId;
    assert.ok(offerCommentId, 'the offer\'s comment is on the place');
    const offerSessionId = (() => {
      const [offerTurn] = getTurns('DEF-1');
      const launch = offerTurn === undefined ? undefined : getSessionLaunchOf(offerTurn.pid);
      return launch === undefined ? undefined : getLaunchSessionId(launch.argv);
    })();
    fakeJira.addComment('DEF-1', requester, 'yes, take it', { parentId: offerCommentId });
    await waitFor('PROJ-2\'s balance pause comment', answerTimeoutMs, () => getCommentTexts(fakeJira.getIssue('PROJ-2')).some((text) => text.startsWith(balancePausePrefix)));
    await waitFor('DEF-1\'s hand-over prompt', answerTimeoutMs, () => getPrompts('DEF-1').some((prompt) => prompt.text.includes('[Request req_') && prompt.text.includes('Queue: the queue question on this issue is settled')));
    const startPrompt = getPrompts('DEF-1').find((prompt) => prompt.text.includes('Queue: the queue question on this issue is settled'));
    assert.match(startPrompt?.text ?? '', /settled \(Requester chose to take the slot\)\. This request is the work itself/);
    const startLaunch = startPrompt === undefined ? undefined : getSessionLaunchOf(startPrompt.pid);
    assert.equal(startLaunch === undefined ? undefined : getLaunchSessionId(startLaunch.argv), offerSessionId, 'the same conversation');
    await waitFor('the take\'s final in the reply\'s thread', answerTimeoutMs, () => getAiComments('DEF-1').some((comment) => checkIsInThread(comment, offerCommentId)));
    assert.ok(getCharness().output.includes('[tasks] jira:DEF:DEF-1 offer: take'), 'the decide is logged');
    assert.ok(getCharness().output.includes('[tasks] jira:PROJ:PROJ-2 paused for jira:DEF:DEF-1 (balance)'));
    assert.equal(fakeJira.getIssue('PROJ-1').comments.length, 0, 'PROJ-1, the older one, untouched');
    await waitFor('DEF-1 answered and handed back', answerTimeoutMs, () => fakeJira.getIssue('DEF-1').assignee?.accountId === requester.accountId);
  });

  it('«not urgent»: nothing paused; the «wait» survives a restart with no second offer; a free slot starts DEF-2 before PROJ-4, which queued first', async () => {
    // PROJ-2 resumed when DEF-1 gave its slot back and answers its continue prompt; PROJ-3 refills the slots beside PROJ-1.
    await waitFor('PROJ-2 resumed and handed back', answerTimeoutMs, () => fakeJira.getIssue('PROJ-2').assignee?.accountId === requester.accountId);
    await startWorkingIssue('PROJ-3', 'pause-aware');
    createIssue('PROJ-4', 'answer');
    fakeJira.setPriority('PROJ-4', 'Medium', requester);
    handIssueToAi('PROJ-4', requester);
    await waitFor('PROJ-4\'s queued comment', answerTimeoutMs, () => fakeJira.getIssue('PROJ-4').comments.length === 1);
    assert.deepEqual(getCommentTexts(fakeJira.getIssue('PROJ-4')), [buildJiraQueuedText(maxConcurrent, 0, 'Medium', true)]);
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    const offerCommentId = await handOverAndAwaitOffer('DEF-2');
    fakeJira.addComment('DEF-2', requester, 'not urgent, it can wait', { parentId: offerCommentId });
    await waitFor('DEF-2\'s «wait» recorded', answerTimeoutMs, () => readWaitEntry('DEF-2')?.offer?.decision === 'wait');
    await waitFor('the wait\'s final in the reply\'s thread', answerTimeoutMs, () => getAiComments('DEF-2').filter((comment) => checkIsInThread(comment, offerCommentId)).length === 1);
    assert.equal(fakeJira.getIssue('PROJ-3').comments.length, 0, 'nothing is paused');

    await getCharness().stop();
    await startCharness();
    await waitForPolls(quietPollCount);
    assert.equal(readWaitEntry('DEF-2')?.offer?.decision, 'wait', 'the «wait» is persisted with the place');
    assert.equal(getAiComments('DEF-2').filter((comment) => comment.parentId === undefined).length, 1, 'no second offer');

    releaseHeldTurn();
    await waitFor('DEF-2 started', answerTimeoutMs, () => getPrompts('DEF-2').some((prompt) => prompt.text.includes('Queue: the queue question on this issue is settled (a slot freed up)')));
    assert.equal(getTurns('PROJ-4').length, 0, 'PROJ-4, queued first, waits: the starved project went first');
  });

  it('old tools and a restart with an open «take»: the reply\'s queue run re-spawns the stale process; the take survives the restart and acts once a victim qualifies', async () => {
    await waitFor('DEF-2 and PROJ-4 answered and handed back', 2 * answerTimeoutMs, () => ['DEF-2', 'PROJ-4'].every((issueKey) => fakeJira.getIssue(issueKey).assignee?.accountId === requester.accountId));
    await startWorkingIssue('PROJ-5', 'pause-aware');
    await new Promise((resolve) => setTimeout(resolve, protectionMs));
    const offerCommentId = await handOverAndAwaitOffer('DEF-3');
    assert.ok(getCharness().output.includes('[tasks] balance: DEF has nothing running → offer on DEF-3 (pause PROJ-5)'));
    // Nothing may be paused for a Medium issue now: both running PROJ issues are of a higher priority.
    for (const issueKey of ['PROJ-3', 'PROJ-5']) fakeJira.setPriority(issueKey, 'High', requester);
    await waitFor('both PROJ issues read as High', answerTimeoutMs, () => ['PROJ-3', 'PROJ-5'].every((issueKey) => readTrackerPriorityLabel(issueKey) === 'High'));
    const [offerTurn] = getTurns('DEF-3');
    assert.equal(offerTurn?.queueKind, 'offer');

    await getCharness().stop();
    // A bot upgrade that changed the tools: DEF-3's live process was started with the old list (no task_queue_decide).
    markToolDigestStale(['jira:DEF:DEF-3']);
    const outputBeforeRestart = getCharness().output.length;
    await startCharness();
    const restartOutput = (): string => getCharness().output.slice(outputBeforeRestart);
    assert.ok(checkIsProcessAlive(offerTurn.pid), 'DEF-3\'s offer process is adopted live');
    fakeJira.addComment('DEF-3', requester, 'yes, take it', { parentId: offerCommentId });
    await waitFor('the take\'s final in the reply\'s thread', answerTimeoutMs, () => getAiComments('DEF-3').some((comment) => checkIsInThread(comment, offerCommentId)));
    assert.ok(restartOutput().includes('[tasks] jira:DEF:DEF-3: its process runs an older tool list; stopped when idle, so the queue run resumes it with the current tools'));
    assert.equal(checkIsProcessAlive(offerTurn.pid), false, 'the stale process was stopped before the reply\'s run');
    const replyTurn = getTurns('DEF-3').find((turn) => turn.queueKind === 'reply');
    assert.ok(replyTurn && replyTurn.pid !== offerTurn.pid, 'the reply ran in a new process');
    const sessionIdOf = (pid: number): string | undefined => {
      const launch = getSessionLaunchOf(pid);
      return launch === undefined ? undefined : getLaunchSessionId(launch.argv);
    };
    assert.equal(sessionIdOf(replyTurn.pid), sessionIdOf(offerTurn.pid), 'the same conversation, resumed with the current tools');
    await waitFor('DEF-3\'s «take» recorded', answerTimeoutMs, () => readWaitEntry('DEF-3')?.offer?.decision === 'take');
    assert.ok(restartOutput().includes('[tasks] jira:DEF:DEF-3 offer: take'), 'the decide is logged');
    assert.ok(!restartOutput().includes('(pause jira:PROJ:'), 'nothing could be paused: the take stays');

    await getCharness().stop();
    await startCharness();
    await waitForPolls(quietPollCount);
    assert.equal(readWaitEntry('DEF-3')?.offer?.decision, 'take', 'the open «take» is persisted with the place');
    assert.ok(['PROJ-3', 'PROJ-5'].every((issueKey) => !getCommentTexts(fakeJira.getIssue(issueKey)).some((text) => text.startsWith(balancePausePrefix))), 'nothing paused across the restart');
    assert.equal(getAiComments('DEF-3').filter((comment) => comment.parentId === undefined).length, 1, 'no second offer');

    fakeJira.setPriority('PROJ-5', 'Medium', requester);
    await waitFor('PROJ-5\'s balance pause comment', answerTimeoutMs, () => getCommentTexts(fakeJira.getIssue('PROJ-5')).some((text) => text.startsWith(balancePausePrefix)));
    await waitFor('DEF-3\'s hand-over prompt', answerTimeoutMs, () => getPrompts('DEF-3').some((prompt) => prompt.text.includes('[Request req_') && prompt.text.includes('Queue: the queue question on this issue is settled')));
    assert.ok(getCharness().output.includes('[tasks] jira:PROJ:PROJ-5 paused for jira:DEF:DEF-3 (balance)'));
    assert.equal(fakeJira.getIssue('PROJ-3').comments.length, 0, 'PROJ-3, still High, untouched');
    // No limit from here: the invariants below start an agent of their own.
    writeSettingsFileByHand({ ...isolatedBaselineSettings, taskAgents: { maxConcurrent: 0 } });
  });

  itHoldsTheInstanceInvariants();
});
