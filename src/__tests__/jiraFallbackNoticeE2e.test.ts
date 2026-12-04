/**
 * @description What a Jira requester is told about a usage limit while the conversation MOVES to another Claude account, at PROCESS
 * level: the BUILT charness serving Jira only (`CONNECTORS=jira`) with a trusted group, against the fake Jira and the fake `claude`
 * (`jiraE2e/jiraFlowKit.ts`). The companion of `jiraFallbackSwitchE2e.test.ts` (the move and the waits themselves, on hand-overs): here the
 * triggers are @-mentions, and the point is the requester's comments. One flow, in order:
 *
 *   an account signed in by hand is adopted at the first usage poll, and a one-rung fallback list naming it is seeded
 *   → a person's @-mention on an issue not handed to the AI: its agent hits the usage limit and the conversation is being moved to the
 *     other account (the move's re-spawn is slowed to a few seconds), and a SECOND person's mention arrives meanwhile. The wait of the
 *     limit is armed until the move has cancelled it, and the second mention opens its request in that time: neither request is told
 *     «🚧 Usage limit reached — the answer will come after …» (the work did not wait), and the agent on the other account answers
 *   → the launches never touched Telegram
 *
 * Only when no account can take the work over is the wait announced: `jiraFallbackSwitchE2e.test.ts` covers that (auto switch OFF, no
 * account free); `limitWaitAnswer.test.ts` the choice of the announced wait per request.
 *
 * Nothing leaves the machine: Jira and the bot MCP are on loopback, the agent is the fake. Everything the test starts is stopped in
 * `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { getPolledDecisions } from './jiraE2e/charnessLog';
import { fakeClaudeApiErrorOnceFileName, fakeClaudeLaunchDelayFileName, fakeClaudeLoginFileName, getLaunchSessionId } from './jiraE2e/fakeClaudeContract';
import {
  checkHasTurnOnLaunch,
  computeResetsAtIso,
  getAccountConfigDir,
  getLaunchOfTurn,
  getStatePath,
  readPersistedState,
  type PersistedState,
} from './e2e/fallbackFlowKit';
import {
  aiAccount,
  answerTimeoutMs,
  bootJiraOnly,
  colleague,
  fakeJira,
  getCharness,
  getCommentTexts,
  getLayout,
  getTurns,
  itHoldsIsolationBeforeBoot,
  itReachedNoTelegramPath,
  registerJiraFlowHooks,
  requester,
  resumeTimeoutMs,
  startCharness,
  toDo,
  trustedGroupName,
  waitFor,
} from './jiraE2e/jiraFlowKit';

/** The account an operator signed in by hand: nothing but a folder and a login on disk. */
const adoptedAccount = 'second';
const movingIssueKey = 'PROJ-60';
/** The first line of the wait a requester is told when no account can take the work over. */
const limitNoticeRe = /Usage limit reached/;
/**
 * How long the fake CLI waits before it reads its first message after a launch: the move's re-spawn onto the adopted account lasts that
 * long, the window the second mention must land in (its poll, a second or so, is far shorter).
 */
const respawnDelayMs = 8_000;

/** What the next turn of the fake agent ends on: the limit of an account, resetting a few days ahead. */
const usageLimitErrorText = `You've hit your session limit · resets ${computeResetsAtIso(2)}`;

/** Stop the instance, edit its `state.json` the way a persisted one would hold it, start it again. */
async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  await getCharness().stop();
  const persisted = readPersistedState(getLayout());
  edit(persisted);
  fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
  await startCharness();
}

/** The next turn of any fake agent ends on the usage limit {@link usageLimitErrorText}; the turns after it answer. */
function armUsageLimit(): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), usageLimitErrorText);
}

/** An issue not handed to the AI (assigned to the requester, in To Do). */
function createMentionIssue(issueKey: string): void {
  fakeJira.createIssue({ key: issueKey, summary: `[fake:answer] Task ${issueKey}`, description: 'A task to look at.', statusId: toDo.id, reporter: requester });
  fakeJira.assignIssue(issueKey, requester, requester);
}

/**
 * Whether the conversation of `issueKey` ran a turn under the adopted account's directory — its work went on there after the move. Read
 * off its session id, since the move's «continue» carries no issue key for the fake to label its turn with.
 */
