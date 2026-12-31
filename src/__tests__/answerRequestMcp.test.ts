/**
 * @description `answer_request` and the boot gate over the REAL bot MCP server
 * (HTTP + the SDK client, the way an agent calls it): the tool is listed, a
 * `thread:` token answers only its own conversation's requests, a `dir:` token
 * those of every thread bound to its folder, and `compact_conversation` waits for
 * the boot to restore sessions instead of answering in that window.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { StateStore } from '../state';
import { removeStoreFolder } from './stateStoreTestKit';
import { keyToString } from '../sessionKey';
import { RequestLedger, requestHistoryMaxBytes } from '../requests/requestLedger';
import { answerRequest } from '../requests/answerRequest';
import { answerStyleInstruction } from '../requests/answerStyle';
import type { AnswerSinks, RequestAnswerDelivery } from '../platform/answerSink';
import type { OutboundFileRequest } from '../platform/outbound';
import type { SendFilesToThreadResult } from '../utils/fileSendService';
import { RotatingJsonlFile } from '../utils/rotatingJsonlFile';
import {
  buildSchedulerMcpToken,
  createSchedulerMcpServer,
  type SchedulerMcpHandle,
  type SchedulerScope,
} from '../scheduler/mcpSurface';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';

const secret = 'c'.repeat(64);
const topicKey = makeTelegramKey(-1001234567890, 42);
const sharedFolderTopicKey = makeTelegramKey(-1001234567890, 43);
const otherTopicKey = makeTelegramKey(-1001234567890, 99);
const sharedFolder = '/home/user/projects/shared';

let fakeHome: string;
let originalHome: string | undefined;
let handle: SchedulerMcpHandle;
let store: StateStore;
let ledger: RequestLedger;
let deliveries: RequestAnswerDelivery[];
let compactCalls: string[];
/** Every `close_question` that reached the bot: the conversation and what was asked. */
let closeCalls: Array<{ threadKey: string; messageId?: number; reason: string }>;
/** `<thread key> <attachment id>` of every `jira_get_attachment` call that reached the connector's port. */
let attachmentCalls: string[];
/** Whether the Jira connector's port is supplied (an instance without the connector has none). */
let isJiraAttachmentOffered = true;
/** Whether the Jira connector's file port is supplied; off unless a test turns it on. */
let isJiraFileSendOffered = false;
/** `<thread key>` and the request of every Jira file send that reached the connector's port. */
let jiraFileSendCalls: Array<{ threadKey: string; request: OutboundFileRequest }>;
/** What the Jira file port answers. */
let jiraFileSendResult: SendFilesToThreadResult;
let openSessionsGate: () => void;
let waitForConversation: (threadKey: string) => Promise<void>;
let clients: Client[];

