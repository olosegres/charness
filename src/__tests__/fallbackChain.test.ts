/**
 * @description Unit tests for {@link ../utils/fallbackChain} — the priority chain a topic continues on when its
 * agent hits a usage limit: the shape and its validation, the edits with the stale-keyboard revision, the draft
 * from what is detected, the availability of a rung (signed in, in the catalog, not limited), the ranking in
 * chain order that skips the exhausted account and respects a manual pick, the auto / offer / none decision,
 * the OpenCode limited-until mark, and the limit-notice button codec with its stale-tap guard.
 *
 * A real usage limit is not inducible on demand, so this table is the proof that the auto-switch can never
 * loop onto an exhausted rung and that an old notice's button can never move a topic later.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { usageLimitDefaultMs } from '../apiErrorRetry';
import {
  addFallbackEntry,
  buildFallbackAddClaudeModelCallback,
  buildFallbackAddConfirmCallback,
  buildFallbackToggleConfirmCallback,
  checkIsMixedFallbackChain,
  checkIsNewBackendForChain,
  fallbackAddConfirmCallbackRe,
  fallbackToggleConfirmCallbackRe,
  buildFallbackToggleCallback,
  checkIsFallbackEntryDisabled,
  fallbackToggleCallbackRe,
  toggleFallbackEntryDisabled,
  buildFallbackMoveUpCallback,
  buildFallbackSwitchCallbackData,
  addClaudeAccountLimits,
  addOpenCodeLoginRefusals,
  buildOpenCodeLimitKey,
  checkIsSameFallbackAccount,
  checkIsSameFallbackEntry,
  getRunningModelOfAccount,
  decideFallbackSwitch,
  fallbackAddClaudeModelCallbackRe,
  fallbackChainMaxLength,
  fallbackMoveUpCallbackRe,
  fallbackSwitchCallbackRe,
  fallbackSwitchMaxOffers,
  formatFallbackEntryKey,
  formatFallbackEntryLabel,
  getOpenCodeAccountLimitedUntil,
  getOpenCodeRungAccountName,
  getFallbackChainRevision,
  getFallbackEntryAvailability,
  checkIsClaudeProfileMissingFromChain,
  checkIsOpenCodeAccountMissingFromChain,
  getClaudeLaunchChainScope,
  getFallbackSwitchTapDecision,
  listOpenCodeModelsOfProvider,
  listOpenCodeProviders,
  moveFallbackEntry,
  normaliseFallbackChain,
  parseFallbackEditCallback,
  parseFallbackSwitchCallbackData,
  parseOpenCodeModelLabel,
  pickEarliestResetRung,
  pickFallbackCandidates,
  pickModelOfSignedOutAccount,
  pickOpenCodeAccountModel,
  pickPreferredOpenCodeModel,
  proposeFallbackChain,
  removeFallbackEntry,
  resolveOpenCodeLimitedUntil,
  type FallbackChainEntry,
  type FallbackDetection,
  formatOpenCodeModelLimitSuffix,
} from '../utils/fallbackChain';
import { listMeteredOpenCodeStoreProviders } from '../utils/listMeteredOpenCodeStoreProviders';
import type { ClaudeProfileUsageView, ClaudeUsageSnapshot } from '../utils/claudeUsage';
import { checkIsCallbackDataWithinLimit } from '../utils/modelPickerPlan';
import { openAiModelIds } from './openCodeE2e/openAiModelIds';

const nowMs = Date.parse('2026-10-12T10:00:00.000Z');
const words = { claude: 'Claude', openCode: 'OpenCode', topicModel: "topic's model" };

function buildUsage(input: { session: number; weekly: number; fable?: number; isStale?: boolean }): ClaudeUsageSnapshot {
  return {
    fetchedAt: '2026-10-12T09:59:00.000Z',
    source: 'api',
    isStale: input.isStale,
    buckets: [
      { kind: 'session', percent: input.session, resetsAt: '2026-10-12T13:00:00.000Z', scopeModel: null },
      { kind: 'weekly_all', percent: input.weekly, resetsAt: '2026-10-15T00:00:00.000Z', scopeModel: null },
      ...(input.fable === undefined ? [] : [{ kind: 'weekly_scoped' as const, percent: input.fable, resetsAt: '2026-10-15T00:00:00.000Z', scopeModel: 'Fable' }]),
    ],
  };
}

function buildProfile(name: string, patch: Partial<ClaudeProfileUsageView> = {}): ClaudeProfileUsageView {
  return {
    name,
    configDir: name === 'default' ? null : `/home/user/.charness/claude-profiles/${name}`,
    loggedIn: true,
    email: `${name}@example.com`,
    subscriptionType: 'max',
    usage: buildUsage({ session: 20, weekly: 30, fable: 40 }),
    limitedUntil: null,
    billing: null,
    creditExhaustedAt: null,
    ...patch,
  };
}

const claude = (profile: string, model: string | null = null): FallbackChainEntry => ({ backend: 'claude', profile, model });
const openCode = (providerId: string, modelId: string): Extract<FallbackChainEntry, { backend: 'opencode' }> => ({ backend: 'opencode', providerId, modelId });
/** A rung on a named OpenCode login. */
const openCodeOn = (account: string, providerId: string, modelId: string): Extract<FallbackChainEntry, { backend: 'opencode' }> => ({ backend: 'opencode', providerId, modelId, account });

const catalog = ['openai/gpt-5', 'openai/gpt-5-mini', 'openai/o3-mini', 'google/gemini-2.5-flash', 'google/gemini-2.5-pro', 'openrouter/qwen/qwen3-coder'];

function buildDetection(patch: Partial<FallbackDetection> = {}): FallbackDetection {
  return {
    claudeProfiles: [buildProfile('default'), buildProfile('work')],
    openCodeModels: catalog,
    recentOpenCodeModels: [],
    openCodeLimits: {},
    ...patch,
  };
}

// ── shape ──

test('labels: `provider/model` parses into its halves; a label without a provider segment is null', () => {
  assert.deepEqual(parseOpenCodeModelLabel('openrouter/qwen/qwen3-coder'), { providerId: 'openrouter', modelId: 'qwen/qwen3-coder' });
  assert.equal(parseOpenCodeModelLabel('gpt-5'), null);
  assert.equal(parseOpenCodeModelLabel('/gpt-5'), null);
  assert.equal(parseOpenCodeModelLabel('openai/'), null);
  assert.equal(parseOpenCodeModelLabel('Open AI/gpt-5'), null, 'a provider id is a slug');
});

test('labels: the human label names the backend, the account or provider, and the model (or the topic-model stand-in)', () => {
  assert.equal(formatFallbackEntryLabel(claude('work', 'fable'), words), 'Claude · work · fable');
  assert.equal(formatFallbackEntryLabel(claude('default'), words), "Claude · default · topic's model");
  assert.equal(formatFallbackEntryLabel(openCode('openai', 'gpt-5'), words), 'OpenCode · openai/gpt-5');
  assert.equal(formatFallbackEntryKey(claude('work')), 'claude:work:-');
  assert.equal(formatFallbackEntryKey(openCode('openai', 'gpt-5')), 'opencode:openai/gpt-5');
});

test('identity: same entry needs the model too; same ACCOUNT ignores a Claude model (its windows are per account)', () => {
  assert.ok(checkIsSameFallbackEntry(claude('work', 'fable'), claude('work', 'fable')));
  assert.ok(!checkIsSameFallbackEntry(claude('work', 'fable'), claude('work', 'opus')));
  assert.ok(checkIsSameFallbackAccount(claude('work', 'fable'), claude('work', 'opus')));
  assert.ok(!checkIsSameFallbackAccount(claude('work'), claude('default')));
  assert.ok(checkIsSameFallbackAccount(openCode('openai', 'gpt-5'), openCode('openai', 'gpt-5')));
  assert.ok(!checkIsSameFallbackAccount(openCode('openai', 'gpt-5'), openCode('openai', 'o3')), 'an OpenCode limit is per model');
  assert.ok(!checkIsSameFallbackAccount(claude('work'), openCode('openai', 'gpt-5')));
});

