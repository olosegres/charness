/**
 * @description The accounts of the stand-in OpenCode 2 server (`fakeOpenCodeV2Server.ts`): the logins of each store, the
 * integrations with their ways to sign in, and the sign-in attempts. A store is told by its `XDG_DATA_HOME`
 * (`fakeOpenCodeV2Serve.ts` sends it along; `''` for an operator's own server), so one fake stands for every server of a flow.
 * A store's logins are written to its database too, where the bot reads who is signed in. The shapes are those of the pinned
 * binary. Secrets here are made up. Loopback only.
 *
 * Imported by the fake only; matches neither runner glob.
 */

import type * as http from 'node:http';
import { writeFakeStoreDatabase } from './fakeOpenCodeV2StoreDatabase';

/** The header the server process of a store tells its data home by. */
export const fakeStoreHeaderName = 'x-fake-data-home';
/** The code the paste way takes; any other is refused. */
export const fakeSignInCode = 'good-code';
export const fakeDeviceCode = 'ABCD-1234';
export const fakeSignInUrl = 'https://auth.example.test/authorize';
const callbackPath = '/auth/callback';
const defaultAttemptLifetimeMs = 10 * 60_000;
const loginLifetimeMs = 24 * 60 * 60_000;

export interface FakeSignInLogin {
  id: string;
  provider: string;
  methodId: string;
  label: string;
  value: Record<string, unknown>;
  /** The one in use; an older one of the provider stays stored. */
  isActive: boolean;
}

export interface FakeSignInAttempt {
  id: string;
  provider: string;
  methodId: string;
  store: string;
  label: string;
  status: 'pending' | 'complete' | 'failed' | 'expired' | 'cancelled';
  message?: string;
  expiresAt: number;
}

interface FakeSignInWay {
  type: 'oauth' | 'key' | 'env' | 'external';
  id?: string;
  label?: string;
  names?: string[];
  /** `code`: the person pastes it. */
  mode?: 'auto' | 'code';
}

interface FakeIntegration {
  id: string;
  name: string;
  methods: FakeSignInWay[];
}

const integrations: FakeIntegration[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    methods: [
      { type: 'key' },
      { type: 'env', names: ['OPENAI_API_KEY'] },
      { type: 'oauth', id: 'chatgpt-token-sharing', label: 'Sign in with ChatGPT', mode: 'auto' },
      { type: 'oauth', id: 'chatgpt-browser', label: 'Codex browser (legacy)', mode: 'auto' },
      { type: 'oauth', id: 'chatgpt-headless', label: 'Codex device code (legacy)', mode: 'auto' },
    ],
  },
  { id: 'fakeai', name: 'Fake AI', methods: [{ type: 'key' }, { type: 'oauth', id: 'fake-oauth', label: 'Fake account', mode: 'code' }] },
  { id: 'claude-agent', name: 'Claude Agent', methods: [{ type: 'external', id: 'claude-login', label: 'Claude Code login (claude auth login)' }] },
];

export interface FakeOpenCodeV2SignIns {
  /** The stored logins of a store, the oldest first. */
  listLogins(store: string): FakeSignInLogin[];
  listAttempts(): FakeSignInAttempt[];
  /** A sign-in made without the bot. */
  addLogin(store: string, provider: string, methodId?: string): void;
  /** The provider's logins are gone without the bot (revoked, signed out elsewhere). */
  removeLogins(store: string, provider: string): void;
  /** The person approves a waiting attempt in their browser or on their device. */
  approve(attemptId: string): void;
  /** How long an attempt started from now on waits. */
  setAttemptLifetime(ms: number): void;
  /** A server stopped: its attempts went with it. */
  dropAttempts(): void;
  /** What asking Claude Code finds wrong from now on; `null`: nothing. */
  setClaudeProblem(message: string | null): void;
  /** Whether the store has what `provider` needs; a provider with no integration needs nothing. */
  checkIsUsable(store: string, provider: string): boolean;
  /** The redirect of a browser way, which arrives with no password. `false`: not one of these. */
  handleCallback(response: http.ServerResponse, target: URL): boolean;
  /** `/api/integration*` and `/api/credential*`; `false`: not one of these. */
  handle(response: http.ServerResponse, method: string, pathname: string, store: string, body: unknown): boolean;
}

function writeStoreDatabase(store: string, logins: readonly FakeSignInLogin[]): void {
  writeFakeStoreDatabase(store, (database) => {
    database.exec('DELETE FROM credential');
    const insert = database.prepare('INSERT INTO credential (integration_id, label, active, value) VALUES (?, ?, ?, ?)');
    for (const login of logins) insert.run(login.provider, login.label, login.isActive ? 1 : 0, JSON.stringify(login.value));
  });
}

