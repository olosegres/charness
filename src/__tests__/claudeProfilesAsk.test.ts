/**
 * @description The decisions of one ask for a worker (`accountLoad/claudeProfilesAsk.ts`, plan `2026-12-14-account-load-and-context-caps`
 * S3, the ask table), which the `claude_profiles` MCP tool wires in `bot.ts` and the CLI shares: the kind of an ask (an OpenCode ask needs
 * no Claude account), who asks and what its count leaves out (the resumed worker, the asker's own running turn; a folder of several topics
 * without `threadKey` has no mark and no cap), the load it ranks with, what the answer carries (no `worker` / `openCodeAccounts` at the
 * workers cap) and which place it holds. The last block walks rows of the ask table through the real count (`occupancy.ts`) and the real
 * report (`claudeUsage.ts`), with the count at each moment.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  composeClaudeProfilesAnswer,
  getClaudeProfilesAsker,
  getClaudeProfilesAskKind,
  getClaudeProfilesAskLoad,
  getClaudeResumeInputs,
  getOpenCodeLoginStoppedByAgent,
  planClaudeProfilesReservation,
} from '../accountLoad/claudeProfilesAsk';
import { conversationMarkEnvName, getConversationMark } from '../accountLoad/conversationMark';
import { countOccupancy, type OccupancyItems, type OccupancyReservation } from '../accountLoad/occupancy';
import { buildClaudeProfilesReport, type ClaudeProfilesReport, type ClaudeProfileUsageView } from '../utils/claudeUsage';
import type { WorkerRoleReport } from '../utils/workerRoles';

const nowMs = Date.parse('2026-12-21T10:00:00Z');
const keyX = 'jira:PROJ:PROJ-1';
const keyY = 'jira:PROJ:PROJ-2';
const markX = getConversationMark(keyX);

function view(name: string, weeklyResetDays: number): ClaudeProfileUsageView {
  return {
    name,
    configDir: `/home/user/.charness/claude-profiles/${name}`,
    loggedIn: true,
    email: null,
    subscriptionType: 'max',
    usage: {
      fetchedAt: new Date(nowMs).toISOString(),
      source: 'api',
      buckets: [
        { kind: 'session', percent: 10, resetsAt: new Date(nowMs + 3_600_000).toISOString(), scopeModel: null },
        { kind: 'weekly_all', percent: 20, resetsAt: new Date(nowMs + weeklyResetDays * 86_400_000).toISOString(), scopeModel: null },
      ],
    },
    limitedUntil: null,
    billing: null,
    creditExhaustedAt: null,
  };
}

/** A's weekly window resets first: with no places, A is the pick. */
const accounts = [view('a', 1), view('b', 3)];

function report(overrides: Partial<ClaudeProfilesReport> = {}): ClaudeProfilesReport {
  return { model: null, relevantBuckets: [], recommended: 'a', pickReason: 'soonestWeeklyReset', nextAvailable: null, launchOrder: ['a', 'b'], profiles: [], ...overrides };
}

const roleWorker: WorkerRoleReport = { role: 'builder', cli: 'opencode', model: 'openai/gpt-5', effort: null, isBuiltIn: false, unavailable: null };

describe('getOpenCodeLoginStoppedByAgent', () => {
  it('an ask by an OpenCode model that names the account its worker was stopped on; nothing for a Claude ask or without the stop', () => {
    const stopped = { currentProfile: 'default', isStoppedByLimit: true };
    assert.deepEqual(getOpenCodeLoginStoppedByAgent(stopped, { openCodeModel: 'openai/gpt-5' }), { id: 'default', provider: 'openai' });
    assert.equal(getOpenCodeLoginStoppedByAgent(stopped, { openCodeModel: null }), null);
    assert.equal(getOpenCodeLoginStoppedByAgent({ ...stopped, isStoppedByLimit: false }, { openCodeModel: 'openai/gpt-5' }), null);
  });
});

