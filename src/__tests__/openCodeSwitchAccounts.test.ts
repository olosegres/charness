/** Which accounts the screen of `/opencode2` names (`utils/openCodeSwitchAccounts.ts`). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenCodeAccountSource } from '../utils/openCodeProfiles';
import { getAccountsNotSignedIn, getAccountsToSignInAgain } from '../utils/openCodeSwitchAccounts';

function createAccount(id: string, provider: string, source: OpenCodeAccountSource, isSignedIn = true) {
  return { id, provider, providerName: provider.toUpperCase(), label: id === 'default' ? `My ${provider}` : id, source, isSignedIn };
}

const getStoreTitle = (provider: string) => ({ name: `My ${provider}`, providerName: provider.toUpperCase() });

describe('the accounts to sign in again, before the move', () => {
  it('are the signed-in ones whose sign-in is no key', () => {
    const accounts = [
      createAccount('default', 'openai', 'store'),
      createAccount('default', 'openrouter', 'store'),
      createAccount('second', 'openai', 'named'),
      createAccount('paid', 'openai', 'named'),
    ];
    assert.deepEqual(
      getAccountsToSignInAgain(accounts, [{ account: null, provider: 'openrouter' }, { account: 'paid', provider: 'openai' }]),
      [{ name: 'My openai', providerName: 'OPENAI' }, { name: 'second', providerName: 'OPENAI' }],
    );
  });

  it('never name one that has no sign-in of its own, nor one nobody is signed in to anyway', () => {
    const accounts = [createAccount('default', 'google', 'env'), createAccount('default', 'local', 'config'), createAccount('empty', 'openai', 'named', false)];
    assert.deepEqual(getAccountsToSignInAgain(accounts, []), []);
  });

  it('name a login although another one of the same provider is a key', () => {
    const accounts = [createAccount('default', 'openai', 'store'), createAccount('second', 'openai', 'named')];
    assert.deepEqual(getAccountsToSignInAgain(accounts, [{ account: 'second', provider: 'openai' }]), [{ name: 'My openai', providerName: 'OPENAI' }]);
  });
});

describe('the accounts nobody has signed in yet, after the move', () => {
  const input = { accounts: [], signInFirst: [], signedInProviders: new Set<string>(), openKeys: [], getStoreTitle };

  it('are the default login\'s providers of before, and the named accounts, without a sign-in now', () => {
    assert.deepEqual(getAccountsNotSignedIn({
      ...input,
      accounts: [createAccount('default', 'openrouter', 'store'), createAccount('second', 'openai', 'named', false), createAccount('third', 'openai', 'named')],
      signInFirst: ['openai', 'openrouter'],
      signedInProviders: new Set(['openrouter']),
    }), [{ name: 'My openai', providerName: 'OPENAI' }, { name: 'second', providerName: 'OPENAI' }]);
  });

  it('leave out what the bot is still bringing along: the screen says that in a line of its own', () => {
    assert.deepEqual(getAccountsNotSignedIn({
      ...input,
      accounts: [createAccount('second', 'openai', 'named', false)],
      signInFirst: ['openrouter', 'openai'],
      openKeys: [{ account: null, provider: 'openrouter' }, { account: 'second', provider: 'openai' }],
    }), [{ name: 'My openai', providerName: 'OPENAI' }]);
  });

  it('say nothing of the default login while its sign-ins cannot be read', () => {
    assert.deepEqual(getAccountsNotSignedIn({ ...input, signInFirst: ['openai'], signedInProviders: null }), []);
  });
});
