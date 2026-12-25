// A test plugin: the provider `fakeai` signs in by OAuth at the loopback token endpoint named by `FAKE_TOKEN_URL`.
'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
const tokenUrl = process.env.FAKE_TOKEN_URL;
async function call(action, body) {
  const response = await fetch(`${tokenUrl}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.json();
}
const toCredential = (tokens, metadata) => ({ type: 'oauth', methodID: 'fake-oauth', refresh: tokens.refresh, access: tokens.access, expires: tokens.expires, metadata });
exports.default = {
  id: 'charness-test-fake-account',
  setup: async (context) => {
    await context.integration.transform((editor) => {
      editor.method.update({
        integrationID: 'fakeai',
        method: { id: 'fake-oauth', type: 'oauth', label: 'Fake sign-in' },
        authorize: async () => ({
          url: 'http://127.0.0.1/authorize', instructions: 'Paste the code', mode: 'code',
          callback: async (code) => toCredential(await call('exchange', { code }), { account: 'one' }),
        }),
        refresh: async (credential) => toCredential(await call('refresh', { refresh: credential.refresh }), credential.metadata),
        revoke: async (credential) => { await call('revoke', { refresh: credential.refresh }); },
      });
    });
  },
};
