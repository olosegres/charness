/**
 * @description The OpenCode 2 client's own mechanics, on a recording fetch (`openCodeV2/client.ts`): the Basic credential, the
 * two location shapes (body on create, deep-object query on a folder's view), the `{ data }` envelope, cursor paging, errors by
 * status and tag; the server check (`openCodeV2/serverCheck.ts`): the pin, another version, OpenCode 1's health shape, an HTML
 * page, a refused password, no answer, and the one line the topic is told per result; the retry of a connection error that came
 * before any answer; the version parse (`openCodeV2/pin.ts`) and that no product file reads the test binary's variable. The same
 * calls against the real pinned binary: `openCodeV2Harness/openCodeV2ClientLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { runWithLocale } from '../i18n';
import { buildOpenCodeV2Query, checkIsOpenCodeV2Error, getOpenCodeV2Authorization, OpenCodeV2Client, OpenCodeV2HttpError } from '../openCodeV2/client';
import { checkExternalOpenCodeServer, checkOpenCodeServer, getOpenCodeServerCheckLine } from '../openCodeV2/serverCheck';
import { parseOpenCodeVersionOutput, pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { openCodeV2BinaryVariable } from './openCodeV2Harness/binary';
import { getTurnClearance } from './turnClearance';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function createFetch(answer: (request: RecordedRequest) => Response): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    requests.push(request);
    return answer(request);
  }) as typeof fetch;
  return { fetch: fakeFetch, requests };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (status = 200) => new Response('<!doctype html><html></html>', { status, headers: { 'content-type': 'text/html' } });

describe('the client', () => {
  test('every call carries the Basic credential of user opencode', async () => {
    const { fetch, requests } = createFetch(() => json({ version: pinnedOpenCodeV2Version, pid: 1, urls: [] }));
    await new OpenCodeV2Client({ baseUrl: 'http://127.0.0.1:1/', password: 'pw', fetch }).getInfo();
    assert.equal(requests[0].url, 'http://127.0.0.1:1/api/info');
    assert.equal(requests[0].headers.authorization, `Basic ${Buffer.from('opencode:pw').toString('base64')}`);
    assert.equal(getOpenCodeV2Authorization('pw'), requests[0].headers.authorization);
  });

  test('create puts the folder in the body; the model catalog asks with location[directory] in the query', async () => {
    const { fetch, requests } = createFetch((request) => {
      if (request.url.includes('/api/plugin')) return json({ location: { directory: '/w/a' }, data: [{ id: 'one' }] });
      return request.url.includes('/api/model') ? json({ location: { directory: '/w/a' }, data: [] }) : json({ data: { id: 'ses_1', location: { directory: '/w/a b' } } });
    });
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    const session = await client.createSession({ directory: '/w/a b', title: 'T' });
    assert.equal(session.id, 'ses_1');
    assert.deepEqual(requests[0].body, { title: 'T', location: { directory: '/w/a b' } });
    assert.equal(requests[0].method, 'POST');
    assert.deepEqual(await client.listModels('/w/a b'), [], 'a loaded folder may have no model');
    assert.deepEqual(requests.slice(1).map((request) => request.url), [
      'http://h/api/plugin?location%5Bdirectory%5D=%2Fw%2Fa%20b',
      'http://h/api/model?location%5Bdirectory%5D=%2Fw%2Fa%20b',
    ]);
  });

  /**
   * A server that loads a folder for the FIRST time as the real one does: no models, its built-in ones alone, then those of the config
   * too; its plugins are listed only then. `getStep` says how far it is. A folder loaded anew looks loaded all along, so there the
   * client cannot tell: `openCodeV2Model.test.ts` has what the topic does then.
   */
  function createLoadingServer(getStep: (requestCount: number) => 'empty' | 'builtIn' | 'loaded') {
    const builtIn = { id: 'free', providerID: 'opencode' };
    const own = { id: 'mine', providerID: 'local' };
    const server = createFetch((request) => {
      const step = getStep(server.requests.length);
      if (request.url.includes('/api/plugin')) return json({ data: step === 'loaded' ? [{ id: 'one' }] : [] });
      return json({ data: { empty: [], builtIn: [builtIn], loaded: [builtIn, own] }[step] });
    });
    return server;
  }

  test('however long a folder shows the built-in models alone, its model list is the whole one', async () => {
    const loading = createLoadingServer((count) => (count <= 1 ? 'empty' : count <= 5 ? 'builtIn' : 'loaded'));
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch: loading.fetch });
    const getIds = async () => (await client.listModels('/w')).map((model) => model.id);
    assert.deepEqual(await getIds(), ['free', 'mine']);
  });

  test('a server that has restarted loads the folder for the first time: it is waited for again', async () => {
    let loadedAgainAt = 0;
    const loading = createLoadingServer((count) => (count >= loadedAgainAt ? 'loaded' : 'builtIn'));
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch: loading.fetch });
    assert.equal((await client.listModels('/w')).length, 2);
    loadedAgainAt = loading.requests.length + 4;
    assert.equal((await client.listModels('/w')).length, 2, 'the built-in models alone are never the answer');
  });

  test('a folder that does not finish loading in time is an error, never a part of its models', async () => {
    const stuck = createLoadingServer(() => 'builtIn');
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch: stuck.fetch, catalogWaitMs: 500 });
    const startedAt = Date.now();
    await assert.rejects(client.listModels('/w'), /has not finished loading \/w/);
    assert.ok(stuck.requests.length > 1, 'asked again');
    assert.ok(Date.now() - startedAt < 3_000, 'gave up at the bound');
  });

  test('a query leaves out unset values and encodes the rest', () => {
    assert.equal(buildOpenCodeV2Query({ a: 1, b: undefined, c: null, d: 'x y' }), '?a=1&d=x%20y');
    assert.equal(buildOpenCodeV2Query({}, '/p'), '?location%5Bdirectory%5D=%2Fp');
    assert.equal(buildOpenCodeV2Query(), '');
  });

  test('paging follows cursor.next with the cursor only, until there is none or the cap', async () => {
    const pages: Record<string, unknown> = {
      first: { data: [{ id: 'ses_3' }, { id: 'ses_2' }], cursor: { next: 'c2' } },
      c2: { data: [{ id: 'ses_1' }], cursor: { next: null } },
    };
    const { fetch, requests } = createFetch((request) => json(pages[new URL(request.url).searchParams.get('cursor') ?? 'first']));
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    const sessions = await client.listSessions({ directory: '/w', limit: 2 });
    assert.deepEqual(sessions.map((session) => session.id), ['ses_3', 'ses_2', 'ses_1']);
    assert.equal(requests[0].url, 'http://h/api/session?directory=%2Fw&limit=2&order=desc');
    assert.equal(requests[1].url, 'http://h/api/session?cursor=c2&limit=2', 'a later page: the cursor carries the filters');
    assert.equal((await client.listSessions({ directory: '/w', limit: 2 }, 2)).length, 2, 'the cap stops early');
  });

  test('an error keeps the status, the server tag and message; a 204 answers undefined', async () => {
    const { fetch } = createFetch((request) => {
      if (request.url.endsWith('/model')) return new Response(null, { status: 204 });
      if (request.url.endsWith('/prompt')) return json({ _tag: 'ConflictError', message: 'used elsewhere' }, 409);
      return html(404);
    });
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    await client.setModel('ses_1', { providerID: 'openai', id: 'gpt', variant: 'high' });
    const conflict = await client.prompt('ses_1', { id: 'msg_1', text: 'hi', clearance: await getTurnClearance() }).catch((error: unknown) => error);
    assert.ok(checkIsOpenCodeV2Error(conflict, 409, 'ConflictError'));
    assert.equal((conflict as OpenCodeV2HttpError).serverMessage, 'used elsewhere');
    const missing = await client.getSession('ses_x').catch((error: unknown) => error);
    assert.ok(checkIsOpenCodeV2Error(missing, 404));
    assert.equal((missing as OpenCodeV2HttpError).tag, null, 'an HTML page has no tag');
  });

  test('a success without the data envelope is an error, never a silent undefined', async () => {
    const { fetch } = createFetch(() => html());
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    await assert.rejects(client.getSession('ses_1'), /no data envelope/);
  });

  test('a prompt is sent with the bot\'s id, its text and steer delivery; resume only when given', async () => {
    const { fetch, requests } = createFetch(() => json({ data: { id: 'msg_1', sessionID: 'ses_1', type: 'user', delivery: 'steer', time: { created: 1 } } }));
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    await client.prompt('ses_1', { id: 'msg_1', text: 'hi', clearance: await getTurnClearance() });
    assert.deepEqual(requests[0].body, { id: 'msg_1', text: 'hi', delivery: 'steer' });
    await client.prompt('ses_1', { id: 'msg_1', text: 'note', clearance: null });
    assert.deepEqual(requests[1].body, { id: 'msg_1', text: 'note', delivery: 'steer', resume: false });
  });

  test('one message by id: not in the history is null; a session that is gone is an error', async () => {
    const { fetch, requests } = createFetch((request) => {
      if (request.url.endsWith('/message/msg_1')) return json({ data: { id: 'msg_1', type: 'user', time: { created: 1 } } });
      if (request.url.endsWith('/message/msg_2')) return json({ _tag: 'MessageNotFoundError', message: 'no' }, 404);
      return json({ _tag: 'SessionNotFoundError', message: 'gone' }, 404);
    });
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    assert.equal((await client.getMessage('ses_1', 'msg_1'))?.id, 'msg_1');
    assert.equal(requests[0].url, 'http://h/api/session/ses_1/message/msg_1');
    assert.equal(await client.getMessage('ses_1', 'msg_2'), null);
    await assert.rejects(client.getMessage('ses_x', 'msg_3'), (error: unknown) => checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError'));
  });

  test('the inbox is listed and an item deleted from it', async () => {
    const { fetch, requests } = createFetch((request) => (request.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ data: [{ id: 'msg_1' }] })));
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    assert.deepEqual((await client.listInbox('ses_1')).map((item) => item.id), ['msg_1']);
    await client.deleteInboxItem('ses_1', 'msg_1');
    assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), ['GET http://h/api/session/ses_1/inbox', 'DELETE http://h/api/session/ses_1/inbox/msg_1']);
  });
});

