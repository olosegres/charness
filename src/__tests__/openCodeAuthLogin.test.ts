/**
 * @description Pure helpers behind OpenCode `/connect`: resolve custom or
 * generic provider auth methods, detect OAuth device/paste flows from real
 * `opencode auth login` pty output, and decide success from `auth.json`.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { localeCodes, runWithLocale } from '../i18n';
import {
  parseProviderAuthMethods,
  checkProviderHasAuthCatalogEntry,
  getGenericProviderAuthMethods,
  checkIsOAuthMethod,
  checkIsSimpleApiMethod,
  buildOpenCodeAuthLoginArgs,
  parseOpenCodeOAuthUrl,
  parseOpenCodeDeviceCode,
  checkIsAwaitingAuthorization,
  checkIsOpenCodeOAuthPastePrompt,
  checkIsOAuthInfoReady,
  getOpenCodeAuthFilePath,
  checkProviderAuthed,
  checkIsOpenCodeOAuthSucceeded,
  buildConnectMethodButtonLabel,
  getConnectMethodHint,
  parseOpenCodeAuthLoginFailure,
  parseOAuthAuthorizeDetails,
  checkIsLoopbackOAuthFlow,
  checkIsPlausibleOAuthCode,
  parseOAuthCallbackFromReply,
  classifyOpenCodeOAuthReply,
  planLoopbackReplay,
  checkIsProviderKeyShaped,
} from '../utils/openCodeAuthLogin';

/** The real `/provider/auth` catalog shape (trimmed to the shapes that matter). */
const catalog = {
  openai: [
    { type: 'oauth', label: 'ChatGPT Pro/Plus (browser)' },
    { type: 'oauth', label: 'ChatGPT Pro/Plus (headless)' },
    { type: 'api', label: 'Manually enter API Key' },
  ],
  'github-copilot': [
    {
      type: 'oauth',
      label: 'Login with GitHub Copilot',
      prompts: [{ type: 'select', key: 'deploymentType', message: 'Select GitHub deployment type' }],
    },
  ],
  gitlab: [
    { type: 'oauth', label: 'GitLab OAuth', prompts: [{ type: 'text', key: 'instanceUrl' }] },
    { type: 'api', label: 'GitLab Personal Access Token', prompts: [{ type: 'text', key: 'instanceUrl' }] },
  ],
};

/** A trimmed capture of a REAL `opencode auth login -p openai -m ...headless` pty stream. */
const deviceFlowRaw =
  '\u001b[0m\r\n' +
  '\u001b[90m│\u001b[39m\r\n' +
  '\u001b[34m●\u001b[39m  Go to: https://auth.openai.com/codex/device\r\n' +
  '\u001b[90m│\u001b[39m\r\n' +
  '\u001b[34m●\u001b[39m  Enter code: 95J2-4U74J\r\n' +
  '\u001b[?25l\u001b[90m│\u001b[39m\r\n' +
  '\u001b[35m◒\u001b[39m  Waiting for authorization\u001b[999D\u001b[J';

describe('parseProviderAuthMethods', () => {
  test('parses methods in catalog order with hasPrompts', () => {
    const methods = parseProviderAuthMethods(catalog, 'openai');
    assert.deepEqual(methods, [
      { type: 'oauth', label: 'ChatGPT Pro/Plus (browser)', hasPrompts: false },
      { type: 'oauth', label: 'ChatGPT Pro/Plus (headless)', hasPrompts: false },
      { type: 'api', label: 'Manually enter API Key', hasPrompts: false },
    ]);
  });

  test('flags methods carrying extra prompts', () => {
    const [copilot] = parseProviderAuthMethods(catalog, 'github-copilot');
    assert.equal(copilot.hasPrompts, true);
    const gitlab = parseProviderAuthMethods(catalog, 'gitlab');
    assert.deepEqual(gitlab.map((m) => [m.type, m.hasPrompts]), [
      ['oauth', true],
      ['api', true],
    ]);
  });

  test('unknown provider / malformed catalog → []', () => {
    assert.deepEqual(parseProviderAuthMethods(catalog, 'nope'), []);
    assert.deepEqual(parseProviderAuthMethods(null, 'openai'), []);
    assert.deepEqual(parseProviderAuthMethods({ openai: 'x' }, 'openai'), []);
  });

  test('distinguishes custom auth providers from ordinary provider catalog entries', () => {
    assert.equal(checkProviderHasAuthCatalogEntry(catalog, 'openai'), true);
    assert.equal(checkProviderHasAuthCatalogEntry(catalog, 'openrouter'), false);
    assert.equal(checkProviderHasAuthCatalogEntry(null, 'openai'), false);

    const providerCatalog = { all: [{ id: 'openrouter' }, { id: 'wafer.ai' }] };
    assert.deepEqual(getGenericProviderAuthMethods(providerCatalog, 'openrouter'), [
      { type: 'api', label: 'Manually enter API Key', hasPrompts: false },
    ]);
    assert.deepEqual(getGenericProviderAuthMethods(providerCatalog, 'missing'), []);
    assert.deepEqual(getGenericProviderAuthMethods({ all: 'invalid' }, 'openrouter'), []);
  });

  test('method classifiers', () => {
    const [browser, headless, api] = parseProviderAuthMethods(catalog, 'openai');
    assert.equal(checkIsOAuthMethod(browser), true);
    assert.equal(checkIsOAuthMethod(headless), true);
    assert.equal(checkIsOAuthMethod(api), false);
    assert.equal(checkIsSimpleApiMethod(api), true);
    // gitlab's api method carries an instanceUrl prompt → not "simple"
    const gitlabApi = parseProviderAuthMethods(catalog, 'gitlab')[1];
    assert.equal(checkIsSimpleApiMethod(gitlabApi), false);
  });
});