function readString(body: unknown, field: string): string {
  const value: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, field) : undefined;
  return typeof value === 'string' ? value : '';
}

/** @param getServerUrl where the fake listens: a browser way's redirect comes back there. */
export function createFakeOpenCodeV2SignIns(getServerUrl: () => string): FakeOpenCodeV2SignIns {
  const logins = new Map<string, FakeSignInLogin[]>();
  const attempts: FakeSignInAttempt[] = [];
  let attemptLifetimeMs = defaultAttemptLifetimeMs;
  let loginCount = 0;
  let claudeProblem: string | null = null;

  const listLogins = (store: string) => logins.get(store) ?? [];
  const keep = (store: string, next: FakeSignInLogin[]) => {
    logins.set(store, next);
    writeStoreDatabase(store, next);
  };

  function addLogin(store: string, provider: string, methodId = 'chatgpt-token-sharing', label = provider): void {
    loginCount += 1;
    const value: Record<string, unknown> = methodId === 'key'
      ? { type: 'key', key: `fake-key-${loginCount}` }
      : methodId === 'claude-login' ? { type: 'external', methodID: methodId }
      : { type: 'oauth', methodID: methodId, access: `fake-access-${loginCount}`, refresh: `fake-refresh-${loginCount}`, expires: Date.now() + loginLifetimeMs, metadata: { email: `login-${loginCount}@example.com` } };
    const older = listLogins(store).map((login) => (login.provider === provider ? { ...login, isActive: false } : login));
    keep(store, [...older, { id: `cred_${loginCount}`, provider, methodId, label, value, isActive: true }]);
  }

  function complete(attempt: FakeSignInAttempt): void {
    attempt.status = 'complete';
    addLogin(attempt.store, attempt.provider, attempt.methodId, attempt.label);
  }

  const getIntegrationInfo = (integration: FakeIntegration, store: string) => ({
    id: integration.id,
    name: integration.name,
    methods: integration.methods,
    connections: listLogins(store).filter((login) => login.provider === integration.id).map((login) => ({
      type: 'credential', id: login.id, label: login.label, ...(integration.id === 'claude-agent' && claudeProblem !== null ? { status: { status: 'needs_auth', message: claudeProblem } } : {}),
    })),
  });

  const answerJson = (response: http.ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const answerDone = (response: http.ServerResponse) => {
    response.writeHead(204);
    response.end();
  };
  const answerUnknown = (response: http.ServerResponse) => answerJson(response, 404, { _tag: 'NotFoundError', message: 'not found' });
  /** The real server says no more than this about a wrong code or a key it has no way for. */
  const answerBroken = (response: http.ServerResponse) => answerJson(response, 500, { _tag: 'UnknownError', message: 'An internal error occurred' });

  function startAttempt(response: http.ServerResponse, integration: FakeIntegration, store: string, body: unknown): void {
    const way = integration.methods.find((entry) => entry.type === 'oauth' && entry.id === readString(body, 'methodID'));
    if (!way?.id) return answerUnknown(response);
    const id = `con_${attempts.length + 1}`;
    const attempt: FakeSignInAttempt = { id, provider: integration.id, methodId: way.id, store, label: readString(body, 'label'), status: 'pending', expiresAt: Date.now() + attemptLifetimeMs };
    attempts.push(attempt);
    const isDevice = way.id === 'chatgpt-headless';
    const redirect = new URL(callbackPath, getServerUrl()).toString();
    const url = way.mode === 'code' || isDevice ? fakeSignInUrl : `${fakeSignInUrl}?redirect_uri=${encodeURIComponent(redirect)}&state=${id}`;
    const instructions = isDevice ? `Enter code: ${fakeDeviceCode}` : way.mode === 'code' ? 'Paste the code' : 'Complete authorization in your browser.';
    answerJson(response, 200, { data: { attemptID: id, url, instructions, mode: way.mode, time: { created: Date.now(), expires: attempt.expiresAt } } });
  }

  function handleAttempt(response: http.ServerResponse, method: string, attempt: FakeSignInAttempt, isCompletion: boolean, body: unknown): boolean {
    if (method === 'GET' && !isCompletion) {
      if (attempt.status === 'pending' && Date.now() > attempt.expiresAt) attempt.status = 'expired';
      answerJson(response, 200, { data: { status: attempt.status, ...(attempt.message === undefined ? {} : { message: attempt.message }), time: { expires: attempt.expiresAt } } });
    } else if (method === 'POST' && isCompletion) {
      if (readString(body, 'code') === fakeSignInCode) {
        complete(attempt);
        answerDone(response);
      } else {
        attempt.status = 'failed';
        attempt.message = 'the code was not accepted';
        answerBroken(response);
      }
    } else if (method === 'DELETE' && !isCompletion) {
      if (attempt.status === 'pending') attempt.status = 'cancelled';
      answerDone(response);
    } else return false;
    return true;
  }

  function handleIntegration(response: http.ServerResponse, method: string, integration: FakeIntegration, rest: string, store: string, body: unknown): boolean {
    if (method === 'GET' && rest === '') answerJson(response, 200, { location: {}, data: getIntegrationInfo(integration, store) });
    else if (method === 'POST' && rest === 'connect/oauth') startAttempt(response, integration, store, body);
    else if (method === 'POST' && rest === 'connect/key') {
      if (!integration.methods.some((way) => way.type === 'key')) answerBroken(response);
      else {
        addLogin(store, integration.id, 'key', readString(body, 'label'));
        answerDone(response);
      }
    } else if (method === 'POST' && rest === 'connect/external') {
      const way = integration.methods.find((entry) => entry.type === 'external' && entry.id === readString(body, 'methodID'));
      if (!way?.id) answerBroken(response);
      else {
        addLogin(store, integration.id, way.id, readString(body, 'label'));
        answerDone(response);
      }
    } else {
      const call = /^connect\/oauth\/([^/]+)(\/complete)?$/.exec(rest);
      if (!call) return false;
      const attempt = attempts.find((entry) => entry.id === call[1] && entry.store === store && entry.provider === integration.id);
      if (!attempt) answerUnknown(response);
      else return handleAttempt(response, method, attempt, call[2] !== undefined, body);
    }
    return true;
  }

  return {
    listLogins,
    listAttempts: () => attempts,
    addLogin,
    removeLogins: (store, provider) => keep(store, listLogins(store).filter((login) => login.provider !== provider)),
    approve: (attemptId) => {
      const attempt = attempts.find((entry) => entry.id === attemptId && entry.status === 'pending');
      if (!attempt) throw new Error(`no sign-in attempt ${attemptId} waits`);
      complete(attempt);
    },
    setAttemptLifetime: (ms) => {
      attemptLifetimeMs = ms;
    },
    dropAttempts: () => {
      attempts.length = 0;
    },
    setClaudeProblem: (message) => {
      claudeProblem = message;
    },
    checkIsUsable: (store, provider) => !integrations.some((integration) => integration.id === provider) || listLogins(store).some((login) => login.provider === provider),
    handleCallback: (response, target) => {
      if (target.pathname !== callbackPath) return false;
      const attempt = attempts.find((entry) => entry.id === target.searchParams.get('state') && entry.status === 'pending');
      if (attempt) complete(attempt);
      response.writeHead(attempt ? 200 : 400, { 'content-type': 'text/html' });
      response.end(attempt ? 'Signed in' : 'Unknown sign-in');
      return true;
    },
    handle: (response, method, pathname, store, body) => {
      if (method === 'GET' && pathname === '/api/integration') {
        answerJson(response, 200, { location: {}, data: integrations.map((integration) => getIntegrationInfo(integration, store)) });
        return true;
      }
      if (method === 'GET' && pathname === '/api/credential') {
        answerJson(response, 200, { data: listLogins(store).map((login) => ({ id: login.id, integrationID: login.provider, label: login.label, active: login.isActive })) });
        return true;
      }
      const removal = /^\/api\/credential\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && removal) {
        const remaining = listLogins(store).filter((login) => login.id !== removal[1]);
        // Deleting the one in use makes the one before it active.
        const heirs = new Set(remaining.filter((login) => login.isActive).map((login) => login.provider));
        keep(store, [...remaining].reverse().map((login) => {
          if (heirs.has(login.provider)) return login;
          heirs.add(login.provider);
          return { ...login, isActive: true };
        }).reverse());
        answerDone(response);
        return true;
      }
      const integrationCall = /^\/api\/integration\/([^/]+)(?:\/(.+))?$/.exec(pathname);
      if (!integrationCall) return false;
      const integration = integrations.find((entry) => entry.id === decodeURIComponent(integrationCall[1]));
      if (!integration) {
        answerUnknown(response);
        return true;
      }
      return handleIntegration(response, method, integration, integrationCall[2] ?? '', store, body);
    },
  };
}