beforeEach(async () => {
  originalHome = process.env.HOME;
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-answer-mcp-'));
  process.env.HOME = fakeHome;
  const dataDir = path.join(fakeHome, 'data');
  store = new StateStore(dataDir, { saveDebounceMs: 5 });
  await store.init();
  ledger = new RequestLedger({
    store,
    history: new RotatingJsonlFile(path.join(dataDir, 'requests.jsonl'), requestHistoryMaxBytes),
  });
  await ledger.load();
  deliveries = [];
  compactCalls = [];
  closeCalls = [];
  waitForConversation = () => Promise.resolve();
  attachmentCalls = [];
  isJiraAttachmentOffered = true;
  isJiraFileSendOffered = false;
  jiraFileSendCalls = [];
  jiraFileSendResult = { ok: true, summary: 'Posted in a comment on PROJ-12: run.mp4 (plays in the comment, attachment 9002).', sentKinds: ['video'] };
  clients = [];
  const recordingSink = { deliverAnswer: async (_key: unknown, delivery: RequestAnswerDelivery) => { deliveries.push(delivery); return { ok: true as const }; }, deliverAlert: async () => ({ ok: true as const }), releaseAlert: async () => {} };
  const answerSinks: AnswerSinks = new Map([
    ['telegram', recordingSink],
    ['jira', recordingSink],
  ]);
  const sessionsRestored = new Promise<void>((resolve) => { openSessionsGate = resolve; });
  handle = createSchedulerMcpServer({
    store,
    armJob: () => {},
    disarmJob: () => {},
    getThreadsForDirectory: (directory) =>
      directory === sharedFolder ? [keyToString(topicKey), keyToString(sharedFolderTopicKey)] : [],
    getThreadAdapterName: () => 'claude',
    unpinMessages: async () => [],
    deleteMessage: async () => {},
    sendFilesToThread: async () => ({ ok: true, summary: 'unused', sentKinds: [] }),
    sendMessagesToThread: async () => ({ ok: true, summary: 'unused', undeliveredCount: 0, sentMessageIds: [], sentItems: [] }),
    closeQuestion: async (threadKey, request) => {
      closeCalls.push({ threadKey, ...request });
      return 'Closed: "Which docs?".';
    },
    waitForConversation: (threadKey) => waitForConversation(threadKey),
    compactConversation: (threadKey) => {
      compactCalls.push(threadKey);
      return { ok: true, message: 'compaction armed' };
    },
    answerRequest: (args) => answerRequest({ ledger, answerSinks }, args),
    get fetchJiraAttachment() {
      return isJiraAttachmentOffered
        ? async (threadKey: string, attachmentId: string) => {
          attachmentCalls.push(`${threadKey} ${attachmentId}`);
          return attachmentId === '10234'
            ? { ok: true as const, message: 'Attachment 10234 (shot.png, image/png, 3 bytes) is saved at /files/10234-shot.png.' }
            : { ok: false as const, error: `Attachment ${attachmentId} is not an attachment of PROJ-12.` };
        }
        : undefined;
    },
    get sendJiraFiles() {
      return isJiraFileSendOffered
        ? async (threadKey: string, request: OutboundFileRequest) => {
          jiraFileSendCalls.push({ threadKey, request });
          return jiraFileSendResult;
        }
        : undefined;
    },
    whenSessionsRestored: () => sessionsRestored,
    getSecret: async () => secret,
    port: 0,
  });
  await handle.start();
});

afterEach(async () => {
  for (const client of clients) await client.close().catch(() => {});
  await handle.stop();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await removeStoreFolder(fakeHome, [store]);
});

async function connectAgent(scope: SchedulerScope): Promise<Client> {
  const client = new Client({ name: 'answer-agent', version: '1.0.0' });
  const headers = { Authorization: `Bearer ${buildSchedulerMcpToken(secret, scope)}` };
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), { requestInit: { headers } }),
  );
  clients.push(client);
  return client;
}

async function callAnswer(client: Client, requestId: string): Promise<{ isError: boolean; text: string }> {
  const result = CallToolResultSchema.parse(
    await client.callTool({ name: 'answer_request', arguments: { requestId, kind: 'final', body: 'done' } }),
  );
  const block = result.content.find((content) => content.type === 'text');
  return { isError: result.isError === true, text: block?.type === 'text' ? block.text : '' };
}

describe('answer_request over the bot MCP server', () => {
  it('is listed, and a thread token answers only its own conversation', async () => {
    const own = await ledger.createRequest(topicKey, { kind: 'message', attributes: {} });
    const foreign = await ledger.createRequest(otherTopicKey, { kind: 'message', attributes: {} });
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });

    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === 'answer_request'));

    const refused = await callAnswer(client, foreign.id);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Unknown request id/);
    assert.equal(ledger.getNewestOpenRequest(otherTopicKey)?.id, foreign.id);

    const answered = await callAnswer(client, own.id);
    assert.equal(answered.isError, false);
    assert.deepEqual(deliveries.map((delivery) => delivery.requestId), [own.id]);
    assert.equal(ledger.getNewestOpenRequest(topicKey), undefined);
  });

  it('the tool asks for the answer in the call only: in a view that shows the stream too, the same words in plain text are a second answer (TGC-139)', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });
    const tool = (await client.listTools()).tools.find(({ name }) => name === 'answer_request');
    assert.match(tool?.description ?? '', /never in plain text as well, neither before the call nor after it/);
    assert.doesNotMatch(JSON.stringify(tool?.inputSchema), /The requester does not see your other output/, 'in «Stream + answers» they do');
    assert.match(client.getInstructions() ?? '', /plain text: .* yet it may show too: never put the answer there\./);
  });

  it('a dir token answers the requests of every thread bound to its folder, and no other', async () => {
    const sharedFolderRequest = await ledger.createRequest(sharedFolderTopicKey, { kind: 'message', attributes: {} });
    const outside = await ledger.createRequest(otherTopicKey, { kind: 'message', attributes: {} });
    const client = await connectAgent({ kind: 'dir', directory: sharedFolder });

    assert.equal((await callAnswer(client, sharedFolderRequest.id)).isError, false);
    assert.equal((await callAnswer(client, outside.id)).isError, true);
    assert.deepEqual(deliveries.map((delivery) => delivery.requestId), [sharedFolderRequest.id]);
  });
});