describe('accountLoad/claudeProfilesAsk — the kind of an ask', () => {
  it('a Claude model alias is a Claude ask; `<provider>/<model>` or a role whose default is OpenCode is an OpenCode ask', () => {
    assert.deepEqual(getClaudeProfilesAskKind({}, null, 'sonnet'), { openCodeModel: null, isOpenCodeRole: false, isOpenCodeAsk: false });
    assert.deepEqual(getClaudeProfilesAskKind({}, null, 'openai/gpt-5'), { openCodeModel: 'openai/gpt-5', isOpenCodeRole: false, isOpenCodeAsk: true });
    assert.deepEqual(getClaudeProfilesAskKind({ builder: { cli: 'opencode', model: 'openai/gpt-5', effort: null } }, 'builder', null), { openCodeModel: null, isOpenCodeRole: true, isOpenCodeAsk: true });
    assert.equal(getClaudeProfilesAskKind({}, 'builder', null).isOpenCodeAsk, false, 'the built-in builder runs on Claude');
  });

  it('an OpenCode ask ignores the Claude-only resume inputs; a Claude ask keeps them', () => {
    const inputs = { currentProfile: 'a', isStoppedByLimit: true, lastRunEndedAtMs: nowMs };
    assert.deepEqual(getClaudeResumeInputs(inputs, { isOpenCodeAsk: true }), { currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null });
    assert.deepEqual(getClaudeResumeInputs(inputs, { isOpenCodeAsk: false }), inputs);
  });
});

describe('accountLoad/claudeProfilesAsk — who asks', () => {
  const runningTurns = [{ conversation: keyY, account: 'b' }, { conversation: keyX, account: 'a' }];

  it('a known asker: its mark, and its OWN running turn left out on the account it runs on (another conversation\'s turn is not)', () => {
    assert.deepEqual(getClaudeProfilesAsker({ askerThreadKey: keyX, resumeSessionId: 'u-1', runningTurns }), { mark: markX, exclusions: { resumeSessionId: 'u-1', askerTurnAccount: 'a' } });
    assert.deepEqual(getClaudeProfilesAsker({ askerThreadKey: keyX, resumeSessionId: null, runningTurns: [runningTurns[0]] }), { mark: markX, exclusions: { resumeSessionId: null, askerTurnAccount: null } }, 'no turn of its own running: nothing to leave out');
  });

  it('a folder of several topics asked without `threadKey`: no mark (no `workerEnvironment`, no owner, no cap), no turn left out', () => {
    assert.deepEqual(getClaudeProfilesAsker({ askerThreadKey: null, resumeSessionId: null, runningTurns }), { mark: null, exclusions: { resumeSessionId: null, askerTurnAccount: null } });
  });

  it('the load: places only for a Claude ask with a per-account cap; the workers cap only with an asker', () => {
    const occupancy = { placesByAccount: new Map([['a', 2]]), workersByMark: new Map([[markX, 1]]) };
    const settings = { maxPerAccount: 3, maxWorkersPerConversation: 3 };
    assert.deepEqual(getClaudeProfilesAskLoad({ settings, occupancy, mark: markX, isOpenCodeAsk: false }), { places: { inUse: occupancy.placesByAccount, maxPerAccount: 3 }, workers: { inUse: 1, max: 3 } });
    assert.equal(getClaudeProfilesAskLoad({ settings, occupancy, mark: markX, isOpenCodeAsk: true }).places, null, 'an OpenCode ask ranks without places: never `accountsBusy`');
    assert.equal(getClaudeProfilesAskLoad({ settings, occupancy, mark: null, isOpenCodeAsk: false }).workers, null, 'no asker, no cap');
    assert.deepEqual(getClaudeProfilesAskLoad({ settings: { maxPerAccount: 0, maxWorkersPerConversation: 0 }, occupancy, mark: markX, isOpenCodeAsk: false }), { places: null, workers: null });
  });
});

describe('accountLoad/claudeProfilesAsk — what the answer carries', () => {
  it('a pick carries the asker\'s mark, the role\'s launch and every OpenCode account; an OpenCode ask by model names its model', () => {
    const answer = composeClaudeProfilesAnswer(report(), { mark: markX, openCodeModel: 'openai/gpt-5', worker: roleWorker, openCodeAccounts: [] });
    assert.deepEqual(answer.workerEnvironment, { [conversationMarkEnvName]: markX });
    assert.equal(answer.openCodeModel, 'openai/gpt-5');
    assert.deepEqual(answer.worker, roleWorker);
    assert.deepEqual(answer.openCodeAccounts, []);
    assert.equal(composeClaudeProfilesAnswer(report(), { mark: null, openCodeModel: null }).workerEnvironment, undefined, 'no asker: no mark to launch with');
  });

  it('at the workers cap nothing launches, of either CLI: no `worker`, no `openCodeAccounts`', () => {
    const answer = composeClaudeProfilesAnswer(report({ recommended: null, pickReason: 'workersBusy' }), { mark: markX, openCodeModel: null, worker: roleWorker, openCodeAccounts: [] });
    assert.equal(answer.worker, undefined);
    assert.equal(answer.openCodeAccounts, undefined);
    assert.equal(answer.pickReason, 'workersBusy');
  });
});