test('buildOpenCodeAuthLoginArgs skips the interactive pickers', () => {
  assert.deepEqual(buildOpenCodeAuthLoginArgs('openai', 'ChatGPT Pro/Plus (headless)'), [
    'auth', 'login', '-p', 'openai', '-m', 'ChatGPT Pro/Plus (headless)',
  ]);
});

describe('device-flow detection (real pty capture)', () => {
  test('extracts the clean sign-in URL past the ANSI', () => {
    assert.equal(parseOpenCodeOAuthUrl(deviceFlowRaw), 'https://auth.openai.com/codex/device');
  });

  test('extracts the device code', () => {
    assert.equal(parseOpenCodeDeviceCode(deviceFlowRaw), '95J2-4U74J');
  });

  test('detects the waiting-for-authorization poll', () => {
    assert.equal(checkIsAwaitingAuthorization(deviceFlowRaw), true);
  });

  test('a device flow is NOT mistaken for a paste prompt', () => {
    assert.equal(checkIsOpenCodeOAuthPastePrompt(deviceFlowRaw), false);
  });

  test('info is ready once URL + code are present', () => {
    assert.equal(checkIsOAuthInfoReady(deviceFlowRaw), true);
    // A bare URL with nothing else yet is NOT ready (still rendering).
    assert.equal(checkIsOAuthInfoReady('Go to: https://auth.openai.com/codex/device'), false);
  });
});

describe('paste-flow detection', () => {
  const pasteRaw = 'Open https://example.com/oauth and then paste the code here:';
  test('detects the paste prompt + URL, no device code', () => {
    assert.equal(parseOpenCodeOAuthUrl(pasteRaw), 'https://example.com/oauth');
    assert.equal(parseOpenCodeDeviceCode(pasteRaw), null);
    assert.equal(checkIsOpenCodeOAuthPastePrompt(pasteRaw), true);
    assert.equal(checkIsOAuthInfoReady(pasteRaw), true);
  });
});

describe('auth.json success signal', () => {
  test('path honours XDG_DATA_HOME then ~/.local/share', () => {
    assert.equal(
      getOpenCodeAuthFilePath({ XDG_DATA_HOME: '/x/data', HOME: '/home/u' }),
      '/x/data/opencode/auth.json',
    );
    assert.equal(
      getOpenCodeAuthFilePath({ HOME: '/home/u' }),
      '/home/u/.local/share/opencode/auth.json',
    );
  });

  test('a stale api entry does NOT count as oauth success', () => {
    const stale = { openai: { type: 'api' }, anthropic: { type: 'oauth' } };
    assert.equal(checkProviderAuthed(stale, 'openai', 'oauth'), false);
    assert.equal(checkProviderAuthed(stale, 'openai'), true); // present (any type)
    assert.equal(checkProviderAuthed(stale, 'anthropic', 'oauth'), true);
  });

  test('unreadable map → null (caller falls back to exit code)', () => {
    assert.equal(checkProviderAuthed(null, 'openai', 'oauth'), null);
    assert.equal(checkProviderAuthed(undefined, 'openai', 'oauth'), null);
    assert.equal(checkProviderAuthed({}, 'openai', 'oauth'), false);
  });

  test('auth.json is authoritative; exit code is the fallback', () => {
    assert.equal(checkIsOpenCodeOAuthSucceeded({ exitCode: 1, authed: true }), true);
    assert.equal(checkIsOpenCodeOAuthSucceeded({ exitCode: 0, authed: false }), false);
    assert.equal(checkIsOpenCodeOAuthSucceeded({ exitCode: 0, authed: null }), true);
    assert.equal(checkIsOpenCodeOAuthSucceeded({ exitCode: 1, authed: null }), false);
  });
});

