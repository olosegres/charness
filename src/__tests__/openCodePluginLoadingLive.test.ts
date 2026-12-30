/**
 * @description How the pinned OpenCode 2 loads the Charness plugin and takes new builds of it (`CHARNESS_OPENCODE2_BIN`; needs
 * `yarn build`, the plugin under test is the built one): a folder is loaded, a file is not; a new build written while the
 * server is busy (a shell command, a page being fetched and summarized, a call of an MCP server added at run time, an open question, a permission
 * request and a compaction) is picked up in every folder within seconds and everything goes on; a broken build leaves the one
 * before it working and says why; a build whose setup throws is left alone.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { getPluginUpdateAction, pluginPickUpWindowMs } from '../utils/getPluginUpdateAction';
import type { PingResult } from '../opencodePlugin/rpc';
import { summaryPromptOpening } from '../opencodePlugin/summaryPrompt';
import { resolveOpenCodeV2Binary } from './openCodeV2Harness/binary';
import { callCharnessRpc, createPluginFolder, listAddedPlugins, waitForPing, type PluginFolder } from './openCodeV2Harness/charnessPlugin';
import { getEventSessionId } from './openCodeV2Harness/eventStream';
import { getInputTexts, startScriptedModel, type ScriptedModelServer, type ScriptedTurn } from './openCodeV2Harness/scriptedModel';
import { getLocationQuery, startOpenCodeV2Server, type OpenCodeV2Server } from './openCodeV2Harness/server';
import { getSummaryProviderConfig, summaryMainModelId, summaryProviderId } from './openCodeV2Harness/summaryProvider';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 120_000;
const busyMs = 4000;
/** What the fetched page repeats: a summary call of it holds these words. */
const pageWords = 'a long page to summarize. ';
/** How much of a call's last input a failure shows. */
const promptStartLength = 80;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('loading and updating the Charness plugin', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let folder: PluginFolder;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let site: http.Server;
  let siteUrl: string;
  /** The tool call a prompt with `CASE-<name>` makes the model ask for. */
  let calls: Record<string, ScriptedTurn>;

  before(async () => {
    folder = createPluginFolder();
    site = http.createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<h1>PAGE-DONE</h1><p>${pageWords.repeat(1500)}</p>`);
      }, busyMs);
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    calls = {
      SHELL: { kind: 'toolCall', name: 'shell', input: { command: `sleep ${busyMs / 1000}; echo SHELL-DONE` } },
      QUESTION: { kind: 'toolCall', name: 'question', input: { questions: [{ question: 'Go on?', header: 'Go', options: [{ label: 'Yes', description: 'y' }, { label: 'No', description: 'n' }] }] } },
      PERMISSION: { kind: 'toolCall', name: 'read', input: { path: '/etc/hostname', intent: 'see the host name' } },
      PAGE: { kind: 'toolCall', name: 'webfetch', input: { url: siteUrl, intent: 'see the heading' } },
      MCP: { kind: 'toolCall', name: 'bot_slow', input: { ms: busyMs } },
      AFTER: { kind: 'toolCall', name: 'bot_echo', input: {} },
    };
    model = await startScriptedModel({
      respond: (request) => {
        if (request.kind !== 'primary') return undefined;
        const last = request.body.input?.at(-1) as { type?: string } | undefined;
        const name = [...JSON.stringify(request.body.input).matchAll(/CASE-([A-Z]+)/g)].at(-1)?.[1];
        return name && calls[name] && last?.type !== 'function_call_output' ? calls[name] : { kind: 'text', text: 'done' };
      },
    });
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: [folder.directory],
      projects: ['project', 'second'],
      config: {
        compaction: { background: false },
        permissions: [{ action: 'external_directory', resource: '*', effect: 'ask' }],
        providers: getSummaryProviderConfig(model.baseUrl),
      },
    });
  });

  after(async () => {
    await server?.stop();
    await model?.close();
    site?.closeAllConnections();
    site?.close();
    folder?.remove();
  });

  const createSession = async (directory: string, providerID?: string): Promise<string> => {
    const created = await server.request<{ data: { id: string } }>('POST', '/api/session', {
      location: { directory },
      ...(providerID === undefined ? {} : { model: { providerID, id: summaryMainModelId } }),
    });
    assert.equal(created.status, 200, created.text);
    return created.json?.data.id ?? '';
  };

  const prompt = async (sessionId: string, text: string) => {
    const posted = await server.request('POST', `/api/session/${sessionId}/prompt`, { text });
    assert.equal(posted.status, 200, posted.text);
  };

  const waitForSessionEvent = (sessionId: string, type: RegExp, fromIndex: number) => server.events.waitFor(
    (event) => type.test(event.type) && getEventSessionId(event) === sessionId,
    { fromIndex, timeoutMs: turnTimeoutMs, label: type.source },
  );

  const getPending = async (sessionId: string, kind: 'form' | 'permission') => {
    const listed = await server.request<{ data: Array<{ id: string }> }>('GET', `/api/session/${sessionId}/${kind}`);
    return listed.json?.data ?? [];
  };

  const listMcp = async (directory: string) => {
    const listed = await server.request<{ data: Array<{ name: string; status: { status: string } }> }>('GET', `/api/mcp?${getLocationQuery(directory)}`);
    return (listed.json?.data ?? []).map((entry) => `${entry.name}:${entry.status.status}`);
  };

  /** What the last tool call of the conversation with `CASE-<name>` gave the model. */
  const getToolOutput = (name: string): string => {
    const outputs = model.requests.filter((entry) => entry.kind === 'primary' && JSON.stringify(entry.body.input ?? '').includes(`CASE-${name}`))
      .map((entry) => entry.body.input?.at(-1) as { type?: string; output?: unknown })
      .filter((item) => item.type === 'function_call_output');
    return JSON.stringify(outputs.at(-1)?.output ?? null);
  };

  const waitUntil = async (check: () => Promise<boolean>, label: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, `${label} did not happen within ${timeoutMs} ms`);
      await sleep(50);
    }
  };

  test('a plugin folder is loaded and answers with the build it holds', async () => {
    const ping = await waitForPing(server, server.projects[0], () => true);
    assert.equal(ping.build, folder.shippedBuildHash);
    assert.equal(ping.loadError, undefined);
    // `ping` answers from inside the setup; the list names the plugin once the setup has returned.
    await waitUntil(async () => (await listAddedPlugins(server, server.projects[0])).length > 0, 'the plugin being listed');
    const [listed, ...others] = await listAddedPlugins(server, server.projects[0]);
    assert.equal(others.length, 0);
    assert.equal(listed.id, 'charness');
    assert.deepEqual(listed.source, { type: 'local', path: folder.directory });
    assert.equal(listed.state.status, 'active', listed.state.error);
  });

  test('a configured file is not loaded: the path must be the folder', async () => {
    const other = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', plugins: [path.join(folder.directory, 'index.js')] });
    try {
      // The plugin list answers once the folder is set up; a folder entry would be in it by now.
      await sleep(1000);
      assert.deepEqual((await listAddedPlugins(other, other.projects[0])).filter((plugin) => plugin.id === 'charness'), []);
      const ping = await callCharnessRpc<PingResult>(other, other.projects[0], 'ping');
      assert.equal(ping.output, undefined, ping.response.text);
    } finally {
      await other.stop();
    }
  });

  /** Every model call since `from`, one line each: what tells a failure's cause apart once the server's store is gone. */
  const describeModelCalls = (from: number): string => model.requests.map((entry) => {
    const last = entry.body.input?.at(-1);
    const start = (getInputTexts(last)[0] ?? JSON.stringify(last ?? null)).slice(0, promptStartLength);
    const closed = entry.closedAt === undefined ? 'still open' : `closed at ${entry.closedAt - from} ms, ${entry.isFullyWritten ? 'fully written' : 'cut'}`;
    return `${entry.receivedAt - from} ms ${entry.method} ${entry.path} ${entry.kind}, played ${entry.playedKind ?? 'nothing'}, ${closed}: ${JSON.stringify(start)}`;
  }).join('\n');

  test('a new build written while everything is busy is picked up in both folders, and everything goes on', async () => {
    const startedAt = Date.now();
    const notes: string[] = [];
    try {
      await updateWhileBusy(startedAt, notes);
    } catch (error) {
      const log = [...notes, describeModelCalls(startedAt)].join('\n');
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${log}`, { cause: error });
    }
  });

  async function updateWhileBusy(startedAt: number, notes: string[]): Promise<void> {
    const [first, second] = server.projects;
    const folders: Record<string, string> = { SHELL: first, QUESTION: first, PERMISSION: second, PAGE: first, MCP: second, COMPACT: second };
    const sessions: Record<string, string> = {};
    // The page's session runs on a provider with a summary model: its page is summarized while the new build arrives.
    for (const [name, directory] of Object.entries(folders)) sessions[name] = await createSession(directory, name === 'PAGE' ? summaryProviderId : undefined);
    for (const directory of server.projects) await waitForPing(server, directory, () => true);
    for (const directory of server.projects) {
      const added = await server.request('PUT', `/api/experimental/mcp/bot?${getLocationQuery(directory)}`, {
        config: { type: 'local', command: [process.execPath, path.join(__dirname, 'openCodeV2Harness', 'slowMcpServer.js')], codemode: false, protocol: 'legacy' },
      });
      assert.ok(added.status < 300, added.text);
      await waitUntil(async () => (await listMcp(directory)).includes('bot:connected'), `the MCP server of ${directory}`);
    }

    let from = server.events.events.length;
    await prompt(sessions.COMPACT, 'something worth a summary');
    await waitForSessionEvent(sessions.COMPACT, /^session\.execution\.succeeded$/, from);

    from = server.events.events.length;
    for (const name of ['SHELL', 'QUESTION', 'PERMISSION', 'PAGE', 'MCP']) await prompt(sessions[name], `CASE-${name}`);
    const compactionsBefore = model.requests.filter((entry) => entry.kind === 'compaction').length;
    model.enqueueCompaction({ kind: 'hang', text: 'not the template yet' });
    model.enqueueGenerate({ kind: 'hang', text: 'PAGE-DONE, summarized' });
    const compacted = await server.request('POST', `/api/session/${sessions.COMPACT}/compact`, {});
    assert.equal(compacted.status, 200, compacted.text);
    const checkWasCalled = (name: string) => server.events.ofSession(sessions[name]).some((event) => event.type === 'session.tool.called');
    await waitUntil(async () => checkWasCalled('SHELL') && checkWasCalled('PAGE') && checkWasCalled('MCP')
      && model.requests.filter((entry) => entry.kind === 'compaction').length > compactionsBefore
      // The page's own summary call, hanging beside the compaction: another one-off call must not pass for it.
      && model.requests.some((entry) => entry.kind === 'generate' && JSON.stringify(entry.body.input ?? '').includes(pageWords))
      && model.hangingCount() === 2
      && (await getPending(sessions.QUESTION, 'form')).length === 1
      && (await getPending(sessions.PERMISSION, 'permission')).length === 1, 'everything being busy');

    const busyFrom = server.events.events.length;
    const installed = folder.installLabelled('while busy');
    assert.notEqual(installed.buildHash, folder.shippedBuildHash);
    for (const directory of server.projects) await waitForPing(server, directory, (ping) => ping.build === installed.buildHash);

    const [form] = await getPending(sessions.QUESTION, 'form');
    const [permission] = await getPending(sessions.PERMISSION, 'permission');
    assert.ok(form && permission, 'the question and the permission request are still open');
    for (const directory of server.projects) assert.ok((await listMcp(directory)).includes('bot:connected'), directory);
    const broken = server.events.events.slice(busyFrom).map((event) => event.type).filter((type) => /interrupted|execution\.failed|tool\.failed|form\.cancelled/.test(type));
    assert.deepEqual(broken, []);
    assert.ok((await server.request('POST', `/api/session/${sessions.QUESTION}/form/${form.id}/reply`, { answer: { q0: 'Yes' } })).status < 300);
    assert.ok((await server.request('POST', `/api/session/${sessions.PERMISSION}/permission/${permission.id}/reply`, { decision: 'once' })).status < 300);
    notes.push(`released at ${Date.now() - startedAt} ms with ${model.hangingCount()} hanging`);
    model.releaseHanging();

    for (const name of ['SHELL', 'QUESTION', 'PERMISSION', 'PAGE', 'MCP']) await waitForSessionEvent(sessions[name], /^session\.execution\.succeeded$/, from);
    await waitForSessionEvent(sessions.COMPACT, /^session\.compaction\.ended$/, from);
    assert.match(getToolOutput('SHELL'), /SHELL-DONE/);
    assert.match(getToolOutput('QUESTION'), /Yes/);
    assert.match(getToolOutput('PAGE'), /Summary by test-1-luna[^"]*PAGE-DONE, summarized/);
    assert.match(getToolOutput('MCP'), /MCP-slow-DONE/);

    from = server.events.events.length;
    await prompt(sessions.MCP, 'CASE-AFTER');
    await waitForSessionEvent(sessions.MCP, /^session\.execution\.succeeded$/, from);
    assert.match(getToolOutput('AFTER'), /MCP-echo-DONE/);
  }

  test('three updates in a row are each picked up, and the same build again writes nothing', async () => {
    let installed = folder.installLabelled('first of three');
    for (const label of ['second of three', 'third of three']) {
      await waitForPing(server, server.projects[0], (ping) => ping.build === installed.buildHash);
      installed = folder.installLabelled(label);
    }
    for (const directory of server.projects) await waitForPing(server, directory, (ping) => ping.build === installed.buildHash);
    assert.equal(folder.installLabelled('third of three').isWritten, false);
  });

  /** A compaction of a new session at `directory` goes to the model with the plugin's prompt. */
  const assertCompactsWithOurPrompt = async (directory: string) => {
    const sessionId = await createSession(directory);
    let from = server.events.events.length;
    await prompt(sessionId, 'something worth a summary');
    await waitForSessionEvent(sessionId, /^session\.execution\.succeeded$/, from);
    from = server.events.events.length;
    const count = model.requests.filter((entry) => entry.kind === 'compaction').length;
    const compacted = await server.request('POST', `/api/session/${sessionId}/compact`, {});
    assert.equal(compacted.status, 200, compacted.text);
    await waitForSessionEvent(sessionId, /^session\.compaction\.ended$/, from);
    const request = await model.waitForRequest('compaction', count + 1);
    assert.ok(getInputTexts(request.body.input?.at(-1))[0]?.startsWith(summaryPromptOpening), directory);
  };

  test('a broken build leaves the one before working, also in a folder opened only then, and says why', async () => {
    const good = folder.installLabelled('the good one');
    for (const directory of server.projects) await waitForPing(server, directory, (ping) => ping.build === good.buildHash);
    const broken = folder.install({ 'rpc.js': () => 'this is not JavaScript (' });
    const written = Date.now();
    const answered = await waitForPing(server, server.projects[0], (ping) => ping.loadError !== undefined);
    assert.equal(answered.build, good.buildHash);

    const third = path.join(server.root, 'projects', 'third');
    fs.mkdirSync(third, { recursive: true });
    execFileSync('git', ['init', '--quiet', third]);
    const inNewFolder = await waitForPing(server, third, () => true);
    assert.equal(inNewFolder.build, good.buildHash);
    assert.ok(inNewFolder.loadError);
    for (const directory of [server.projects[0], third]) await assertCompactsWithOurPrompt(directory);

    // By the clock, not one sleep of what is left: a timer may fire up to 1 ms early by `Date.now()`.
    await waitUntil(async () => Date.now() - written >= pluginPickUpWindowMs, 'the end of the time a new build has to be picked up');
    assert.deepEqual(
      getPluginUpdateAction({ expectedBuild: broken.buildHash, ping: answered, isSetupFailed: false, waitedMs: Date.now() - written, isRestartedForBuild: false }),
      { action: 'keepServer', reason: 'loadError' },
    );

    const repaired = folder.installLabelled('repaired');
    for (const directory of [...server.projects, third]) {
      const ping = await waitForPing(server, directory, (found) => found.build === repaired.buildHash);
      assert.equal(ping.loadError, undefined);
    }
  });

  test('a build whose setup throws is left alone: a restart would load it again', async () => {
    const throwing = folder.install({ 'plugin.js': () => `"use strict";\nexports.default = { id: 'charness', setup: async () => { throw new Error('setup failed on purpose'); } };\n` });
    const written = Date.now();
    await waitUntil(async () => (await callCharnessRpc<PingResult>(server, server.projects[0], 'ping')).output === undefined, 'the plugin going away');
    await waitUntil(async () => (await listAddedPlugins(server, server.projects[0])).some((plugin) => plugin.state.status === 'failed'), 'the plugin being listed as failed');
    assert.deepEqual(
      getPluginUpdateAction({ expectedBuild: throwing.buildHash, ping: null, isSetupFailed: true, waitedMs: Math.max(Date.now() - written, pluginPickUpWindowMs), isRestartedForBuild: false }),
      { action: 'keepServer', reason: 'setupFailed' },
    );
    const repaired = folder.installLabelled('after the throwing one');
    await waitForPing(server, server.projects[0], (ping) => ping.build === repaired.buildHash);
  });
});