describe('accountLoad/claudeProfilesAsk — the place an answer holds', () => {
  const claudeAsk = { mark: markX, resumeSessionId: null, isOpenCodeAsk: false };

  it('a Claude pick holds its account for the asker; with no asker, for any new worker on that account', () => {
    assert.deepEqual(planClaudeProfilesReservation(report(), claudeAsk), { account: 'a', mark: markX, replaces: null });
    assert.deepEqual(planClaudeProfilesReservation(report(), { ...claudeAsk, mark: null }), { account: 'a', mark: null, replaces: null });
  });

  it('a resume holds the account it resumes on and names the worker it replaces', () => {
    const resumed = report({ recommended: 'a', resume: { verdict: 'resume', profile: 'b', reason: 'warm', pickReason: 'warm' } });
    assert.deepEqual(planClaudeProfilesReservation(resumed, { ...claudeAsk, resumeSessionId: 'u-1' }), { account: 'b', mark: markX, replaces: 'u-1' });
  });

  it('an OpenCode ask holds no Claude place, only the asker\'s worker slot; with no asker nothing', () => {
    assert.deepEqual(planClaudeProfilesReservation(report({ recommended: null, pickReason: 'none' }), { mark: markX, resumeSessionId: 'ses_x', isOpenCodeAsk: true }), { account: null, mark: markX, replaces: 'ses_x' });
    assert.equal(planClaudeProfilesReservation(report(), { mark: null, resumeSessionId: null, isOpenCodeAsk: true }), null);
  });

  it('nothing for an answer no worker launches from: no pick, a busy answer, `worker.unavailable`, a hand-over', () => {
    assert.equal(planClaudeProfilesReservation(report({ recommended: null, pickReason: 'none' }), claudeAsk), null);
    const usedUpAccount = { id: 'default', label: 'openai', isDefault: true, provider: 'openai', loggedIn: true, authKind: 'subscription' as const, unsetEnv: [], usage: null, limitedUntil: '2026-12-21T12:00:00.000Z' };
    const usedUp = report({ recommended: null, pickReason: 'none', openCodeModel: 'openai/gpt-5', openCodeAccounts: [usedUpAccount] });
    assert.equal(planClaudeProfilesReservation(usedUp, { mark: markX, resumeSessionId: null, isOpenCodeAsk: true }), null, 'every account of the provider is used up');
    const usedUpRole = report({ recommended: null, pickReason: 'none', worker: { ...roleWorker, cli: 'opencode', model: 'openai/gpt-5' }, openCodeAccounts: [usedUpAccount] });
    assert.equal(planClaudeProfilesReservation(usedUpRole, { mark: markX, resumeSessionId: null, isOpenCodeAsk: true }), null, 'the same asked by the role alone');
    const freeRole = { ...usedUpRole, openCodeAccounts: [{ ...usedUpAccount, limitedUntil: undefined }] };
    assert.deepEqual(planClaudeProfilesReservation(freeRole, { mark: markX, resumeSessionId: null, isOpenCodeAsk: true }), { account: null, mark: markX, replaces: null });
    assert.equal(planClaudeProfilesReservation(report({ recommended: null, pickReason: 'accountsBusy' }), claudeAsk), null);
    assert.equal(planClaudeProfilesReservation(report({ recommended: null, pickReason: 'workersBusy' }), { ...claudeAsk, isOpenCodeAsk: true }), null);
    assert.equal(planClaudeProfilesReservation(report({ worker: { ...roleWorker, unavailable: 'openCodeModelMissing' } }), { ...claudeAsk, isOpenCodeAsk: true }), null);
    assert.equal(planClaudeProfilesReservation(report({ isWithoutOpenCodeWorkers: true }), { ...claudeAsk, isOpenCodeAsk: true }), null, 'no OpenCode worker can run: the ask for a Claude one holds');
    assert.deepEqual(planClaudeProfilesReservation(report({ isWithoutOpenCodeWorkers: true }), claudeAsk), { account: 'a', mark: markX, replaces: null });
    assert.equal(planClaudeProfilesReservation(report({ resume: { verdict: 'handOver', profile: 'b', reason: 'cold', pickReason: 'soonestWeeklyReset' } }), claudeAsk), null);
  });
});

