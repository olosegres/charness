/**
 * @description What the bot knows of the Claude models by account (`utils/claudeModelVersions.ts`): what each short name stands for now,
 * read from Claude Code's own handshake, and the versions a person can pick.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClaudeModelsView,
  formatClaudeVersionsNow,
  getClaudeAccountHolder,
  getStoreAfterClaudeModelAnswer,
  getStoreAfterClaudeModelPick,
  getStoreAfterClaudeModelRefusal,
  getStoreAfterClaudeStart,
  listRefusedClaudeModels,
  normaliseClaudeModelStore,
  readClaudeHandshakeModels,
  type ClaudeModelStore,
} from '../utils/claudeModelVersions';

/** The shape Claude Code 2.1.358 answers `initialize` with. */
const handshake = {
  models: [
    { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)' },
    { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus' },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable' },
    { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  ],
  account: { apiProvider: 'firstParty' },
  claude_code_version: '2.1.358',
};
const started = readClaudeHandshakeModels(handshake, { isOtherAddress: false });
const emptyStore: ClaudeModelStore = { accounts: {}, seen: [] };
const store = getStoreAfterClaudeStart(emptyStore, 'work', started);
const notRead = { kind: 'notRead' } as const;
const account = { email: 'user@example.com', orgName: 'Example', subscriptionType: 'max', billing: 'subscription' } as const;
const holder = getClaudeAccountHolder(account);
const refusal = { at: 1_000, holder };
const dayMs = 24 * 60 * 60_000;

describe('Claude Code\'s handshake', () => {
  it('says what each short name stands for, and which Claude Code said it', () => {
    assert.deepEqual(started, { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions: { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6' } });
  });

  it('behind another address, on Bedrock and on Vertex it says nothing that can be trusted', () => {
    const nothing = { claudeCodeVersion: '2.1.358', isOtherProvider: true, versions: {} };
    assert.deepEqual(readClaudeHandshakeModels(handshake, { isOtherAddress: true }), nothing);
    for (const apiProvider of ['bedrock', 'vertex']) {
      assert.deepEqual(readClaudeHandshakeModels({ ...handshake, account: { apiProvider } }, { isOtherAddress: false }), nothing, apiProvider);
    }
  });

  it('an answer of another shape names no version', () => {
    for (const payload of [null, {}, { models: 'x' }, { models: [null, { value: 'opus' }, { value: 'opus', resolvedModel: 'my-model' }] }]) {
      assert.deepEqual(readClaudeHandshakeModels(payload, { isOtherAddress: false }).versions, {}, JSON.stringify(payload));
    }
  });
});

describe('what the screens show', () => {
  it('the versions of that account alone, while the installed Claude Code is the one that named them', () => {
    assert.deepEqual(buildClaudeModelsView(store, 'work', { kind: 'known', version: '2.1.358 (Claude Code)' }, []).versions, { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6' }, 'as `claude --version` prints it');
    assert.deepEqual(buildClaudeModelsView(store, 'work', { kind: 'known', version: '2.1.350 (Claude Code)' }, []).versions, { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6' }, 'it updated itself after the bot read its version');
    assert.deepEqual(buildClaudeModelsView(store, 'work', notRead, []).versions, { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6' }, 'the installed version is not read yet');
    assert.deepEqual(buildClaudeModelsView(store, 'work', { kind: 'known', version: '2.1.400 (Claude Code)' }, []).versions, {}, 'updated since: a short name may have moved on');
    assert.deepEqual(buildClaudeModelsView(store, 'work', { kind: 'changed' }, []).versions, {}, 'it updated itself, and to what is not read yet');
    assert.deepEqual(buildClaudeModelsView(store, 'other', { kind: 'known', version: '2.1.358' }, []).versions, {}, 'never started');
  });

  it('the exact versions, newest first in each family, each once', () => {
    const { exactModels } = buildClaudeModelsView(store, 'work', { kind: 'known', version: '2.1.358' }, []);
    const opus = exactModels.filter((model) => model.includes('opus'));
    assert.deepEqual(opus.slice(0, 3), ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5']);
    assert.deepEqual([...new Set(exactModels.map((model) => /(fable|opus|sonnet|haiku)/.exec(model)?.[1]))], ['fable', 'opus', 'sonnet', 'haiku']);
    assert.equal(new Set(exactModels).size, exactModels.length);
  });

  it('a version that comes out later is offered without a change of the code, and the one before it stays', () => {
    const updated = getStoreAfterClaudeStart(store, 'work', { claudeCodeVersion: '2.2.0', isOtherProvider: false, versions: { opus: 'claude-opus-6' } });
    const { exactModels, versions } = buildClaudeModelsView(updated, 'work', { kind: 'known', version: '2.2.0' }, []);
    assert.deepEqual(versions, { opus: 'claude-opus-6' });
    assert.deepEqual(exactModels.filter((model) => model.includes('opus')).slice(0, 2), ['claude-opus-6', 'claude-opus-5-6']);
  });

  it('a model that answered is offered; a provider\'s own name and a short name are not kept', () => {
    const answered = ['claude-opus-4-5-20251101', 'claude-haiku-4-5', 'us.anthropic.claude-opus-4-1-v1:0', 'gateway/x', 'claude-opus-5-5[1m]']
      .reduce((kept, model) => getStoreAfterClaudeModelAnswer(kept, 'work', model), store);
    const { exactModels } = buildClaudeModelsView(answered, 'work', notRead, []);
    assert.ok(exactModels.includes('claude-opus-4-5-20251101'));
    assert.equal(exactModels.filter((model) => model.includes('haiku-4-5')).length, 1, 'with a date or without: one version');
    assert.equal(exactModels.filter((model) => model.includes('opus-5-5')).length, 1);
    assert.ok(!exactModels.some((model) => model.includes('anthropic') || model.includes('gateway')));
  });

  it('a version the account was refused leaves its list alone, over a start; a refused short name hides no version', () => {
    const refusedStore = getStoreAfterClaudeStart(['claude-opus-4-6', 'opus'].reduce((kept, model) => getStoreAfterClaudeModelRefusal(kept, 'work', model, refusal), store), 'work', { ...started, claudeCodeVersion: '2.1.359' });
    const refused = listRefusedClaudeModels(refusedStore.accounts.work, holder, refusal.at);
    const { exactModels } = buildClaudeModelsView(refusedStore, 'work', notRead, refused);
    assert.deepEqual([exactModels.includes('claude-opus-4-6'), exactModels.includes('claude-opus-5-6')], [false, true]);
    assert.deepEqual(listRefusedClaudeModels(refusedStore.accounts.other, holder, refusal.at), []);
  });

  it('an account on another provider is offered no version: its models have names of its own', () => {
    const gateway = getStoreAfterClaudeStart(emptyStore, 'work', readClaudeHandshakeModels(handshake, { isOtherAddress: true }));
    assert.deepEqual(buildClaudeModelsView(gateway, 'work', { kind: 'known', version: '2.1.358' }, []), { versions: {}, exactModels: [] });
    assert.deepEqual(gateway.seen, []);
  });

  it('one line of what the short names stand for; none known: no line', () => {
    assert.equal(formatClaudeVersionsNow({ opus: 'claude-opus-5-6', fable: 'claude-fable-5-2' }), 'Fable 5.2 · Opus 5.6');
    assert.equal(formatClaudeVersionsNow({}), null);
  });
});

describe('the models an account is refused', () => {
  const asked = ['opus', 'team-prod', 'claude-opus-4-6'];
  const refusedStore = asked.reduce((kept, model) => getStoreAfterClaudeModelRefusal(kept, 'work', model, refusal), store);
  const listRefused = (kept: ClaudeModelStore, by: string | null = holder, afterMs = 0): string[] => listRefusedClaudeModels(kept.accounts.work, by, refusal.at + afterMs);

  it('are kept under the names they were asked for, for a day, while the account and its plan are the same', () => {
    assert.deepEqual(listRefused(refusedStore), asked);
    assert.deepEqual(listRefused(refusedStore, holder, dayMs - 1), asked);
    assert.deepEqual(listRefused(refusedStore, holder, dayMs), []);
    assert.deepEqual(listRefused(refusedStore, null), asked, 'not known who it is: no news');
    assert.deepEqual(listRefused(refusedStore, getClaudeAccountHolder({ ...account, subscriptionType: 'pro' })), []);
    assert.deepEqual(listRefused(getStoreAfterClaudeModelRefusal(store, 'work', 'opus', { at: refusal.at, holder: null })), ['opus'], 'refused before it was known');
  });

  it('are fewer after an answer there, under the short name or the version, and after a person\'s pick', () => {
    assert.deepEqual(listRefused(getStoreAfterClaudeModelAnswer(refusedStore, 'work', 'claude-opus-5-6', 'opus')), ['team-prod', 'claude-opus-4-6']);
    assert.deepEqual(listRefused(getStoreAfterClaudeModelAnswer(refusedStore, 'work', 'claude-opus-4-6-20260101', 'claude-opus-4-6')), ['opus', 'team-prod']);
    assert.deepEqual(listRefused(getStoreAfterClaudeModelAnswer(refusedStore, 'other', 'claude-opus-5-6', 'opus')), asked);
    assert.deepEqual(listRefused(getStoreAfterClaudeModelPick(refusedStore, ['work'], 'team-prod')), ['opus', 'claude-opus-4-6']);
    assert.deepEqual(listRefused(getStoreAfterClaudeModelPick(refusedStore, ['other'], 'team-prod')), asked);
  });

  it('are kept in `state.json` with the ones that answered', () => {
    const answered = getStoreAfterClaudeModelAnswer(refusedStore, 'work', 'claude-opus-5-6', 'opus');
    assert.deepEqual(answered.accounts.work.answered, ['opus', 'claude-opus-5-6']);
    assert.deepEqual(normaliseClaudeModelStore(JSON.parse(JSON.stringify(answered))), answered);
  });

  it('nobody\'s name is made of an account that is not signed in', () => {
    assert.equal(getClaudeAccountHolder({ billing: 'subscription' }), null);
    assert.equal(getClaudeAccountHolder(undefined), null);
  });
});

it('nothing new to keep: the very same store, so nothing is saved', () => {
  assert.equal(getStoreAfterClaudeStart(store, 'work', started), store);
  const answered = getStoreAfterClaudeModelAnswer(store, 'work', 'claude-opus-5-6');
  assert.equal(getStoreAfterClaudeModelAnswer(answered, 'work', 'claude-opus-5-6'), answered);
});

it('what a state file holds is read entry by entry: a broken one is dropped, never thrown on', () => {
  assert.deepEqual(normaliseClaudeModelStore(undefined), emptyStore);
  assert.deepEqual(normaliseClaudeModelStore({ accounts: { a: null, b: { claudeCodeVersion: 7, versions: { opus: 5, fable: 'claude-fable-5-2' }, refused: { x: refusal, y: { at: 'then' }, z: 3 }, answered: ['x', 3] } }, seen: ['claude-opus-5-5', 1] }), {
    accounts: { b: { claudeCodeVersion: null, isOtherProvider: false, versions: { fable: 'claude-fable-5-2' }, refused: { x: refusal }, answered: ['x'] } },
    seen: ['claude-opus-5-5'],
  });
});

it('an answer from another provider adds no version: the name is that provider\'s own', () => {
  const store = getStoreAfterClaudeStart({ accounts: {}, seen: [] }, 'gateway', { claudeCodeVersion: '2.1.358', isOtherProvider: true, versions: {} });
  assert.deepEqual(getStoreAfterClaudeModelAnswer(store, 'gateway', 'claude-opus-7-7').seen, []);
});
