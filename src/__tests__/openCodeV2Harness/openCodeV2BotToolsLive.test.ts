/**
 * @description The bot's tools, the mid-turn watch and the shell's environment of the OpenCode 2 backend on the REAL pinned
 * binary. A small MCP server stands in for the bot's (same injection, same tokens) and records which folder's token each call
 * carried: the model is offered `charness_send_messages_to_user` by name; a call of it answers a message that joined a running
 * turn, and plain text does not; each folder's calls arrive with that folder's token; the tool server is back for the first turn
 * after a server restart, after an idle unload and after the bot moved to another port; one that never connects holds a prompt
 * for 10 s and no longer. A shell command of the agent and of its sub-agent sees the person's `XDG_*` and `TMPDIR` and no server
 * password, also after a server restart.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { configureSchedulerMcpInjection, resetSchedulerMcpInjection, schedulerMcpServerName } from '../../scheduler/injection';
import { extractBearerToken, verifySchedulerMcpToken } from '../../scheduler/mcpSurface';
import type { SessionKey } from '../../sessionKey';
import { resolveOpenCodeV2Binary } from './binary';
import { startScriptedModel, type CapturedModelRequest, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
const waitStepMs = 50;
const quietMs = 1_000;
/** A real model's first words take at least this long; the bot gives a new sub-agent its shell environment ~65 ms after its start. */
const childThinkingMs = 500;
const idleUnload = '5 seconds';
const idleWaitMs = 9_000;
const secret = 'b'.repeat(64);
const sendToolName = 'send_messages_to_user';
const offeredToolName = `${schedulerMcpServerName}_${sendToolName}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A call of the bot's send tool: the folder its token was minted for, and what it said. */
interface SentMessage {
  directory: string | null;
  text: string;
}

interface BotToolsStandIn {
  port: number;
  sent: SentMessage[];
  close(): Promise<void>;
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function startBotTools(sent: SentMessage[]): Promise<BotToolsStandIn> {
  const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const token = extractBearerToken(request.headers.authorization);
    const scope = token === null ? null : verifySchedulerMcpToken(secret, token);
    if (!scope) {
      response.writeHead(401).end();
      return;
    }
    const tools = new McpServer({ name: schedulerMcpServerName, version: '1' });
    tools.registerTool(sendToolName, { description: 'Send messages to the user.', inputSchema: { text: z.string() } }, async ({ text }) => {
      sent.push({ directory: scope.kind === 'dir' ? scope.directory : null, text });
      return { content: [{ type: 'text', text: 'Sent.' }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => void tools.close());
    await tools.connect(transport);
    await transport.handleRequest(request, response);
  };
  const server = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      console.error('the stand-in tool server failed:', error);
      response.destroy();
    });
  });
  const port = await listen(server);
  return {
    port,
    sent,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

interface InputItem {
  role?: string;
  type?: string;
  content?: unknown;
}

const getItems = (request: CapturedModelRequest) => (request.body.input ?? []) as InputItem[];
const checkHasUserText = (request: CapturedModelRequest, text: string) => getItems(request).some((item) => item.role === 'user' && JSON.stringify(item.content).includes(text));

describe('the bot\'s tools and the shell of the OpenCode 2 backend on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
  const otherKey = { platform: 'telegram', space: '-1001111111111', thread: '8' } as const;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let tools: BotToolsStandIn;
  let adapter: OpenCodeV2Adapter;
  let folder: string;
  let otherFolder: string;
  let person: { XDG_CONFIG_HOME: string; XDG_DATA_HOME: string; TMPDIR: string };
  let respond: ((request: CapturedModelRequest) => ScriptedTurn | undefined) | null = null;
  const sent: SentMessage[] = [];
  const outputs: string[] = [];
  let remindersDue = 0;

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(outputs)}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
  }

  async function waitForTurnEnd(of: SessionKey = key): Promise<void> {
    await waitUntil(() => !adapter.checkIsBusy(of), 'the turn ends');
    await sleep(quietMs);
  }

  async function serveBotTools(): Promise<void> {
    tools = await startBotTools(sent);
    configureSchedulerMcpInjection({ getSecret: async () => secret, port: tools.port });
  }

  /** A turn in which the model calls the send tool with `text`, then says it is done. */
  async function sendThroughTool(of: SessionKey, text: string): Promise<void> {
    model.enqueue({ kind: 'toolCall', name: offeredToolName, input: { text } }, { kind: 'text', text: `done ${text}` });
    adapter.sendInput(of, `send ${text}`);
    await waitForTurnEnd(of);
  }

  before(async () => {
    model = await startScriptedModel({ respond: (request) => (request.kind === 'title' ? undefined : respond?.(request)) });
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      projects: ['alpha', 'beta'],
      config: { experimental: { location_idle_timeout: idleUnload } },
    });
    [folder, otherFolder] = server.projects;
    person = {
      XDG_CONFIG_HOME: path.join(server.root, 'person', 'config'),
      XDG_DATA_HOME: path.join(server.root, 'person', 'data'),
      TMPDIR: path.join(server.root, 'person', 'tmp'),
    };
    for (const directory of Object.values(person)) fs.mkdirSync(directory, { recursive: true });
    await serveBotTools();
    adapter = new OpenCodeV2Adapter({
      externalUrl: server.baseUrl,
      env: { PATH: process.env.PATH, ...person, OPENCODE_PASSWORD: server.password, TELEGRAM_BOT_TOKEN: 'bot-token' },
    });
    adapter.on('output', (_key: SessionKey, text: string) => outputs.push(text));
    adapter.on('midTurnAnswerMissing', () => {
      remindersDue += 1;
    });
  });

  afterEach(async () => {
    await adapter?.stopSessionAndWait(key);
    await adapter?.stopSessionAndWait(otherKey);
    respond = null;
    sent.length = 0;
    outputs.length = 0;
    remindersDue = 0;
  });

  after(async () => {
    resetSchedulerMcpInjection();
    await server?.stop();
    await model?.close();
    await tools?.close();
  });

  test('the model is offered the send tool by name, and each folder\'s call arrives with its own token', async () => {
    await adapter.startSession(key, folder);
    await adapter.startSession(otherKey, otherFolder);
    const from = model.requests.length;
    await sendThroughTool(key, 'from alpha');
    await sendThroughTool(otherKey, 'from beta');
    const offered = model.requests.slice(from).find((request) => request.kind === 'primary')?.body.tools ?? [];
    assert.ok(offered.some((tool) => typeof tool === 'object' && tool !== null && 'name' in tool && tool.name === offeredToolName), JSON.stringify(offered).slice(0, 2000));
    assert.deepEqual(sent, [{ directory: folder, text: 'from alpha' }, { directory: otherFolder, text: 'from beta' }]);
  });

  for (const answer of ['tool', 'text'] as const) {
    test(`a message that joins a running turn is answered by the send tool, not by plain text (${answer})`, async () => {
      await adapter.startSession(key, folder);
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      respond = (request) => {
        if (checkHasUserText(request, 'and this too?')) {
          calls += 1;
          if (answer === 'tool' && calls === 1) return { kind: 'toolCall', name: offeredToolName, input: { text: 'yes' } };
          return { kind: 'text', text: 'yes, in plain words' };
        }
        return undefined;
      };
      model.enqueue({ kind: 'hang', text: 'working on it ' });
      adapter.sendInput(key, 'work');
      await waitUntil(() => outputs.join('').includes('working on it'), 'the turn is under way');
      adapter.sendInput(key, 'and this too?', { isMidTurnAnswerWatched: true });
      await waitUntil(() => adapter.checkHasUnconsumedInput(key), 'the message waits');
      await sleep(quietMs);
      model.releaseHanging();
      release();
      await released;
      await waitForTurnEnd();
      assert.equal(remindersDue, answer === 'tool' ? 0 : 1);
      assert.equal(sent.length, answer === 'tool' ? 1 : 0);
    });
  }

  for (const [title, happen] of [
    ['a server restart', () => server.restart()],
    ['an idle unload of the folder', () => sleep(idleWaitMs)],
    ['the bot moving to another port', async () => {
      await tools.close();
      await serveBotTools();
    }],
  ] as const) {
    test(`the send tool works on the first turn after ${title}`, async () => {
      await adapter.startSession(key, folder);
      await sendThroughTool(key, 'before');
      await happen();
      await sendThroughTool(key, 'after');
      assert.deepEqual(sent.map((message) => message.text), ['before', 'after']);
    });
  }

  test('a tool server that never connects holds the prompt for 10 s, with one log line', async (context) => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => {
      // The server gives up on it with a reset.
      socket.on('error', () => {});
      sockets.push(socket);
    });
    const port = await listen(silent);
    configureSchedulerMcpInjection({ getSecret: async () => secret, port });
    try {
      await adapter.startSession(key, folder);
      const warnings = context.mock.method(console, 'warn', () => {});
      model.enqueue({ kind: 'text', text: 'without the tool' });
      const sentAt = Date.now();
      adapter.sendInput(key, 'go on');
      await waitUntil(() => outputs.join('').includes('without the tool'), 'the answer');
      const tookMs = Date.now() - sentAt;
      assert.ok(tookMs >= 9_500 && tookMs < 30_000, `took ${tookMs} ms`);
      assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes('tool server')).length, 1);
    } finally {
      for (const socket of sockets) socket.destroy();
      silent.close();
      configureSchedulerMcpInjection({ getSecret: async () => secret, port: tools.port });
    }
  });

  test('a shell of the agent and of its sub-agent sees the person\'s folders and no password, also after a restart', async () => {
    const readEnvironment = (name: string) => Object.fromEntries(
      fs.readFileSync(path.join(folder, name), 'utf8').split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    const writeEnvironment = (name: string, thinkingMs = 0): ScriptedTurn => (
      { kind: 'toolCall', name: 'shell', input: { command: `env > ${name}`, description: 'Write the environment' }, thinkingMs }
    );
    const assertPersons = (name: string) => {
      const environment = readEnvironment(name);
      assert.deepEqual(
        [environment.XDG_CONFIG_HOME, environment.XDG_DATA_HOME, environment.TMPDIR],
        [person.XDG_CONFIG_HOME, person.XDG_DATA_HOME, person.TMPDIR],
        name,
      );
      assert.deepEqual(Object.keys(environment).filter((variable) => /PASSWORD|BOT_TOKEN/.test(variable)), [], name);
    };
    // Each request is answered by its NEWEST item: the history holds every earlier ask too.
    respond = (request) => {
      const last = getItems(request).at(-1);
      const asked = last?.role === 'user' ? JSON.stringify(last.content) : '';
      if (asked.includes('background-result')) return { kind: 'text', text: 'all right' };
      if (asked.includes('CHILD-TASK')) return writeEnvironment('env-child.txt', childThinkingMs);
      if (asked.includes('DELEGATE-NOW')) return { kind: 'toolCall', name: 'subagent', input: { agent: 'general', description: 'write it', prompt: 'CHILD-TASK' } };
      if (asked.includes('WRITE-AGAIN')) return writeEnvironment('env-after.txt');
      if (asked.includes('WRITE-IT')) return writeEnvironment('env-parent.txt');
      return { kind: 'text', text: 'all right' };
    };
    await adapter.startSession(key, folder);
    adapter.sendInput(key, 'WRITE-IT');
    await waitForTurnEnd();
    assertPersons('env-parent.txt');
    adapter.sendInput(key, 'DELEGATE-NOW');
    await waitUntil(() => fs.existsSync(path.join(folder, 'env-child.txt')), 'the sub-agent writes');
    await waitForTurnEnd();
    assertPersons('env-child.txt');
    await server.restart();
    adapter.sendInput(key, 'WRITE-AGAIN');
    await waitUntil(() => fs.existsSync(path.join(folder, 'env-after.txt')), 'written after the restart');
    await waitForTurnEnd();
    assertPersons('env-after.txt');
  });
});
