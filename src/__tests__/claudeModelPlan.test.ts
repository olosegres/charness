/**
 * @description The names of Claude models (`utils/claudeModelPlan.ts`): what an id says, which running model a pick is, and what a
 * person's typed name means.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkIsRunningClaudeModel, checkIsSameClaudeModel, claudeModelAliases, findClaudeModelInForce, formatClaudeModelName, parseClaudeModelId, readTypedClaudeModelName,
} from '../utils/claudeModelPlan';

const versions = { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6' };

describe('what a Claude model id says', () => {
  for (const [id, family, version, isLongContext] of [
    ['claude-opus-5-5', 'opus', '5.5', false],
    ['claude-opus-5', 'opus', '5', false],
    ['claude-haiku-4-5-20251001', 'haiku', '4.5', false],
    ['claude-opus-4-20250514', 'opus', '4', false],
    ['claude-3-5-sonnet-20241022', 'sonnet', '3.5', false],
    ['claude-opus-5-5[1m]', 'opus', '5.5', true],
    ['us.anthropic.claude-opus-4-6-v1:0', 'opus', '4.6', false],
    ['claude-haiku-4-5@20251001', 'haiku', '4.5', false],
    ['Claude-Opus-5-5', 'opus', '5.5', false],
  ] as const) {
    it(`${id}: ${family} ${version}`, () => assert.deepEqual(parseClaudeModelId(id), { family, version, isLongContext }));
  }

  for (const id of ['opus', 'claude-opus', 'gateway/my-model', 'claude-sonet-5', 'claude-opus-5-5-preview', '']) {
    it(`"${id}" names no version`, () => assert.equal(parseClaudeModelId(id), null));
  }
});

describe('the name a person reads', () => {
  for (const [model, name] of [
    ['opus', 'Opus'],
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-opus-5-5[1m]', 'Opus 5.5 1M'],
    ['opus[1m]', 'opus[1m]'],
    ['gateway/my-model', 'gateway/my-model'],
  ]) {
    it(`${model} → ${name}`, () => assert.equal(formatClaudeModelName(model), name));
  }
});

describe('which running model a pick is', () => {
  it('a version is that version alone: Opus 5.5 is not Opus 5, nor Opus 5.6', () => {
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-5', 'claude-opus-5'), false);
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-6', 'claude-opus-5-5'), false);
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-5', 'claude-opus-5-5'), true);
  });

  it('the date, a provider\'s prefix and the long context do not make another model', () => {
    assert.equal(checkIsRunningClaudeModel('claude-haiku-4-5-20251001', 'claude-haiku-4-5'), true);
    assert.equal(checkIsRunningClaudeModel('us.anthropic.claude-opus-4-6-v1:0', 'claude-opus-4-6'), true);
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-5[1m]', 'claude-opus-5-5'), true);
  });

  it('a short name is the version it stands for now, and any of its family while that is not known', () => {
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-6', 'opus', versions), true);
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-5', 'opus', versions), false);
    assert.equal(checkIsRunningClaudeModel('claude-opus-5-5', 'opus'), true);
    assert.equal(checkIsRunningClaudeModel('claude-sonnet-5-6', 'sonnet', versions), true, 'no version known for this one');
    assert.equal(checkIsRunningClaudeModel('claude-sonnet-5-6', 'opus'), false);
    assert.equal(checkIsRunningClaudeModel('opus', 'opus', versions), true, 'a process that has not named its model yet');
  });

  it('a name that says no version is only itself', () => {
    assert.equal(checkIsRunningClaudeModel('gateway/my-model', 'Gateway/my-model'), true);
    assert.equal(checkIsRunningClaudeModel('gateway/my-model-2', 'gateway/my-model'), false);
    assert.equal(checkIsSameClaudeModel('claude-opus-5-5', 'gateway/my-model'), false);
  });
});

describe('a typed name', () => {
  for (const [typed, model] of [
    ['Opus 5.5', 'claude-opus-5-5'],
    [' opus  5.5 ', 'claude-opus-5-5'],
    ['Claude Opus 5', 'claude-opus-5'],
    ['sonnet-4-6', 'claude-sonnet-4-6'],
    ['OPUS', 'opus'],
    ['Claude Fable', 'fable'],
    ['claude-opus-5-5', 'claude-opus-5-5'],
    ['Claude-Opus-5-5', 'claude-opus-5-5'],
    ['my-gateway/Model-X', 'my-gateway/Model-X'],
    ['fix opus 5.5', 'fix opus 5.5'],
  ]) {
    it(`"${typed}" → ${model}`, () => assert.equal(readTypedClaudeModelName(typed), model));
  }
});

describe('findClaudeModelInForce', () => {
  const versions = { opus: 'claude-opus-5-6' };

  it('marks the pick kept for the topic: a version and the short name of the same model are two picks', () => {
    const models = [...claudeModelAliases, 'claude-opus-5-6'];
    assert.equal(findClaudeModelInForce(models, { runningModel: 'claude-opus-5-6', keptModel: 'claude-opus-5-6', versions }), 'claude-opus-5-6');
    assert.equal(findClaudeModelInForce(models, { runningModel: 'claude-opus-5-6', keptModel: 'opus', versions }), 'opus');
    assert.equal(findClaudeModelInForce(models, { runningModel: null, keptModel: 'opus', versions }), 'opus', 'nothing runs yet');
  });

  it('a short name stays marked while its process, started before an update, runs the version before', () => {
    assert.equal(findClaudeModelInForce(claudeModelAliases, { runningModel: 'claude-opus-5-5', keptModel: 'opus', versions }), 'opus');
  });

  it('another model runs than the kept one, or none is kept: the short name of the running model, if it is the newest', () => {
    assert.equal(findClaudeModelInForce(claudeModelAliases, { runningModel: 'claude-opus-5-6', keptModel: 'sonnet', versions }), 'opus');
    assert.equal(findClaudeModelInForce(claudeModelAliases, { runningModel: 'claude-opus-5-5', keptModel: null, versions }), null);
    assert.equal(findClaudeModelInForce(claudeModelAliases, { runningModel: 'claude-opus-4-1', keptModel: null, versions: {} }), 'opus');
    assert.equal(findClaudeModelInForce(claudeModelAliases, { runningModel: null, keptModel: null, versions }), null);
  });
});
