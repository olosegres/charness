/**
 * @description The bot MCP tools take CLOSED input over the REAL server (HTTP + the SDK client, the way an agent calls
 * them). An agent that writes `filePath` instead of `path` used to have the key dropped silently — the images never
 * arrived and the tool still said "Delivered 3 messages". Now an unknown key, at the top of a call or inside a nested
 * item, is a tool error that names the key, hints at the nearest allowed one and lists the allowed ones; no tool body
 * runs. Also covered: a wrong value inside an item is named, a call with too many elements is refused (an array sent as a JSON string too), an empty item is refused, and
 * the success summary says what was actually sent, per kind.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { StateStore } from '../state';
import { keyToString } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import { makeTestKey, registerTestSessionKeyCodec } from '../connectors/test/sessionKeyCodec';
import { sendEndTurnConfirmation } from '../scheduler/sentReplyRule';
import { splitMessage } from '../connectors/telegram/messageSplit';
import {
  buildSchedulerMcpToken,
  createSchedulerMcpServer,
  maxToolInputElements,
  type SchedulerMcpDeps,
  type SchedulerMcpHandle,
  type SchedulerScope,
} from '../scheduler/mcpSurface';
import { createSendFilesToThread } from '../utils/fileSendService';
import { createSendMessagesToThread, maxDiscreteMessages } from '../utils/messageSendService';
import { createFileSendTestRecorderGateway, type RecordedFileSendGatewayCall } from './fileSendTestRecorder';
import { createPngBytes } from './imageFixtures';
import { postAtOnce } from './postAtOnce';
import { removeStoreFolder } from './stateStoreTestKit';

const secret = 'c'.repeat(64);
const telegramThreadKey = keyToString(makeTelegramKey(-1001111111111, 11));
const jiraThreadKey = keyToString(makeJiraKey('PROJ-12'));
const maxMessageLength = 4096;
const unknownKeyProbe = 'definitelyNotAKey';
/** A message the topic's record does not hold, and one that is on it but was deleted since. */
const foreignMessageId = 999;
const deletedMessageId = 404;
/** Texts the fake send ends on without an answer and with a refusal. */
const unansweredChunk = 'no answer';
const refusedChunk = 'refused';
const recorderMessageIds = {
  singleMessageIds: { sendPhoto: 501, sendAnimation: 502, sendVideo: 503, sendDocument: 504 },
  albumMessageIds: [601, 602],
};

/** The slice of a JSON Schema this test walks: object nodes and the places a nested object can sit. */
interface JsonSchemaNode {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  additionalProperties?: boolean | JsonSchemaNode;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
}

interface Fixture {
  handle: SchedulerMcpHandle;
  /** Every tool body that ran (the stubs record themselves); the real send services are read through the two lists below. */
  toolBodyCalls: string[];
  sentTextChunks: string[];
  /** The message each text send was asked to reply to, in order. */
  sentReplyTargets: Array<number | undefined>;
  /** What `answer_request` was called with. */
  answerRequestCalls: Parameters<SchedulerMcpDeps['answerRequest']>[0][];
  fileGatewayCalls: Array<RecordedFileSendGatewayCall<string>>;
  /** What the server logged through its injected diagnostic logger. */
  diagnosticLines: string[];
  boundDir: string;
}

let fakeHome: string;
let store: StateStore;
let fixture: Fixture;
let clients: Client[];

