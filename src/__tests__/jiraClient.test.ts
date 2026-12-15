/**
 * @description The Jira Cloud REST client (plan J4, D13/D14) against a real
 * loopback HTTP server: basic auth, each method's path and body, schema
 * validation, and the retry policy — 429 honours `Retry-After` for any request,
 * 5xx / network / timeout repeat only a request that is safe to repeat (a
 * comment POST never: it would post the answer twice), 401/403 never repeat.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as http from 'http';
import type { AddressInfo } from 'net';
import {
  createJiraClient,
  jiraBackoffJitterRatio,
  jiraBackoffMs,
  jiraCommentPageSize,
  jiraGroupMemberPageSize,
  jiraPriorityPageSize,
  jiraMaxAttempts,
  jiraRetryAfterCapMs,
  getCommentParentId,
  getCommentThreadRootId,
  JiraAuthError,
  JiraHttpError,
  type JiraClient,
} from '../connectors/jira/client';
import { convertMarkdownToAdf } from '../connectors/jira/adf';

const email = 'ai-account@example.com';
const apiToken = 'token-value-never-echoed';

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: string;
  /** The XSRF opt-out an attachment upload must carry, and the length it announced. */
  atlassianToken?: string | undefined;
  contentLength?: string | undefined;
}

interface CannedResponse {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  /** Never answer: the client's timeout must fire. */
  isHanging?: boolean;
  /** Send the headers and part of the body, then drop the connection. */
  isBodyCut?: boolean;
}

let server: http.Server;
let baseUrl = '';
let requests: RecordedRequest[] = [];
let responses: CannedResponse[] = [];
let sleeps: number[] = [];

function respondWith(...canned: CannedResponse[]): void {
  responses = canned;
}

function createClient(overrides: { timeoutMs?: number; fetchImpl?: typeof fetch; randomImpl?: () => number } = {}): JiraClient {
  return createJiraClient({
    baseUrl: `${baseUrl}/`,
    email,
    apiToken,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    // No jitter unless a test asks for it, so the waits are the backoff itself.
    randomImpl: () => 0,
    ...overrides,
  });
}

const commentBody = convertMarkdownToAdf('x');

/** The refused-connection error `fetch` raises: nothing was sent. */
function createRefusedFetchError(): TypeError {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });
  return new TypeError('fetch failed', { cause });
}

const json = (value: object): string => JSON.stringify(value);

