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
 *     «🚧 Usage limit reached — the answer will come after …» (the work did not wait), and the agent on the other account answers. The
 *     bot's log proves the order the step is about: the limit's plan, the second request, the move
 *   → the move cannot be made (the other account's launch is refused after a few seconds) while a second person's mention arrives: the
 *     wait stands after all, so it is told to BOTH requests, the one opened meanwhile included — none missed, none doubled — and to
 *     neither of them before the decision is made
 *   → the conversation is on the other account already when the move fails (the re-spawn that pins the rung's model is refused): it goes
 *     back to its own account and the wait stands (TGC-149). The requester is told once, the reset resumes the work there; the limit hit
 *     again and a second failed move put the new time into the SAME comment, and the next reset brings the answer
 *   → the launches never touched Telegram
 *
 * Which wait is told when, per request: `limitWaitAnswer.test.ts`; the marks of a decision under way, the exactly-once, the two limits in a
 * row: `limitWaitDecisions.test.ts`. A decision that ends in a wait for want of any account (auto switch OFF, none free) is
 * `jiraFallbackSwitchE2e.test.ts`.
 *
 * Nothing leaves the machine: Jira and the bot MCP are on loopback, the agent is the fake. Everything the test starts is stopped in
 * `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { resetBufferMs } from '../apiErrorRetry';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { getPolledDecisions } from './jiraE2e/charnessLog';
import {
  fakeClaudeApiErrorOnceFileName,
  fakeClaudeLaunchDelayFileName,
  fakeClaudeLaunchRefusalDelayFileName,
  fakeClaudeLoginFileName,
  fakeClaudeRefuseLaunchFileName,
  getLaunchSessionId,
} from './jiraE2e/fakeClaudeContract';
import {
  checkHasTurnOnLaunch,
  computeResetsAtIso,
  getAccountConfigDir,
  getLaunchOfTurn,
  getSessionLaunches,
  getStatePath,
  readPersistedState,
  waitForSessionRespawn,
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
/** The account every issue starts on. */
const ownAccount = 'default';
const jiraProjectKey = 'PROJ';
const movingIssueKey = 'PROJ-60';
/** The issue whose move cannot be made at all: the launch on the other account is refused. */
const refusedMoveIssueKey = 'PROJ-61';
/** The issue whose move fails halfway: it is on the other account when the re-spawn that pins the rung's model is refused. */
const pinnedMoveIssueKey = 'PROJ-62';
/** A model the conversation does not run (the fake's launches run `opus`), so the move pins it with a re-spawn of its own. */
const pinnedModel = 'sonnet';
/** The first line of the wait a requester is told when no account can take the work over. */
const limitNoticeRe = /Usage limit reached/;
/**
 * How long the fake CLI waits before it reads its first message after a launch: the move's re-spawn onto the adopted account lasts that
 * long, the window the second mention must land in (its poll, a second or so, is far shorter).
 */
const respawnDelayMs = 8_000;
/**
 * How long the fake CLI waits before it refuses a launch: the decision of a move that is going to fail is under way that long. The
 * second mention's poll (a second or so) and {@link quietWindowMs} fit well inside it.
 */
const refusalDelayMs = 6_000;
/** How long a step watches for a comment that must NOT come: short against {@link refusalDelayMs}, long against a comment's delivery (tens of ms). */
const quietWindowMs = 2_000;

/** The reset of a limit nobody waits out here: a few days ahead. */
const distantResetIso = computeResetsAtIso(2);
/** The reset of the one wait that ends on its own clock (after the bot's `resetBufferMs`): still ahead when its limit is planned. */
const nearResetLeadMs = 20_000;

/** Stop the instance, edit its `state.json` the way a persisted one would hold it, start it again. */
async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  await getCharness().stop();
  const persisted = readPersistedState(getLayout());
  edit(persisted);
  fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
  await startCharness();
}

/** The next turn of any fake agent ends on a usage limit that resets at `resetsAtIso`; the turns after it answer. */
function armUsageLimit(resetsAtIso: string = distantResetIso): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeApiErrorOnceFileName), `You've hit your session limit · resets ${resetsAtIso}`);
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

/** The bot's `[fallback]` log line of `issueKey`'s conversation (`<connector>:<project>:<issue>`) whose text after the prefix matches `textPattern`. */
function createFallbackLogPattern(issueKey: string, textPattern: string): RegExp {
  return new RegExp(`\\[fallback\\] jira:${jiraProjectKey}:${issueKey}: ${textPattern}`);
}

/** The poll's log line that opened a request for the mention `mentionId` of `issueKey` (`[jira] poll: KEY#mention:<id> request`, among the poll's other entries). */
function createRequestPollPattern(issueKey: string, mentionId: string | number): RegExp {
  return new RegExp(`\\[jira\\] poll: .*${issueKey}#mention:${mentionId} request`);
}

/**
 * Assert that `output` holds a line for each pattern, in this order — the order a step is about, read off the bot's own log instead of
 * assumed from the steps' timing.
 */
function assertLogOrder(output: string, expected: Array<{ description: string; pattern: RegExp }>): void {
  const positions = expected.map(({ description, pattern }) => {
    const match = pattern.exec(output);
    assert.ok(match, `the log has no line for: ${description}`);
    return { description, index: match.index };
  });
  for (let position = 1; position < positions.length; position += 1) {
    assert.ok(
      positions[position - 1].index < positions[position].index,
      `expected "${positions[position - 1].description}" before "${positions[position].description}" in the bot's log`,
    );
  }
}

/** Mention the AI on `issueKey` as `person` and wait until its agent answered (`[fake:answer]` issues): the conversation is up. */
async function mentionAndAwaitAnswer(issueKey: string, person: typeof requester, text: string): Promise<void> {
  fakeJira.addComment(issueKey, person, text, { mentions: [aiAccount] });
  await waitFor(`${issueKey}: answered`, answerTimeoutMs, () =>
    getCommentTexts(fakeJira.getIssue(issueKey)).some((comment) => comment.includes(`Fake final answer for ${issueKey}`)));
}

/** The comments of `issueKey` that tell a wait (a usage-limit notice). */
function listLimitNotices(issueKey: string): string[] {
  return getCommentTexts(fakeJira.getIssue(issueKey)).filter((text) => limitNoticeRe.test(text));
}

/** `HH:MM` of an instant in the time zone the notice `text` names. */
function getClockInNotice(text: string, epochMs: number): string {
  const zone = /will come after .*\d{2}:\d{2} (\S+?)\./.exec(text)?.[1];
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(epochMs);
}

/** Hold for `ms`: the one way to watch a comment that must not come. */
function holdFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    const outputStart = getCharness().output.length;
    try {
      createMentionIssue(movingIssueKey);
      const issue = fakeJira.getIssue(movingIssueKey);
      armUsageLimit();
      fakeJira.addComment(movingIssueKey, requester, 'please look at this', { mentions: [aiAccount] });
      // The second mention must come while the conversation is being MOVED: after the bot decided the limit and planned the move, read
      // off its own log. The fake's turn record comes before its error result, so a mention posted on the record alone can be polled
      // before the limit is even read — a request opened ahead of the limit, which is another case than this step's.
      const limitPlanPattern = createFallbackLogPattern(movingIssueKey, 'usage limit on .*switch plan: auto');
      await waitFor(`${movingIssueKey}: the limit read and the move planned`, answerTimeoutMs, () => limitPlanPattern.test(getCharness().output.slice(outputStart)));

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

      // The precondition from the bot's own log: the limit was decided (a move planned), THEN the second request opened, THEN the move
      // went through — the order in which the second request meets a wait the move is about to cancel.
      assertLogOrder(getCharness().output.slice(outputStart), [
        { description: 'the limit plans the move to the other account', pattern: limitPlanPattern },
        { description: 'the second mention opens its request', pattern: createRequestPollPattern(movingIssueKey, secondMentionId) },
        { description: 'the conversation is switched and resumes', pattern: createFallbackLogPattern(movingIssueKey, 'switched from .*; resuming') },
      ]);
    } finally {
      fs.rmSync(delayPath, { force: true });
    }
  });

  it('the move cannot be made while a second person mentions the AI: the wait stands after all, and both requests are told once — none before the decision, none missed', async () => {
    const refusePath = path.join(getLayout().fakeStateDir, fakeClaudeRefuseLaunchFileName);
    const refusalDelayPath = path.join(getLayout().fakeStateDir, fakeClaudeLaunchRefusalDelayFileName);
    const issueKey = refusedMoveIssueKey;
    createMentionIssue(issueKey);
    // The conversation is up first: only its RE-SPAWN onto the other account is refused, after the delay.
    await mentionAndAwaitAnswer(issueKey, requester, 'first question');
    const outputStart = getCharness().output.length;
    fs.writeFileSync(refusePath, '');
    fs.writeFileSync(refusalDelayPath, refusalDelayMs.toString());
    try {
      armUsageLimit();
      fakeJira.addComment(issueKey, requester, 'second question', { mentions: [aiAccount] });
      // As in the step above: the colleague's mention comes once the limit is decided and the move planned, never on the turn record alone.
      const limitPlanPattern = createFallbackLogPattern(issueKey, 'usage limit on .*switch plan: auto');
      await waitFor(`${issueKey}: the limit read and the move planned`, answerTimeoutMs, () => limitPlanPattern.test(getCharness().output.slice(outputStart)));
      const colleagueMentionId = fakeJira.addComment(issueKey, colleague, 'me too', { mentions: [aiAccount] });
      await waitFor(`${issueKey}: the colleague's mention opened its request`, answerTimeoutMs, () =>
        listMentionDecisionsOf(issueKey).some((entry) => entry.issueKey === `${issueKey}#mention:${colleagueMentionId}` && entry.decision === 'request'));

      // The decision is under way (the move's launch is still being refused): the wait may yet be cancelled, so nobody is told of it.
      await holdFor(quietWindowMs);
      const failedMovePattern = createFallbackLogPattern(issueKey, 'the auto-switch to .* failed');
      assert.ok(!failedMovePattern.test(getCharness().output.slice(outputStart)), 'precondition: the colleague\'s request was opened while the move was still being made');
      assert.deepEqual(listLimitNotices(issueKey), [], 'a request was told of a wait while its limit was still being decided');

      // The move failed before it cancelled anything: the wait stands, and every request open now is told of it, once.
      // The refusal must land inside the bot's 15 s initialize-handshake window; a fake started that late (a starved box) lets the
      // handshake time out first, the re-spawn counts as up and the move as made — the next step's case, not this one.
      const madeMovePattern = createFallbackLogPattern(issueKey, 'switched from .* after a usage limit');
      await waitFor(`${issueKey}: the move to fail`, answerTimeoutMs, () => {
        const output = getCharness().output.slice(outputStart);
        return failedMovePattern.test(output) || madeMovePattern.test(output);
      });
      const moveOutput = getCharness().output.slice(outputStart);
      if (madeMovePattern.test(moveOutput)) {
        assert.fail(`precondition not met: the refused re-spawn outlived the bot's initialize-handshake window (the fake claude started too late — read the box's load), so the move counted as made before it failed`);
      }
      await waitFor(`${issueKey}: both requests told of the wait`, answerTimeoutMs, () => listLimitNotices(issueKey).length >= 2);
      await holdFor(quietWindowMs);
      const notices = listLimitNotices(issueKey);
      assert.equal(notices.length, 2, `each of the two requests is told once: ${notices.join(' | ')}`);
      assert.equal(notices.filter((text) => text.startsWith(`@${requester.displayName}`)).length, 1, 'the first requester is told once');
      assert.equal(notices.filter((text) => text.startsWith(`@${colleague.displayName}`)).length, 1, 'the colleague, whose request opened mid-decision, is told once');

      assertLogOrder(getCharness().output.slice(outputStart), [
        { description: 'the limit plans the move to the other account', pattern: limitPlanPattern },
        { description: 'the colleague\'s mention opens its request', pattern: createRequestPollPattern(issueKey, colleagueMentionId) },
        { description: 'the move fails', pattern: failedMovePattern },
      ]);
    } finally {
      fs.rmSync(refusePath, { force: true });
      fs.rmSync(refusalDelayPath, { force: true });
    }
  });

  it('the move fails when the conversation is on the other account already: the wait stands, the reset resumes the work, and one comment tells it over two failed moves', async () => {
    // A rung that names a model the conversation does not run: after the account's re-spawn the move pins it with a re-spawn of its own.
    await restartWithState((persisted) => {
      persisted.fallbackChain = [{ backend: 'claude', profile: adoptedAccount, model: pinnedModel }];
      // The issues before left the account marked for days: this issue's own limit sets its mark.
      delete persisted.claudeProfiles?.[ownAccount]?.limitedUntil;
    });
    const issueKey = pinnedMoveIssueKey;
    const conversationKey = `jira:${jiraProjectKey}:${issueKey}`;
    const readWait = () => readPersistedState(getLayout()).apiRetries?.[conversationKey];
    // Not by the issue's key: the fake that read it ended on the limit, and the one that answers is only told to go on.
    const countAnswers = () => getCommentTexts(fakeJira.getIssue(issueKey)).filter((text) => text.includes('Fake final answer for')).length;
    const refusePath = path.join(getLayout().fakeStateDir, fakeClaudeRefuseLaunchFileName);
    const delayPath = path.join(getLayout().fakeStateDir, fakeClaudeLaunchDelayFileName);
    createMentionIssue(issueKey);
    await mentionAndAwaitAnswer(issueKey, requester, 'first question');
    const sessionId = getLaunchSessionId(getLaunchOfTurn(getLayout(), issueKey, 0).argv) ?? '';
    const ownConfigDir = getSessionLaunches(getLayout()).find((launch) => getLaunchSessionId(launch.argv) === sessionId)?.claudeConfigDir;

    /** The limit under way plans the move, whose second re-spawn is refused; the wait until `resetsAtIso` stands after it. */
    const failMoveHalfway = async (outputStart: number, launchesBefore: number, resetsAtIso: string): Promise<void> => {
      try {
        await waitForSessionRespawn(getCharness(), getLayout(), `${issueKey}: the re-spawn onto the other account started`, getAccountConfigDir(getLayout(), adoptedAccount), sessionId, launchesBefore);
        // The account's re-spawn waits out its delay AFTER its start check: the refusal, set while it waits, meets only the re-spawn that follows.
        fs.writeFileSync(refusePath, '');
        const failedMovePattern = createFallbackLogPattern(issueKey, 'the auto-switch to .* failed');
        await waitFor(`${issueKey}: the move failed`, resumeTimeoutMs, () => failedMovePattern.test(getCharness().output.slice(outputStart)));
        assertLogOrder(getCharness().output.slice(outputStart), [
          { description: 'the limit plans the move to the other account', pattern: createFallbackLogPattern(issueKey, 'usage limit on .*switch plan: auto') },
          { description: 'the conversation is on the other account', pattern: createFallbackLogPattern(issueKey, 'switched from .*; resuming') },
          { description: 'the move fails after it', pattern: failedMovePattern },
        ]);
      } finally {
        fs.rmSync(refusePath, { force: true });
        fs.rmSync(delayPath, { force: true });
      }
      await waitFor(`${issueKey}: the wait saved`, answerTimeoutMs, () => readWait()?.fireAt === Date.parse(resetsAtIso) + resetBufferMs);
      assert.equal(readWait()?.resumeOn, undefined, 'the wait ends on the account the work stopped on');
      await waitFor(`${issueKey}: the requester told`, answerTimeoutMs, () => listLimitNotices(issueKey).some((text) => text.includes(getClockInNotice(text, Date.parse(resetsAtIso)))));
      await holdFor(quietWindowMs);
      const notices = listLimitNotices(issueKey);
      assert.equal(notices.length, 1, `one comment tells the wait: ${notices.join(' | ')}`);
      assert.ok(notices[0].startsWith(`@${requester.displayName}`), notices[0]);
      assert.equal(countAnswers(), 1, 'the second question waits');
    };

    let outputStart = getCharness().output.length;
    let launchesBefore = getSessionLaunches(getLayout()).length;
    const nearResetIso = new Date(Date.now() + nearResetLeadMs).toISOString();
    fs.writeFileSync(delayPath, respawnDelayMs.toString());
    armUsageLimit(nearResetIso);
    fakeJira.addComment(issueKey, requester, 'second question', { mentions: [aiAccount] });
    await failMoveHalfway(outputStart, launchesBefore, nearResetIso);

    // The reset comes on the bot's own clock: the conversation resumes on its own account, hits the limit again, and the next move fails too.
    outputStart = getCharness().output.length;
    launchesBefore = getSessionLaunches(getLayout()).length;
    fs.writeFileSync(delayPath, respawnDelayMs.toString());
    armUsageLimit();
    const resumeDeadlineMs = Date.parse(nearResetIso) + resetBufferMs + answerTimeoutMs;
    await waitFor(`${issueKey}: resumed at the reset`, resumeDeadlineMs - Date.now(), () => getSessionLaunches(getLayout()).length > launchesBefore);
    const resumed = getSessionLaunches(getLayout())[launchesBefore];
    assert.ok(Date.now() >= Date.parse(nearResetIso) + resetBufferMs, 'not before the reset');
    assert.deepEqual([getLaunchSessionId(resumed.argv), resumed.claudeConfigDir], [sessionId, ownConfigDir], 'the same conversation, on its own account');
    await failMoveHalfway(outputStart, launchesBefore, distantResetIso);

    // The second reset, days ahead, is brought to now; nothing limits the turn any more.
    await restartWithState((persisted) => {
      const wait = persisted.apiRetries?.[conversationKey];
      assert.ok(wait, `${issueKey} waits for its reset`);
      persisted.apiRetries = { ...persisted.apiRetries, [conversationKey]: { ...wait, fireAt: Date.now() } };
      delete persisted.claudeProfiles?.[ownAccount]?.limitedUntil;
    });
    await waitFor(`${issueKey}: the second question answered`, resumeTimeoutMs, () => countAnswers() === 2);
    assert.equal(getSessionLaunches(getLayout()).at(-1)?.claudeConfigDir, ownConfigDir, 'answered on its own account');
    assert.ok(listLimitNotices(issueKey).length <= 1, 'told of no wait again');
  });

  itReachedNoTelegramPath();
});