async function startFixture(): Promise<Fixture> {
  const dataDir = path.join(fakeHome, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  store = new StateStore(dataDir, { saveDebounceMs: 5 });
  await store.init();
  const boundDir = path.join(fakeHome, 'bound-project');
  fs.mkdirSync(boundDir);
  const toolBodyCalls: string[] = [];
  const sentTextChunks: string[] = [];
  const sentReplyTargets: Array<number | undefined> = [];
  const answerRequestCalls: Fixture['answerRequestCalls'] = [];
  const fileGatewayCalls: Array<RecordedFileSendGatewayCall<string>> = [];
  const diagnosticLines: string[] = [];
  const sendFilesToThread = createSendFilesToThread<string>({
    resolveTargetAndWorkDir: (threadKey) => ({ ok: true, target: threadKey, workDir: boundDir }),
    gateway: createFileSendTestRecorderGateway(fileGatewayCalls, recorderMessageIds),
    recordMessageIds: async () => {},
  });
  const sendMessagesToThread = createSendMessagesToThread<string>({
    resolveTarget: (threadKey) => ({ ok: true, target: threadKey }),
    sendChunk: async (_target, chunk, _signal, replyToMessageId) => {
      sentTextChunks.push(chunk);
      sentReplyTargets.push(replyToMessageId);
      if (chunk === unansweredChunk) return { kind: 'unknown', reason: 'no answer' };
      if (chunk === refusedChunk) return { kind: 'failed', isRetryable: false, reason: 'refused' };
      return { kind: 'sent', messageId: 700 + sentTextChunks.length, ...(replyToMessageId === deletedMessageId ? { isReplyLost: true } : {}) };
    },
    sendFiles: sendFilesToThread,
    splitMessage,
    maxMessageLength,
    measureRendered: (chunk) => chunk.length,
    postInTurn: postAtOnce,
    checkIsAgentMessage: (_target, messageId) => messageId !== foreignMessageId,
    recordAgentMessages: async () => {},
  });
  const deps: SchedulerMcpDeps = {
    store,
    armJob: () => {
      toolBodyCalls.push('armJob');
    },
    disarmJob: () => {
      toolBodyCalls.push('disarmJob');
    },
    getThreadsForDirectory: () => [],
    getThreadAdapterName: () => 'claude',
    unpinMessages: async () => [],
    deleteMessage: async () => {},
    sendFilesToThread: (threadKey, options) => {
      toolBodyCalls.push('sendFilesToThread');
      return sendFilesToThread(threadKey, options);
    },
    sendMessagesToThread: (threadKey, options) => {
      toolBodyCalls.push('sendMessagesToThread');
      return sendMessagesToThread(threadKey, options);
    },
    closeQuestion: async () => 'unused',
    compactConversation: () => {
      toolBodyCalls.push('compactConversation');
      return { ok: true, message: 'armed' };
    },
    fetchJiraAttachment: async () => {
      toolBodyCalls.push('fetchJiraAttachment');
      return { ok: true, message: 'saved' };
    },
    listClaudeProfiles: async () => {
      toolBodyCalls.push('listClaudeProfiles');
      throw new Error('unused');
    },
    todos: {
      update: async () => {
        toolBodyCalls.push('todoUpdate');
        return { ok: true, message: 'updated' };
      },
      read: async () => {
        toolBodyCalls.push('todoRead');
        return { ok: true, message: 'list' };
      },
    },
    answerRequest: async (args) => {
      toolBodyCalls.push('answerRequest');
      answerRequestCalls.push(args);
      return { ok: false, error: 'unused' };
    },
    whenSessionsRestored: async () => {},
    getSecret: async () => secret,
    logDiagnostic: (line) => diagnosticLines.push(line),
    port: 0,
  };
  const handle = createSchedulerMcpServer(deps);
  await handle.start();
  return { handle, toolBodyCalls, sentTextChunks, sentReplyTargets, answerRequestCalls, fileGatewayCalls, diagnosticLines, boundDir };
}

async function connect(scope: SchedulerScope): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  const token = buildSchedulerMcpToken(secret, scope);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${fixture.handle.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}

const connectTelegram = (): Promise<Client> => connect({ kind: 'thread', threadKey: telegramThreadKey });
const connectJira = (): Promise<Client> => connect({ kind: 'thread', threadKey: jiraThreadKey });

/** The text of a tool result, as the agent reads it. */
function getText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const parsed = CallToolResultSchema.parse(result);
  return parsed.content.find((block) => block.type === 'text')?.text ?? '';
}

/** The refusals in a tool's validation error, as the agent reads them: `... for tool X: <refusal>`, one per line. */
function getRefusals(text: string): string[] {
  const [, refusals] = text.match(/Invalid arguments for tool \w+: ([\s\S]*)$/) ?? [];
  assert.ok(refusals, `no refusal in: ${text}`);
  return refusals.split('\n');
}

function writeBoundFile(name: string, contents: string | Buffer = 'bytes'): void {
  fs.writeFileSync(path.join(fixture.boundDir, name), contents);
}

/** A photo-extension file with a small image header: the size Telegram's photo path keeps as it is. The plan reads the header, not the extension. */
function writeBoundPhoto(name: string): void {
  writeBoundFile(name, createPngBytes(640, 480));
}

/** Every object node (with `properties`) under a JSON Schema node, the node itself included. */
function collectObjectNodes(node: JsonSchemaNode): JsonSchemaNode[] {
  const nested = [
    ...Object.values(node.properties ?? {}),
    ...(node.items ? [node.items] : []),
    ...(node.anyOf ?? []),
  ].flatMap(collectObjectNodes);
  return node.properties ? [node, ...nested] : nested;
}