test('normalise: malformed rungs are dropped, duplicates folded, the cap applied — never thrown on', () => {
  const chain = normaliseFallbackChain([
    { backend: 'claude', profile: 'work', model: 'fable' },
    { backend: 'claude', profile: 'work', model: 'fable' },
    { backend: 'claude', profile: 'Bad Name', model: null },
    { backend: 'claude', profile: 'default' },
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' },
    { backend: 'opencode', providerId: 'openai' },
    { backend: 'terminal' },
    'junk',
    null,
  ]);
  assert.deepEqual(chain, [claude('work', 'fable'), claude('default'), openCode('openai', 'gpt-5')]);
  assert.deepEqual(normaliseFallbackChain(undefined), []);
  assert.deepEqual(normaliseFallbackChain('nope'), []);
  const tooMany = Array.from({ length: fallbackChainMaxLength + 3 }, (_, i) => openCode('p', `m${i}`));
  assert.equal(normaliseFallbackChain(tooMany).length, fallbackChainMaxLength);
});

// ── edits ──

test('edits: add refuses a duplicate and a full chain; remove and move are index-checked; move clamps at the ends', () => {
  const chain = [claude('default'), claude('work'), openCode('openai', 'gpt-5')];
  assert.deepEqual(addFallbackEntry(chain, claude('work')), { ok: false, reason: 'duplicate' });
  const added = addFallbackEntry(chain, claude('work', 'opus'));
  assert.ok(added.ok && added.chain.length === 4);
  const full = Array.from({ length: fallbackChainMaxLength }, (_, i) => openCode('p', `m${i}`));
  assert.deepEqual(addFallbackEntry(full, claude('x')), { ok: false, reason: 'full' });

  assert.deepEqual(removeFallbackEntry(chain, 1), { ok: true, chain: [claude('default'), openCode('openai', 'gpt-5')] });
  assert.deepEqual(removeFallbackEntry(chain, 3), { ok: false, reason: 'outOfRange' });
  assert.deepEqual(removeFallbackEntry(chain, -1), { ok: false, reason: 'outOfRange' });

  assert.deepEqual(moveFallbackEntry(chain, 2, -1), { ok: true, chain: [claude('default'), openCode('openai', 'gpt-5'), claude('work')] });
  assert.deepEqual(moveFallbackEntry(chain, 0, -1), { ok: true, chain }, 'the top rung stays');
  assert.deepEqual(moveFallbackEntry(chain, 2, 1), { ok: true, chain }, 'the bottom rung stays');
  assert.deepEqual(moveFallbackEntry(chain, 5, 1), { ok: false, reason: 'outOfRange' });
  assert.deepEqual(chain, [claude('default'), claude('work'), openCode('openai', 'gpt-5')], 'the input is never mutated');
});

test('revision: stable for the same content, different after any edit, and it gates an edit button', () => {
  const chain = [claude('default'), openCode('openai', 'gpt-5')];
  const revision = getFallbackChainRevision(chain);
  assert.match(revision, /^[0-9a-f]{8}$/);
  assert.equal(getFallbackChainRevision([...chain]), revision);
  assert.notEqual(getFallbackChainRevision([chain[1], chain[0]]), revision, 'order is content');
  assert.notEqual(getFallbackChainRevision([claude('default')]), revision);
  const data = buildFallbackMoveUpCallback(1, revision);
  assert.ok(checkIsCallbackDataWithinLimit(data));
  assert.deepEqual(parseFallbackEditCallback(data, fallbackMoveUpCallbackRe, revision), { index: 1, isCurrent: true });
  assert.deepEqual(parseFallbackEditCallback(data, fallbackMoveUpCallbackRe, 'ffffffff'), { index: 1, isCurrent: false });
  assert.equal(parseFallbackEditCallback('fbk_rm_1_' + revision, fallbackMoveUpCallbackRe, revision), null, 'another button\'s data');
});

test('add buttons: a Claude account + model bakes both, with `-` for the topic\'s model, and fits the 64-byte cap', () => {
  const longest = 'a'.repeat(32);
  const data = buildFallbackAddClaudeModelCallback(longest, 'sonnet');
  assert.ok(checkIsCallbackDataWithinLimit(data), `${data.length} bytes`);
  const match = data.match(fallbackAddClaudeModelCallbackRe);
  assert.deepEqual([match?.[1], match?.[2]], [longest, 'sonnet']);
  const keep = buildFallbackAddClaudeModelCallback('work', null).match(fallbackAddClaudeModelCallbackRe);
  assert.deepEqual([keep?.[1], keep?.[2]], ['work', '-']);
  assert.equal('fbk_addcm_Work_fable'.match(fallbackAddClaudeModelCallbackRe), null);
});

// ── the draft ──

test('catalog: providers in first-seen order, a provider\'s models in catalog order, and the preferred model by family', () => {
  assert.deepEqual(listOpenCodeProviders(catalog), ['openai', 'google', 'openrouter']);
  assert.deepEqual(listOpenCodeModelsOfProvider(catalog, 'openai'), ['gpt-5', 'gpt-5-mini', 'o3-mini']);
  assert.equal(pickPreferredOpenCodeModel(catalog, 'openai'), 'gpt-5', 'the flagship, not the mini');
  assert.equal(pickPreferredOpenCodeModel(catalog, 'google'), 'gemini-2.5-pro');
  assert.equal(pickPreferredOpenCodeModel(catalog, 'openrouter'), 'qwen/qwen3-coder');
  assert.equal(pickPreferredOpenCodeModel(['x/alpha', 'x/beta'], 'x'), 'alpha', 'no family match → the first');
  assert.equal(pickPreferredOpenCodeModel(catalog, 'nope'), null);
});

test('draft: a rung is no special edition, and an OpenAI one is the model an OpenAI account starts on', () => {
  const real = openAiModelIds.map((id) => `openai/${id}`);
  assert.equal(pickPreferredOpenCodeModel(real, 'openai'), 'gpt-6.2-sol', 'the list opens with healthcare models');
  assert.equal(pickPreferredOpenCodeModel(['openai/gpt-5.6-cyber', ...real], 'openai'), 'gpt-6.2-sol', 'an older family is not preferred to a newer one');
  assert.equal(pickPreferredOpenCodeModel(['x/claude-opus-5-6-fast', 'x/claude-opus-5-6', 'x/claude-sonnet-5-6'], 'x'), 'claude-opus-5-6');
  assert.equal(pickPreferredOpenCodeModel(['x/gpt-5.6-cyber', 'x/beta'], 'x'), 'beta');
  assert.equal(pickPreferredOpenCodeModel(['x/gpt-5.6-cyber'], 'x'), 'gpt-5.6-cyber', 'the only one there is');
});

test('draft: signed-in Claude profiles first (topic model kept), then recent OpenCode picks still in the catalog, then each provider\'s preferred model', () => {
  const chain = proposeFallbackChain(buildDetection({
    claudeProfiles: [buildProfile('default'), buildProfile('out', { loggedIn: false }), buildProfile('work', { loggedIn: undefined })],
    recentOpenCodeModels: ['google/gemini-2.5-flash', 'openai/gpt-4o', 'google/gemini-2.5-flash'],
  }));
  assert.deepEqual(chain, [
    claude('default'),
    claude('work'),
    openCode('google', 'gemini-2.5-flash'),
    openCode('openai', 'gpt-5'),
    openCode('google', 'gemini-2.5-pro'),
    openCode('openrouter', 'qwen/qwen3-coder'),
  ]);
  assert.deepEqual(proposeFallbackChain(buildDetection({ claudeProfiles: [buildProfile('out', { loggedIn: false })], openCodeModels: [] })), []);
});

// ── availability and the ranking ──

