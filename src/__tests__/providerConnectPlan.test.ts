/**
 * Test case: N/A — Charness has no Jira tracker
 *
 * @description How a refused API-key sign-in of OpenCode's own store login is told (`utils/providerConnectPlan.ts`): a failure names the
 * account, as the prompt that asked for the key did; what is about the provider itself names its id. The command's answer with a stubbed
 * adapter is in `modelProviders.test.ts` › «a store login's API key that OpenCode refuses».
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getProviderConnectFailureReply } from '../utils/providerConnectPlan';
import { localeCodes, runWithLocale } from '../i18n';

const names = { account: '«Team» (OpenRouter)', providerId: 'openrouter' };

test('a failed key sign-in names the account in every locale, with the reason and no placeholder left', () => {
  for (const locale of localeCodes) {
    const reply = runWithLocale(locale, () => getProviderConnectFailureReply({ kind: 'failed', reason: 'boom' }, names));
    assert.ok(reply.includes(names.account) && reply.includes('boom'), `${locale}: ${reply}`);
    assert.ok(!reply.includes('openrouter') && !/[{}]/.test(reply), `${locale}: no bare id, no placeholder left: ${reply}`);
  }
});

test('an id that is no provider\'s and a provider with no API-key sign-in name the id; an empty key asks for the key again', () => {
  assert.match(getProviderConnectFailureReply({ kind: 'invalidProvider' }, names), /`openrouter`/);
  assert.match(getProviderConnectFailureReply({ kind: 'unsupportedProvider' }, names), /`openrouter`/);
  assert.equal(getProviderConnectFailureReply({ kind: 'emptyKey' }, names), '❌ API key is empty. Send the key as the next message.');
});