beforeEach(async () => {
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-strict-mcp-'));
  clients = [];
  fixture = await startFixture();
});

afterEach(async () => {
  for (const client of clients) await client.close();
  await fixture.handle.stop();
  await removeStoreFolder(fakeHome, [store]);
});

describe('every bot tool advertises a closed input', () => {
  for (const [label, connectSession] of [['Telegram', connectTelegram], ['Jira', connectJira]] as const) {
    it(`${label} session: no object in any tool's input schema, nested ones included, accepts extra keys`, async () => {
      const client = await connectSession();
      const { tools } = await client.listTools();
      assert.ok(tools.length >= 3, `a ${label} session should get several tools, got ${tools.map((tool) => tool.name).join(', ')}`);
      for (const tool of tools) {
        const objectNodes = collectObjectNodes(tool.inputSchema);
        assert.ok(objectNodes.length > 0, `${tool.name} should take an object`);
        for (const node of objectNodes) {
          assert.equal(node.additionalProperties, false, `${tool.name}: an object node of its input schema accepts unknown keys`);
        }
      }
    });
  }
});

describe('every bot tool refuses an unknown key', () => {
  for (const [label, connectSession] of [['Telegram', connectTelegram], ['Jira', connectJira]] as const) {
    it(`${label} session: the error names the key, lists exactly the keys the tool takes, and no tool body runs`, async () => {
      const client = await connectSession();
      const { tools } = await client.listTools();
      for (const tool of tools) {
        const result = await client.callTool({ name: tool.name, arguments: { [unknownKeyProbe]: true } });
        const text = getText(result);
        const allowed = Object.keys(tool.inputSchema.properties ?? {});
        assert.equal(result.isError, true, `${tool.name}: an unknown key must be a tool error, got: ${text}`);
        assert.ok(text.includes(`unknown key \`${unknownKeyProbe}\``), `${tool.name}: the error should name the key, got: ${text}`);
        assert.ok(text.includes(`Allowed: ${allowed.join(', ')}`), `${tool.name}: the error should list ${allowed.join(', ')}, got: ${text}`);
      }
      assert.deepEqual(fixture.toolBodyCalls, [], 'no tool body may run on a refused call');
    });

    it(`${label} session: each refusal leaves ONE diagnostic line naming the tool it was and the key, so a client that fails every call is seen`, async () => {
      const client = await connectSession();
      const { tools } = await client.listTools();
      for (const tool of tools) {
        fixture.diagnosticLines.length = 0;
        await client.callTool({ name: tool.name, arguments: { [unknownKeyProbe]: true } });
        assert.deepEqual(
          fixture.diagnosticLines,
          [`[scheduler-mcp] ${tool.name} refused a call: unknown key(s) ["${unknownKeyProbe}"]`],
        );
      }
    });
  }
});

describe('a call with an enormous number of elements', () => {
  it('is refused before its elements are checked one by one, and no tool body runs', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: Array.from({ length: maxToolInputElements + 1 }, () => 1) },
    });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes(`more than the maximum of ${maxToolInputElements} elements`), text);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });

  for (const [label, messages] of [
    ['elements', Array.from({ length: maxToolInputElements + 1 }, () => 'x')],
    ['keys in one item', [Object.fromEntries(Array.from({ length: maxToolInputElements }, (_, index) => [`key${index}`, 1]))]],
  ] as const) {
    it(`is refused with one short line when the bridge hands the array over as a JSON string: too many ${label}`, async () => {
      const client = await connectTelegram();
      const result = await client.callTool({ name: 'send_messages_to_user', arguments: { messages: JSON.stringify(messages) } });
      assert.equal(result.isError, true);
      assert.deepEqual(getRefusals(getText(result)), [`more than the maximum of ${maxToolInputElements} elements at messages`]);
      assert.deepEqual(fixture.toolBodyCalls, []);
      assert.deepEqual(fixture.diagnosticLines, []);
    });
  }

  it('the largest batch the tool takes is far under that limit and goes through', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: Array.from({ length: maxDiscreteMessages }, (_, index) => ({ text: `item ${index}`, as_file: false })) },
    });
    assert.notEqual(result.isError, true, getText(result));
    assert.equal(fixture.sentTextChunks.length, maxDiscreteMessages);
    const stringResult = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: JSON.stringify(Array.from({ length: maxDiscreteMessages }, (_, index) => ({ text: `item ${index}`, as_file: false }))) },
    });
    assert.notEqual(stringResult.isError, true, getText(stringResult));
    assert.equal(fixture.sentTextChunks.length, 2 * maxDiscreteMessages);
  });
});