test('availability: a Claude rung needs a known, signed-in, unlimited profile with room on its model\'s windows (stale usage allowed)', () => {
  const detection = buildDetection({
    claudeProfiles: [
      buildProfile('default'),
      buildProfile('out', { loggedIn: false }),
      buildProfile('marked', { limitedUntil: '2026-10-12T12:00:00.000Z' }),
      buildProfile('expired', { limitedUntil: '2026-10-12T09:00:00.000Z' }),
      buildProfile('full', { usage: buildUsage({ session: 100, weekly: 5 }) }),
      buildProfile('fableFull', { usage: buildUsage({ session: 5, weekly: 5, fable: 100 }) }),
      buildProfile('weeklyFull', { usage: buildUsage({ session: 5, weekly: 100, fable: 5 }) }),
      buildProfile('stale', { usage: buildUsage({ session: 5, weekly: 5, isStale: true }) }),
      buildProfile('unknown', { usage: undefined, loggedIn: undefined }),
    ],
  });
  const status = (entry: FallbackChainEntry) => getFallbackEntryAvailability(entry, detection, nowMs).status;
  assert.equal(status(claude('default')), 'available');
  assert.equal(status(claude('removed')), 'missing');
  assert.equal(status(claude('out')), 'signedOut');
  assert.deepEqual(getFallbackEntryAvailability(claude('marked'), detection, nowMs), { status: 'limited', until: '2026-10-12T12:00:00.000Z' });
  assert.equal(status(claude('expired')), 'available', 'a mark in the past no longer excludes');
  assert.equal(status(claude('full')), 'limited');
  assert.equal(status(claude('fableFull', 'fable')), 'limited', 'Fable drains its own window');
  assert.equal(status(claude('fableFull', 'sonnet')), 'available', 'sonnet does not');
  assert.equal(status(claude('weeklyFull', 'fable')), 'limited', 'the shared weekly window stops Fable too: it drains it as well');
  assert.equal(status(claude('weeklyFull', 'sonnet')), 'limited');
  assert.deepEqual(
    getFallbackEntryAvailability(claude('weeklyFull', 'fable'), detection, nowMs),
    { status: 'limited', until: '2026-10-15T00:00:00.000Z' },
    'and it is limited until THAT window resets',
  );
  assert.equal(status(claude('stale')), 'available');
  assert.equal(status(claude('unknown')), 'available');
});

test('availability: a window frozen at 100 % whose reset has passed since it was read no longer makes a rung limited — a stale or a fresh snapshot alike; a window still ahead does, until its own reset', () => {
  const frozenUsage = (input: { isStale: boolean; sessionResetsAt: string; weeklyResetsAt: string }): ClaudeUsageSnapshot => ({
    fetchedAt: '2026-10-12T04:00:00.000Z',
    source: 'api',
    isStale: input.isStale,
    buckets: [
      { kind: 'session', percent: 100, resetsAt: input.sessionResetsAt, scopeModel: null },
      { kind: 'weekly_all', percent: 100, resetsAt: input.weeklyResetsAt, scopeModel: null },
    ],
  });
  const passed = '2026-10-12T09:00:00.000Z';
  const ahead = '2026-10-15T00:00:00.000Z';
  const detection = buildDetection({
    claudeProfiles: [
      buildProfile('staleReset', { usage: frozenUsage({ isStale: true, sessionResetsAt: passed, weeklyResetsAt: passed }) }),
      buildProfile('freshReset', { usage: frozenUsage({ isStale: false, sessionResetsAt: passed, weeklyResetsAt: passed }) }),
      buildProfile('staleWeekAhead', { usage: frozenUsage({ isStale: true, sessionResetsAt: passed, weeklyResetsAt: ahead }) }),
      buildProfile('freshWeekAhead', { usage: frozenUsage({ isStale: false, sessionResetsAt: passed, weeklyResetsAt: ahead }) }),
    ],
  });
  const availability = (profile: string) => getFallbackEntryAvailability(claude(profile), detection, nowMs);
  assert.equal(availability('staleReset').status, 'available', 'both windows are over, the figures not re-read');
  assert.equal(availability('freshReset').status, 'available', 'both windows are over, the figures just read');
  assert.deepEqual(availability('staleWeekAhead'), { status: 'limited', until: ahead }, 'only the window still running names the instant — not the one that passed');
  assert.deepEqual(availability('freshWeekAhead'), { status: 'limited', until: ahead });
});

test('availability: an OpenCode rung needs the live catalog and no limit mark ahead', () => {
  const detection = buildDetection({ openCodeLimits: { 'openai/gpt-5': '2026-10-12T11:00:00.000Z', 'google/gemini-2.5-pro': '2026-10-12T09:00:00.000Z' } });
  assert.deepEqual(getFallbackEntryAvailability(openCode('openai', 'gpt-5'), detection, nowMs), { status: 'limited', until: '2026-10-12T11:00:00.000Z' });
  assert.equal(getFallbackEntryAvailability(openCode('google', 'gemini-2.5-pro'), detection, nowMs).status, 'available');
  assert.equal(getFallbackEntryAvailability(openCode('openai', 'gpt-4o'), detection, nowMs).status, 'missing');
  assert.equal(getFallbackEntryAvailability(openCode('anthropic', 'claude-opus'), detection, nowMs).status, 'missing', 'a disconnected provider');
});

test('ranking: chain order wins (not headroom), the exhausted ACCOUNT is skipped whatever its model, unavailable rungs too', () => {
  const chain = [claude('work', 'opus'), claude('default', 'sonnet'), claude('work', 'fable'), openCode('openai', 'gpt-5'), openCode('google', 'gemini-2.5-pro')];
  const detection = buildDetection({
    claudeProfiles: [buildProfile('default', { usage: buildUsage({ session: 90, weekly: 90 }) }), buildProfile('work', { usage: buildUsage({ session: 1, weekly: 1 }) })],
    openCodeLimits: { 'openai/gpt-5': '2026-10-12T11:00:00.000Z' },
  });
  const candidates = pickFallbackCandidates({ chain, current: claude('work', 'claude-sonnet-4-5'), detection, nowMs });
  assert.deepEqual(candidates, [claude('default', 'sonnet'), openCode('google', 'gemini-2.5-pro')]);
});

test('ranking: a manual pick outside the chain starts from the top; an OpenCode limit skips that model only', () => {
  const chain = [openCode('openai', 'gpt-5'), openCode('openai', 'o3-mini'), claude('default')];
  const detection = buildDetection();
  assert.deepEqual(
    pickFallbackCandidates({ chain, current: claude('spare'), detection, nowMs }),
    chain,
    'the manual account is not in the chain: every rung is a candidate',
  );
  assert.deepEqual(
    pickFallbackCandidates({ chain, current: openCode('openai', 'gpt-5'), detection, nowMs }),
    [openCode('openai', 'o3-mini'), claude('default')],
  );
  assert.deepEqual(pickFallbackCandidates({ chain, current: null, detection, nowMs }), chain);
  assert.deepEqual(pickFallbackCandidates({ chain: [], current: claude('default'), detection, nowMs }), []);
});

test('decision: no candidate → none, whatever the toggle says (the auto-switch never loops)', () => {
  assert.deepEqual(decideFallbackSwitch({ candidates: [], isAutoSwitchEnabled: true }), { action: 'none' });
  assert.deepEqual(decideFallbackSwitch({ candidates: [], isAutoSwitchEnabled: false }), { action: 'none' });
});

test('decision: toggle ON → auto to the first rung; OFF → an offer capped at the first few', () => {
  const candidates = [claude('a'), claude('b'), openCode('p', 'c'), openCode('p', 'd')];
  assert.deepEqual(decideFallbackSwitch({ candidates, isAutoSwitchEnabled: true }), { action: 'auto', to: claude('a') });
  assert.deepEqual(decideFallbackSwitch({ candidates, isAutoSwitchEnabled: false }), {
    action: 'offer',
    candidates: candidates.slice(0, fallbackSwitchMaxOffers),
  });
});