function checkHasWorkedOnAdoptedAccount(issueKey: string): boolean {
  const sessionId = getLaunchSessionId(getLaunchOfTurn(getLayout(), issueKey, 0).argv) ?? '';
  return checkHasTurnOnLaunch(getLayout(), { sessionId, configDir: getAccountConfigDir(getLayout(), adoptedAccount), model: 'opus' });
}

/** The decisions the polls logged for the issue's mentions (`KEY#mention:<id>`), in order. */
function listMentionDecisionsOf(issueKey: string): Array<{ issueKey: string; decision: string }> {
  return getPolledDecisions(getCharness().output).filter((entry) => entry.issueKey.startsWith(`${issueKey}#mention:`));
}

describe('The usage-limit notice of a Jira conversation that moves to another account end to end: built charness serving Jira only, fake Jira, fake claude', () => {
  registerJiraFlowHooks({
    layoutPrefix: 'charness-j-fbnotice-',
    config: { adapter: 'claude-json-stream', trustedGroup: trustedGroupName, mentionMode: 'answer' },
  });

  itHoldsIsolationBeforeBoot();

  it('adopts the account an operator signed in by hand, and a one-rung fallback list names it', async () => {
    fakeJira.addGroup(trustedGroupName, [requester, colleague]);
    const dataDir = getLayout().dataDir;
    const signedInDir = createClaudeProfileLayout({ dataDir, name: adoptedAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') });
    fs.writeFileSync(path.join(signedInDir, fakeClaudeLoginFileName), JSON.stringify({ method: 'claudeai' }));
    await bootJiraOnly();
    await waitFor('the signed-in folder adopted and probed', answerTimeoutMs, () => {
      const profiles = fs.existsSync(getStatePath(getLayout())) ? readPersistedState(getLayout()).claudeProfiles : undefined;
      return profiles?.[adoptedAccount]?.loggedIn === true;
    });
    // Seeded while the bot is down: the usage figures of a real sign-in cannot be read here.
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: adoptedAccount, model: null }];
    });
  });

  it('a mention hits the limit and a second person mentions the AI while the conversation is being moved: the wait the move cancels is told to neither request', async () => {
    const delayPath = path.join(getLayout().fakeStateDir, fakeClaudeLaunchDelayFileName);
    fs.writeFileSync(delayPath, respawnDelayMs.toString());
    try {
      createMentionIssue(movingIssueKey);
      const issue = fakeJira.getIssue(movingIssueKey);
      armUsageLimit();
      fakeJira.addComment(movingIssueKey, requester, 'please look at this', { mentions: [aiAccount] });
      await waitFor(`${movingIssueKey}: the first turn under way, ended on the limit`, answerTimeoutMs, () => getTurns(movingIssueKey).length >= 1);

      const secondMentionId = fakeJira.addComment(movingIssueKey, colleague, 'me too: what is the state of it?', { mentions: [aiAccount] });
      await waitFor(`${movingIssueKey}: the second mention opened its request`, answerTimeoutMs, () =>
        listMentionDecisionsOf(movingIssueKey).some((entry) => entry.issueKey === `${movingIssueKey}#mention:${secondMentionId}` && entry.decision === 'request'));
      // The step proves nothing when the move was over already: the adopted account's process must not have taken a message yet.
      assert.equal(checkHasWorkedOnAdoptedAccount(movingIssueKey), false, 'precondition: the second request was opened while the conversation was still being moved, before it took a message on the other account');

      // The move's first prompt carries the second request's words, so the agent on the other account answers it.
      await waitFor(`${movingIssueKey}: answered by the agent on the other account`, resumeTimeoutMs, () =>
        checkHasWorkedOnAdoptedAccount(movingIssueKey) && getCommentTexts(issue).some((text) => text.includes(`Fake final answer for ${movingIssueKey}`)));
      const comments = getCommentTexts(issue);
      assert.ok(comments.every((text) => !limitNoticeRe.test(text)), `a request opened during the move was told of a wait that never was: ${comments.join(' | ')}`);
    } finally {
      fs.rmSync(delayPath, { force: true });
    }
  });

  itReachedNoTelegramPath();
});