describe('send_messages_to_user', () => {
  it('an item with `filePath` instead of `path` is refused with the nearest allowed key named, and nothing is sent', async () => {
    writeBoundFile('a.png');
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: [{ text: 'chart one', filePath: 'a.png' }, 'tail'] },
    });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `filePath` — did you mean `path`? Allowed: text, path, as_file'), text);
    // The hint names the offending item.
    assert.deepEqual(getRefusals(text), ['unknown key `filePath` — did you mean `path`? Allowed: text, path, as_file. at messages[0]']);
    assert.deepEqual(fixture.toolBodyCalls, []);
    assert.deepEqual(fixture.sentTextChunks, []);
    assert.deepEqual(fixture.fileGatewayCalls, []);
    assert.deepEqual(fixture.diagnosticLines, ['[scheduler-mcp] send_messages_to_user refused a call: unknown key(s) ["filePath"]']);
  });

  it('an item with `file` is pointed at `path`, never at the as_file flag', async () => {
    writeBoundFile('a.png');
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: [{ text: 'chart one', file: 'a.png' }] },
    });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.deepEqual(getRefusals(text), ['unknown key `file` — did you mean `path`? Allowed: text, path, as_file. at messages[0]']);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });

  it('a wrong value inside an item is refused with the key and what it takes, beside an unknown key too', async () => {
    const client = await connectTelegram();
    const refuse = async (messages: unknown[]): Promise<string[]> => {
      const result = await client.callTool({ name: 'send_messages_to_user', arguments: { messages } });
      assert.equal(result.isError, true, getText(result));
      return getRefusals(getText(result));
    };
    assert.deepEqual(await refuse(['ok', { text: 'chart one', as_file: 'yes' }]), [
      '`as_file`: Invalid input: expected boolean, received string at messages[1]',
    ]);
    assert.deepEqual(await refuse([{ file: 'a.png', text: 5 }]), [
      '`text`: Invalid input: expected string, received number; unknown key `file` — did you mean `path`? Allowed: text, path, as_file. at messages[0]',
    ]);
    // Several wrong items: one line each, every line with its place.
    assert.deepEqual(await refuse([{ file: 'a.png', text: 5 }, 'ok', { text: 6, as_file: 'yes' }]), [
      '`text`: Invalid input: expected string, received number; unknown key `file` — did you mean `path`? Allowed: text, path, as_file. at messages[0]',
      '`text`: Invalid input: expected string, received number; `as_file`: Invalid input: expected boolean, received string at messages[2]',
    ]);
    assert.deepEqual(await refuse([5]), [
      'Invalid input: expected string, received number; Invalid input: expected object, received number at messages[0]',
    ]);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });

  it('the same refusal when the bridge hands the array over as a JSON string', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: JSON.stringify([{ text: 'chart one', filePath: 'a.png' }]) },
    });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `filePath` — did you mean `path`?'), text);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });

  it('a misspelled top-level key is refused with its hint (`message` → `messages`)', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({ name: 'send_messages_to_user', arguments: { message: ['hello'] } });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `message` — did you mean `messages`? Allowed: messages, reply_to, end_turn, threadKey'), text);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });

  it('every unknown key of an item is reported, the ones with no near match without a hint', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: [{ text: 'x', filePath: 'a.png', caption: 'c' }] },
    });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `filePath` — did you mean `path`?'), text);
    assert.ok(text.includes('unknown key `caption`.'), text);
    assert.ok(!text.includes('did you mean `text`'), text);
  });

  for (const [label, item] of [
    ['an empty object', {}],
    ['a blank text', { text: '   ' }],
    ['a blank path', { path: '' }],
    ['an as_file flag alone', { as_file: true }],
  ] as const) {
    it(`${label} is refused as an item with neither text nor path, and nothing is sent`, async () => {
      const client = await connectTelegram();
      const result = await client.callTool({ name: 'send_messages_to_user', arguments: { messages: ['fine', item] } });
      const text = getText(result);
      assert.equal(result.isError, true, text);
      assert.ok(text.includes('text or path'), text);
      assert.deepEqual(fixture.toolBodyCalls, []);
      assert.deepEqual(fixture.sentTextChunks, []);
      assert.deepEqual(fixture.diagnosticLines, [], 'a refusal that is not an unknown key is not logged as one');
    });
  }

  it('a valid call with every key an item takes still goes through', async () => {
    writeBoundFile('a.png');
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: ['hello', { text: 'caption', path: 'a.png', as_file: true }] },
    });
    assert.notEqual(result.isError, true, getText(result));
    assert.deepEqual(fixture.sentTextChunks, ['hello']);
    assert.equal(fixture.fileGatewayCalls.length, 1);
    assert.deepEqual(fixture.diagnosticLines, [], 'an accepted call leaves no line');
  });

  it('the summary says what was sent: three photos', async () => {
    for (const name of ['a.png', 'b.jpg', 'c.webp']) writeBoundPhoto(name);
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: [{ path: 'a.png' }, { path: 'b.jpg', text: 'caption' }, { path: 'c.webp' }] },
    });
    assert.notEqual(result.isError, true, getText(result));
    assert.equal(getText(result), 'Delivered 3 messages: 3 photos. Message ids: 501, 501, 501. Reminding the user of one later → reply_to: its id.');
  });

  it('the summary counts each kind: a text, a document by extension, a photo forced to a document', async () => {
    writeBoundFile('notes.txt');
    writeBoundFile('a.png');
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'send_messages_to_user',
      arguments: { messages: ['hello', { path: 'notes.txt' }, { path: 'a.png', as_file: true }] },
    });
    assert.notEqual(result.isError, true, getText(result));
    assert.equal(getText(result), 'Delivered 3 messages: 1 text, 2 documents. Message ids: 701, 504, 504. Reminding the user of one later → reply_to: its id.');
  });

  it('the summary keeps a plain text-only batch honest too', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({ name: 'send_messages_to_user', arguments: { messages: ['one', 'two'] } });
    assert.equal(getText(result), 'Delivered 2 messages: 2 texts. Message ids: 701, 702. Reminding the user of one later → reply_to: its id.');
  });
});

