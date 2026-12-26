/**
 * @description Which sign-in `/login` opens in an OpenCode topic (`utils/openCodeSignInTarget.ts`): the account the topic runs
 * on, told from the model it runs (or will run) and the named login it runs on.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getOpenCodeSignInTarget } from '../utils/openCodeSignInTarget';
import type { OpenCodeProfile } from '../utils/openCodeProfiles';

const workLogin: OpenCodeProfile = { id: 'work', provider: 'openai', label: 'Work', dataHome: '/home/user/opencode-profiles/work' };

describe('the sign-in /login opens in an OpenCode topic', () => {
  test('a topic on a named login: that login, with its provider', () => {
    assert.deepEqual(getOpenCodeSignInTarget({ modelLabel: 'openai/gpt-5.5', login: workLogin }), { providerId: 'openai', profile: workLogin });
  });

  test('a topic on the store login: the store login of the provider of its model (the live one, or the one a sleeping topic will run)', () => {
    assert.deepEqual(getOpenCodeSignInTarget({ modelLabel: 'openrouter/anthropic/claude-sonnet', login: undefined }), { providerId: 'openrouter' });
  });

  test('a named login with no model known: that login\'s own provider', () => {
    assert.deepEqual(getOpenCodeSignInTarget({ modelLabel: null, login: workLogin }), { providerId: 'openai', profile: workLogin });
  });

  test('a named login keeps its own provider when its model is of another one: a sign-in is never written into another provider\'s login', () => {
    assert.deepEqual(getOpenCodeSignInTarget({ modelLabel: 'google/gemini-3.1-pro', login: workLogin }), { providerId: 'openai', profile: workLogin });
  });

  test('a pinned sign-in notice names the provider, also another one than the named login\'s own', () => {
    assert.deepEqual(getOpenCodeSignInTarget({ modelLabel: 'anthropic/claude-opus', login: workLogin, noticeProviderId: 'anthropic' }), { providerId: 'anthropic', profile: workLogin });
    assert.deepEqual(getOpenCodeSignInTarget({ modelLabel: 'openai/gpt-5.5', login: undefined, noticeProviderId: 'anthropic' }), { providerId: 'anthropic' });
  });

  test('no model known and no named login: the account cannot be told (what a bare /connect shows)', () => {
    assert.equal(getOpenCodeSignInTarget({ modelLabel: null, login: undefined }), null);
  });

  test('a model label of no provider/model shape tells no account', () => {
    assert.equal(getOpenCodeSignInTarget({ modelLabel: 'default', login: undefined }), null);
  });
});