test('OpenCode limited-until: the error\'s reset ahead wins, else the fallback delay; a later existing mark is kept', () => {
  assert.equal(resolveOpenCodeLimitedUntil({ resetAtMs: nowMs + 1_800_000, existingLimitedUntil: undefined, nowMs, fallbackMs: 3_600_000 }), '2026-10-12T10:30:00.000Z');
  assert.equal(resolveOpenCodeLimitedUntil({ resetAtMs: nowMs - 1, existingLimitedUntil: undefined, nowMs, fallbackMs: 3_600_000 }), '2026-10-12T11:00:00.000Z');
  assert.equal(resolveOpenCodeLimitedUntil({ resetAtMs: undefined, existingLimitedUntil: '2026-10-12T15:00:00.000Z', nowMs, fallbackMs: 3_600_000 }), '2026-10-12T15:00:00.000Z');
  assert.equal(resolveOpenCodeLimitedUntil({ resetAtMs: undefined, existingLimitedUntil: 'garbage', nowMs, fallbackMs: 3_600_000 }), '2026-10-12T11:00:00.000Z');
});

// ── the limit-notice buttons ──

test('switch button: bakes the episode and the candidate index, round-trips, fits the 64-byte cap', () => {
  const data = buildFallbackSwitchCallbackData(nowMs, 2);
  assert.ok(checkIsCallbackDataWithinLimit(data), `${data.length} bytes`);
  assert.ok(fallbackSwitchCallbackRe.test(data));
  assert.deepEqual(parseFallbackSwitchCallbackData(data), { episodeId: nowMs, index: 2 });
  assert.equal(parseFallbackSwitchCallbackData('acct_use_work'), null);
  assert.equal(parseFallbackSwitchCallbackData('fbsw_x_1'), null);
  assert.equal(parseFallbackSwitchCallbackData('fbsw_1_'), null);
});

test('tap: only the open episode\'s button switches, to the rung its index named; no offer, another episode or an index past the list is stale', () => {
  const openOffer = { episodeId: nowMs, candidates: [claude('work'), openCode('openai', 'gpt-5')] };
  assert.deepEqual(getFallbackSwitchTapDecision({ openOffer, requestedEpisodeId: nowMs, index: 1 }), { kind: 'switch', to: openCode('openai', 'gpt-5') });
  assert.deepEqual(getFallbackSwitchTapDecision({ openOffer, requestedEpisodeId: nowMs, index: 2 }), { kind: 'expired' });
  assert.deepEqual(getFallbackSwitchTapDecision({ openOffer, requestedEpisodeId: nowMs + 1, index: 0 }), { kind: 'expired' });
  assert.deepEqual(getFallbackSwitchTapDecision({ openOffer: null, requestedEpisodeId: nowMs, index: 0 }), { kind: 'expired' });
});

// ── the per-rung «left out of switching» flag ──

test('disabled: only `true` is kept on read; an enabled rung carries no field; garbage values read as enabled', () => {
  const chain = normaliseFallbackChain([
    { backend: 'claude', profile: 'work', model: null, disabled: true },
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', disabled: false },
    { backend: 'opencode', providerId: 'google', modelId: 'gemini-2.5-pro', disabled: 'yes' },
    { backend: 'claude', profile: 'default', model: null },
  ]);
  assert.deepEqual(chain, [
    { backend: 'claude', profile: 'work', model: null, disabled: true },
    openCode('openai', 'gpt-5'),
    openCode('google', 'gemini-2.5-pro'),
    claude('default'),
  ]);
  assert.equal(checkIsFallbackEntryDisabled(chain[0]), true);
  assert.equal(checkIsFallbackEntryDisabled(chain[1]), false);
  assert.equal('disabled' in chain[1], false);
});

test('disabled: the toggle flips one rung in a new chain, restores the plain shape, and refuses an index outside', () => {
  const chain = [claude('work'), openCode('openai', 'gpt-5')];
  const off = toggleFallbackEntryDisabled(chain, 1);
  assert.ok(off.ok);
  if (off.ok) {
    assert.deepEqual(off.chain, [claude('work'), { ...openCode('openai', 'gpt-5'), disabled: true }]);
    assert.deepEqual(chain[1], openCode('openai', 'gpt-5'), 'the input chain is untouched');
    const on = toggleFallbackEntryDisabled(off.chain, 1);
    assert.ok(on.ok);
    if (on.ok) assert.deepEqual(on.chain, chain);
  }
  assert.deepEqual(toggleFallbackEntryDisabled(chain, 2), { ok: false, reason: 'outOfRange' });
});

test('disabled: the flag does not make a rung a different rung, but it changes the revision (a stale keyboard is refused)', () => {
  const chain = [claude('work'), openCode('openai', 'gpt-5')];
  const off = toggleFallbackEntryDisabled(chain, 0);
  assert.ok(off.ok);
  if (!off.ok) return;
  assert.equal(checkIsSameFallbackEntry(chain[0], off.chain[0]), true);
  assert.notEqual(getFallbackChainRevision(chain), getFallbackChainRevision(off.chain));
  assert.equal(addFallbackEntry(off.chain, claude('work')).ok, false, 'adding the same rung is still a duplicate');
  const data = buildFallbackToggleCallback(11, getFallbackChainRevision(off.chain));
  assert.ok(checkIsCallbackDataWithinLimit(data));
  assert.equal(parseFallbackEditCallback(data, fallbackToggleCallbackRe, getFallbackChainRevision(chain))?.isCurrent, false);
  assert.equal(parseFallbackEditCallback(data, fallbackToggleCallbackRe, getFallbackChainRevision(off.chain))?.isCurrent, true);
});

test('disabled: the candidates (and so the auto switch and the offers) skip a disabled rung, in chain order', () => {
  const chain: FallbackChainEntry[] = [{ ...claude('work'), disabled: true }, claude('default'), { ...openCode('openai', 'gpt-5'), disabled: true }, openCode('google', 'gemini-2.5-pro')];
  const candidates = pickFallbackCandidates({ chain, current: claude('team'), detection: buildDetection({ claudeProfiles: [buildProfile('default'), buildProfile('work'), buildProfile('team')] }), nowMs });
  assert.deepEqual(candidates, [claude('default'), openCode('google', 'gemini-2.5-pro')]);
  assert.deepEqual(decideFallbackSwitch({ candidates, isAutoSwitchEnabled: true }), { action: 'auto', to: claude('default') });
  const allOff = pickFallbackCandidates({ chain: chain.map((entry) => ({ ...entry, disabled: true })), current: null, detection: buildDetection(), nowMs });
  assert.deepEqual(allOff, [], 'a chain with every rung left out switches nowhere (the wait stands)');
  assert.deepEqual(decideFallbackSwitch({ candidates: allOff, isAutoSwitchEnabled: true }), { action: 'none' });
});

test('disabled: a rebuild keeps a provider / account excluded when the operator had left it out, and re-enables nothing', () => {
  const previous: FallbackChainEntry[] = [claude('default'), { ...claude('work'), disabled: true }, { ...openCode('openai', 'gpt-5-mini'), disabled: true }, openCode('google', 'gemini-2.5-pro')];
  const rebuilt = proposeFallbackChain(buildDetection({ recentOpenCodeModels: ['openai/gpt-5-mini'] }), previous);
  const byKey = new Map(rebuilt.map((entry) => [formatFallbackEntryKey(entry), entry.disabled === true]));
  assert.equal(byKey.get('claude:default:-'), false);
  assert.equal(byKey.get('claude:work:-'), true, 'the excluded account stays excluded');
  assert.equal(byKey.get('opencode:openai/gpt-5-mini'), true);
  assert.equal(byKey.get('opencode:openai/gpt-5'), true, 'the draft may pick another model of an excluded provider: still excluded');
  assert.equal(byKey.get('opencode:google/gemini-2.5-pro'), false);
  // With no previous chain the draft is all enabled, exactly as before the flag existed.
  assert.ok(proposeFallbackChain(buildDetection()).every((entry) => entry.disabled === undefined));
  // A provider with an enabled rung in the old chain is not excluded just because another rung of it was.
  const mixed = proposeFallbackChain(buildDetection(), [{ ...openCode('openai', 'gpt-5'), disabled: true }, openCode('openai', 'o3-mini')]);
  assert.ok(mixed.filter((entry) => entry.backend === 'opencode' && entry.providerId === 'openai').every((entry) => entry.disabled === undefined));
});

// ── the wait aimed at the rung that resets first ──