describe('createJiraClient', () => {
  before(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        requests.push({
          method: request.method ?? '',
          url: request.url ?? '',
          authorization: request.headers.authorization,
          contentType: request.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8'),
          atlassianToken: request.headers['x-atlassian-token'] as string | undefined,
          contentLength: request.headers['content-length'],
        });
        const canned = responses.shift() ?? { status: 500, body: 'no canned response left' };
        if (canned.isHanging) return;
        if (canned.isBodyCut) {
          response.writeHead(canned.status, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
          response.write('{"accountId":');
          setImmediate(() => response.destroy());
          return;
        }
        response.writeHead(canned.status, { 'Content-Type': 'application/json', ...canned.headers });
        response.end(canned.body ?? '');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address: AddressInfo | string | null = server.address();
    assert.ok(address !== null && typeof address === 'object');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    requests = [];
    responses = [];
    sleeps = [];
  });

  describe('requests', () => {
    it('getMyself: basic auth of email + token, the trailing slash of baseUrl dropped', async () => {
      respondWith({ status: 200, body: json({ accountId: 'placeholder-account', displayName: 'ignored' }) });
      assert.deepEqual(await createClient().getMyself(), { accountId: 'placeholder-account' });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, '/rest/api/3/myself');
      assert.equal(requests[0].authorization, `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`);
      assert.equal(requests[0].body, '');
    });

    it('searchIssues: POST /search/jql with fields, changelog expansion and the page token', async () => {
      const issue = {
        id: '10100',
        key: 'PROJ-7',
        fields: {
          summary: 'Do it',
          status: { id: '10001', name: 'AI To Do' },
          assignee: { accountId: 'placeholder-account' },
          description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] },
        },
        changelog: { startAt: 0, maxResults: 100, total: 1, histories: [
          { id: '1', created: '2026-10-02T10:00:00.000+0000', items: [{ field: 'status', from: '1', to: '10001' }] },
          { id: '2', created: '2026-10-02T10:01:00.000+0000', items: [{ field: 'assignee', from: null, fromString: null, to: 'placeholder-account', toString: 'AI' }] },
        ] },
      };
      respondWith({ status: 200, body: json({ issues: [issue], nextPageToken: 'page-2', isLast: false }) });
      const result = await createClient().searchIssues({
        jql: 'project = PROJ',
        fields: ['summary', 'status'],
        isChangelogExpanded: true,
        maxResults: 50,
        nextPageToken: 'page-1',
      });
      assert.equal(result.issues[0].key, 'PROJ-7');
      // An item without `toString` (the first) must not fail on the inherited Object.prototype.toString.
      assert.deepEqual(result.issues[0].changelog?.histories.map((history) => history.items[0]), [
        { field: 'status', from: '1', to: '10001' },
        { field: 'assignee', from: null, to: 'placeholder-account' },
      ]);
      assert.equal(result.nextPageToken, 'page-2');
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, '/rest/api/3/search/jql');
      assert.equal(requests[0].contentType, 'application/json');
      assert.deepEqual(JSON.parse(requests[0].body), {
        jql: 'project = PROJ', fields: ['summary', 'status'], maxResults: 50, expand: 'changelog', nextPageToken: 'page-1',
      });
    });

    it('searchIssues without expansion or page token sends neither key', async () => {
      respondWith({ status: 200, body: json({ issues: [] }) });
      await createClient().searchIssues({ jql: 'x', fields: [], isChangelogExpanded: false, maxResults: 1 });
      assert.deepEqual(JSON.parse(requests[0].body), { jql: 'x', fields: [], maxResults: 1 });
    });

    it('searchIssues accepts the last page\'s null token — Jira documents null there, not an absent key', async () => {
      respondWith({ status: 200, body: json({ issues: [], nextPageToken: null, isLast: true }) });
      const result = await createClient().searchIssues({ jql: 'x', fields: [], isChangelogExpanded: false, maxResults: 1 });
      assert.equal(result.nextPageToken, null);
      assert.equal(result.isLast, true);
    });

    it('getChangelogPage, getIssue: paths with the key encoded and the fields joined', async () => {
      respondWith(
        { status: 200, body: json({ startAt: 100, maxResults: 100, total: 101, isLast: true, values: [] }) },
        { status: 200, body: json({ startAt: 50, maxResults: 25, total: 101, isLast: false, values: [] }) },
        { status: 200, body: json({ id: '10100', key: 'PROJ-7', fields: { summary: 'Do it' } }) },
      );
      const client = createClient();
      assert.equal((await client.getChangelogPage('PROJ-7', 100)).total, 101);
      await client.getChangelogPage('PROJ-7', 50, 25);
      assert.equal((await client.getIssue('PROJ-7', ['summary', 'comment'])).fields.summary, 'Do it');
      assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [
        'GET /rest/api/3/issue/PROJ-7/changelog?startAt=100',
        'GET /rest/api/3/issue/PROJ-7/changelog?startAt=50&maxResults=25',
        'GET /rest/api/3/issue/PROJ-7?fields=summary,comment',
      ]);
    });

    it('addComment posts {body: ADF}; assignIssue PUTs the account and accepts an empty 204', async () => {
      const adf = convertMarkdownToAdf('Done.');
      respondWith({ status: 201, body: json({ id: '20001', self: 'ignored' }) }, { status: 204 });
      const client = createClient();
      assert.deepEqual(await client.addComment('PROJ-7', adf), { outcome: 'created', id: '20001' });
      await client.assignIssue('PROJ-7', 'placeholder-requester');
      assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [
        'POST /rest/api/3/issue/PROJ-7/comment',
        'PUT /rest/api/3/issue/PROJ-7/assignee',
      ]);
      assert.deepEqual(JSON.parse(requests[0].body), { body: adf });
      assert.deepEqual(JSON.parse(requests[1].body), { accountId: 'placeholder-requester' });
    });

    it('editComment PUTs {body: ADF} to the comment without notifying anyone, and accepts the comment Jira answers with', async () => {
      const adf = convertMarkdownToAdf('Edited.');
      respondWith({ status: 200, body: json({ id: '20001', body: adf }) });
      await createClient().editComment('PROJ-7', '20001', adf);
      assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), ['PUT /rest/api/3/issue/PROJ-7/comment/20001?notifyUsers=false']);
      assert.deepEqual(JSON.parse(requests[0].body), { body: adf });
    });

    it('editComment is safe to repeat, so a 5xx and a timeout are retried like a read; a 404 (the comment is gone), 400 and 403 are not', async () => {
      const adf = convertMarkdownToAdf('Edited.');
      respondWith({ status: 503 }, { status: 502 }, { status: 200, body: json({ id: '20001' }) });
      await createClient().editComment('PROJ-7', '20001', adf);
      assert.equal(requests.length, 3);
      assert.deepEqual(sleeps, [...jiraBackoffMs]);

      requests = [];
      respondWith({ status: 404, body: json({ errorMessages: ['Can not find a comment with id 20001'] }) }, { status: 200 });
      await assert.rejects(createClient().editComment('PROJ-7', '20001', adf), (error: Error) =>
        error instanceof JiraHttpError && error.status === 404 && /Can not find a comment/.test(error.message));
      respondWith({ status: 400, body: json({ errorMessages: ['INVALID_INPUT'] }) }, { status: 200 });
      await assert.rejects(createClient().editComment('PROJ-7', '20001', adf), (error: Error) => error instanceof JiraHttpError && error.status === 400);
      respondWith({ status: 403 }, { status: 200 });
      await assert.rejects(createClient().editComment('PROJ-7', '20001', adf), (error: Error) => error instanceof JiraAuthError && error.status === 403);
      assert.equal(requests.length, 3, 'one attempt each');
    });

    it('editComment that never gets an answer: every attempt is made, then the failure is thrown with no status — the caller reads the comment', async () => {
      respondWith({ status: 503 }, { status: 503 }, { status: 503 });
      await assert.rejects(createClient().editComment('PROJ-7', '20001', convertMarkdownToAdf('x')), (error: Error) =>
        error instanceof JiraHttpError && error.status === 503);
      assert.equal(requests.length, jiraMaxAttempts);
    });

    it('addComment with a parentId posts a reply in that thread: {body, parentId}; without one the body is as before', async () => {
      const adf = convertMarkdownToAdf('In the thread.');
      respondWith({ status: 201, body: json({ id: '20002', parentId: 20001 }) }, { status: 201, body: json({ id: '20003' }) });
      const client = createClient();
      assert.deepEqual(await client.addComment('PROJ-7', adf, '20001'), { outcome: 'created', id: '20002' });
      assert.deepEqual(await client.addComment('PROJ-7', adf, null), { outcome: 'created', id: '20003' });
      assert.deepEqual(JSON.parse(requests[0].body), { body: adf, parentId: '20001' });
      assert.deepEqual(JSON.parse(requests[1].body), { body: adf }, 'no parentId key for a top-level comment');
    });

    it('a reply\'s parentId — a number in Jira\'s answer — is read as text; a top-level comment has none, and starts its own thread', async () => {
      respondWith({
        status: 200,
        body: json({ total: 2, comments: [
          { id: '10200', author: { accountId: 'a' }, created: '2026-10-03T10:00:00.000+0000', body: null },
          { id: '10205', author: { accountId: 'b' }, created: '2026-10-03T10:05:00.000+0000', body: null, parentId: 10200 },
        ] }),
      });
      const [root, reply] = await createClient().getRecentComments('PROJ-7', 20);
      assert.equal(getCommentParentId(root), null);
      assert.equal(getCommentParentId(reply), '10200');
      assert.equal(getCommentThreadRootId(root), '10200', 'a top-level comment is its own thread');
      assert.equal(getCommentThreadRootId(reply), '10200', 'a reply is in its parent\'s');
    });

    describe('attachments the agent shows on an issue', () => {
      let fileDir = '';
      let fd = -1;
      before(() => {
        fileDir = mkdtempSync(path.join(os.tmpdir(), 'jira-upload-'));
        writeFileSync(path.join(fileDir, 'notes.txt'), 'the log\n');
        fd = openSync(path.join(fileDir, 'notes.txt'), 'r');
      });
      after(() => {
        closeSync(fd);
        rmSync(fileDir, { recursive: true, force: true });
      });
      const upload = (filename = 'notes.txt') => createClient().uploadAttachment('PROJ-7', { fd, filename, mimeType: 'text/plain', sizeBytes: 8 });

      it('uploadAttachment POSTs ONE multipart file streamed from its descriptor, with the XSRF opt-out and its exact length; the answer lists the attachment', async () => {
        respondWith({ status: 200, body: json([{ id: '9001', filename: 'notes _1_.txt', size: 8, mimeType: 'text/plain' }]) });
        const result = await upload('notes "1".txt');
        assert.deepEqual(result, { outcome: 'uploaded', attachments: [{ id: '9001', filename: 'notes _1_.txt', size: 8, mimeType: 'text/plain' }] });
        const [request] = requests;
        assert.equal(`${request.method} ${request.url}`, 'POST /rest/api/3/issue/PROJ-7/attachments');
        assert.equal(request.atlassianToken, 'no-check');
        const boundary = /^multipart\/form-data; boundary=(charness-[0-9a-f]{24})$/.exec(request.contentType ?? '')?.[1];
        assert.ok(boundary, request.contentType);
        assert.equal(request.body,
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes _1_.txt"\r\nContent-Type: text/plain\r\n\r\nthe log\n\r\n--${boundary}--\r\n`,
          'the quote in the name cannot break the header; the file is read from byte 0');
        assert.equal(request.contentLength, String(Buffer.byteLength(request.body)));
      });

      it('an upload is never repeated: a 5xx or an unreadable answer is deliveryUnknown; a refusal is the error, a 403 the auth error', async () => {
        respondWith({ status: 503, body: json({ errorMessages: ['busy'] }) });
        assert.deepEqual(await upload(), { outcome: 'deliveryUnknown', reason: 'Jira POST /rest/api/3/issue/PROJ-7/attachments: outcome unknown — 503: busy' });
        assert.equal(requests.length, 1, 'not retried');
        respondWith({ status: 200, body: 'not json' });
        assert.equal((await upload()).outcome, 'deliveryUnknown');
        respondWith({ status: 413, body: json({ errorMessages: ['The file is too large'] }) });
        await assert.rejects(upload(), (error: Error) => error instanceof JiraHttpError && error.status === 413 && error.message.includes('The file is too large'));
        respondWith({ status: 403, body: json({ errorMessages: ['no permission'] }) });
        await assert.rejects(upload(), (error: Error) => error instanceof JiraAuthError && error.status === 403);
        assert.equal(requests.length, 4);
      });

      it('getAttachmentMediaId reads the media file id from where the content redirects, never following it; no redirect: null', async () => {
        const mediaId = '0f0e0d0c-0b0a-4908-8706-050403020100';
        respondWith({ status: 303, headers: { Location: `https://media.example.invalid/file/${mediaId}/binary?token=t&client=c&name=shot.png` } });
        assert.equal(await createClient().getAttachmentMediaId('9001'), mediaId);
        assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), ['GET /rest/api/3/attachment/content/9001'], 'one request, to the site only');
        respondWith({ status: 200, body: 'the file itself' });
        assert.equal(await createClient().getAttachmentMediaId('9001'), null);
        respondWith({ status: 404, body: json({ errorMessages: ['gone'] }) });
        await assert.rejects(createClient().getAttachmentMediaId('9001'), (error: Error) => error instanceof JiraHttpError && error.status === 404);
      });

      it('getAttachmentSettings: switched on unless Jira says off; no stated limit is null', async () => {
        respondWith({ status: 200, body: json({ enabled: false, uploadLimit: 10485760 }) }, { status: 200, body: json({}) });
        assert.deepEqual(await createClient().getAttachmentSettings(), { isEnabled: false, uploadLimitBytes: 10485760 });
        assert.deepEqual(await createClient().getAttachmentSettings(), { isEnabled: true, uploadLimitBytes: null });
        assert.equal(requests[0].url, '/rest/api/3/attachment/meta');
      });
    });

    it('getGroupByName: GET /group/bulk with the name encoded; the group of EXACTLY that name, else null', async () => {
      respondWith(
        { status: 200, body: json({ isLast: true, values: [{ name: 'ai-trusted-old', groupId: 'g-0' }, { name: 'ai trusted/team', groupId: 'g-1' }] }) },
        { status: 200, body: json({ isLast: true, values: [{ name: 'Ai Trusted', groupId: 'g-2' }] }) },
        { status: 200, body: json({ isLast: true, values: [] }) },
      );
      const client = createClient();
      assert.deepEqual(await client.getGroupByName('ai trusted/team'), { name: 'ai trusted/team', groupId: 'g-1' });
      assert.equal(await client.getGroupByName('ai trusted'), null, 'a name that differs only in case is not the group');
      assert.equal(await client.getGroupByName('nobody'), null);
      assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [
        'GET /rest/api/3/group/bulk?groupName=ai%20trusted%2Fteam',
        'GET /rest/api/3/group/bulk?groupName=ai%20trusted',
        'GET /rest/api/3/group/bulk?groupName=nobody',
      ]);
    });

    it('getGroupMembers: EVERY active member, page after page until isLast — the next page starts after what the last one held', async () => {
      const createMembers = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({
        accountId: `member-${from + index}`, accountType: 'atlassian', displayName: `Member ${from + index}`, emailAddress: 'ignored@example.com',
      }));
      respondWith(
        { status: 200, body: json({ startAt: 0, maxResults: jiraGroupMemberPageSize, total: 80, isLast: false, values: createMembers(0, 30) }) },
        { status: 200, body: json({ startAt: 30, maxResults: jiraGroupMemberPageSize, total: 80, isLast: false, values: createMembers(30, 30) }) },
        { status: 200, body: json({ startAt: 60, maxResults: jiraGroupMemberPageSize, total: 80, isLast: true, values: createMembers(60, 20) }) },
      );
      const members = await createClient().getGroupMembers('group/id 1');
      assert.deepEqual(members.map((member) => member.accountId), Array.from({ length: 80 }, (_, index) => `member-${index}`));
      assert.equal(members[0].accountType, 'atlassian');
      assert.deepEqual(requests.map((request) => request.url), [
        `/rest/api/3/group/member?groupId=group%2Fid%201&includeInactiveUsers=false&startAt=0&maxResults=${jiraGroupMemberPageSize}`,
        `/rest/api/3/group/member?groupId=group%2Fid%201&includeInactiveUsers=false&startAt=30&maxResults=${jiraGroupMemberPageSize}`,
        `/rest/api/3/group/member?groupId=group%2Fid%201&includeInactiveUsers=false&startAt=60&maxResults=${jiraGroupMemberPageSize}`,
      ]);
    });

    it('getGroupMembers: an empty group is one request; without isLast, total ends the read, else a page shorter than asked; an empty page always', async () => {
      respondWith({ status: 200, body: json({ total: 0, isLast: true, values: [] }) });
      assert.deepEqual(await createClient().getGroupMembers('g'), []);
      assert.equal(requests.length, 1);
      requests = [];
      respondWith(
        { status: 200, body: json({ total: 2, values: [{ accountId: 'a' }] }) },
        { status: 200, body: json({ total: 2, values: [{ accountId: 'b' }] }) },
      );
      assert.deepEqual((await createClient().getGroupMembers('g')).map((member) => member.accountId), ['a', 'b']);
      requests = [];
      respondWith({ status: 200, body: json({ values: [{ accountId: 'a' }] }) });
      assert.deepEqual((await createClient().getGroupMembers('g')).map((member) => member.accountId), ['a']);
      requests = [];
      // `isLast: false` with nothing on the page must not loop for ever.
      respondWith({ status: 200, body: json({ isLast: false, values: [] }) });
      assert.deepEqual(await createClient().getGroupMembers('g'), []);
    });

    it('the group calls: a missing group is a JiraHttpError with its 404, a missing permission a JiraAuthError, a 503 is retried', async () => {
      respondWith({ status: 404, body: json({ errorMessages: ['The group does not exist'] }) });
      await assert.rejects(createClient().getGroupMembers('gone'), (error: Error) =>
        error instanceof JiraHttpError && error.status === 404 && /The group does not exist/.test(error.message));
      requests = [];
      respondWith({ status: 403, body: json({ errorMessages: ['forbidden'] }) });
      await assert.rejects(createClient().getGroupByName('ai-trusted'), (error: Error) => error instanceof JiraAuthError && error.status === 403);
      assert.equal(requests.length, 1, 'a refused call is not repeated');
      requests = [];
      respondWith({ status: 503 }, { status: 200, body: json({ isLast: true, values: [{ accountId: 'a' }] }) });
      assert.equal((await createClient().getGroupMembers('g')).length, 1);
      assert.equal(requests.length, 2, 'a read is safe to repeat');
    });

    it('getPriorities: EVERY priority of the site in the order Jira returns them, page after page until isLast', async () => {
      respondWith(
        { status: 200, body: json({ startAt: 0, maxResults: 2, total: 3, isLast: false, values: [{ id: '1', name: 'Highest', isDefault: false, statusColor: '#d04437' }, { id: '2', name: 'High' }] }) },
        { status: 200, body: json({ startAt: 2, maxResults: 2, total: 3, isLast: true, values: [{ id: '3', name: 'Medium' }] }) },
      );
      assert.deepEqual(await createClient().getPriorities(), [{ id: '1', name: 'Highest' }, { id: '2', name: 'High' }, { id: '3', name: 'Medium' }]);
      assert.deepEqual(requests.map((request) => `${request.method} ${request.url}`), [
        `GET /rest/api/3/priority/search?startAt=0&maxResults=${jiraPriorityPageSize}`,
        `GET /rest/api/3/priority/search?startAt=2&maxResults=${jiraPriorityPageSize}`,
      ]);
    });

    it('getRecentComments reads the issue\'s newest comments, newest first (R18\'s read-back)', async () => {
      respondWith({ status: 200, body: json({ total: 1, comments: [{ id: '5', author: { accountId: 'a' }, created: '2026-10-03T10:00:00.000+0000', body: null }] }) });
      const comments = await createClient().getRecentComments('PROJ-7', 20);
      assert.deepEqual(comments.map((comment) => comment.id), ['5']);
      assert.equal(requests[0].url, '/rest/api/3/issue/PROJ-7/comment?orderBy=-created&maxResults=20');
    });

    it('getComment reads one comment by its id; a comment that is gone is a JiraHttpError with its 404', async () => {
      respondWith({ status: 200, body: json({ id: '10240', author: { accountId: 'a', accountType: 'atlassian', displayName: 'Ann' }, created: '2026-10-03T10:00:00.000+0000', body: null }) });
      const comment = await createClient().getComment('PROJ-7', '10240');
      assert.equal(comment.id, '10240');
      assert.equal(comment.author?.displayName, 'Ann');
      assert.equal(requests[0].url, '/rest/api/3/issue/PROJ-7/comment/10240');
      requests = [];
      respondWith({ status: 404, body: json({ errorMessages: ['Can not find a comment with id 10241'] }) });
      await assert.rejects(createClient().getComment('PROJ-7', '10241'), (error: Error) => error instanceof JiraHttpError && error.status === 404);
      assert.equal(requests.length, 1, 'a missing comment is not retried');
    });

    it('getComments (C2): EVERY comment, oldest first, page after page — the next page starts after what the last one held', async () => {
      const createComments = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({
        id: `${from + index}`, author: { accountId: 'a' }, created: '2026-10-03T10:00:00.000+0000', body: null,
      }));
      const total = jiraCommentPageSize * 2 + 30;
      respondWith(
        { status: 200, body: json({ total, comments: createComments(0, jiraCommentPageSize) }) },
        // A page shorter than asked (Jira's own cap): the read still goes on from where it stopped.
        { status: 200, body: json({ total, comments: createComments(jiraCommentPageSize, 80) }) },
        { status: 200, body: json({ total, comments: createComments(jiraCommentPageSize + 80, 50) }) },
      );
      const comments = await createClient().getComments('PROJ-7');
      assert.equal(comments.length, total);
      assert.deepEqual(comments.map((comment) => comment.id), Array.from({ length: total }, (_, index) => `${index}`));
      assert.deepEqual(requests.map((request) => request.url), [
        `/rest/api/3/issue/PROJ-7/comment?orderBy=created&expand=renderedBody&startAt=0&maxResults=${jiraCommentPageSize}`,
        `/rest/api/3/issue/PROJ-7/comment?orderBy=created&expand=renderedBody&startAt=${jiraCommentPageSize}&maxResults=${jiraCommentPageSize}`,
        `/rest/api/3/issue/PROJ-7/comment?orderBy=created&expand=renderedBody&startAt=${jiraCommentPageSize + 80}&maxResults=${jiraCommentPageSize}`,
      ]);
    });

    it('getComments: no comments is one request; a total that never arrives ends on a short page; every field the prompt needs is kept', async () => {
      respondWith({ status: 200, body: json({ total: 0, comments: [] }) });
      assert.deepEqual(await createClient().getComments('PROJ-7'), []);
      assert.equal(requests.length, 1);
      requests = [];
      const edited = {
        id: '9', author: { accountId: 'a', displayName: 'Ann' }, created: '2026-10-03T10:00:00.000+0000', updated: '2026-10-04T10:00:00.000+0000',
        updateAuthor: { accountId: 'b' }, visibility: { type: 'role', value: 'Administrators', identifier: 'Administrators' }, jsdPublic: false,
        body: null, renderedBody: '<p>hi</p>',
      };
      respondWith({ status: 200, body: json({ comments: [edited] }) });
      assert.deepEqual(await createClient().getComments('PROJ-7'), [edited]);
      assert.equal(requests.length, 1, 'a page shorter than asked, with no total, is the last one');
    });

    it('getIssue (C1): the requested expand rides along, and every field\'s raw value comes back beside the typed fields — custom and system alike', async () => {
      respondWith({
        status: 200,
        body: json({
          id: '1', key: 'PROJ-7',
          fields: {
            summary: 'Do it', issuetype: { name: 'Epic', hierarchyLevel: 1 }, priority: { id: '2', name: 'High', iconUrl: 'https://example.atlassian.net/high.svg' }, labels: ['a'],
            parent: { key: 'PROJ-1', fields: { summary: 'Goal', status: { name: 'Open' } } },
            issuelinks: [{ type: { inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'PROJ-9' } }],
            attachment: [{ id: '10', filename: 'a.png', mimeType: 'image/png', size: 3 }],
            customfield_10042: 'text', customfield_10043: { value: 'High' }, customfield_10044: null, duedate: '2026-10-09', description: null,
          },
          renderedFields: { description: '<p>x</p>', environment: '<p>ignored</p>' },
        }),
      });
      const issue = await createClient().getIssue('PROJ-7', ['summary', 'customfield_10042'], 'renderedFields');
      assert.equal(requests[0].url, '/rest/api/3/issue/PROJ-7?fields=summary,customfield_10042&expand=renderedFields');
      assert.equal(issue.fields.issuetype?.hierarchyLevel, 1);
      assert.equal(issue.fields.parent?.key, 'PROJ-1');
      assert.equal(issue.fields.attachment?.[0].filename, 'a.png');
      assert.deepEqual(issue.fields.priority, { id: '2', name: 'High' }, 'the priority\'s id ranks it, its name is shown');
      assert.equal(issue.renderedFields?.description, '<p>x</p>');
      assert.deepEqual(issue.rawFields?.customfield_10043, { value: 'High' });
      assert.equal(issue.rawFields?.customfield_10044, null);
      assert.equal(issue.rawFields?.duedate, '2026-10-09', 'a system field the typed schema does not model');
      assert.deepEqual(issue.rawFields?.labels, ['a']);
    });

    it('getRemoteLinks and getFields read their lists', async () => {
      respondWith(
        { status: 200, body: json([{ id: 1, object: { url: 'https://example.com/spec', title: 'Spec' } }, { object: { url: 'https://example.com/x' } }]) },
        { status: 200, body: json([{ id: 'customfield_10042', name: 'Acceptance criteria', custom: true }, { id: 'summary', name: 'Summary' }]) },
      );
      const client = createClient();
      assert.deepEqual(await client.getRemoteLinks('PROJ-7'), [{ object: { url: 'https://example.com/spec', title: 'Spec' } }, { object: { url: 'https://example.com/x' } }]);
      assert.deepEqual(await client.getFields(), [{ id: 'customfield_10042', name: 'Acceptance criteria' }, { id: 'summary', name: 'Summary' }]);
      assert.deepEqual(requests.map((request) => request.url), ['/rest/api/3/issue/PROJ-7/remotelink', '/rest/api/3/field']);
    });

    it('getRemoteLinks: a 403 — issue linking switched off on the site — is no links, not a refusal that stops polling', async () => {
      respondWith({ status: 403, body: json({ errorMessages: ['Issue linking is disabled.'] }) });
      assert.deepEqual(await createClient().getRemoteLinks('PROJ-7'), []);
      assert.equal(requests.length, 1);
    });

    it('getRemoteLinks: a 401 is still a JiraAuthError, and a 404 still fails the read', async () => {
      respondWith({ status: 401 }, { status: 404, body: json({ errorMessages: ['Issue does not exist'] }) });
      await assert.rejects(createClient().getRemoteLinks('PROJ-7'), (error: Error) => error instanceof JiraAuthError && error.status === 401);
      await assert.rejects(createClient().getRemoteLinks('PROJ-7'), (error: Error) => error instanceof JiraHttpError && error.status === 404);
    });

    it('getProjectStatuses flattens every issue type\'s statuses, deduplicated by id', async () => {
      respondWith({
        status: 200,
        body: json([
          { name: 'Task', statuses: [{ id: '1', name: 'To Do' }, { id: '10001', name: 'AI To Do' }] },
          { name: 'Bug', statuses: [{ id: '10001', name: 'AI To Do' }, { id: '3', name: 'Done' }] },
        ]),
      });
      assert.deepEqual(await createClient().getProjectStatuses('PROJ'), [
        { id: '1', name: 'To Do' }, { id: '10001', name: 'AI To Do' }, { id: '3', name: 'Done' },
      ]);
      assert.equal(requests[0].url, '/rest/api/3/project/PROJ/statuses');
    });
  });

  describe('responses that are not what Jira promised', () => {
    it('a body of the wrong shape is an error naming the field, not a half-typed object', async () => {
      respondWith({ status: 200, body: json({ displayName: 'no account id' }) });
      await assert.rejects(createClient().getMyself(), (error: Error) =>
        error instanceof JiraHttpError && error.message === 'Jira GET /rest/api/3/myself failed: unexpected response shape at accountId');
    });

    it('a 2xx that is not JSON is an error', async () => {
      respondWith({ status: 200, body: '<html>maintenance</html>' });
      await assert.rejects(createClient().getMyself(), /the response is not JSON/);
    });
  });

  describe('retries', () => {
    it('429 waits Retry-After seconds, then succeeds', async () => {
      respondWith({ status: 429, headers: { 'Retry-After': '2' } }, { status: 200, body: json({ accountId: 'a' }) });
      await createClient().getMyself();
      assert.equal(requests.length, 2);
      assert.deepEqual(sleeps, [2_000]);
    });

    it('429 retries even a comment POST — Jira refused it, nothing was created', async () => {
      respondWith({ status: 429, headers: { 'Retry-After': '1' } }, { status: 201, body: json({ id: '20001' }) });
      assert.deepEqual(await createClient().addComment('PROJ-7', convertMarkdownToAdf('x')), { outcome: 'created', id: '20001' });
      assert.equal(requests.length, 2);
    });

    it(`429 Retry-After is capped at ${jiraRetryAfterCapMs} ms; after ${jiraMaxAttempts} attempts the 429 is thrown`, async () => {
      respondWith(
        { status: 429, headers: { 'Retry-After': '3600' } },
        { status: 429 },
        { status: 429, body: json({ errorMessages: ['Rate limit exceeded'] }) },
      );
      await assert.rejects(createClient().getMyself(), (error: Error) =>
        error instanceof JiraHttpError && error.status === 429 && /Rate limit exceeded/.test(error.message));
      assert.equal(requests.length, jiraMaxAttempts);
      assert.deepEqual(sleeps, [jiraRetryAfterCapMs, jiraBackoffMs[1]], 'no Retry-After → the backoff');
    });

    it('5xx on a read is retried with the backoff', async () => {
      respondWith({ status: 503 }, { status: 502 }, { status: 200, body: json({ accountId: 'a' }) });
      await createClient().getMyself();
      assert.equal(requests.length, 3);
      assert.deepEqual(sleeps, [...jiraBackoffMs]);
    });

    it('a 5xx on a read with its own Retry-After waits that long (capped alike), not the backoff', async () => {
      respondWith(
        { status: 503, headers: { 'Retry-After': '7' } },
        { status: 503, headers: { 'Retry-After': '3600' } },
        { status: 200, body: json({ accountId: 'a' }) },
      );
      await createClient().getMyself();
      assert.equal(requests.length, 3);
      assert.deepEqual(sleeps, [7_000, jiraRetryAfterCapMs]);
    });

    it('5xx on a read, every attempt: the last status and Jira\'s messages are thrown', async () => {
      respondWith({ status: 503 }, { status: 503 }, { status: 503, body: json({ errorMessages: ['Down'], errors: { jql: 'bad' } }) });
      await assert.rejects(createClient().getMyself(), (error: Error) =>
        error instanceof JiraHttpError && error.message === 'Jira GET /rest/api/3/myself failed with 503: Down; jql: bad');
      assert.equal(requests.length, jiraMaxAttempts);
    });

    it('R18: 5xx on a comment POST is deliveryUnknown, never retried — the comment may exist already', async () => {
      respondWith({ status: 502, body: json({ errorMessages: ['Bad gateway'] }) }, { status: 201, body: json({ id: 'second-comment' }) });
      const result = await createClient().addComment('PROJ-7', commentBody);
      assert.equal(result.outcome, 'deliveryUnknown');
      assert.match(result.outcome === 'deliveryUnknown' ? result.reason : '', /outcome unknown — 502: Bad gateway/);
      assert.equal(requests.length, 1);
      assert.deepEqual(sleeps, []);
    });

    it('R18: a 2xx whose body does not name the comment is deliveryUnknown', async () => {
      respondWith({ status: 201, body: '<html>proxy</html>' });
      assert.deepEqual(await createClient().addComment('PROJ-7', commentBody), {
        outcome: 'deliveryUnknown',
        reason: 'Jira POST /rest/api/3/issue/PROJ-7/comment: the response is not JSON',
      });
    });

    it('R18: a comment POST that failed before anything was sent is an error, not unknown, and not retried', async () => {
      let calls = 0;
      const fetchImpl: typeof fetch = async () => {
        calls += 1;
        throw createRefusedFetchError();
      };
      await assert.rejects(createClient({ fetchImpl }).addComment('PROJ-7', commentBody), (error: Error) =>
        error instanceof JiraHttpError && error.status === 0 && /ECONNREFUSED/.test(error.message));
      assert.equal(calls, 1);
    });

    it('R18: a 4xx on a comment POST is an error — Jira refused it', async () => {
      respondWith({ status: 400, body: json({ errors: { comment: 'Comment body is too long' } }) });
      await assert.rejects(createClient().addComment('PROJ-7', commentBody), (error: Error) =>
        error instanceof JiraHttpError && error.status === 400 && /too long/.test(error.message));
    });

    it('a timeout on a read is retried; on a comment POST it is deliveryUnknown at once (R18)', async () => {
      respondWith({ status: 200, isHanging: true }, { status: 200, body: json({ accountId: 'a' }) });
      await createClient({ timeoutMs: 100 }).getMyself();
      assert.equal(requests.length, 2);
      assert.deepEqual(sleeps, [jiraBackoffMs[0]]);

      requests = [];
      respondWith({ status: 201, isHanging: true }, { status: 201, body: json({ id: 'second-comment' }) });
      assert.equal((await createClient({ timeoutMs: 100 }).addComment('PROJ-7', commentBody)).outcome, 'deliveryUnknown');
      assert.equal(requests.length, 1);
    });

    it('a connection dropped while the body streams: a read retries, a comment POST is deliveryUnknown (R18)', async () => {
      respondWith({ status: 200, isBodyCut: true }, { status: 200, body: json({ accountId: 'a' }) });
      assert.deepEqual(await createClient().getMyself(), { accountId: 'a' });
      assert.equal(requests.length, 2);

      requests = [];
      respondWith({ status: 201, isBodyCut: true }, { status: 201, body: json({ id: 'second-comment' }) });
      assert.equal((await createClient().addComment('PROJ-7', commentBody)).outcome, 'deliveryUnknown');
      assert.equal(requests.length, 1);
    });

    it('the backoff carries jitter: up to half again, from the random source', async () => {
      respondWith({ status: 503 }, { status: 503 }, { status: 200, body: json({ accountId: 'a' }) });
      await createClient({ randomImpl: () => 0.5 }).getMyself();
      assert.deepEqual(sleeps, jiraBackoffMs.map((ms) => ms * (1 + jiraBackoffJitterRatio * 0.5)));
    });

    it('a network failure on a read is retried', async () => {
      let calls = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        calls += 1;
        if (calls === 1) throw new TypeError('fetch failed');
        return fetch(input, init);
      };
      respondWith({ status: 200, body: json({ accountId: 'a' }) });
      await createClient({ fetchImpl }).getMyself();
      assert.equal(calls, 2);
    });

    it('a refused connection names its cause, not only "fetch failed"', async () => {
      const closedServer = http.createServer();
      await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
      const address: AddressInfo | string | null = closedServer.address();
      assert.ok(address !== null && typeof address === 'object');
      await new Promise<void>((resolve) => closedServer.close(() => resolve()));
      const client = createJiraClient({ baseUrl: `http://127.0.0.1:${address.port}`, email, apiToken, sleepImpl: async () => {} });
      await assert.rejects(client.getMyself(), (error: Error) =>
        error instanceof JiraHttpError && error.status === 0 && /^Jira GET \/rest\/api\/3\/myself failed: fetch failed \(.*ECONNREFUSED/.test(error.message)
        && !error.message.includes(apiToken));
    });

    for (const status of [401, 403]) {
      it(`${status} is a JiraAuthError, never retried, never carrying the token`, async () => {
        respondWith({ status }, { status: 200, body: json({ accountId: 'a' }) });
        await assert.rejects(createClient().getMyself(), (error: Error) =>
          error instanceof JiraAuthError && error.status === status && !error.message.includes(apiToken));
        assert.equal(requests.length, 1);
      });
    }

    it('another 4xx is thrown at once with Jira\'s messages', async () => {
      respondWith({ status: 400, body: json({ errorMessages: ['The value \'X\' does not exist for the field \'project\'.'] }) });
      await assert.rejects(createClient().searchIssues({ jql: 'project = X', fields: [], isChangelogExpanded: false, maxResults: 1 }), (error: Error) =>
        error instanceof JiraHttpError && error.status === 400 && /does not exist/.test(error.message));
      assert.equal(requests.length, 1);
    });
  });
});