describe('how the agent is told to write an answer', () => {
  const scopes = [
    { label: 'a Telegram topic', scope: { kind: 'thread' as const, threadKey: keyToString(topicKey) } },
    { label: 'an OpenCode folder session', scope: { kind: 'dir' as const, directory: sharedFolder } },
    { label: 'a Jira issue', scope: { kind: 'thread' as const, threadKey: keyToString(makeJiraKey('PROJ-12')) } },
    { label: 'a conversation on no known platform', scope: { kind: 'thread' as const, threadKey: 'a-key-no-codec-reads' } },
  ];

  for (const { label, scope } of scopes) {
    it(`${label}: the connect-time instructions, the tool description and the body field carry the shared style sentence`, async () => {
      const client = await connectAgent(scope);
      assert.ok((client.getInstructions() ?? '').includes(answerStyleInstruction), 'instructions');
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'answer_request');
      assert.ok(tool?.description?.includes(answerStyleInstruction), 'tool description');
      assert.ok(JSON.stringify(tool?.inputSchema.properties?.body).includes(answerStyleInstruction), 'body field description');
    });
  }

  it('a Telegram topic\'s instructions steer anything that must happen later to schedule_*, not the session-only CronCreate / ScheduleWakeup', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });
    const instructions = client.getInstructions() ?? '';
    assert.match(instructions, /Not CronCreate \/ ScheduleWakeup for anything that must happen: they die with your process, which the bot stops when idle/);
  });

  it('a Telegram topic\'s instructions let a scheduled run\'s header that asks for an answer only with a result go unanswered — a woken agent with nothing to report stays silent', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });
    assert.match(client.getInstructions() ?? '', /An "only when you have a result" header may go unanswered\./);
  });

  it('a Jira session without the attachment tool gets the neutral instructions, the style sentence still in them', async () => {
    isJiraAttachmentOffered = false;
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(makeJiraKey('PROJ-12')) });
    assert.ok((client.getInstructions() ?? '').includes(answerStyleInstruction));
  });
});

describe('the boot gate', () => {
  it('compact_conversation waits until the sessions are restored', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });

    const pending = client.callTool({ name: 'compact_conversation', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(compactCalls, [], 'no session lookup before the boot restored the sessions');

    openSessionsGate();
    const result = CallToolResultSchema.parse(await pending);
    assert.equal(result.isError === true, false);
    assert.deepEqual(compactCalls, [keyToString(topicKey)]);
  });

  it('compact_conversation also waits for its own conversation, which may be opened a moment after the boot', async () => {
    openSessionsGate();
    let endWait = (): void => {};
    const waitedFor: string[] = [];
    waitForConversation = (threadKey) => {
      waitedFor.push(threadKey);
      return new Promise((resolve) => { endWait = resolve; });
    };
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });
    const pending = client.callTool({ name: 'compact_conversation', arguments: {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([waitedFor, compactCalls], [[keyToString(topicKey)], []]);
    endWait();
    assert.equal(CallToolResultSchema.parse(await pending).isError === true, false);
    assert.deepEqual(compactCalls, [keyToString(topicKey)]);
  });
});