const atHours = (hours: number): string => new Date(nowMs + hours * 3_600_000).toISOString();

test('earliest reset: with every rung limited the wait targets the rung that comes back first', () => {
  const detection = buildDetection({
    claudeProfiles: [
      buildProfile('default', { limitedUntil: atHours(5) }),
      buildProfile('work', { limitedUntil: atHours(2) }),
    ],
    openCodeLimits: { 'openai/gpt-5': atHours(3) },
  });
  const chain = [claude('default'), claude('work'), openCode('openai', 'gpt-5')];
  const found = pickEarliestResetRung({ chain, current: claude('default'), detection, nowMs });
  assert.deepEqual(found && { entry: found.entry, isCurrent: found.isCurrent, untilMs: found.untilMs }, { entry: claude('work'), isCurrent: false, untilMs: nowMs + 2 * 3_600_000 });
});

test('earliest reset: the current rung resetting first (or within a minute of it) keeps the wait where it is', () => {
  const chain = [claude('default'), claude('work')];
  const first = pickEarliestResetRung({
    chain,
    current: claude('default'),
    detection: buildDetection({ claudeProfiles: [buildProfile('default', { limitedUntil: atHours(1) }), buildProfile('work', { limitedUntil: atHours(4) })] }),
    nowMs,
  });
  assert.equal(first?.isCurrent, true);
  const nearTie = pickEarliestResetRung({
    chain,
    current: claude('default'),
    detection: buildDetection({ claudeProfiles: [buildProfile('default', { limitedUntil: new Date(nowMs + 3_600_000 + 30_000).toISOString() }), buildProfile('work', { limitedUntil: atHours(1) })] }),
    nowMs,
  });
  assert.equal(nearTie?.isCurrent, true, 'within the tolerance the current rung wins: no needless switch');
});

test('earliest reset: a rung with room, a disabled rung, a signed-out one and one the server dropped do not count', () => {
  const limited = (name: string, hours: number) => buildProfile(name, { limitedUntil: atHours(hours) });
  // A rung with room → the normal switch plan applies, not a wait.
  assert.equal(pickEarliestResetRung({
    chain: [claude('default'), claude('work')],
    current: claude('default'),
    detection: buildDetection({ claudeProfiles: [limited('default', 5), buildProfile('work')] }),
    nowMs,
  }), null);
  // A disabled early rung is not a target; signed-out and missing are skipped.
  const found = pickEarliestResetRung({
    chain: [{ ...claude('work'), disabled: true }, claude('out'), openCode('openai', 'gone'), claude('later')],
    current: claude('default'),
    detection: buildDetection({
      claudeProfiles: [limited('default', 6), limited('work', 1), buildProfile('out', { loggedIn: false }), limited('later', 3)],
    }),
    nowMs,
  });
  assert.deepEqual(found?.entry, claude('later'));
});

test('earliest reset: an account at 100 % names the reset of the window it exhausted; with no reset to name it is not a target', () => {
  const exhausted = buildProfile('work', {
    usage: { fetchedAt: '2026-10-12T09:59:00.000Z', source: 'api', buckets: [
      { kind: 'session', percent: 100, resetsAt: atHours(2), scopeModel: null },
      { kind: 'weekly_all', percent: 40, resetsAt: atHours(70), scopeModel: null },
    ] },
  });
  const availability = getFallbackEntryAvailability(claude('work'), buildDetection({ claudeProfiles: [exhausted] }), nowMs);
  assert.deepEqual(availability, { status: 'limited', until: atHours(2) });
  const blind = buildProfile('work', { usage: { fetchedAt: '2026-10-12T09:59:00.000Z', source: 'api', buckets: [{ kind: 'session', percent: 100, resetsAt: null, scopeModel: null }] } });
  const found = pickEarliestResetRung({
    chain: [claude('work')],
    current: claude('default'),
    detection: buildDetection({ claudeProfiles: [buildProfile('default', { limitedUntil: atHours(5) }), blind] }),
    nowMs,
  });
  assert.equal(found?.isCurrent, true, 'only the current rung names a reset');
});

test('a rung of a NEW backend (the question before it joins automatic switching): only a non-empty list of the other backend asks', () => {
  assert.equal(checkIsNewBackendForChain([], openCode('openai', 'gpt-5')), false, 'an empty list has no backend yet to differ from');
  assert.equal(checkIsNewBackendForChain([claude('default')], openCode('openai', 'gpt-5')), true);
  assert.equal(checkIsNewBackendForChain([openCode('openai', 'gpt-5')], claude('work')), true);
  assert.equal(checkIsNewBackendForChain([claude('default')], claude('work', 'opus')), false, 'a second account of the same backend is added at once');
  assert.equal(checkIsNewBackendForChain([claude('default'), openCode('openai', 'gpt-5')], openCode('google', 'gemini-2.5-pro')), false, 'the list is mixed already');
});

test('a rung left out of automatic switching does not count as a backend the list uses', () => {
  const leftOut: FallbackChainEntry = { ...claude('default'), disabled: true };
  assert.equal(checkIsNewBackendForChain([leftOut], openCode('openai', 'gpt-5')), false, 'nothing is in automatic switching: no backend to differ from');
  assert.equal(checkIsNewBackendForChain([leftOut, claude('work')], openCode('openai', 'gpt-5')), true);
  assert.equal(checkIsNewBackendForChain([claude('work'), { ...openCode('openai', 'gpt-5'), disabled: true }], openCode('google', 'gemini-2.5-pro')), true, 'the only OpenCode rung is left out, so OpenCode is new again');
});

test('a list is mixed when its enabled rungs span both backends', () => {
  assert.equal(checkIsMixedFallbackChain([]), false);
  assert.equal(checkIsMixedFallbackChain([claude('default'), claude('work')]), false);
  assert.equal(checkIsMixedFallbackChain([claude('default'), openCode('openai', 'gpt-5')]), true);
  assert.equal(checkIsMixedFallbackChain([claude('default'), { ...openCode('openai', 'gpt-5'), disabled: true }]), false, 'a left-out rung never receives a topic');
});

test('the list tells agents which Claude accounts are open: those with an enabled rung — none named, nothing restricted', () => {
  assert.equal(getClaudeLaunchChainScope([]), null, 'an empty list: the implicit chain, nothing is restricted');
  assert.equal(getClaudeLaunchChainScope([openCode('openai', 'gpt-5')]), null, 'a list of OpenCode rungs only names no Claude account');
  const chain: FallbackChainEntry[] = [
    { ...claude('off'), disabled: true },
    { ...claude('partly'), disabled: true },
    { ...claude('partly', 'fable') },
    claude('on'),
    { ...openCode('openai', 'gpt-5'), disabled: true },
  ];
  const scope = getClaudeLaunchChainScope(chain);
  assert.deepEqual(scope && [[...scope.enabledNames], [...scope.disabledNames]], [['partly', 'on'], ['off']], 'one enabled rung of the account keeps it in (the list\'s order); an OpenCode rung is no Claude account');
  const allOff = getClaudeLaunchChainScope([{ ...claude('off'), disabled: true }, { ...claude('off', 'opus'), disabled: true }]);
  assert.deepEqual(allOff && [[...allOff.enabledNames], [...allOff.disabledNames]], [[], ['off']], 'a list that names Claude accounts only switched off restricts to nobody');
});

test('an account is «missing from the list» only when the list names Claude accounts and not it at all — the sign-in confirmation then says to add it', () => {
  assert.equal(checkIsClaudeProfileMissingFromChain([], 'work'), false, 'an empty list restricts nothing');
  assert.equal(checkIsClaudeProfileMissingFromChain([openCode('openai', 'gpt-5')], 'work'), false, 'a list of OpenCode rungs names no Claude account');
  assert.equal(checkIsClaudeProfileMissingFromChain([claude('default')], 'work'), true, 'the list names another Claude account');
  assert.equal(checkIsClaudeProfileMissingFromChain([claude('default'), claude('work', 'opus')], 'work'), false, 'listed (any model)');
  assert.equal(checkIsClaudeProfileMissingFromChain([claude('default'), { ...claude('work'), disabled: true }], 'work'), false, 'switched off on purpose is not «missing»');
});

