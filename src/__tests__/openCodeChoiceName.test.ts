/** @description The rung an OpenCode account and model chosen as one stand for (`utils/openCodeChoiceName.ts`): what `/limits` and `/accounts` mark in General. */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getOpenCodeChoiceRung } from '../utils/openCodeChoiceName';

describe('getOpenCodeChoiceRung', () => {
  it('names the account only for a named login, and stands for nothing without a choice or a model', () => {
    assert.deepEqual(getOpenCodeChoiceRung({ account: 'second', model: 'openai/gpt-5.5' }), { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5.5', account: 'second' });
    assert.deepEqual(getOpenCodeChoiceRung({ model: 'openrouter/vendor/model-a' }), { backend: 'opencode', providerId: 'openrouter', modelId: 'vendor/model-a' });
    assert.equal(getOpenCodeChoiceRung({ account: 'second' }), null);
    assert.equal(getOpenCodeChoiceRung(undefined), null);
  });
});
