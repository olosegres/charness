/**
 * @description The places per account and the workers per conversation at PROCESS level (plan `2026-12-14-account-load-and-context-caps`
 * S3): the BUILT charness serving Jira only (`CONNECTORS=jira`) on json-stream, the fake Jira and the fake `claude`
 * (`jiraE2e/jiraFlowKit.ts`), two Claude accounts on a `/limits` list of both, `settings.json` `accountLoad` = 1 place per account and 3
 * workers per conversation. One flow, in order:
 *
 *   the boot adopts a second account an operator signed in by hand (idle compaction off: nothing but the steps runs a turn)
 *   → a json-stream conversation's 4th worker is refused while its turns go on: issue X asks `claude_profiles` (a pick), then starts three
 *     detached `claude` workers (`fakeClaudeWorkerToken`) — each INHERITS the conversation mark from the bot's wrapper, nobody put it on
 *     their launch line — and the bot counts them (`[account-load] workers <X> 3/3`); X's next ask is `workersBusy` («your workers are
 *     busy (3 of 3 running)»), and X still answers every turn
 *   → a person's start goes where places are free: `default` is full (X's three workers), so issue Y — a requester's hand-over — starts on
 *     the second account (recorded as the bot's `spread` move) and its own ask is recommended the second account, with Y's mark to launch
 *     with; Y then starts one worker there (it inherits the second account's folder): both accounts are full
 *   → a person's message is never held: issue Z, handed over with every account full, starts at once on its own account over the cap
 *   → an operator's pick is kept: Y's worker gone (the second account free again), issue W, which the operator put on `default`, starts on
 *     `default` though it is full and the second account is not
 *   → person starts that come together spread: issues V and U, handed over in ONE poll with one free place (the second account's), start
 *     side by side; the first start holds that place before anything awaits, so exactly one of them goes to the second account and the
 *     other — every account full now — starts at once on its own, `default`, over the cap
 *   → nothing reached a Telegram path.
 *
 * What the unit tests cover instead: which processes are workers and how each counts once (`accountLoadCount.test.ts`, `/proc`
 * fixtures), reservations, the `replaces` stand-in, the snapshot (`accountLoadCount.test.ts`, `accountLoadService.test.ts`), the rank with
 * places and the busy answers (`claudeUsagePlaces.test.ts`), a bot wake and a person's start ranked with places, the order of the moves
 * (`wakeAdmission.test.ts`), the rows of the ask table — kind, asker, load, answer, the place held (`claudeProfilesAsk.test.ts`), a start's
 * hold (`accountLoadService.test.ts`), the CLI over the snapshot (`claudeProfilesCli.test.ts`), the screens (`fallbackChainCommand.test.ts`,
 * `limitsBoardPlan.test.ts`).
 *
 * Nothing leaves the machine: Jira and the bot MCP are on loopback, the agent is the fake. Every worker the flow starts is ended in
 * `after` (each lives a few minutes at most anyway).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { getConversationMark } from '../accountLoad/conversationMark';
import { fakeClaudeLoginFileName, fakeClaudeLogFileNames, fakeClaudeWorkerToken } from './jiraE2e/fakeClaudeContract';
import { getAccountConfigDir, getSessionLaunches, getStatePath, readPersistedState, waitForBootAuthProbe, type PersistedState } from './e2e/fallbackFlowKit';
import { isolatedBaselineSettings, isolatedSettingsFileName } from './e2e/isolatedCharness';
import {
  answerTimeoutMs,
  bootJiraOnly,
  checkIsProcessAlive,
  countClosedRequestsOf,
  createIssue,
  fakeJira,
  getCharness,
  getLayout,
  getToolCalls,
  handIssueToAi,
  handOverAndAwaitAnswer,
  itHoldsIsolationBeforeBoot,
  itReachedNoTelegramPath,
  readFakeLog,
  registerJiraFlowHooks,
  requester,
  startCharness,
  waitFor,
} from './jiraE2e/jiraFlowKit';

/** The account an operator signed in by hand beside `~/.claude` (`default`). */
const secondAccount = 'second';
const ownWorkersIssueKey = 'PROJ-81';
const spreadIssueKey = 'PROJ-82';
const overCapIssueKey = 'PROJ-83';
const pinnedIssueKey = 'PROJ-84';
const unpinnedIssueKey = 'PROJ-85';
const togetherIssueKey = 'PROJ-86';
/** How long a fake worker lives: past every step that needs it; `after` ends any still running. */
const workerSeconds = 420;
/** The count is re-read every 30 s (and `/proc` cached 10 s): a change shows in the log within this. */
const countTimeoutMs = 75_000;