test('an OpenCode login is «missing from the list» only when the list names OpenCode logins and none of that provider on that login', () => {
  assert.equal(checkIsOpenCodeAccountMissingFromChain([], 'openai', 'second'), false, 'an empty list restricts nothing');
  assert.equal(checkIsOpenCodeAccountMissingFromChain([claude('default')], 'openai', 'second'), false, 'a list of Claude rungs names no OpenCode login');
  assert.equal(checkIsOpenCodeAccountMissingFromChain([openCode('openai', 'gpt-5')], 'openai', 'second'), true, 'the store login of the provider is not the named one');
  assert.equal(checkIsOpenCodeAccountMissingFromChain([openCodeOn('second', 'openai', 'gpt-5')], 'openai', undefined), true, 'nor the other way round');
  assert.equal(checkIsOpenCodeAccountMissingFromChain([openCodeOn('second', 'openrouter', 'x')], 'openai', 'second'), true, 'another provider of the same folder id is another login');
  assert.equal(checkIsOpenCodeAccountMissingFromChain([openCode('google', 'gemini'), openCodeOn('second', 'openai', 'gpt-5-mini')], 'openai', 'second'), false, 'listed (any model)');
  assert.equal(checkIsOpenCodeAccountMissingFromChain([{ ...openCode('openai', 'gpt-5'), disabled: true }], 'openai', undefined), false, 'switched off on purpose is not «missing»');
});

test('the confirmation buttons of the new-backend question bake the list revision (toggle also its index) and round-trip', () => {
  const revision = getFallbackChainRevision([claude('default')]);
  const toggle = buildFallbackToggleConfirmCallback(3, revision);
  assert.equal(toggle, `fbk_tgok_3_${revision}`);
  assert.deepEqual(toggle.match(fallbackToggleConfirmCallbackRe)?.slice(1), ['3', revision]);
  const add = buildFallbackAddConfirmCallback(revision);
  assert.equal(add, `fbk_addok_${revision}`);
  assert.deepEqual(add.match(fallbackAddConfirmCallbackRe)?.slice(1), [revision]);
  assert.ok(checkIsCallbackDataWithinLimit(toggle) && checkIsCallbackDataWithinLimit(add), 'within the 64-byte cap');
  assert.equal(fallbackToggleConfirmCallbackRe.test('fbk_tg_3_' + revision), false, 'the ask-first toggle is another pattern');
  assert.equal(fallbackAddConfirmCallbackRe.test('fbk_addok_xyz'), false);
});

test('getRunningModelOfAccount: the model of the OpenCode rung when it is on that login of that provider, null for another provider or login, a Claude rung or none', () => {
  assert.equal(getRunningModelOfAccount({ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }, 'openai'), 'gpt-5');
  assert.equal(getRunningModelOfAccount(openCodeOn('second', 'openai', 'gpt-5'), 'openai'), null, 'a named login is not the store login of its provider');
  assert.equal(getRunningModelOfAccount(openCodeOn('second', 'openai', 'gpt-5'), 'openai', 'second'), 'gpt-5');
  assert.equal(getRunningModelOfAccount(openCodeOn('second', 'openai', 'gpt-5'), 'openai', 'third'), null);
  assert.equal(getRunningModelOfAccount(openCode('openai', 'gpt-5'), 'openai', 'second'), null);
  assert.equal(getRunningModelOfAccount({ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }, 'google'), null);
  assert.equal(getRunningModelOfAccount({ backend: 'claude', profile: 'openai', model: 'opus' }, 'openai'), null, 'a Claude account that happens to share the name is no provider');
  assert.equal(getRunningModelOfAccount(null, 'openai'), null);
});

// ── a rung on a named OpenCode login ──

const namedAccounts = [
  { id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/gpt-5', 'openai/gpt-5-mini'] },
  { id: 'third', provider: 'openai', isSignedIn: false, models: [] },
  { id: 'copilot', provider: 'github-copilot', isSignedIn: true, models: ['github-copilot/gpt-5', 'github-copilot/claude-sonnet-4'] },
];

test('named login: the rung keeps its account through a read, an older rung reads as the store login, a malformed account drops the rung', () => {
  const chain = normaliseFallbackChain([
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'second' },
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' },
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 'second', disabled: true },
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: '../escape' },
    { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5', account: 7 },
  ]);
  assert.deepEqual(chain, [openCodeOn('second', 'openai', 'gpt-5'), openCode('openai', 'gpt-5')], 'the same login twice folds; a bad account is no rung');
  assert.equal('account' in chain[1], false, 'the store rung is written without the field');
});

test('named login: another login of the same model is another rung and another account; its limit key, entry key and label name the login', () => {
  assert.equal(checkIsSameFallbackEntry(openCodeOn('second', 'openai', 'gpt-5'), openCode('openai', 'gpt-5')), false);
  assert.equal(checkIsSameFallbackAccount(openCodeOn('second', 'openai', 'gpt-5'), openCode('openai', 'gpt-5')), false);
  assert.equal(checkIsSameFallbackAccount(openCodeOn('second', 'openai', 'gpt-5'), openCodeOn('second', 'openai', 'gpt-5')), true);
  assert.equal(checkIsSameFallbackAccount(openCodeOn('second', 'openai', 'gpt-5'), openCodeOn('third', 'openai', 'gpt-5')), false);
  assert.equal(buildOpenCodeLimitKey(openCode('openai', 'gpt-5')), 'openai/gpt-5', 'the store keeps the keys written before named logins');
  assert.equal(buildOpenCodeLimitKey(openCodeOn('second', 'openai', 'gpt-5')), 'second:openai/gpt-5');
  assert.equal(formatFallbackEntryKey(openCodeOn('second', 'openai', 'gpt-5')), 'opencode:second:openai/gpt-5');
  assert.equal(formatFallbackEntryLabel(openCodeOn('second', 'openai', 'gpt-5'), { ...words, openCodeAccountName: () => 'Second' }), 'OpenCode · Second · openai/gpt-5');
  assert.equal(formatFallbackEntryLabel(openCodeOn('second', 'openai', 'gpt-5'), words), 'OpenCode · second · openai/gpt-5', 'by id when no name is given (logs, agents)');
  assert.notEqual(getFallbackChainRevision([openCodeOn('second', 'openai', 'gpt-5')]), getFallbackChainRevision([openCode('openai', 'gpt-5')]));
});

test('a store login the operator named carries its name on a rung, `Team · openrouter`; an unnamed store login stays `openrouter/…`', () => {
  const storeLabels: Record<string, string> = { openrouter: 'Team' };
  const openCodeAccountName = ({ provider, account }: { provider: string; account?: string }) => (account === undefined ? storeLabels[provider] ?? provider : account);
  assert.equal(formatFallbackEntryLabel(openCode('openrouter', 'gpt-5-mini'), { ...words, openCodeAccountName }), 'OpenCode · Team · openrouter/gpt-5-mini');
  assert.equal(formatFallbackEntryLabel(openCode('openai', 'gpt-5'), { ...words, openCodeAccountName }), 'OpenCode · openai/gpt-5');
  assert.equal(getOpenCodeRungAccountName(openCode('openrouter', 'gpt-5-mini'), openCodeAccountName), 'Team');
  assert.equal(getOpenCodeRungAccountName(openCode('openai', 'gpt-5'), openCodeAccountName), null);
  assert.equal(getOpenCodeRungAccountName(openCodeOn('second', 'openai', 'gpt-5'), openCodeAccountName), 'second', 'a named login always shows its name');
});