describe('send_messages_to_user, the ids and reply_to', () => {
  const send = async (args: Record<string, unknown>) => {
    const client = await connectTelegram();
    return client.callTool({ name: 'send_messages_to_user', arguments: args });
  };

  it('reply_to makes the first text a reply, a number sent as a string included, and a linked reply adds no line', async () => {
    const result = await send({ messages: ['one', 'two'], reply_to: '650' });
    assert.notEqual(result.isError, true, getText(result));
    assert.deepEqual(fixture.sentReplyTargets, [650, undefined]);
    assert.equal(getText(result), 'Delivered 2 messages: 2 texts. Message ids: 701, 702.');
  });

  it('an id that is not one of the agent\'s messages here, a deleted one and a call without text each say so under the ids', async () => {
    assert.equal(
      getText(await send({ messages: ['a'], reply_to: foreignMessageId })),
      'Delivered 1 message: 1 text. Message id: 701. Reminding the user of it later → reply_to: 701.\nreply_to 999: not one of your recent messages in this topic; sent without a reply.',
    );
    assert.equal(
      getText(await send({ messages: ['b'], reply_to: deletedMessageId })),
      'Delivered 1 message: 1 text. Message id: 702. Reminding the user of it later → reply_to: 702.\nreply_to 404: could not be linked, that message is most likely deleted; sent without a reply. '
        + 'If the question still needs an answer, send it again in full.',
    );
    writeBoundPhoto('a.png');
    assert.equal(
      getText(await send({ messages: [{ path: 'a.png' }], reply_to: 650 })),
      'Delivered 1 message: 1 photo. Message id: 501. Reminding the user of it later → reply_to: 501.\nreply_to needs a text item; sent without a reply.',
    );
  });

  it('the end_turn line comes after the reply line, unchanged', async () => {
    const lines = getText(await send({ messages: ['a'], reply_to: deletedMessageId, end_turn: true })).split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^reply_to 404: could not be linked/);
    assert.ok(lines[2].startsWith(sendEndTurnConfirmation), lines[2]);
  });

  it('a result of unknown outcome names what landed and what became of the reply, in both its halves', async () => {
    const warned = mock.method(console, 'warn', () => {});
    try {
      const result = CallToolResultSchema.parse(await send({ messages: ['intro', unansweredChunk], reply_to: foreignMessageId }));
      assert.equal(result.structuredContent?.kind, 'deliveryUnknown');
      for (const half of [getText(result), String(result.structuredContent?.message)]) {
        assert.match(half, /\nMessage ids: item 1: 701\. Reminding the user of it later → reply_to: 701\.\nreply_to 999: not one of your recent messages in this topic; sent without a reply\.$/);
      }
    } finally {
      warned.mock.restore();
    }
  });

  it('nothing landed: neither line', async () => {
    const warned = mock.method(console, 'warn', () => {});
    try {
      const result = await send({ messages: [refusedChunk], reply_to: foreignMessageId });
      assert.equal(result.isError, true);
      assert.doesNotMatch(getText(result), /Message id|reply_to/);
    } finally {
      warned.mock.restore();
    }
  });

  it('a reply_to that is not a message id is refused and nothing is sent', async () => {
    for (const replyTo of [0, -5, 1.5, 'abc', '']) {
      const result = await send({ messages: ['a'], reply_to: replyTo });
      assert.equal(result.isError, true, `reply_to ${JSON.stringify(replyTo)}`);
    }
    assert.deepEqual(fixture.sentTextChunks, []);
  });
});

