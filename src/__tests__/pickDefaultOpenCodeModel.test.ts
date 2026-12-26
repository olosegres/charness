/**
 * @description The model a topic starts on when nobody picked one (`utils/pickDefaultOpenCodeModel.ts`), on the order the real server
 * lists. Who asks for it: `fallbackChain.test.ts` (a move to another account, the draft of the switch list), `openCodeV2SignIn.test.ts` (a named OpenCode 2 account).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { pickDefaultOpenCodeModel } from '../utils/pickDefaultOpenCodeModel';
import { openAiModelIds } from './openCodeE2e/openAiModelIds';

test('an OpenAI account starts on the named model, not on the newest, which costs four times as much', () => {
  assert.equal(pickDefaultOpenCodeModel('openai', openAiModelIds), 'gpt-6.2-sol');
});

test('an account on a Claude subscription starts on Opus: Claude Code lists its models in no order to go by', () => {
  assert.equal(pickDefaultOpenCodeModel('claude-agent', ['haiku', 'sonnet', 'opus', 'opus[1m]']), 'opus');
});

test('where the named model is not offered, and for any other provider, the newest general model is taken, not one for a field of work', () => {
  assert.equal(pickDefaultOpenCodeModel('openai', openAiModelIds.filter((id) => id !== 'gpt-6.2-sol')), 'gpt-6.2-astra');
  assert.equal(pickDefaultOpenCodeModel('openai', ['gpt-6-cyber', 'gpt-6.1-terra']), 'gpt-6.1-terra', 'one with no general model of its name');
  assert.equal(pickDefaultOpenCodeModel('gateway', openAiModelIds), 'gpt-6.2-astra', 'the name is one provider\'s');
});

test('a special edition of a listed model gives way to a general one, a newer version does not', () => {
  assert.equal(pickDefaultOpenCodeModel('openai', ['gpt-7-legal', 'gpt-7-fast', 'gpt-7']), 'gpt-7');
  assert.equal(pickDefaultOpenCodeModel('anthropic', ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5']), 'claude-opus-5-6');
});

test('nothing but special models: the first; no models: none', () => {
  assert.equal(pickDefaultOpenCodeModel('openai', ['gpt-6-cyber', 'gpt-6-astra-healthcare']), 'gpt-6-cyber');
  assert.equal(pickDefaultOpenCodeModel('openai', []), null);
});
