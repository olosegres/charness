/**
 * @description The model a topic starts on when nobody picked one (`utils/pickDefaultOpenCodeModel.ts`), on the order the real server
 * lists. Who asks for it: `fallbackChain.test.ts` (a move to another account), `openCodeV2SignIn.test.ts` (a named OpenCode 2 account).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { pickDefaultOpenCodeModel } from '../utils/pickDefaultOpenCodeModel';
import { openAiModelIds } from './openCodeE2e/openAiModelIds';

test('the newest general model is taken, not one for a field of work', () => {
  assert.equal(pickDefaultOpenCodeModel(openAiModelIds), 'gpt-6.2-astra');
  assert.equal(pickDefaultOpenCodeModel(['gpt-6-cyber', 'gpt-6.1-terra']), 'gpt-6.1-terra', 'one with no general model of its name');
});

test('a special edition of a listed model gives way to a general one, a newer version does not', () => {
  assert.equal(pickDefaultOpenCodeModel(['gpt-7-legal', 'gpt-7-fast', 'gpt-7']), 'gpt-7');
  assert.equal(pickDefaultOpenCodeModel(['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5']), 'claude-opus-5-6');
});

test('nothing but special models: the first; no models: none', () => {
  assert.equal(pickDefaultOpenCodeModel(['gpt-6-cyber', 'gpt-6-astra-healthcare']), 'gpt-6-cyber');
  assert.equal(pickDefaultOpenCodeModel([]), null);
});
