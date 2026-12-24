/**
 * @description The summarizer of the Charness plugin on the pinned OpenCode 2 (`CHARNESS_OPENCODE2_BIN`; needs `yarn build`):
 * a large prose `read` or `webfetch` comes back as the cheap model's summary for the caller's intent, everything else as the
 * built-in gives it; what the cheap model is sent; the saved page, read back under the workers' and under the bot's
 * permission rules.
 * The picker and the timeout: `openCodePluginSummarizer.test.ts`.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { resolveOpenCodeV2Binary } from './openCodeV2Harness/binary';
import { createPluginFolder, waitForPing, type PluginFolder } from './openCodeV2Harness/charnessPlugin';
import { createPluginSessions } from './openCodeV2Harness/pluginSessions';
import { getInputTexts, startScriptedModel, type CapturedModelRequest, type ScriptedModelServer, type ScriptedTurn } from './openCodeV2Harness/scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './openCodeV2Harness/server';
import { getSummaryProviderConfig, summaryMainModelId, summaryModelId, summaryProviderId, summaryProviderKey } from './openCodeV2Harness/summaryProvider';

const binary = resolveOpenCodeV2Binary();
const fact = 'the launch code is ZEBRA-4417';
const summaryOpening = `[Summary by ${summaryModelId} of `;
const workerPermissions = [
  { action: 'external_directory', resource: '/tmp/**', effect: 'allow' },
  { action: 'shell', resource: 'git push*', effect: 'deny' },
];
const botPermissions = [{ action: '*', resource: '*', effect: 'allow' }];
const onePixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

/** `count` lines, numbered as `read` numbers them; the last one is `lastLine`. */
function createProse(count: number, lastLine = fact): string {
  return [...Array.from({ length: count - 1 }, (_, index) => `filler ${index + 1} about nothing at all.`), lastLine].join('\n');
}

function getOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return JSON.stringify(output);
  return output.map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part ? String(part.text) : JSON.stringify(part))).join('\n');
}