test('named login: availability reads the login — gone or of another provider is missing, signed out is signed out, its own catalog and its own limit mark', () => {
  const detection = buildDetection({
    openCodeAccounts: namedAccounts,
    openCodeLimits: { 'openai/gpt-5': '2026-10-12T11:00:00.000Z', 'second:openai/gpt-5-mini': '2026-10-12T12:00:00.000Z' },
  });
  assert.equal(getFallbackEntryAvailability(openCodeOn('second', 'openai', 'gpt-5'), detection, nowMs).status, 'available', 'the store login\'s limit does not mark the named login');
  assert.deepEqual(getFallbackEntryAvailability(openCodeOn('second', 'openai', 'gpt-5-mini'), detection, nowMs), { status: 'limited', until: '2026-10-12T12:00:00.000Z' });
  assert.equal(getFallbackEntryAvailability(openCode('openai', 'gpt-5-mini'), detection, nowMs).status, 'available', 'a named login\'s limit does not mark the store login');
  assert.equal(getFallbackEntryAvailability(openCodeOn('third', 'openai', 'gpt-5'), detection, nowMs).status, 'signedOut');
  assert.equal(getFallbackEntryAvailability(openCodeOn('gone', 'openai', 'gpt-5'), detection, nowMs).status, 'missing');
  assert.equal(getFallbackEntryAvailability(openCodeOn('second', 'google', 'gemini-2.5-pro'), detection, nowMs).status, 'missing', 'the rung names another provider than the login\'s');
  assert.equal(getFallbackEntryAvailability(openCodeOn('second', 'openai', 'o3-mini'), detection, nowMs).status, 'missing', 'in the store\'s catalog, not in the login\'s');
  assert.equal(getFallbackEntryAvailability(openCodeOn('copilot', 'github-copilot', 'gpt-5'), detection, nowMs).status, 'available', 'a provider the store does not have');
  assert.equal(getFallbackEntryAvailability(openCodeOn('second', 'openai', 'gpt-5'), buildDetection(), nowMs).status, 'missing', 'no login known');
});