describe('accountLoad/claudeProfilesAsk — rows of the ask table, with the count at each moment (cap 3 per account, 3 workers per conversation)', () => {
  const settings = { maxPerAccount: 3, maxWorkersPerConversation: 3 };

  /** One MCP ask, as `listClaudeProfilesForAgent` makes it; the place it holds joins `items`. */
  function ask(items: OccupancyItems, input: { askerThreadKey: string | null; model?: string; resumeSessionId?: string; currentProfile?: string; isStoppedByLimit?: boolean; lastRunEndedAtMs?: number }): { answer: ClaudeProfilesReport; reservation: OccupancyReservation | null } {
    const kind = getClaudeProfilesAskKind({}, null, input.model ?? 'sonnet');
    const runningTurns = items.turns.map((turn, index) => ({ conversation: index === 0 ? keyX : `other-${index}`, account: turn.account }));
    const asker = getClaudeProfilesAsker({ askerThreadKey: input.askerThreadKey, resumeSessionId: input.resumeSessionId ?? null, runningTurns });
    const load = getClaudeProfilesAskLoad({ settings, occupancy: countOccupancy(items, asker.exclusions), mark: asker.mark, isOpenCodeAsk: kind.isOpenCodeAsk });
    const resumeInputs = getClaudeResumeInputs({ currentProfile: input.currentProfile ?? null, isStoppedByLimit: input.isStoppedByLimit ?? false, lastRunEndedAtMs: input.lastRunEndedAtMs ?? null }, kind);
    const built = buildClaudeProfilesReport(accounts, kind.openCodeModel === null ? (input.model ?? 'sonnet') : null, nowMs, { ...resumeInputs, places: load.places, workers: load.workers });
    const answer = composeClaudeProfilesAnswer(built, { mark: asker.mark, openCodeModel: kind.openCodeModel, openCodeAccounts: [] });
    const reservation = planClaudeProfilesReservation(answer, { mark: asker.mark, resumeSessionId: input.resumeSessionId ?? null, isOpenCodeAsk: kind.isOpenCodeAsk });
    if (reservation !== null) items.reservations = [...items.reservations, reservation];
    return { answer, reservation };
  }

  const workersOf = (items: OccupancyItems, mark: string): number => countOccupancy(items).workersByMark.get(mark) ?? 0;

  it('X at 2 of 3: the first ask picks and holds (3 of 3), the second 5 s later gets `workersBusy` and holds nothing; Y still gets a pick', () => {
    const items: OccupancyItems = { turns: [], workers: [{ id: 'u-1', mark: markX, account: 'a' }, { id: 'u-2', mark: markX, account: 'b' }], reservations: [] };
    assert.equal(workersOf(items, markX), 2);
    assert.equal(ask(items, { askerThreadKey: keyX }).answer.recommended, 'a');
    assert.equal(workersOf(items, markX), 3, 'the reservation counts until the worker is listed');
    const second = ask(items, { askerThreadKey: keyX });
    assert.equal(second.answer.pickReason, 'workersBusy');
    assert.equal(second.reservation, null);
    assert.equal(workersOf(items, markX), 3);
    const fromY = ask(items, { askerThreadKey: keyY });
    assert.notEqual(fromY.answer.recommended, null, 'another conversation is not held by X\'s cap');
    assert.equal(fromY.reservation?.mark, getConversationMark(keyY));
  });

  it('one place left on A: the first ask gets A, the second B, then — B full too — `accountsBusy`, `nextAvailable` null', () => {
    const items: OccupancyItems = { turns: [{ account: 'b' }], workers: [{ id: 'u-1', mark: null, account: 'a' }, { id: 'u-2', mark: null, account: 'a' }, { id: 'u-3', mark: null, account: 'b' }], reservations: [] };
    assert.equal(ask(items, { askerThreadKey: keyY }).answer.recommended, 'a');
    assert.equal(ask(items, { askerThreadKey: keyY }).answer.recommended, 'b');
    const busy = ask(items, { askerThreadKey: keyY });
    assert.equal(busy.answer.pickReason, 'accountsBusy');
    assert.equal(busy.answer.nextAvailable, null);
    assert.equal(busy.reservation, null);
  });

  it('the asker\'s own running turn is left out of its account\'s places: X, alone on a full A, still gets A for its worker', () => {
    const items: OccupancyItems = { turns: [{ account: 'a' }], workers: [{ id: 'u-1', mark: null, account: 'a' }, { id: 'u-2', mark: null, account: 'a' }, { id: 'u-3', mark: null, account: 'b' }, { id: 'u-4', mark: null, account: 'b' }, { id: 'u-5', mark: null, account: 'b' }], reservations: [] };
    assert.equal(ask(items, { askerThreadKey: keyX }).answer.recommended, 'a', 'X\'s turn ends right after the launch: one counts once');
    assert.equal(ask(items, { askerThreadKey: keyY }).answer.pickReason, 'accountsBusy', 'another conversation sees X\'s turn counted');
  });

  it('a resume at 3 of 3 naming X\'s listed worker gets a pick, and X still counts 3: the old process, then the reservation that replaces it', () => {
    const items: OccupancyItems = { turns: [], workers: ['u-1', 'u-2', 'u-3'].map((id) => ({ id, mark: markX, account: 'b' })), reservations: [] };
    const resumed = ask(items, { askerThreadKey: keyX, resumeSessionId: 'u-1', currentProfile: 'b', lastRunEndedAtMs: nowMs - 60_000 });
    assert.equal(resumed.answer.resume?.verdict, 'resume');
    assert.deepEqual(resumed.reservation, { account: 'b', mark: markX, replaces: 'u-1' });
    assert.equal(workersOf(items, markX), 3, 'the old process while listed');
    items.workers = items.workers.filter((worker) => worker.id !== 'u-1');
    assert.equal(workersOf(items, markX), 3, 'gone: the reservation stands in');
    const other = ask(items, { askerThreadKey: keyX, resumeSessionId: 'u-9', currentProfile: 'b', lastRunEndedAtMs: nowMs - 60_000 });
    assert.equal(other.answer.pickReason, 'workersBusy', 'with 3 OTHER workers held, a resume of an exited one is refused');
  });

  it('an OpenCode ask by model with every Claude account full: no `accountsBusy`, no Claude place held, only X\'s worker slot', () => {
    const items: OccupancyItems = { turns: [], workers: [...['u-1', 'u-2', 'u-3'].map((id) => ({ id, mark: null, account: 'a' })), ...['u-4', 'u-5', 'u-6'].map((id) => ({ id, mark: null, account: 'b' }))], reservations: [] };
    const answer = ask(items, { askerThreadKey: keyX, model: 'openai/gpt-5' });
    assert.notEqual(answer.answer.pickReason, 'accountsBusy');
    assert.equal(answer.answer.openCodeModel, 'openai/gpt-5');
    assert.deepEqual(answer.reservation, { account: null, mark: markX, replaces: null });
    const counted = countOccupancy(items);
    assert.equal(counted.placesByAccount.get('a'), 3, 'A\'s places unchanged');
    assert.equal(counted.workersByMark.get(markX), 1);
  });

  it('a hand-over holds nothing; the NEW worker\'s own ask holds one', () => {
    const items: OccupancyItems = { turns: [], workers: [{ id: 'u-1', mark: markX, account: 'b' }, { id: 'u-2', mark: markX, account: 'b' }], reservations: [] };
    const handOver = ask(items, { askerThreadKey: keyX, resumeSessionId: 'u-old', currentProfile: 'b' });
    assert.equal(handOver.answer.resume?.verdict, 'handOver', 'a cold worker on b, a is the pick now');
    assert.equal(handOver.reservation, null);
    assert.equal(workersOf(items, markX), 2);
    assert.equal(ask(items, { askerThreadKey: keyX }).reservation?.account, 'a');
    assert.equal(workersOf(items, markX), 3);
  });
});