// A REAL `opencode auth login -p openai -m "ChatGPT Pro/Plus (browser)"` capture:
// the loopback (browser) flow — redirect_uri is localhost, NO device code, then
// it polls "Waiting for authorization" against its own local callback server.
// Shaped exactly like a real `-m "ChatGPT Pro/Plus (browser)"` capture, but all
// credential-bearing values (client_id / code_challenge / state) are SYNTHETIC —
// never commit a real OAuth code/state (public repo, privacy gate).
const loopbackFlowRaw =
  '\u001b[0m\r\n' +
  '\u001b[90m┌\u001b[39m  Add credential\r\n' +
  '\u001b[90m│\u001b[39m\r\n' +
  '\u001b[34m●\u001b[39m  Go to: https://auth.openai.com/oauth/authorize?response_type=code' +
  '&client_id=app_exampleClientId0000000000' +
  '&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback' +
  '&scope=openid+profile+email+offline_access' +
  '&code_challenge=exampleChallenge0000000000000000000000000&code_challenge_method=S256' +
  '&id_token_add_organizations=true&codex_cli_simplified_flow=true' +
  '&state=exampleAuthState000000000000000000000&originator=opencode\r\n' +
  '\u001b[90m│\u001b[39m\r\n' +
  '\u001b[34m●\u001b[39m  Complete authorization in your browser. This window will close automatically.\r\n' +
  '\u001b[35m◒\u001b[39m  Waiting for authorization\u001b[999D\u001b[J';

// Shaped like the callback URL a user pastes back (synthetic code/state).
const pastedCallbackUrl =
  'http://localhost:1455/auth/callback?code=ac_exampleCode00000000000000000' +
  '.exampleTail0000000000000000000000000' +
  '&scope=openid+profile+email+offline_access' +
  '&state=exampleCallbackState00000000000000';

describe('loopback (browser) OAuth flow', () => {
  test('parses redirect port/path/state out of the authorize URL', () => {
    const d = parseOAuthAuthorizeDetails(loopbackFlowRaw);
    assert.equal(d.isLoopback, true);
    assert.equal(d.redirectPort, 1455);
    assert.equal(d.redirectPath, '/auth/callback');
    assert.equal(d.state, 'exampleAuthState000000000000000000000');
  });

  test('is detected as loopback (no device code), device flow is not', () => {
    assert.equal(checkIsLoopbackOAuthFlow(loopbackFlowRaw), true);
    assert.equal(checkIsLoopbackOAuthFlow(deviceFlowRaw), false);
  });

  test('the loopback flow still counts as info-ready (URL + waiting poll)', () => {
    assert.equal(checkIsOAuthInfoReady(loopbackFlowRaw), true);
    // …but must NOT be mistaken for a device flow.
    assert.equal(parseOpenCodeDeviceCode(loopbackFlowRaw), null);
  });
});