test('a ChatGPT login that was refused is limited for every model of it, and only that login', () => {
  const until = '2026-10-12T15:00:00.000Z';
  const openCodeAccounts = [{ id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/gpt-5', 'openai/gpt-5-mini'] }];
  const openCodeLimits = addOpenCodeLoginRefusals({ 'second:openai/gpt-5': '2026-10-12T14:00:00.000Z' }, [{ provider: 'openai', account: 'second', until }]);
  const detection = buildDetection({ openCodeModels: ['openai/gpt-5'], openCodeAccounts, openCodeLimits });
  const readStatus = (modelId: string) => getFallbackEntryAvailability(openCodeOn('second', 'openai', modelId), detection, nowMs);
  assert.deepEqual([readStatus('gpt-5'), readStatus('gpt-5-mini')], [{ status: 'limited', until }, { status: 'limited', until }]);
  assert.deepEqual(getFallbackEntryAvailability({ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' }, detection, nowMs), { status: 'available' });
  assert.equal(getOpenCodeAccountLimitedUntil(openCodeLimits, { provider: 'openai', account: 'second' }), until, 'what /limits and /accounts show under it');
});

test('an OpenCode account on a Claude account shares its limits, both ways: neither takes the work over from the other', () => {
  const agentModels = ['claude-agent/opus', 'claude-agent/fable', 'claude-agent/opus[1m]'];
  const openCodeAccounts = [{ id: 'agent', provider: 'claude-agent', isSignedIn: true, models: agentModels }, { id: 'other', provider: 'claude-agent', isSignedIn: true, models: agentModels }];
  const until = '2026-10-12T15:00:00.000Z';
  const readAll = (work: ClaudeProfileUsageView, marks: Record<string, string> = {}) => {
    const claudeProfiles = [buildProfile('default'), work];
    const openCodeLimits = addClaudeAccountLimits(marks, [{ id: 'agent', claudeAccount: work }, { id: 'other', claudeAccount: claudeProfiles[0] }], nowMs, usageLimitDefaultMs);
    const detection = buildDetection({ claudeProfiles, openCodeAccounts, openCodeLimits });
    return { detection, statuses: ['opus', 'fable', 'opus[1m]'].map((modelId) => getFallbackEntryAvailability(openCodeOn('agent', 'claude-agent', modelId), detection, nowMs)) };
  };
  const limited = { status: 'limited', until };
  const available = { status: 'available' };
  const { detection, statuses } = readAll(buildProfile('work', { limitedUntil: until }), { 'agent:claude-agent/opus[1m]': '2026-10-12T09:00:00.000Z' });
  assert.deepEqual(statuses, [limited, limited, limited], 'a mark of the past does not hide it');
  assert.deepEqual(getFallbackEntryAvailability(openCodeOn('other', 'claude-agent', 'opus'), detection, nowMs), available, 'on another Claude account');
  const readAccount = (limits: Record<string, string>) => getOpenCodeAccountLimitedUntil(limits, { provider: 'claude-agent', account: 'agent' });
  assert.equal(readAccount(detection.openCodeLimits), until, 'the account as a whole');
  assert.equal(getOpenCodeAccountLimitedUntil(detection.openCodeLimits, { provider: 'claude-agent', account: 'other' }), undefined);
  assert.equal(formatOpenCodeModelLimitSuffix(openCodeOn('agent', 'claude-agent', 'opus'), detection.openCodeLimits, 'UTC', nowMs), ' ⛔ 15:00');
  const chain = [claude('work'), openCodeOn('agent', 'claude-agent', 'opus'), openCodeOn('other', 'claude-agent', 'opus')];
  for (const current of chain.slice(0, 2)) assert.deepEqual(pickFallbackCandidates({ chain, current, detection, nowMs }), [chain[2]]);

  assert.deepEqual(readAll(buildProfile('work', { usage: buildUsage({ session: 20, weekly: 30, fable: 100 }) })).statuses.map(({ status }) => status), ['available', 'limited', 'available'], 'a window of one model holds for that one');
  assert.equal(readAccount(readAll(buildProfile('work', { usage: buildUsage({ session: 20, weekly: 30, fable: 100 }) })).detection.openCodeLimits), undefined, 'and not for the account');
  assert.deepEqual(readAll(buildProfile('work')).statuses, [available, available, available]);
});

test('an OpenCode account on a Claude account whose credit is used up is held off for an hour, as any other OpenCode account is', () => {
  const refusedAt = '2026-10-12T09:30:00.000Z';
  const read = (work: Partial<ClaudeProfileUsageView>, atMs: number) => {
    const claudeAccount = buildProfile('work', { creditExhaustedAt: refusedAt, ...work });
    const openCodeAccounts = [{ id: 'agent', provider: 'claude-agent', isSignedIn: true, models: ['claude-agent/opus', 'claude-agent/opus[1m]'] }];
    const detection = buildDetection({ claudeProfiles: [claudeAccount], openCodeAccounts, openCodeLimits: addClaudeAccountLimits({}, [{ id: 'agent', claudeAccount }], atMs, usageLimitDefaultMs) });
    return ['opus', 'opus[1m]'].map((modelId) => getFallbackEntryAvailability(openCodeOn('agent', 'claude-agent', modelId), detection, atMs));
  };
  const hourLater = Date.parse('2026-10-12T10:30:00.000Z');
  assert.deepEqual(read({}, hourLater - 1), Array(2).fill({ status: 'limited', until: '2026-10-12T10:30:00.000Z' }));
  assert.deepEqual(read({}, hourLater), Array(2).fill({ status: 'available' }), 'then it is tried again');
  const until = '2026-10-12T15:00:00.000Z';
  assert.deepEqual(read({ limitedUntil: until }, hourLater), Array(2).fill({ status: 'limited', until }), 'a used-up window under it still holds');
});

test('named login: a limit on one login moves the topic to another login of the same model, never back onto itself', () => {
  const chain = [openCode('openai', 'gpt-5'), openCodeOn('second', 'openai', 'gpt-5')];
  const detection = buildDetection({ openCodeAccounts: namedAccounts, openCodeLimits: { 'openai/gpt-5': '2026-10-12T11:00:00.000Z' } });
  assert.deepEqual(pickFallbackCandidates({ chain, current: openCode('openai', 'gpt-5'), detection, nowMs }), [openCodeOn('second', 'openai', 'gpt-5')]);
  assert.deepEqual(
    pickFallbackCandidates({ chain, current: openCodeOn('second', 'openai', 'gpt-5'), detection: buildDetection({ openCodeAccounts: namedAccounts, openCodeLimits: { 'second:openai/gpt-5': '2026-10-12T11:00:00.000Z' } }), nowMs }),
    [openCode('openai', 'gpt-5')],
  );
});

test('named login: the draft adds each signed-in login after the store — its recent picks it still offers, else its preferred model; a rebuild keeps a login left out', () => {
  const detection = buildDetection({
    claudeProfiles: [],
    openCodeModels: ['openai/gpt-5'],
    openCodeAccounts: namedAccounts,
    recentOpenCodeAccountModels: [{ account: 'second', label: 'openai/gpt-5-mini' }, { account: 'second', label: 'openai/o3' }, { account: 'third', label: 'openai/gpt-5' }],
  });
  assert.deepEqual(proposeFallbackChain(detection), [
    openCode('openai', 'gpt-5'),
    openCodeOn('second', 'openai', 'gpt-5-mini'),
    openCodeOn('copilot', 'github-copilot', 'gpt-5'),
  ]);
  const rebuilt = proposeFallbackChain(detection, [{ ...openCodeOn('copilot', 'github-copilot', 'claude-sonnet-4'), disabled: true }, openCode('openai', 'gpt-5')]);
  assert.deepEqual(rebuilt.map((entry) => checkIsFallbackEntryDisabled(entry)), [false, false, true], 'only the login the operator left out stays out');
  // Two logins of one provider are two owners: leaving one out leaves the other as it was.
  const namedOut = proposeFallbackChain(detection, [{ ...openCodeOn('second', 'openai', 'gpt-5'), disabled: true }, openCode('openai', 'gpt-5')]);
  assert.deepEqual(namedOut.map((entry) => checkIsFallbackEntryDisabled(entry)), [false, true, false]);
  const storeOut = proposeFallbackChain(detection, [{ ...openCode('openai', 'gpt-5'), disabled: true }, openCodeOn('second', 'openai', 'gpt-5')]);
  assert.deepEqual(storeOut.map((entry) => checkIsFallbackEntryDisabled(entry)), [true, false, false]);
});

test('draft: an OpenCode account billed per use (an API key, OpenRouter included) goes last and 🚫, like an API-billed Claude account; a ChatGPT subscription stays where it was; a rebuild keeps one the operator turned on', () => {
  const detection = buildDetection({
    claudeProfiles: [buildProfile('default'), buildProfile('console', { billing: 'api' })],
    openCodeModels: ['openai/gpt-5', 'openrouter/qwen/qwen3-coder', 'google/gemini-2.5-pro'],
    openCodeAccounts: [
      { id: 'second', provider: 'openai', isSignedIn: true, models: ['openai/gpt-5'] },
      { id: 'team', provider: 'openrouter', isSignedIn: true, models: ['openrouter/qwen/qwen3-coder'], isMetered: true },
    ],
    meteredOpenCodeProviders: ['openrouter', 'google'],
  });
  const off = <T extends FallbackChainEntry>(entry: T): T => ({ ...entry, disabled: true });
  assert.deepEqual(proposeFallbackChain(detection), [
    claude('default'),
    openCode('openai', 'gpt-5'),
    openCodeOn('second', 'openai', 'gpt-5'),
    off(openCode('openrouter', 'qwen/qwen3-coder')),
    off(openCode('google', 'gemini-2.5-pro')),
    off(openCodeOn('team', 'openrouter', 'qwen/qwen3-coder')),
    off(claude('console')),
  ]);
  // The operator turned the store OpenRouter rung on (another model of it): the rebuild keeps that login in switching, the others stay out.
  const rebuilt = proposeFallbackChain(detection, [openCode('openrouter', 'some/other-model')]);
  assert.deepEqual(rebuilt.filter((entry) => !checkIsFallbackEntryDisabled(entry)).map(formatFallbackEntryKey), [
    'claude:default:-',
    'opencode:openai/gpt-5',
    'opencode:second:openai/gpt-5',
    'opencode:openrouter/qwen/qwen3-coder',
  ]);
});

test('draft: with the list of the logins incomplete (the server is slow or down), a provider without a stored login may be on a paid key: last and 🚫', () => {
  const openCodeModels = ['openai/gpt-5', 'google/gemini-2.5-pro', 'openrouter/qwen/qwen3-coder'];
  const accounts = [
    { id: 'default', provider: 'openai', source: 'store', authKind: 'subscription' },
    { id: 'default', provider: 'openrouter', source: 'store', authKind: 'apiKey' },
    { id: 'team', provider: 'google', source: 'named', authKind: 'apiKey' },
  ] as const;
  const listMetered = (isComplete: boolean) => listMeteredOpenCodeStoreProviders({ accounts, isComplete }, openCodeModels);
  assert.deepEqual(listMetered(true), ['openrouter']);
  assert.deepEqual(listMetered(false), ['openrouter', 'google']);
  assert.deepEqual(listMeteredOpenCodeStoreProviders({ accounts: [], isComplete: false }, openCodeModels), ['openai', 'google', 'openrouter'], 'nothing could be read');
  const detection = buildDetection({ claudeProfiles: [buildProfile('default')], openCodeModels, meteredOpenCodeProviders: listMetered(false) });
  assert.deepEqual(proposeFallbackChain(detection).map((entry) => [formatFallbackEntryKey(entry), checkIsFallbackEntryDisabled(entry)]), [
    ['claude:default:-', false],
    ['opencode:openai/gpt-5', false],
    ['opencode:google/gemini-2.5-pro', true],
    ['opencode:openrouter/qwen/qwen3-coder', true],
  ]);
});

test('named login: the model a move keeps — the requested one if the login offers it, else the running one, else the provider\'s newest general one', () => {
  const models = ['openai/gpt-5', 'openai/gpt-5-mini', 'google/gemini-2.5-pro'];
  assert.equal(pickOpenCodeAccountModel({ models, providerId: 'openai', requested: 'openai/gpt-5-mini', running: 'openai/gpt-5' }), 'openai/gpt-5-mini');
  assert.equal(pickOpenCodeAccountModel({ models, providerId: 'openai', requested: 'openai/o3', running: 'openai/gpt-5' }), null, 'a requested model the login lacks is refused, not swapped');
  assert.equal(pickOpenCodeAccountModel({ models, providerId: 'openai', requested: null, running: 'openai/gpt-5-mini' }), 'openai/gpt-5-mini');
  assert.equal(pickOpenCodeAccountModel({ models, providerId: 'openai', requested: null, running: 'openai/o3' }), 'openai/gpt-5');
  assert.equal(pickOpenCodeAccountModel({ models, providerId: 'openai', requested: null, running: 'google/gemini-2.5-pro' }), 'openai/gpt-5', 'a model of another provider is not kept');
  assert.equal(pickOpenCodeAccountModel({ models, providerId: 'anthropic', requested: null, running: null }), null);
  const real = openAiModelIds.map((id) => `openai/${id}`);
  assert.equal(pickOpenCodeAccountModel({ models: real, providerId: 'openai', requested: null, running: null }), 'openai/gpt-6.2-sol', 'the real list opens with models for one field of work');
  assert.equal(pickOpenCodeAccountModel({ models: real, providerId: 'openai', requested: null, running: real[0] }), real[0], 'one the topic runs is kept');
});

test('an account nobody is signed in to: the wanted model is taken as it is, never one of another provider', () => {
  assert.equal(pickModelOfSignedOutAccount({ providerId: 'openai', requested: 'openai/o3', running: 'openai/gpt-5' }), 'openai/o3');
  assert.equal(pickModelOfSignedOutAccount({ providerId: 'openai', requested: null, running: 'openai/gpt-5' }), 'openai/gpt-5');
  assert.equal(pickModelOfSignedOutAccount({ providerId: 'openai', requested: null, running: 'anthropic/claude-opus' }), null);
  assert.equal(pickModelOfSignedOutAccount({ providerId: 'openai', requested: 'anthropic/claude-opus', running: 'openai/gpt-5' }), null, 'the running one is not what was asked for');
  assert.equal(pickModelOfSignedOutAccount({ providerId: 'openai', requested: null, running: null }), null);
});