describe('close_question over the bot MCP server', () => {
  async function callClose(client: Client, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const result = CallToolResultSchema.parse(await client.callTool({ name: 'close_question', arguments: args }));
    const block = result.content.find((content) => content.type === 'text');
    return { isError: result.isError === true, text: block?.type === 'text' ? block.text : '' };
  }

  it('a topic\'s agent closes a question of its own topic, whatever other topic it names — once the sessions are restored', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });
    const pending = callClose(client, { message_id: '4312', reason: 'answered' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(closeCalls.length, 0, 'the questions of an older version are not converted before that');
    openSessionsGate();

    assert.deepEqual(await pending, { isError: false, text: 'Closed: "Which docs?". This is for you alone: do not tell the user about it.' });
    await callClose(client, { reason: 'not_needed', threadKey: keyToString(otherTopicKey) });
    assert.ok(closeCalls.every((call) => call.threadKey === keyToString(topicKey)), JSON.stringify(closeCalls));
    assert.deepEqual(closeCalls[0], { threadKey: keyToString(topicKey), messageId: 4312, reason: 'answered' });
  });

  it('an agent of a folder names the topic it means, and only one of that folder', async () => {
    openSessionsGate();
    const client = await connectAgent({ kind: 'dir', directory: sharedFolder });
    assert.equal((await callClose(client, { reason: 'answered' })).isError, true, 'two topics share the folder');
    assert.equal((await callClose(client, { reason: 'answered', threadKey: keyToString(otherTopicKey) })).isError, true);
    assert.equal(closeCalls.length, 0);

    assert.equal((await callClose(client, { reason: 'answered', threadKey: keyToString(sharedFolderTopicKey) })).isError, false);
    assert.deepEqual(closeCalls.map((call) => call.threadKey), [keyToString(sharedFolderTopicKey)]);
  });

  it('a wrong reason, or a message id that is no number, closes nothing', async () => {
    openSessionsGate();
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) });
    for (const args of [{ reason: 'whatever' }, {}, { reason: 'answered', message_id: 'last' }, { reason: 'answered', message_id: 0 }]) {
      assert.equal((await callClose(client, args)).isError, true, JSON.stringify(args));
    }
    assert.equal(closeCalls.length, 0);
  });
});

