/**
 * @description The OpenCode 2 client's own mechanics, on a recording fetch (`openCodeV2/client.ts`): the Basic credential, the
 * two location shapes (body on create, deep-object query on a folder's view), the `{ data }` envelope, cursor paging, errors by
 * status and tag; the server check (`openCodeV2/serverCheck.ts`): the pin, another version, OpenCode 1's health shape, an HTML
 * page, a refused password, no answer; the binary resolver and version parse (`openCodeV2/pin.ts`). The same calls against the
 * real pinned binary: `openCodeV2Harness/openCodeV2ClientLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildOpenCodeV2Query, checkIsOpenCodeV2Error, getOpenCodeV2Authorization, OpenCodeV2Client, OpenCodeV2HttpError } from '../openCodeV2/client';
import { checkOpenCodeServer, getWrongServerFinding } from '../openCodeV2/serverCheck';
import { openCodeV2BinaryVariable, parseOpenCodeVersionOutput, pinnedOpenCodeV2Version, resolveOpenCodeV2BinaryPath } from '../openCodeV2/pin';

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
    const { fetch, requests } = createFetch((request) => (request.url.includes('/api/model') ? json({ location: { directory: '/w/a' }, data: [] }) : json({ data: { id: 'ses_1', location: { directory: '/w/a b' } } })));
    const client = new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch });
    const session = await client.createSession({ directory: '/w/a b', title: 'T' });
    assert.equal(session.id, 'ses_1');
    assert.deepEqual(requests[0].body, { title: 'T', location: { directory: '/w/a b' } });
    assert.equal(requests[0].method, 'POST');
    assert.deepEqual(await client.listModels('/w/a b'), []);
    assert.equal(requests[1].url, 'http://h/api/model?location%5Bdirectory%5D=%2Fw%2Fa%20b');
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
    const conflict = await client.prompt('ses_1', { id: 'msg_1', text: 'hi' }).catch((error: unknown) => error);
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

  test('a prompt is sent with the bot\'s id, its text and steer delivery', async () => {
    const { fetch, requests } = createFetch(() => json({ data: { id: 'msg_1', sessionID: 'ses_1', type: 'user', delivery: 'steer', time: { created: 1 } } }));
    await new OpenCodeV2Client({ baseUrl: 'http://h', password: 'p', fetch }).prompt('ses_1', { id: 'msg_1', text: 'hi' });
    assert.deepEqual(requests[0].body, { id: 'msg_1', text: 'hi', delivery: 'steer' });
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
    assert.deepEqual(getWrongServerFinding(result), { kind: 'openCodeV1' });
  });

  test('a page that is no OpenCode API, a refused password, no answer', async () => {
    assert.deepEqual(await check(() => html()), { kind: 'notOpenCode' });
    assert.deepEqual(await check(() => json({ hello: 'world' })), { kind: 'notOpenCode' });
    assert.deepEqual(await check(() => json({ _tag: 'UnauthorizedError', message: 'no' }, 401)), { kind: 'unauthorized' });
    const unreachable = await checkOpenCodeServer('http://h', 'Basic x', (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as typeof fetch);
    assert.equal(unreachable.kind, 'unreachable');
    assert.equal(getWrongServerFinding(unreachable), null);
  });
});

describe('the pin', () => {
  test('the version printed by --version', () => {
    assert.equal(parseOpenCodeVersionOutput('opencode v2.5.1\n'), '2.5.1');
    assert.equal(parseOpenCodeVersionOutput('2.5.1'), '2.5.1');
    assert.equal(parseOpenCodeVersionOutput('no version here'), '');
  });

  test('the binary: unset = none; a path that is no executable is an error', () => {
    assert.equal(resolveOpenCodeV2BinaryPath({}), null);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-pin-'));
    try {
      const plain = path.join(folder, 'opencode');
      fs.writeFileSync(plain, '');
      assert.throws(() => resolveOpenCodeV2BinaryPath({ [openCodeV2BinaryVariable]: plain }), /names no executable file/);
      fs.chmodSync(plain, 0o755);
      assert.equal(resolveOpenCodeV2BinaryPath({ [openCodeV2BinaryVariable]: plain }), plain);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