describe('the summarizer of large reads and pages', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let folder: PluginFolder;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let site: http.Server;
  let siteUrl: string;
  /** The tool call a prompt with `CASE-<name>` makes the model ask for. */
  const calls = new Map<string, ScriptedTurn>();
  let answerGeneration: (prompt: string) => ScriptedTurn;
  let callCount = 0;
  const { createSession, say } = createPluginSessions(() => server);

  const createSummarySession = () => createSession({ model: { providerID: summaryProviderId, id: summaryMainModelId } });

  const getGenerations = () => model.requests.filter((entry) => entry.kind === 'generate');

  const getPrompt = (request: CapturedModelRequest): string => getInputTexts(request.body.input?.at(-1)).join('\n');

  /** One tool call in a session: what the model got back, and the summary calls made for it. */
  const callTool = async (sessionId: string, tool: 'read' | 'webfetch', input: object) => {
    callCount += 1;
    const name = `C${callCount}`;
    calls.set(name, { kind: 'toolCall', name: tool, input, callId: `call_${name}` });
    const generationsBefore = getGenerations().length;
    await say(sessionId, `CASE-${name} the user's own words`);
    const items = model.requests.flatMap((entry) => (entry.body.input ?? []) as Array<{ type?: string; call_id?: string; output?: unknown }>);
    const item = items.find((entry) => entry.type === 'function_call_output' && entry.call_id === `call_${name}`);
    assert.ok(item, `no result of the call ${name} reached the model`);
    return { output: getOutputText(item.output), generations: getGenerations().slice(generationsBefore) };
  };

  const startServer = async (permissions: object[]) => {
    const started = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: [folder.directory],
      config: { compaction: { background: false }, providers: getSummaryProviderConfig(model.baseUrl), permissions },
    });
    await waitForPing(started, started.projects[0], () => true);
    return started;
  };

  const writeFile = (name: string, content: string | Buffer) => {
    const file = path.join(server.projects[0], name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  before(async () => {
    folder = createPluginFolder();
    answerGeneration = () => ({ kind: 'text', text: 'SUMMARY: the answer' });
    model = await startScriptedModel({
      respond: (request) => {
        if (request.kind === 'generate') return answerGeneration(getPrompt(request));
        if (request.kind !== 'primary') return undefined;
        const last = request.body.input?.at(-1) as { type?: string } | undefined;
        const name = [...JSON.stringify(request.body.input ?? '').matchAll(/CASE-(C\d+)/g)].at(-1)?.[1];
        return (last?.type !== 'function_call_output' && name !== undefined && calls.get(name)) || { kind: 'text', text: 'done' };
      },
    });
    site = http.createServer((request, response) => {
      if (request.url === '/huge') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end(Buffer.alloc(5 * 1024 * 1024 + 1, 'a'));
        return;
      }
      if (request.url === '/data') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ rows: createProse(1500).split('\n') }));
        return;
      }
      if (request.url === '/long') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end(createProse(20_000));
        return;
      }
      response.writeHead(200, { 'content-type': request.url === '/small' ? 'text/html' : 'text/plain; charset=utf-8' });
      response.end(request.url === '/small' ? '<h1>Small</h1>' : createProse(2500));
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    server = await startServer([...workerPermissions, { action: 'read', resource: '*secret*', effect: 'deny' }]);
    writeFile('big.md', createProse(3000));
    writeFile('huge.txt', createProse(20_000));
    writeFile('secret.md', createProse(3000));
    writeFile('big.ts', createProse(1500, 'export const last = 1;'));
    writeFile('big.json', JSON.stringify(createProse(1500).split('\n'), null, 1));
    writeFile('small.md', createProse(20));
    writeFile('picture.txt', Buffer.concat([Buffer.from(onePixelPng, 'base64'), Buffer.alloc(30 * 1024)]));
    writeFile('folder.md/inside.txt', 'inside');
  });

  after(async () => {
    await server?.stop();
    await model?.close();
    site?.closeAllConnections();
    site?.close();
    folder?.remove();
  });

  test('a large prose file is summarized for the intent by the cheap model, which sees only the file and the intent', async () => {
    const sessionId = await createSummarySession();
    const { output, generations } = await callTool(sessionId, 'read', { path: 'big.md', intent: 'what is the launch code' });
    assert.equal(generations.length, 1);
    const [generation] = generations;
    assert.equal(generation.body.model, summaryModelId);
    assert.equal(generation.headers.authorization, `Bearer ${summaryProviderKey}`);
    assert.deepEqual(generation.body.tools ?? [], []);
    assert.deepEqual(generation.body.reasoning, { effort: 'low' });
    assert.equal(generation.body.input?.length, 1);
    const prompt = getPrompt(generation);
    assert.ok(prompt.includes('Question: what is the launch code'), prompt.slice(0, 600));
    assert.ok(prompt.includes(`3000: ${fact}`), 'the far end of the file is in the prompt');
    assert.ok(prompt.includes('1: filler 1 about'));
    assert.ok(!prompt.includes("the user's own words"), 'nothing of the conversation');
    assert.ok(output.startsWith(`${summaryOpening}big.md (`), output.slice(0, 300));
    assert.ok(output.includes('SUMMARY: the answer'), output);
    assert.ok(!output.includes(fact) && !output.includes('Partial'), output);
    const session = await server.request<{ data: { model: { providerID: string; id: string } } }>('GET', `/api/session/${sessionId}`);
    assert.equal(`${session.json?.data.model.providerID}/${session.json?.data.model.id}`, `${summaryProviderId}/${summaryMainModelId}`);
  });

  test('a file beyond what one summary takes is summarized in part and says where to go on', async () => {
    const sessionId = await createSummarySession();
    const { output, generations } = await callTool(sessionId, 'read', { path: 'huge.txt', intent: 'the launch code' });
    const prompt = getPrompt(generations[0]);
    assert.ok(prompt.length < 410_000, `${prompt.length}`);
    const lastSent = Number([...prompt.matchAll(/^(\d+): /gm)].at(-1)?.[1]);
    assert.ok(lastSent > 4000 && lastSent < 20_000, `${lastSent}`);
    assert.ok(output.includes(`only lines up to ${lastSent} were summarized; continue at offset ${lastSent + 1}`), output.slice(-300));
    assert.ok(output.includes('(over '), output.slice(0, 200));
    const next = await callTool(sessionId, 'read', { path: 'huge.txt', offset: lastSent + 1, limit: 2, intent: 'the rest' });
    assert.equal(next.generations.length, 0);
    assert.ok(next.output.includes(`${lastSent + 1}: filler ${lastSent + 1} `), next.output.slice(0, 300));
  });

  test('a line too long for a page is named as not summarized', async () => {
    writeFile('wide.md', [createProse(1000, 'before the wide line'), 'w'.repeat(60_000), createProse(10)].join('\n'));
    const sessionId = await createSummarySession();
    const { output, generations } = await callTool(sessionId, 'read', { path: 'wide.md', intent: 'the launch code' });
    const prompt = getPrompt(generations[0]);
    assert.ok(prompt.includes('1000: before the wide line') && prompt.includes(`1011: ${fact}`) && !prompt.includes('wwww'), prompt.slice(-300));
    assert.ok(output.includes('[Too long for a page and not in the summary: line 1001.]'), output.slice(-300));
  });

  test('a range is the exact text, with force_original too; a large file is not returned whole', async () => {
    const sessionId = await createSummarySession();
    for (const extra of [{}, { force_original: true }]) {
      const ranged = await callTool(sessionId, 'read', { path: 'big.md', offset: 2999, limit: 2, intent: 'the end', ...extra });
      assert.equal(ranged.generations.length, 0);
      assert.ok(ranged.output.includes('2999: filler 2999 about') && ranged.output.includes(`3000: ${fact}`), ranged.output);
    }
    const whole = await callTool(sessionId, 'read', { path: 'big.md', force_original: true, intent: 'all of it' });
    assert.equal(whole.generations.length, 0);
    assert.match(whole.output, /^big\.md is \d+ KiB: too large to return whole\..*offset and limit/);
  });

  test('code, data, small prose, a folder and media are what the built-in gives', async () => {
    const sessionId = await createSummarySession();
    const expected: Array<[string, RegExp]> = [
      ['big.ts', /1: filler 1 about/],
      ['big.json', /filler 1 about/],
      ['small.md', /20: the launch code is ZEBRA-4417/],
      ['folder.md', /inside\.txt/],
      ['picture.txt', /Image read successfully/],
    ];
    for (const [file, pattern] of expected) {
      const { output, generations } = await callTool(sessionId, 'read', { path: file, intent: 'look' });
      assert.equal(generations.length, 0, file);
      assert.match(output, pattern, file);
      assert.ok(!output.includes(summaryOpening), file);
    }
  });

  test('a denied file is refused as the built-in refuses it', async () => {
    const sessionId = await createSummarySession();
    const { output, generations } = await callTool(sessionId, 'read', { path: 'secret.md', intent: 'the launch code' });
    assert.equal(generations.length, 0);
    assert.ok(/secret\.md|denied|rule/i.test(output) && !output.includes('filler'), output.slice(0, 300));
  });

  /** A large page fetched, then read back from where it was saved. */
  const assertPageSavedAndReadBack = async () => {
    const sessionId = await createSummarySession();
    const eventsFrom = server.events.events.length;
    const { output, generations } = await callTool(sessionId, 'webfetch', { url: `${siteUrl}/page`, intent: 'the launch code' });
    assert.equal(generations.length, 1);
    assert.ok(getPrompt(generations[0]).includes(`2500: ${fact}`), 'the far end of the page is in the prompt');
    assert.ok(output.startsWith(`${summaryOpening}${siteUrl}/page (`), output.slice(0, 300));
    const savedPath = /saved to (\S+?):/.exec(output)?.[1] ?? '';
    assert.match(savedPath, /\/opencode\/tool-output\/tool_[0-9a-f]{12}[0-9a-z]+\.md$/);
    assert.ok(savedPath.startsWith(server.root), savedPath);
    assert.equal(fs.readFileSync(savedPath, 'utf8'), createProse(2500));
    assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600);
    const back = await callTool(sessionId, 'read', { path: savedPath, offset: 2500, intent: 'exact text' });
    assert.ok(back.output.includes(`2500: ${fact}`), back.output.slice(0, 300));
    assert.deepEqual(server.events.events.slice(eventsFrom).filter((event) => event.type === 'permission.asked'), []);
  };

  test("a large page is summarized and saved whole, and reads back under the workers' rules with no prompt", async () => {
    await assertPageSavedAndReadBack();
  });

  test("the same under the bot's rules", async () => {
    const workerServer = server;
    server = await startServer(botPermissions);
    try {
      await assertPageSavedAndReadBack();
    } finally {
      await server.stop();
      server = workerServer;
    }
  });

  test('a page beyond what one summary takes is summarized in part and says where to go on in the saved file', async () => {
    const sessionId = await createSummarySession();
    const { output, generations } = await callTool(sessionId, 'webfetch', { url: `${siteUrl}/long`, intent: 'the launch code' });
    const lastSent = Number([...getPrompt(generations[0]).matchAll(/^(\d+): /gm)].at(-1)?.[1]);
    assert.ok(lastSent > 4000 && lastSent < 20_000, `${lastSent}`);
    assert.ok(output.includes(`only lines up to ${lastSent} of 20000 were summarized; continue with read of the saved file at offset ${lastSent + 1}`), output.slice(-300));
    const savedPath = /saved to (\S+?):/.exec(output)?.[1] ?? '';
    const next = await callTool(sessionId, 'read', { path: savedPath, offset: lastSent + 1, limit: 2, intent: 'the rest' });
    assert.ok(next.output.includes(`${lastSent + 1}: filler ${lastSent + 1} `), next.output.slice(0, 300));
  });

  test('a small page and data are what the built-in gives; a page over 5 MiB is its error', async () => {
    const sessionId = await createSummarySession();
    for (const [url, pattern] of [['/small', /Small/], ['/data', /filler 1 about/], ['/huge', /Unable to fetch|too large/i]] as const) {
      const { output, generations } = await callTool(sessionId, 'webfetch', { url: `${siteUrl}${url}`, intent: 'look' });
      assert.equal(generations.length, 0, url);
      assert.match(output, pattern, url);
    }
  });

  test('two sessions at once each get the summary of their own file', async () => {
    writeFile('first.md', createProse(3000, 'MARKER-FIRST'));
    writeFile('second.md', createProse(3000, 'MARKER-SECOND'));
    answerGeneration = (prompt) => prompt.includes('MARKER-FIRST')
      ? { kind: 'text', text: 'SUMMARY-OF-FIRST', chunks: 3, delayMs: 500 }
      : { kind: 'text', text: 'SUMMARY-OF-SECOND' };
    const sessions = [await createSummarySession(), await createSummarySession()];
    const [first, second] = await Promise.all([
      callTool(sessions[0], 'read', { path: 'first.md', intent: 'the marker' }),
      callTool(sessions[1], 'read', { path: 'second.md', intent: 'the marker' }),
    ]);
    assert.ok(first.output.includes('SUMMARY-OF-FIRST') && first.output.includes('first.md') && !first.output.includes('SECOND'), first.output);
    assert.ok(second.output.includes('SUMMARY-OF-SECOND') && second.output.includes('second.md') && !second.output.includes('FIRST'), second.output);
  });

  test('a summary that fails gives the start of the original and how to go on', async () => {
    answerGeneration = () => ({ kind: 'error', status: 400, body: { error: { message: 'refused', type: 'invalid_request_error' } } });
    const sessionId = await createSummarySession();
    const file = await callTool(sessionId, 'read', { path: 'big.md', intent: 'the launch code' });
    assert.ok(file.output.startsWith(`[No summary of big.md (${summaryModelId} failed)`), file.output.slice(0, 300));
    assert.ok(file.output.includes('1: filler 1 about') && file.output.includes('offset'), file.output.slice(0, 600));
    const page = await callTool(sessionId, 'webfetch', { url: `${siteUrl}/page`, intent: 'the launch code' });
    assert.ok(page.output.startsWith(`[No summary of ${siteUrl}/page (${summaryModelId} failed). The whole page is saved to `), page.output.slice(0, 300));
    const offset = Number(/at offset (\d+)/.exec(page.output)?.[1]);
    assert.ok(page.output.includes(`${offset - 1}: filler ${offset - 1} `) && !page.output.includes(`${offset}: filler`), page.output.slice(-200));
  });

  test('a cheap model that does not answer in time: the call to the provider is ended, not left running', async () => {
    const timeout = 'summaryTimeoutMs = 60_000';
    try {
      const impatient = folder.install({ 'summarizeText.js': (shipped) => {
        assert.ok(shipped.includes(timeout));
        return shipped.replace(timeout, 'summaryTimeoutMs = 1_000');
      } });
      await waitForPing(server, server.projects[0], (ping) => ping.build === impatient.buildHash);
      answerGeneration = () => ({ kind: 'hang', text: 'SUMMARY: it goes on' });
      const { output, generations } = await callTool(await createSummarySession(), 'read', { path: 'big.md', intent: 'the launch code' });
      assert.equal(generations.length, 1);
      assert.ok(output.startsWith(`[No summary of big.md (${summaryModelId} did not answer within 1 s)`), output.slice(0, 300));
      const deadline = Date.now() + 5000;
      while (model.hangingCount() > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(model.hangingCount(), 0);
    } finally {
      const shipped = folder.install();
      await waitForPing(server, server.projects[0], (ping) => ping.build === shipped.buildHash);
    }
  });

  test('a session whose provider has no summary model gets the built-in result', async () => {
    const sessionId = await createSession();
    const { output, generations } = await callTool(sessionId, 'read', { path: 'big.md', intent: 'the launch code' });
    assert.equal(generations.length, 0);
    assert.ok(output.includes('1: filler 1 about') && !output.includes('Summary by'), output.slice(0, 300));
  });
});