/** One `claude-workers.jsonl` record of the fake. */
interface FakeClaudeWorker {
  pid: number;
  workerPid: number | null;
  sessionId: string;
  mark: string | null;
  configDir: string | null;
}

function readClaudeWorkers(): FakeClaudeWorker[] {
  return readFakeLog<FakeClaudeWorker>(fakeClaudeLogFileNames.claudeWorkers);
}

function getSettingsFilePath(): string {
  return path.join(path.dirname(getLayout().envFile), isolatedSettingsFileName);
}

/** The arguments the fake's `claude-profiles` mode hands the tool. */
function profilesArgs(args: Record<string, string | boolean>): string {
  return `[profiles-args:${JSON.stringify(args)}]`;
}

/** The last `claude_profiles` result the issue's agent read. */
function getLastProfilesOutcome(issueKey: string): string {
  const calls = getToolCalls(issueKey).filter((call) => call.tool === 'claude_profiles');
  assert.ok(calls.length > 0, `${issueKey} asked claude_profiles`);
  return calls[calls.length - 1].outcome;
}

/** A requester's comment, then the hand-over: the agent's prompt is a delta that carries only that comment. */
async function commentAndHandOver(issueKey: string, text: string): Promise<void> {
  fakeJira.addComment(issueKey, requester, text);
  await handOverAndAwaitAnswer(issueKey);
}

/** Stop the instance, edit its `state.json` the way a persisted one would hold it, start it again. */
async function restartWithState(edit: (state: PersistedState) => void): Promise<void> {
  await getCharness().stop();
  const persisted = readPersistedState(getLayout());
  edit(persisted);
  fs.writeFileSync(getStatePath(getLayout()), JSON.stringify(persisted));
  await startCharness();
}

/**
 * The `CLAUDE_CONFIG_DIR` the latest session process of the issue's conversation runs under (`null` = the default account). The bot saves a
 * new conversation's session id with its DEBOUNCED save (`state.ts`), so `state.json` may not name it yet when the issue's answer is back:
 * wait until it does and a launch carrying that id is recorded. An account override is saved the same debounced way, but it is set before
 * the spawn: read one only after this wait, when the save that wrote the session id has written it too.
 */
async function getLatestLaunchConfigDir(issueKey: string): Promise<string | null> {
  const conversationKey = keyToString(makeJiraKey(issueKey));
  let latestConfigDir: string | null = null;
  await waitFor(`${issueKey}: its session id saved and its launch recorded`, answerTimeoutMs, () => {
    const sessionId = readPersistedState(getLayout()).agents?.[conversationKey]?.claudeSessionId ?? '';
    const launches = sessionId === '' ? [] : getSessionLaunches(getLayout()).filter((launch) => launch.argv.includes(sessionId));
    const latest = launches.at(-1);
    if (latest === undefined) return false;
    latestConfigDir = latest.claudeConfigDir;
    return true;
  });
  return latestConfigDir;
}

/** Whether the bot's log carries `line` (an `[account-load]` count line). */
function checkHasLogLine(line: string): boolean {
  return getCharness().output.includes(line);
}

function endWorkers(): void {
  for (const worker of readClaudeWorkersSafely()) {
    if (worker.workerPid !== null && checkIsProcessAlive(worker.workerPid)) {
      try {
        process.kill(worker.workerPid, 'SIGTERM');
      } catch {
        // Gone meanwhile.
      }
    }
  }
}

function readClaudeWorkersSafely(): FakeClaudeWorker[] {
  try {
    return readClaudeWorkers();
  } catch {
    return [];
  }
}