/** A fetch whose first `failures` calls die before any answer, as a connection refused or reset does. */
function createDroppingFetch(failures: number, answer: () => Response = () => json({ data: { id: 'x', location: { directory: '/w' } } })): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const inner = createFetch(answer);
  let dropped = 0;
  const droppingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await inner.fetch(input, init);
    if (dropped < failures) {
      dropped += 1;
      throw new TypeError('fetch failed');
    }
    return response;
  }) as typeof fetch;
  return { fetch: droppingFetch, requests: inner.requests };
}

describe('a connection error before any answer', () => {
  const clientOn = (fetchImpl: typeof fetch) => new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch: fetchImpl });

  test('a GET and a POST with the bot\'s own id are tried three times in all', async () => {
    for (const call of [
      (client: OpenCodeV2Client) => client.getSession('ses_1'),
      async (client: OpenCodeV2Client) => client.prompt('ses_1', { id: 'msg_1', text: 'hi', clearance: await getTurnClearance() }),
      (client: OpenCodeV2Client) => client.createSession({ directory: '/w', id: 'ses_1' }),
    ]) {
      const twice = createDroppingFetch(2);
      await call(clientOn(twice.fetch));
      assert.equal(twice.requests.length, 3);
      const always = createDroppingFetch(10);
      await assert.rejects(call(clientOn(always.fetch)), /fetch failed/);
      assert.equal(always.requests.length, 3);
    }
  });

  test('no other call is sent again: a repeat could do its work twice', async () => {
    for (const call of [
      (client: OpenCodeV2Client) => client.createSession({ directory: '/w' }),
      (client: OpenCodeV2Client) => client.interrupt('ses_1'),
      (client: OpenCodeV2Client) => client.setModel('ses_1', { providerID: 'p', id: 'm' }),
      (client: OpenCodeV2Client) => client.deleteInboxItem('ses_1', 'msg_1'),
    ]) {
      const once = createDroppingFetch(1);
      await assert.rejects(call(clientOn(once.fetch)), /fetch failed/);
      assert.equal(once.requests.length, 1);
    }
  });

  test('an answer of any status and a deadline are not repeated', async () => {
    const failing = createFetch(() => json({ _tag: 'UnknownError', message: 'x' }, 500));
    await assert.rejects(clientOn(failing.fetch).getSession('ses_1'));
    assert.equal(failing.requests.length, 1);
    let calls = 0;
    const late = (async () => {
      calls += 1;
      throw new DOMException('timed out', 'TimeoutError');
    }) as typeof fetch;
    await assert.rejects(clientOn(late).getSession('ses_1'), /timed out/);
    assert.equal(calls, 1);
  });

  test('the server check tries again too', async () => {
    const dropping = createDroppingFetch(1, () => json({ version: pinnedOpenCodeV2Version }));
    assert.deepEqual(await checkOpenCodeServer('http://h', 'Basic x', dropping.fetch), { kind: 'ok', version: pinnedOpenCodeV2Version });
  });
});