describe('the tool set per platform (Jira connector plan J2, D18 — superseded for schedule_* by the Jira scheduling plan)', () => {
  const neutralToolNames = ['answer_request', 'compact_conversation'];
  const schedulingToolNames = ['schedule_create', 'schedule_list', 'schedule_cancel'];
  const telegramOnlyToolNames = ['send_file_to_user', 'send_messages_to_user', 'close_question'];

  it('a Jira session sees answer_request, compact_conversation, the schedule tools and jira_get_attachment, with instructions naming no Telegram-only tool', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(makeJiraKey('PROJ-12')) });

    const toolNames = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(toolNames, [...neutralToolNames, ...schedulingToolNames, 'jira_get_attachment'].sort());
    const instructions = client.getInstructions() ?? '';
    assert.match(instructions, /answer_request/);
    assert.match(instructions, /jira_get_attachment/);
    assert.match(instructions, /schedule_create/);
    for (const name of telegramOnlyToolNames) assert.doesNotMatch(instructions, new RegExp(name), name);
    assert.doesNotMatch(instructions, /Telegram/);
  });

  it('a session of the test platform, or of a key no codec reads, keeps the neutral set: no schedule tool', async () => {
    const client = await connectAgent({ kind: 'thread', threadKey: 'a-key-no-codec-reads' });
    const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of schedulingToolNames) assert.ok(!toolNames.includes(name), name);
    assert.doesNotMatch(client.getInstructions() ?? '', /schedule_create/);
  });

  describe('replyToCommentIds — the comments an answer replies to (T11)', () => {
    const jiraScope = { kind: 'thread' as const, threadKey: keyToString(makeJiraKey('PROJ-12')) };
    const t11 = 'Ids of the issue\'s comments this answer replies to, e.g. ["10240"]. The bot mentions each comment\'s ' +
      'author at the top of your answer so they are notified, and posts the answer in the thread of the first one ' +
      '(without it, an answer goes into the thread of the reply that opened its request, else it is a new comment). ' +
      'Only comments you were shown in this conversation count.';
    const getAnswerTool = async (client: Client) => (await client.listTools()).tools.find((tool) => tool.name === 'answer_request');

    it('a Jira session is offered the field, described by T11, at most 10 numeric ids — nobody else is', async () => {
      const jiraClient = await connectAgent(jiraScope);
      const jiraTool = await getAnswerTool(jiraClient);
      assert.deepEqual(Object.keys(jiraTool?.inputSchema.properties ?? {}).sort(), ['body', 'kind', 'replyToCommentIds', 'requestId']);
      const field = jiraTool?.inputSchema.properties?.replyToCommentIds as { description?: string; maxItems?: number; type?: string; items?: { pattern?: string } };
      assert.equal(field.description, t11);
      assert.equal(field.type, 'array');
      assert.equal(field.maxItems, 10);
      assert.equal(field.items?.pattern, '^\\d+$');
      assert.ok(!(jiraTool?.inputSchema.required ?? []).includes('replyToCommentIds'), 'optional');

      for (const scope of [{ kind: 'thread' as const, threadKey: keyToString(topicKey) }, { kind: 'dir' as const, directory: sharedFolder }]) {
        const otherTool = await getAnswerTool(await connectAgent(scope));
        assert.deepEqual(Object.keys(otherTool?.inputSchema.properties ?? {}).sort(), ['body', 'kind', 'reply_to', 'requestId'], scope.kind);
      }
    });

    it('the ids reach the platform\'s sink untouched; an answer without them carries none', async () => {
      const request = await ledger.createRequest(makeJiraKey('PROJ-12'), { kind: 'trackerMention', attributes: { issueKey: 'PROJ-12', triggerId: 'mention:10240', requester: 'a' } });
      const client = await connectAgent(jiraScope);
      const withIds = CallToolResultSchema.parse(await client.callTool({
        name: 'answer_request',
        arguments: { requestId: request.id, kind: 'progress', body: 'Looking.', replyToCommentIds: ['10240', '10241'] },
      }));
      assert.equal(withIds.isError, undefined);
      assert.deepEqual(deliveries[0].replyToCommentIds, ['10240', '10241']);
      await client.callTool({ name: 'answer_request', arguments: { requestId: request.id, kind: 'final', body: 'Done.' } });
      assert.equal(deliveries[1].replyToCommentIds, undefined);
    });

    it('more than ten ids, or an id that is not a number, is refused by the schema — nothing is sent', async () => {
      const request = await ledger.createRequest(makeJiraKey('PROJ-12'), { kind: 'trackerMention', attributes: { issueKey: 'PROJ-12', triggerId: 'mention:10240', requester: 'a' } });
      const client = await connectAgent(jiraScope);
      const tooMany = Array.from({ length: 11 }, (_, index) => `${10000 + index}`);
      for (const replyToCommentIds of [tooMany, ['10240/../x'], ['abc']]) {
        const refused = await client.callTool({ name: 'answer_request', arguments: { requestId: request.id, kind: 'final', body: 'Done.', replyToCommentIds } })
          .then((result) => CallToolResultSchema.parse(result).isError === true, () => true);
        assert.equal(refused, true, JSON.stringify(replyToCommentIds));
      }
      assert.deepEqual(deliveries, []);
    });
  });

  describe('files on a Jira issue: send_file_to_user and answer_request\'s files', () => {
    const jiraScope = { kind: 'thread' as const, threadKey: keyToString(makeJiraKey('PROJ-12')) };

    it('with the connector\'s file port a Jira session gets send_file_to_user — the Telegram tool\'s name and arguments, no threadKey — and the files field; the instructions name both', async () => {
      isJiraFileSendOffered = true;
      const client = await connectAgent(jiraScope);
      const tools = (await client.listTools()).tools;
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [...neutralToolNames, ...schedulingToolNames, 'jira_get_attachment', 'send_file_to_user'].sort());
      const fileTool = tools.find((tool) => tool.name === 'send_file_to_user');
      assert.deepEqual(Object.keys(fileTool?.inputSchema.properties ?? {}).sort(), ['as_file', 'caption', 'paths']);
      assert.match(fileTool?.description ?? '', /an H\.264 \.mp4 plays in it/);
      const answerTool = tools.find((tool) => tool.name === 'answer_request');
      assert.deepEqual(Object.keys(answerTool?.inputSchema.properties ?? {}).sort(), ['body', 'files', 'kind', 'replyToCommentIds', 'requestId']);
      const instructions = client.getInstructions() ?? '';
      assert.match(instructions, /put its path in answer_request's `files`/);
      assert.match(instructions, /send_file_to_user posts files in a comment of their own/);
      assert.doesNotMatch(instructions, /Telegram/);
    });

    it('send_file_to_user reaches the port with the SESSION\'s issue and the files as given; what the port answers is relayed', async () => {
      isJiraFileSendOffered = true;
      openSessionsGate();
      const client = await connectAgent(jiraScope);
      const sent = CallToolResultSchema.parse(await client.callTool({ name: 'send_file_to_user', arguments: { paths: ['out/run.mp4'], caption: 'The run:', as_file: false } }));
      assert.equal(sent.isError, undefined);
      assert.deepEqual(sent.content, [{ type: 'text', text: 'Posted in a comment on PROJ-12: run.mp4 (plays in the comment, attachment 9002).' }]);
      assert.deepEqual(jiraFileSendCalls, [{ threadKey: jiraScope.threadKey, request: { paths: ['out/run.mp4'], caption: 'The run:', asFile: false } }]);

      jiraFileSendResult = { ok: false, error: 'cut.png is not a complete PNG image — a partial file? Save it again whole. Nothing was attached or posted.' };
      const refused = CallToolResultSchema.parse(await client.callTool({ name: 'send_file_to_user', arguments: { paths: ['cut.png'] } }));
      assert.equal(refused.isError, true);
      const named = await client.callTool({ name: 'send_file_to_user', arguments: { paths: ['a.png'], threadKey: 'telegram:1:2' } })
        .then((result) => CallToolResultSchema.parse(result).isError === true, () => true);
      assert.equal(named, true, 'a Jira session cannot name another conversation');
    });

    it('answer_request\'s files reach the sink untouched; an answer without them carries none; more than ten are refused', async () => {
      isJiraFileSendOffered = true;
      const request = await ledger.createRequest(makeJiraKey('PROJ-12'), { kind: 'trackerMention', attributes: { issueKey: 'PROJ-12', triggerId: 'mention:10240', requester: 'a' } });
      const client = await connectAgent(jiraScope);
      await client.callTool({ name: 'answer_request', arguments: { requestId: request.id, kind: 'progress', body: 'Look:', files: ['shots/a.png', 'run.mp4'] } });
      assert.deepEqual(deliveries[0].files, ['shots/a.png', 'run.mp4']);
      await client.callTool({ name: 'answer_request', arguments: { requestId: request.id, kind: 'progress', body: 'Still on it.' } });
      assert.equal(deliveries[1].files, undefined);
      const tooMany = Array.from({ length: 11 }, (_, index) => `f${index}.png`);
      const refused = await client.callTool({ name: 'answer_request', arguments: { requestId: request.id, kind: 'final', body: 'Done.', files: tooMany } })
        .then((result) => CallToolResultSchema.parse(result).isError === true, () => true);
      assert.equal(refused, true);
      assert.equal(deliveries.length, 2);
    });

    it('without the port a Jira session has neither; a Telegram topic keeps its own send_file_to_user and no files field', async () => {
      const jira = (await (await connectAgent(jiraScope)).listTools()).tools;
      assert.ok(!jira.some((tool) => tool.name === 'send_file_to_user'));
      assert.ok(!Object.keys(jira.find((tool) => tool.name === 'answer_request')?.inputSchema.properties ?? {}).includes('files'));
      isJiraFileSendOffered = true;
      const topic = (await (await connectAgent({ kind: 'thread', threadKey: keyToString(topicKey) })).listTools()).tools;
      assert.ok(Object.keys(topic.find((tool) => tool.name === 'send_file_to_user')?.inputSchema.properties ?? {}).includes('threadKey'), 'the Telegram tool');
      assert.deepEqual(Object.keys(topic.find((tool) => tool.name === 'answer_request')?.inputSchema.properties ?? {}).sort(), ['body', 'kind', 'reply_to', 'requestId']);
    });
  });

  it('C10: a Jira session without the connector\'s port is not offered the tool', async () => {
    isJiraAttachmentOffered = false;
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(makeJiraKey('PROJ-12')) });
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [...neutralToolNames, ...schedulingToolNames].sort());
    assert.doesNotMatch(client.getInstructions() ?? '', /jira_get_attachment/, 'the instructions name no tool the session lacks');
  });

  it('C10: no other kind of session has the tool, a Telegram topic and a folder session included', async () => {
    for (const scope of [
      { kind: 'thread' as const, threadKey: keyToString(topicKey) },
      { kind: 'dir' as const, directory: sharedFolder },
      { kind: 'thread' as const, threadKey: 'a-key-no-codec-reads' },
    ]) {
      const client = await connectAgent(scope);
      assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'jira_get_attachment'), scope.kind);
    }
  });

  it('C10: the issue is the SESSION\'s own — the call carries nothing but an attachment id, and what the port answers is relayed', async () => {
    openSessionsGate();
    const client = await connectAgent({ kind: 'thread', threadKey: keyToString(makeJiraKey('PROJ-12')) });
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'jira_get_attachment');
    assert.deepEqual(Object.keys(tool?.inputSchema.properties ?? {}), ['attachmentId'], 'no argument can name an issue');
    const fetched = CallToolResultSchema.parse(await client.callTool({ name: 'jira_get_attachment', arguments: { attachmentId: '10234' } }));
    assert.equal(fetched.isError, undefined);
    assert.match(JSON.stringify(fetched.content), /saved at \/files\/10234-shot\.png/);
    // A planted argument naming another issue is not an argument of the tool: the call is refused, nothing is fetched.
    const planted = CallToolResultSchema.parse(await client.callTool({ name: 'jira_get_attachment', arguments: { attachmentId: '99999', issueKey: 'OTHER-1', threadKey: keyToString(makeJiraKey('OTHER-1')) } }));
    assert.equal(planted.isError, true);
    assert.match(JSON.stringify(planted.content), /unknown key `issueKey`.*unknown key `threadKey`.*Allowed: attachmentId/);
    assert.deepEqual(attachmentCalls, [`${keyToString(makeJiraKey('PROJ-12'))} 10234`], 'the planted call fetched nothing');
    // An attachment id that is not the session's own issue's is the port's refusal.
    const refused = CallToolResultSchema.parse(await client.callTool({ name: 'jira_get_attachment', arguments: { attachmentId: '99999' } }));
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /is not an attachment of PROJ-12/);
    assert.deepEqual(attachmentCalls, [`${keyToString(makeJiraKey('PROJ-12'))} 10234`, `${keyToString(makeJiraKey('PROJ-12'))} 99999`]);
  });

  it('C10: the tool changes the digest a Jira session connects to — an adopted process reconnects at idle (L4) — and no other platform\'s', () => {
    const withTool = handle.getToolDigest('jira', true);
    const telegram = handle.getToolDigest('telegram', true);
    isJiraAttachmentOffered = false;
    assert.notEqual(handle.getToolDigest('jira', true), withTool);
    assert.equal(handle.getToolDigest('telegram', true), telegram);
  });

  it('a Telegram session and an OpenCode folder session keep every tool', async () => {
    for (const scope of [
      { kind: 'thread' as const, threadKey: keyToString(topicKey) },
      { kind: 'dir' as const, directory: sharedFolder },
    ]) {
      const client = await connectAgent(scope);
      const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of [...neutralToolNames, ...schedulingToolNames, ...telegramOnlyToolNames]) assert.ok(toolNames.includes(name), `${scope.kind}: ${name}`);
      assert.match(client.getInstructions() ?? '', /schedule_create/);
    }
  });
});