describe('OAuth reply parsing (URL-first, then validated code)', () => {
  test('a pasted callback URL is parsed to code/state/port (URL wins)', () => {
    const parts = parseOAuthCallbackFromReply(pastedCallbackUrl);
    assert.ok(parts);
    assert.equal(parts!.port, 1455);
    assert.equal(parts!.path, '/auth/callback');
    assert.equal(parts!.state, 'exampleCallbackState00000000000000');
    assert.ok(parts!.code!.startsWith('ac_exampleCode00000000000000000'));
    const reply = classifyOpenCodeOAuthReply(`  ${pastedCallbackUrl}  `);
    assert.equal(reply?.kind, 'callback');
  });

  test('a bare plausible code classifies as code', () => {
    assert.equal(checkIsPlausibleOAuthCode('ac_exampleCode00000000000000000.exampleTail'), true);
    assert.equal(checkIsPlausibleOAuthCode('95J2-4U74J'), true);
    assert.equal(checkIsPlausibleOAuthCode('abc123#state-xyz_9'), true);
    const reply = classifyOpenCodeOAuthReply('ac_exampleCode00000000000000000.exampleTail');
    assert.equal(reply?.kind, 'code');
  });

  test('an ordinary chat message is NOT a code (the "я перезагрузил" bug)', () => {
    assert.equal(checkIsPlausibleOAuthCode('я перезагрузил'), false);
    assert.equal(checkIsPlausibleOAuthCode('I restarted the bot'), false);
    assert.equal(checkIsPlausibleOAuthCode('ok'), false); // too short
    assert.equal(classifyOpenCodeOAuthReply('я перезагрузил'), null);
    assert.equal(classifyOpenCodeOAuthReply('what is the status?'), null);
  });

  test('parseOAuthCallbackFromReply ignores a plain non-callback URL', () => {
    assert.equal(parseOAuthCallbackFromReply('see https://example.com/docs'), null);
  });

  test('planLoopbackReplay: always the CLI\'s own port and path on 127.0.0.1; a paste naming another address is refused; incomplete without port, code or state', () => {
    const redirect = { port: 1455, path: '/auth/callback', state: 'st' };
    const callback = (url: string) => {
      const reply = classifyOpenCodeOAuthReply(url);
      assert.ok(reply);
      return reply;
    };
    assert.deepEqual(
      planLoopbackReplay({ redirect, reply: callback('http://localhost:1455/auth/callback?code=ac_x&state=st2') }),
      { kind: 'url', url: 'http://127.0.0.1:1455/auth/callback?code=ac_x&state=st2' },
      'the paste gives the code and its state, nothing else',
    );
    assert.deepEqual(planLoopbackReplay({ redirect, reply: callback('http://localhost:22/auth/callback?code=ac_x&state=st') }), { kind: 'otherAddress' });
    assert.deepEqual(planLoopbackReplay({ redirect, reply: callback('http://localhost:1455/admin/callback?code=ac_x&state=st') }), { kind: 'otherAddress' });
    assert.deepEqual(
      planLoopbackReplay({ redirect, reply: callback('http://localhost/auth/callback/?code=ac_x&state=st') }),
      { kind: 'url', url: 'http://127.0.0.1:1455/auth/callback?code=ac_x&state=st' },
      'a link without a port or with a trailing slash still names this sign-in\'s callback',
    );
    // A bare code takes the stored state; without one it cannot complete.
    assert.deepEqual(planLoopbackReplay({ redirect, reply: { kind: 'code', code: 'ac_x' } }), { kind: 'url', url: 'http://127.0.0.1:1455/auth/callback?code=ac_x&state=st' });
    assert.deepEqual(planLoopbackReplay({ redirect: { ...redirect, state: null }, reply: { kind: 'code', code: 'ac_x' } }), { kind: 'incomplete' });
    assert.deepEqual(planLoopbackReplay({ redirect: { port: null, path: null, state: 'st' }, reply: { kind: 'code', code: 'ac_x' } }), { kind: 'incomplete' });
    // Path defaults + encodes params.
    assert.deepEqual(
      planLoopbackReplay({ redirect: { port: 8080, path: null, state: 's/t' }, reply: { kind: 'code', code: 'a b' } }),
      { kind: 'url', url: 'http://127.0.0.1:8080/auth/callback?code=a+b&state=s%2Ft' },
    );
  });
});

test('buildConnectMethodButtonLabel: the bot\'s own words for OpenAI\'s three methods and the plain API key; any other label marked oauth vs api and capped', () => {
  const [browser, device, api] = parseProviderAuthMethods(catalog, 'openai');
  assert.equal(buildConnectMethodButtonLabel('openai', browser), '🌐 ChatGPT in the browser');
  assert.equal(buildConnectMethodButtonLabel('openai', device), '📟 ChatGPT with a device code');
  assert.equal(buildConnectMethodButtonLabel('openai', api), '🔑 API key');
  assert.equal(buildConnectMethodButtonLabel('openrouter', api), '🔑 API key', 'OpenCode\'s one-field key method reads the same for any provider');
  assert.equal(buildConnectMethodButtonLabel('acme', browser), '🔓 ChatGPT Pro/Plus (browser)', 'the ChatGPT words are OpenAI\'s only');
  const [copilot] = parseProviderAuthMethods(catalog, 'github-copilot');
  assert.equal(buildConnectMethodButtonLabel('github-copilot', copilot), '🔓 Login with GitHub Copilot');
  const [, gitlabToken] = parseProviderAuthMethods(catalog, 'gitlab');
  assert.equal(buildConnectMethodButtonLabel('gitlab', gitlabToken), '🔑 GitLab Personal Access Token');
  const long = buildConnectMethodButtonLabel('acme', { type: 'oauth', label: 'x'.repeat(60), hasPrompts: false });
  // '🔓 ' prefix (3 UTF-16 units) + label capped at 40 (39 chars + '…').
  assert.ok(long.length <= 3 + 40, `label too long: ${long.length}`);
  assert.ok(long.endsWith('…'));
});