describe('answer_request, reply_to', () => {
  it('a Telegram session is offered it and hands it on as a number; a Jira and a test session are not offered it', async () => {
    const telegram = await connectTelegram();
    await telegram.callTool({ name: 'answer_request', arguments: { requestId: 'r1', kind: 'final', body: 'done', reply_to: '650' } });
    assert.equal(fixture.answerRequestCalls.length, 1);
    assert.equal(fixture.answerRequestCalls[0].replyToMessageId, 650);

    registerTestSessionKeyCodec();
    const connectTest = (): Promise<Client> => connect({ kind: 'thread', threadKey: keyToString(makeTestKey('PROJ', 'PROJ-123')) });
    for (const connectSession of [connectJira, connectTest]) {
      const client = await connectSession();
      const { tools } = await client.listTools();
      const answer = tools.find((tool) => tool.name === 'answer_request');
      assert.ok(answer);
      assert.equal('reply_to' in (answer.inputSchema.properties ?? {}), false);
    }
  });
});

describe('send_file_to_user', () => {
  it('`path` instead of `paths` is refused with the right key named, and nothing is sent', async () => {
    writeBoundFile('a.png');
    const client = await connectTelegram();
    const result = await client.callTool({ name: 'send_file_to_user', arguments: { path: 'a.png' } });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `path` — did you mean `paths`? Allowed: paths, caption, as_file, threadKey'), text);
    assert.deepEqual(fixture.toolBodyCalls, []);
    assert.deepEqual(fixture.fileGatewayCalls, []);
  });
});

describe('send_file_to_user, the summary', () => {
  it('says what was sent, per kind: two photos, and the same two forced to documents', async () => {
    writeBoundPhoto('a.png');
    writeBoundPhoto('b.png');
    const client = await connectTelegram();
    const photos = await client.callTool({ name: 'send_file_to_user', arguments: { paths: ['a.png', 'b.png'] } });
    assert.notEqual(photos.isError, true, getText(photos));
    assert.equal(getText(photos), 'Sent 2 files: 2 photos.');
    const documents = await client.callTool({ name: 'send_file_to_user', arguments: { paths: ['a.png', 'b.png'], as_file: true } });
    assert.equal(getText(documents), 'Sent 2 files: 2 documents.');
  });

  it('says a lone file that is not a photo was a document', async () => {
    writeBoundFile('notes.txt');
    const client = await connectTelegram();
    const result = await client.callTool({ name: 'send_file_to_user', arguments: { paths: ['notes.txt'] } });
    assert.equal(getText(result), 'Sent 1 file: 1 document.');
  });
});

describe('send_file_to_user, wrong names for the files', () => {
  it('`file` instead of `paths` is pointed at `paths`', async () => {
    writeBoundFile('a.png');
    const client = await connectTelegram();
    const result = await client.callTool({ name: 'send_file_to_user', arguments: { file: 'a.png' } });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `file` — did you mean `paths`? Allowed: paths, caption, as_file, threadKey'), text);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });
});

describe('todo_update', () => {
  it('a misspelled key inside an item is refused with its hint (`stauts` → `status`)', async () => {
    const client = await connectTelegram();
    const result = await client.callTool({
      name: 'todo_update',
      arguments: { items: [{ title: 'fix the leak', stauts: 'done' }] },
    });
    const text = getText(result);
    assert.equal(result.isError, true, text);
    assert.ok(text.includes('unknown key `stauts` — did you mean `status`?'), text);
    assert.deepEqual(fixture.toolBodyCalls, []);
  });
});