describe('the server check', () => {
  const check = (answer: (request: RecordedRequest) => Response) => checkOpenCodeServer('http://h', 'Basic x', createFetch(answer).fetch);

  test('the pin is ok; another release is named', async () => {
    assert.deepEqual(await check(() => json({ version: pinnedOpenCodeV2Version })), { kind: 'ok', version: pinnedOpenCodeV2Version });
    assert.deepEqual(await check(() => json({ version: '2.6.0' })), { kind: 'otherVersion', version: '2.6.0' });
  });

  test('OpenCode 1 answers /api/info with its web page and /global/health with its JSON', async () => {
    const result = await check((request) => (request.url.endsWith('/global/health') ? json({ healthy: true, version: '1.19.3' }) : html()));
    assert.deepEqual(result, { kind: 'openCodeV1', version: '1.19.3' });
  });

  test('a page that is no OpenCode API, a refused password, no answer', async () => {
    assert.deepEqual(await check(() => html()), { kind: 'notOpenCode' });
    assert.deepEqual(await check(() => json({ hello: 'world' })), { kind: 'notOpenCode' });
    assert.deepEqual(await check(() => json({ _tag: 'UnauthorizedError', message: 'no' }, 401)), { kind: 'unauthorized' });
    const unreachable = await checkOpenCodeServer('http://h', 'Basic x', (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof fetch);
    assert.equal(unreachable.kind, 'unreachable');
  });

  test('a server error, or an answer cut off half-way, says nothing of what the server is: no answer', async () => {
    assert.equal((await check(() => json({ message: 'overloaded' }, 503))).kind, 'unreachable');
    const cutOff = () => new Response(new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) }), { headers: { 'content-type': 'application/json' } });
    assert.equal((await check(cutOff)).kind, 'unreachable');
  });

  test('an operator\'s own server is asked with the password of the environment, and named by its address', async (context) => {
    const authorizations: Array<string | undefined> = [];
    const server = http.createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ version: pinnedOpenCodeV2Version }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    context.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const address = `http://127.0.0.1:${port}`;
    assert.deepEqual(await checkExternalOpenCodeServer(address, { OPENCODE_PASSWORD: 'pass-1' }), {
      address,
      check: { kind: 'ok', version: pinnedOpenCodeV2Version },
    });
    assert.deepEqual(authorizations, [getOpenCodeV2Authorization('pass-1')]);

    const withPassword = await checkExternalOpenCodeServer(`http://user:secret-1@127.0.0.1:${port}`, {});
    assert.deepEqual(withPassword, { address, check: { kind: 'ok', version: pinnedOpenCodeV2Version } }, 'the password of an address the bot calls is not shown');
  });

  test('an address the bot refuses to call is not called and not shown: it may hold a password', async () => {
    const { address, check: result } = await checkExternalOpenCodeServer('http://user:secret-1@example.com:4096', {});
    assert.equal(result.kind, 'unreachable');
    assert.equal(address, 'externalUrl');
  });

  test('each result has its line; a right or unreachable server has none', () => {
    const wrong = (found: string) => `OpenCode server is not version ${pinnedOpenCodeV2Version} (found: ${found}). /doctor`;
    assert.equal(getOpenCodeServerCheckLine({ kind: 'otherVersion', version: '2.6.0' }), wrong('2.6.0'));
    assert.equal(getOpenCodeServerCheckLine({ kind: 'openCodeV1', version: '1.19.3' }), wrong('OpenCode 1'));
    assert.equal(getOpenCodeServerCheckLine({ kind: 'notOpenCode' }), wrong('not an OpenCode API'));
    assert.equal(getOpenCodeServerCheckLine({ kind: 'unauthorized' }), "The OpenCode server refused the bot's password. /doctor");
    assert.equal(getOpenCodeServerCheckLine({ kind: 'ok', version: pinnedOpenCodeV2Version }), null);
    assert.equal(getOpenCodeServerCheckLine({ kind: 'unreachable', reason: 'x' }), null);
    const russian = runWithLocale('ru', () => getOpenCodeServerCheckLine({ kind: 'notOpenCode' }));
    assert.match(russian ?? '', /2\.5\.1.*\/doctor$/);
    assert.notEqual(russian, wrong('not an OpenCode API'), 'translated');
  });
});

describe('the pin', () => {
  test('the version printed by --version', () => {
    assert.equal(parseOpenCodeVersionOutput('opencode v2.5.1\n'), '2.5.1');
    assert.equal(parseOpenCodeVersionOutput('2.5.1'), '2.5.1');
    assert.equal(parseOpenCodeVersionOutput('no version here'), '');
  });

  test('no product file reads the variable that names the test binary', () => {
    const sourceRoot = path.resolve(__dirname, '..');
    const naming = fs
      .readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })
      .filter((file) => !file.startsWith(`__tests__${path.sep}`))
      .filter((file) => {
        const full = path.join(sourceRoot, file);
        return fs.statSync(full).isFile() && fs.readFileSync(full, 'utf8').includes(openCodeV2BinaryVariable);
      });
    assert.deepEqual(naming, []);
  });
});