test('getConnectMethodHint explains the known methods only, each under the very words of its button, in every language', () => {
  const [browser, device, api] = parseProviderAuthMethods(catalog, 'openai');
  assert.match(getConnectMethodHint('openai', browser) ?? '', /^🌐 ChatGPT in the browser: .*localhost page/);
  assert.match(getConnectMethodHint('openai', device) ?? '', /^📟 ChatGPT with a device code: .*\(Settings → Security\)/);
  assert.match(getConnectMethodHint('openai', api) ?? '', /^🔑 API key: /);
  for (const locale of localeCodes) {
    runWithLocale(locale, () => {
      for (const method of [browser, device, api]) {
        const label = buildConnectMethodButtonLabel('openai', method);
        const hint = getConnectMethodHint('openai', method) ?? '';
        assert.ok(hint.startsWith(label) && /^\s?[:：]/.test(hint.slice(label.length)), `${locale}: «${hint}» under «${label}»`);
      }
    });
  }
  const [copilot] = parseProviderAuthMethods(catalog, 'github-copilot');
  assert.equal(getConnectMethodHint('github-copilot', copilot), null);
});

test('OpenCode 2\'s older browser sign-in is explained too, under the name its button carries', () => {
  const method = { type: 'oauth', id: 'chatgpt-browser', label: 'Codex browser (legacy)', hasPrompts: false } as const;
  assert.equal(buildConnectMethodButtonLabel('openai', method), '🔓 Codex browser (legacy)');
  for (const locale of ['en', 'ru'] as const) {
    const hint = runWithLocale(locale, () => getConnectMethodHint('openai', method)) ?? '';
    assert.ok(hint.startsWith('🔓 Codex browser (legacy): '), hint);
    assert.match(hint, /localhost/);
  }
  assert.equal(getConnectMethodHint('acme', method), null, 'the words are OpenAI\'s only');
});

test('parseOpenCodeAuthLoginFailure: the CLI\'s own reason from its last «Failed to authorize» line, without colours; none when it names none', () => {
  const busyPort = '\u001b[31m■\u001b[39m  Failed to authorize: Error: listen EADDRINUSE: address already in use :::1455\r\n';
  assert.equal(parseOpenCodeAuthLoginFailure(`Go to: https://auth.example.test\r\n${busyPort}`), 'listen EADDRINUSE: address already in use :::1455');
  assert.equal(
    parseOpenCodeAuthLoginFailure('Failed to authorize: first\nWaiting for authorization...\nFailed to authorize: OAuth callback timeout - authorization took too long\n'),
    'OAuth callback timeout - authorization took too long',
    'the last line wins',
  );
  assert.equal(parseOpenCodeAuthLoginFailure('◒  Waiting for authorization\n■  Failed to authorize\n'), null, 'the spinner\'s bare stop names no reason');
  assert.equal(parseOpenCodeAuthLoginFailure('Go to: https://auth.example.test\n'), null);
  const long = parseOpenCodeAuthLoginFailure(`Failed to authorize: ${'x'.repeat(500)}`) ?? '';
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('…'));
});

test('checkIsProviderKeyShaped: a key a name step could take for a name — a known prefix, or a long token of both cases and digits; names stay names', () => {
  for (const key of [`AIza${'x'.repeat(35)}`, `sk-${'a'.repeat(32)}`, 'gsk_0123456789abcdefghij', `xai-${'b'.repeat(40)}`, 'Qk3vT9pLm2Xr8NsW4yHd7JcB1fGz6EaU', 'cO9hErE4kEy7aBcD3fGh8iJkL2mNoP5qRsT6uVwX', 'sk-or-v1-0123456789abcdef']) {
    assert.equal(checkIsProviderKeyShaped(key), true, key);
  }
  for (const name of ['Work', 'me@company.com', 'Team Router', 'ChatGPT Home', 'alex-example-corporate-team', 'openrouter', 'sk', 'Sk-short', 'OpenRouter-Team-Account-2', 'ChatGPTPlusPersonal2026x']) {
    assert.equal(checkIsProviderKeyShaped(name), false, name);
  }
});