describe('Places per account and workers per conversation end to end: built charness serving Jira only, json-stream, two accounts', () => {
  registerJiraFlowHooks({ layoutPrefix: 'charness-j-accload-', config: { adapter: 'claude-json-stream' } });

  after(endWorkers);

  itHoldsIsolationBeforeBoot();

  it('boots with the second account adopted, both accounts on the list, 1 place per account and 3 workers per conversation', async () => {
    fs.writeFileSync(getSettingsFilePath(), `${JSON.stringify({ ...isolatedBaselineSettings, accountLoad: { maxPerAccount: 1, maxWorkersPerConversation: 3 } })}\n`);
    const signedInDir = createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: secondAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') });
    fs.writeFileSync(path.join(signedInDir, fakeClaudeLoginFileName), JSON.stringify({ method: 'claudeai' }));
    await bootJiraOnly();
    await waitForBootAuthProbe({
      description: 'the second account adopted and probed',
      timeoutMs: answerTimeoutMs,
      configDir: getAccountConfigDir(getLayout(), secondAccount),
      getCharness,
      checkIsRecorded: () => fs.existsSync(getStatePath(getLayout())) && readPersistedState(getLayout()).claudeProfiles?.[secondAccount]?.loggedIn === true,
      restart: async () => {
        await getCharness().stop();
        await startCharness();
      },
    });
    await restartWithState((persisted) => {
      persisted.compactOnIdleEnabled = false;
      persisted.fallbackChain = [{ backend: 'claude', profile: 'default', model: null }, { backend: 'claude', profile: secondAccount, model: null }];
    });
    await waitFor('the occupancy snapshot written', countTimeoutMs, () => fs.existsSync(path.join(getLayout().dataDir, 'account-load.json')));
  });

  it('a json-stream conversation\'s workers inherit its mark; its 4th worker is refused (workersBusy) while its turns go on', async () => {
    const conversationKey = keyToString(makeJiraKey(ownWorkersIssueKey));
    const mark = getConversationMark(conversationKey);
    createIssue(ownWorkersIssueKey, 'claude-profiles', ` ${profilesArgs({ model: 'sonnet' })}`);
    await handOverAndAwaitAnswer(ownWorkersIssueKey);
    assert.match(getLastProfilesOutcome(ownWorkersIssueKey), /^recommended: default → /, 'the first ask: a pick');
    assert.match(getLastProfilesOutcome(ownWorkersIssueKey), new RegExp(`\\nlaunch with: CHARNESS_CONVERSATION_ID=${mark} `), 'the answer names the mark to launch with');

    await commentAndHandOver(ownWorkersIssueKey, `Start the three workers ${fakeClaudeWorkerToken(workerSeconds).repeat(3)}`);
    const workers = readClaudeWorkers();
    assert.equal(workers.length, 3, JSON.stringify(workers));
    assert.ok(workers.every((worker) => worker.mark === mark), 'every worker inherited the conversation\'s mark: no launch line put it there');
    assert.ok(workers.every((worker) => worker.configDir === null), 'and the conversation\'s account (the default: no folder)');
    await waitFor(`${conversationKey}: its three workers counted`, countTimeoutMs, () => checkHasLogLine(`[account-load] workers ${conversationKey} 3/3`));
    await waitFor('the default account full', countTimeoutMs, () => /\[account-load\] places default [1-9]\d*\/1/.test(getCharness().output));

    await commentAndHandOver(ownWorkersIssueKey, `One more worker, please ${profilesArgs({ model: 'sonnet' })}`);
    assert.match(getLastProfilesOutcome(ownWorkersIssueKey), /^your workers are busy \(3 of 3 running\) → launch nothing, of either CLI;/);
    assert.doesNotMatch(getLastProfilesOutcome(ownWorkersIssueKey), /\nlaunch with:/, 'nothing to launch with');
  });

  it('a person\'s start goes where places are free: the new issue starts on the second account (spread) and is recommended it; its worker fills that account', async () => {
    const conversationKey = keyToString(makeJiraKey(spreadIssueKey));
    createIssue(spreadIssueKey, 'claude-profiles', ` ${profilesArgs({ model: 'sonnet' })}`);
    await handOverAndAwaitAnswer(spreadIssueKey);
    assert.equal(await getLatestLaunchConfigDir(spreadIssueKey), getAccountConfigDir(getLayout(), secondAccount), 'launched on the second account');
    // The move is recorded before the spawn, so the save that put the session id on disk carries it too.
    const persisted = readPersistedState(getLayout());
    assert.equal(persisted.claudeProfileOverrides?.[conversationKey], secondAccount, 'moved off the full default account before its start');
    assert.equal(persisted.claudeProfileOverrideSources?.[conversationKey], 'spread', 'as the bot\'s own move');
    assert.match(getLastProfilesOutcome(spreadIssueKey), new RegExp(`^recommended: ${secondAccount} → env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR=`), 'its own running turn is left out of its ask');
    // This home holds no sign-in of the main account, so a worker of this agent would find none there.
    assert.match(getLastProfilesOutcome(spreadIssueKey), /\n✗ default[^\n]*: signs in only through the machine's environment, which your workers do not get/);

    await commentAndHandOver(spreadIssueKey, `Start one worker ${fakeClaudeWorkerToken(workerSeconds)}`);
    const worker = readClaudeWorkers().find((record) => record.mark === getConversationMark(conversationKey));
    assert.equal(worker?.configDir, getAccountConfigDir(getLayout(), secondAccount), 'the worker inherited the second account\'s folder');
    await waitFor('the second account full', countTimeoutMs, () => checkHasLogLine(`[account-load] places ${secondAccount} 1/1`));
  });

  it('a person\'s message is never held: with every account full the new issue starts at once on its own account, over the cap', async () => {
    const conversationKey = keyToString(makeJiraKey(overCapIssueKey));
    createIssue(overCapIssueKey, 'answer');
    const handedAt = Date.now();
    await handOverAndAwaitAnswer(overCapIssueKey);
    assert.ok(Date.now() - handedAt < answerTimeoutMs, 'answered without waiting for a place');
    assert.equal(await getLatestLaunchConfigDir(overCapIssueKey), null, 'on its own account, the default');
    // Read after the session id is on disk: a move would be recorded before the spawn, so that save would carry it.
    assert.equal(readPersistedState(getLayout()).claudeProfileOverrides?.[conversationKey], undefined, 'no move: every account is full');
  });

  it('an operator\'s pick is kept: with the second account free again, the issue the operator put on the full default account starts there', async () => {
    const spreadWorker = readClaudeWorkers().find((record) => record.mark === getConversationMark(keyToString(makeJiraKey(spreadIssueKey))));
    assert.ok(spreadWorker?.workerPid, 'the second account\'s worker');
    process.kill(spreadWorker.workerPid, 'SIGTERM');
    await waitFor('the second account free again', countTimeoutMs, () => checkHasLogLine(`[account-load] places ${secondAccount} 0/1`));
    const pinnedKey = keyToString(makeJiraKey(pinnedIssueKey));
    await restartWithState((persisted) => {
      persisted.claudeProfileOverrides = { ...persisted.claudeProfileOverrides, [pinnedKey]: 'default' };
      persisted.claudeProfileOverrideSources = { ...persisted.claudeProfileOverrideSources, [pinnedKey]: 'operator' };
    });
    // The workers outlived the restart; a person's start counts them live (`/proc`), with no wait for the boot's first count.
    assert.ok(readClaudeWorkers().filter((worker) => worker.mark === getConversationMark(keyToString(makeJiraKey(ownWorkersIssueKey)))).every((worker) => worker.workerPid !== null && checkIsProcessAlive(worker.workerPid)), 'the default account\'s three workers still run');

    createIssue(pinnedIssueKey, 'answer');
    await handOverAndAwaitAnswer(pinnedIssueKey);
    assert.equal(await getLatestLaunchConfigDir(pinnedIssueKey), null, 'the operator\'s account, though it is full');
    const persisted = readPersistedState(getLayout());
    assert.equal(persisted.claudeProfileOverrides?.[pinnedKey], 'default');
    assert.equal(persisted.claudeProfileOverrideSources?.[pinnedKey], 'operator', 'still the operator\'s pick: never re-ranked');
  });

  it('person starts that come together spread: two issues handed over in one poll with one free place — one takes it, the other starts at once on its own account', async () => {
    const issueKeys = [unpinnedIssueKey, togetherIssueKey];
    for (const issueKey of issueKeys) createIssue(issueKey, 'answer');
    // Both hand-overs land before the next poll, which posts their starts side by side (not awaited one after the other).
    for (const issueKey of issueKeys) handIssueToAi(issueKey, requester);
    await waitFor('both issues answered and handed back', answerTimeoutMs, () => issueKeys.every((issueKey) =>
      countClosedRequestsOf(issueKey) > 0 && fakeJira.getIssue(issueKey).assignee?.accountId === requester.accountId));
    const configDirs = await Promise.all(issueKeys.map(getLatestLaunchConfigDir));
    assert.deepEqual([...configDirs].sort(), [getAccountConfigDir(getLayout(), secondAccount), null].sort(), `one on the free second account, one on its own (default) over the cap: ${JSON.stringify(configDirs)}`);
    const overrides = readPersistedState(getLayout()).claudeProfileOverrides ?? {};
    assert.deepEqual(issueKeys.map((issueKey) => overrides[keyToString(makeJiraKey(issueKey))] ?? null).sort(), [secondAccount, null].sort(), 'only the one that moved is recorded');
  });

  it('every worker the flow started is ended', async () => {
    endWorkers();
    await waitFor('every fake worker gone', 10_000, () => readClaudeWorkers().every((worker) => worker.workerPid === null || !checkIsProcessAlive(worker.workerPid)));
  });

  itReachedNoTelegramPath();
});
