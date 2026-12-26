/**
 * @description What the pinned OpenCode 2 sends the model for a compaction with the Charness plugin loaded
 * (`CHARNESS_OPENCODE2_BIN`; needs `yarn build`, the plugin under test is the built one): our prompt in place of OpenCode's for
 * a first summary, an update, the second try, a shrunk request, a compressed body, an automatic compaction and Claude inside
 * OpenCode; what happens when it cannot be put in; which compaction an instruction reaches; the self-review switch.
 * Every assertion reads the captured request, the stand-in's input or the server's event, never the scripted answer.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { compactionGapsStartMarker, compactionOpenWorkGuidance, compactionSummaryGuidance, compactionWaitingQuestionsGuidance } from '../opencodePlugin/compactionGuidance';
import type { PingResult } from '../opencodePlugin/rpc';
import { summaryPromptOpening, summaryUpdatePromptOpening } from '../opencodePlugin/summaryPrompt';
import { openCodeSummaryOpenings } from '../opencodePlugin/replaceCompactionPrompt';
import { resolveOpenCodeV2Binary } from './openCodeV2Harness/binary';
import { createPluginFolder, waitForPing, type PluginFolder } from './openCodeV2Harness/charnessPlugin';
import { getEventSessionId } from './openCodeV2Harness/eventStream';
import { claudeAgentProviderId } from '../opencodePlugin/claudeAgentProvider';
import { connectFakeClaude, createFakeClaude, type FakeClaude } from './openCodeV2Harness/fakeClaudeSetup';
import { createAscendingId, createPluginSessions } from './openCodeV2Harness/pluginSessions';
import { contextOverflowError, getInputTexts, startScriptedModel, type CapturedModelRequest, type ScriptedModelServer } from './openCodeV2Harness/scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './openCodeV2Harness/server';

const binary = resolveOpenCodeV2Binary();
const rewordedOpening = 'Please summarize the conversation above';
/** Over the ceiling that `buffer` leaves of the scripted model's window: the next step compacts by itself. */
const overCeilingTokens = 25_000;
const compactionConfig = { background: false, buffer: 180_000, keep: { tokens: 200 } };

/** A plugin that changes compaction requests before ours sees them, as told by a `MUTATE-<how>` in the conversation. */
const requestMutatorSource = `'use strict';
const zlib = require('node:zlib');
const compressors = { gzip: zlib.gzipSync, zstd: zlib.zstdCompressSync };
module.exports = {
  id: 'request-mutator',
  setup: async (context) => {
    await context.session.hook('http.request', async (event) => {
      if (event.kind !== 'compaction') return;
      const { request } = event;
      let text = await request.clone().text();
      const encoding = Object.keys(compressors).find((name) => text.includes('MUTATE-' + name));
      const isReworded = text.includes('MUTATE-reword');
      if (!encoding && !isReworded) return;
      if (isReworded) text = text.replaceAll('${openCodeSummaryOpenings[0]}', '${rewordedOpening}');
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      if (encoding) headers.set('content-encoding', encoding);
      event.request = new Request(request.url, { method: request.method, headers, body: encoding ? compressors[encoding](Buffer.from(text)) : text, signal: request.signal });
    });
  },
};
`;

/** The same for the model calls of \`claude-agent\`; listed after ours, so that its wrapper is called first. */
const callMutatorSource = `'use strict';
module.exports = {
  id: 'call-mutator',
  setup: async (context) => {
    await context.aisdk.hook('language', (event) => {
      const model = event.language;
      if (!model) return;
      event.language = new Proxy(model, {
        get(target, key) {
          if (key === 'doStream') return (call) => {
            const prompt = JSON.stringify(call.prompt);
            if (!prompt.includes('MUTATE-reword')) return target.doStream(call);
            return target.doStream({ ...call, prompt: JSON.parse(prompt.replaceAll('${openCodeSummaryOpenings[0]}', '${rewordedOpening}')) });
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }, { providerID: '${claudeAgentProviderId}' });
  },
};
`;

/** A plugin folder with one file. */
function createTestPlugin(root: string, name: string, source: string): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'index.js'), source);
  return directory;
}

/** How long the plugin may take to handle an event the test has seen already, and how often that is asked. */
const eventHandlingTimeoutMs = 15_000;
const eventHandlingPollMs = 200;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function getRequestTexts(request: CapturedModelRequest): string[] {
  return (request.body.input ?? []).flatMap(getInputTexts);
}

function countOccurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

/** @description The request carries our prompt once, as its last message, with everything a summary is asked for. */
function assertOurPrompt(request: CapturedModelRequest, opening: string, instruction?: string): string {
  const texts = getRequestTexts(request);
  const ours = texts.filter((text) => text.startsWith(summaryPromptOpening) || text.startsWith(summaryUpdatePromptOpening));
  assert.equal(ours.length, 1, texts.map((text) => text.slice(0, 80)).join(' | '));
  const [prompt] = ours;
  assert.ok(prompt.startsWith(opening), prompt.slice(0, 200));
  assert.deepEqual(getInputTexts(request.body.input?.at(-1)), [prompt]);
  for (const part of ['<template>', '## Goals', '## Relevant Files', compactionSummaryGuidance, compactionWaitingQuestionsGuidance, compactionOpenWorkGuidance]) assert.ok(prompt.includes(part), part.slice(0, 60));
  if (instruction !== undefined) assert.ok(prompt.endsWith(instruction), prompt.slice(-300));
  assert.ok(!texts.some((text) => openCodeSummaryOpenings.some((other) => text.startsWith(other))), 'OpenCode\'s own prompt is gone');
  return prompt;
}

describe('the compaction requests of the Charness plugin', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let root: string;
  let folder: PluginFolder;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  const { createSession, waitForSessionEvent, post, say, rpc, compactByRpc, compact } = createPluginSessions(() => server);

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compaction-live-')));
    folder = createPluginFolder();
    model = await startScriptedModel({
      respond: (request) => {
        const texts = getInputTexts(request.body.input?.at(-1));
        // A summary prompt that was reworded is still a summary call.
        if (texts.some((text) => text.startsWith(rewordedOpening))) return { kind: 'text', text: '## Objective\n- reworded' };
        // The parent is told of its sub-agent's answer by itself, whenever that happens.
        if (texts.some((text) => text.startsWith('<background-result'))) return { kind: 'text', text: 'noted' };
        return undefined;
      },
    });
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: [createTestPlugin(root, 'request-mutator', requestMutatorSource), folder.directory],
      projects: ['project', 'second'],
      config: { compaction: compactionConfig },
    });
    await waitForPing(server, server.projects[0], () => true);
  });

  after(async () => {
    await server?.stop();
    await model?.close();
    folder?.remove();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const getCompactionRequests = () => model.requests.filter((entry) => entry.kind === 'compaction');

  /** The compaction requests made since `count` of them were there. */
  const getNewCompactionRequests = (count: number) => getCompactionRequests().slice(count);

  /** A session with one answered question. */
  const createTalkedSession = async (text = 'remember the colour teal') => {
    const sessionId = await createSession();
    model.enqueue({ kind: 'text', text: 'noted' });
    await say(sessionId, text);
    return sessionId;
  };

  /** A build of the plugin that cannot read any conversation. */
  const installUnreadable = async () => {
    const readCall = 'context.session.context({ sessionID: sessionId })';
    const unreadable = folder.install({ 'compactionHooks.js': (shipped) => {
      assert.equal(countOccurrences(shipped, readCall), 1);
      return shipped.replace(readCall, `Promise.reject(new Error('unreadable on purpose'))`);
    } });
    await waitForPing(server, server.projects[0], (ping) => ping.build === unreadable.buildHash);
  };

  const installRepaired = async () => {
    const repaired = folder.install();
    await waitForPing(server, server.projects[0], (ping) => ping.build === repaired.buildHash);
  };

  /**
   * With {@link installUnreadable} a compaction runs only when no instruction waits for the session: asked for until one does,
   * because the plugin hears of what ended the instruction after the test. It then carries OpenCode's own prompt.
   */
  const assertNoInstructionWaits = async (sessionId: string) => {
    const deadline = Date.now() + eventHandlingTimeoutMs;
    const count = getCompactionRequests().length;
    let ended = await compact(sessionId);
    while (ended.type === 'session.compaction.failed' && Date.now() < deadline) {
      await sleep(eventHandlingPollMs);
      ended = await compact(sessionId);
    }
    assert.equal(ended.type, 'session.compaction.ended', JSON.stringify(ended.data));
    const texts = getRequestTexts(getNewCompactionRequests(count)[0]);
    assert.ok(texts.at(-1)?.startsWith(openCodeSummaryOpenings[0]), texts.at(-1)?.slice(0, 200));
  };

  test('a first and a second compaction carry our prompt, each with its own instruction, and none of OpenCode\'s', async () => {
    const quote = `${openCodeSummaryOpenings[0]} — what does that sentence mean?`;
    const sessionId = await createSession();
    // The quoting message starts like a summary prompt, so the scripted model answers it as one by itself.
    await say(sessionId, quote);
    let count = getCompactionRequests().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-ONE')).type, 'session.compaction.ended');
    const [first, ...others] = getNewCompactionRequests(count);
    assert.equal(others.length, 0);
    const texts = getRequestTexts(first);
    // The one message of the conversation that quotes an opening stays as it was.
    assert.deepEqual(texts.filter((text) => openCodeSummaryOpenings.some((opening) => text.startsWith(opening))), [quote]);
    const prompt = getInputTexts(first.body.input?.at(-1))[0];
    assert.ok(prompt.startsWith(summaryPromptOpening), prompt.slice(0, 200));
    assert.ok(prompt.endsWith('INSTRUCTION-ONE'));
    assert.ok(prompt.includes(compactionGapsStartMarker), 'the self-review is asked for unless it was switched off');
    assert.equal(countOccurrences(texts.join('\n'), summaryPromptOpening), 1);

    model.enqueue({ kind: 'text', text: 'noted' });
    await say(sessionId, 'and the shape is a circle');
    count = getCompactionRequests().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-TWO')).type, 'session.compaction.ended');
    const [second] = getNewCompactionRequests(count);
    const update = assertOurPrompt(second, summaryUpdatePromptOpening, 'INSTRUCTION-TWO');
    assert.ok(!update.includes('INSTRUCTION-ONE'));
  });

  test('the second try after an answer without headings keeps our prompt, before OpenCode\'s one-line reminder', async () => {
    const sessionId = await createTalkedSession();
    model.enqueueCompaction({ kind: 'text', text: 'I will not follow the format.' });
    const count = getCompactionRequests().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-NUDGE')).type, 'session.compaction.ended');
    const requests = getNewCompactionRequests(count);
    assert.equal(requests.length, 2);
    const texts = getRequestTexts(requests[1]);
    assert.ok(texts.at(-1)?.startsWith('The previous response did not fill in'), texts.at(-1));
    assert.ok(texts.at(-2)?.startsWith(summaryPromptOpening), texts.at(-2)?.slice(0, 200));
    assert.ok(texts.at(-2)?.endsWith('INSTRUCTION-NUDGE'));
    assert.ok(!texts.some((text) => openCodeSummaryOpenings.some((opening) => text.startsWith(opening))));
  });

  test('a request shrunk after a context overflow keeps our prompt', async () => {
    const filler = Array.from({ length: 150 }, (_, index) => `filler ${index} words words words`).join('\n');
    const sessionId = await createTalkedSession('the first question');
    await compact(sessionId);
    // Several exchanges, so that there is something older than the latest one to leave out.
    for (const name of ['one', 'two', 'three', 'four', 'five', 'six']) {
      // The count OpenCode sizes the smaller request from: it aims at a share of the one that was rejected.
      model.enqueue({ kind: 'text', text: 'ok', usage: { inputTokens: 14_000, outputTokens: 10 } });
      await say(sessionId, `question ${name}\n${filler}`);
    }
    model.enqueueCompaction(contextOverflowError);
    const count = getCompactionRequests().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-SHRUNK')).type, 'session.compaction.ended');
    const requests = getNewCompactionRequests(count);
    assert.equal(requests.length, 2);
    assert.ok(JSON.stringify(requests[1].body).length < JSON.stringify(requests[0].body).length, 'the second request is smaller');
    for (const request of requests) assertOurPrompt(request, summaryUpdatePromptOpening, 'INSTRUCTION-SHRUNK');
  });

  for (const encoding of ['gzip', 'zstd']) {
    test(`a ${encoding} request body gets our prompt and stays ${encoding}`, async () => {
      const sessionId = await createTalkedSession(`MUTATE-${encoding}`);
      const count = getCompactionRequests().length;
      assert.equal((await compact(sessionId, 'INSTRUCTION-PACKED')).type, 'session.compaction.ended');
      const [request] = getNewCompactionRequests(count);
      assert.equal(request.headers['content-encoding'], encoding);
      assertOurPrompt(request, summaryPromptOpening, 'INSTRUCTION-PACKED');
    });
  }

  test('a manual compaction whose prompt opens differently fails with our message and nothing is sent', async () => {
    const sessionId = await createTalkedSession('MUTATE-reword');
    const before = model.requests.length;
    const ended = await compact(sessionId, 'INSTRUCTION-LOST');
    assert.equal(ended.type, 'session.compaction.failed');
    assert.match(JSON.stringify(ended.data), /Charness could not put its compaction prompt into the request/);
    assert.deepEqual(model.requests.slice(before).filter((request) => request.kind !== 'title'), []);
  });

  test('an automatic compaction carries our prompt, and one that cannot take it goes out as it was and the turn goes on', async () => {
    for (const isReworded of [false, true]) {
      const sessionId = await createSession();
      model.enqueue({ kind: 'text', text: 'big', usage: { inputTokens: overCeilingTokens, outputTokens: 10 } });
      await say(sessionId, isReworded ? 'MUTATE-reword' : 'a long story');
      const count = getCompactionRequests().length;
      const logged = server.log().length;
      const from = server.events.events.length;
      const primaryCount = model.requests.filter((entry) => entry.kind === 'primary').length;
      model.enqueue({ kind: 'text', text: 'after the compaction' });
      await say(sessionId, 'go on');
      await waitForSessionEvent(sessionId, /^session\.compaction\.ended$/, from);
      const failures = server.events.events.slice(from).filter((event) => getEventSessionId(event) === sessionId && /failed/.test(event.type));
      assert.deepEqual(failures, []);
      if (isReworded) {
        const sent = model.requests.filter((entry) => getInputTexts(entry.body.input?.at(-1)).some((text) => text.startsWith(rewordedOpening))).at(-1);
        assert.ok(sent, 'the request went out as it was');
        assert.ok(!getRequestTexts(sent).some((text) => text.startsWith(summaryPromptOpening)));
        assert.match(server.log().slice(logged), /goes out without the Charness prompt/);
      } else {
        const [request] = getNewCompactionRequests(count);
        assertOurPrompt(request, summaryPromptOpening);
      }
      assert.ok(model.requests.filter((entry) => entry.kind === 'primary').length > primaryCount, 'the turn went on to the model');
    }
  });

  test('a second compaction is refused while one is pending, which runs without the instruction', async () => {
    const sessionId = await createTalkedSession();
    model.enqueue({ kind: 'hang', text: 'working' });
    const from = server.events.events.length;
    await post(sessionId, 'a long one');
    await waitForSessionEvent(sessionId, /^session\.text\.delta$/, from);
    const pendingId = createAscendingId();
    const admitted = await server.request('POST', `/api/session/${sessionId}/compact`, { id: pendingId });
    assert.equal(admitted.status, 200, admitted.text);
    const count = getCompactionRequests().length;
    const refused = await compactByRpc(sessionId, createAscendingId(), 'INSTRUCTION-REFUSED');
    assert.match(refused.response.text, /anotherCompactionPending/);
    assert.ok(refused.response.text.includes(pendingId), refused.response.text);
    model.releaseHanging();
    await waitForSessionEvent(sessionId, /^session\.compaction\.ended$/, from);
    await waitForSessionEvent(sessionId, /^session\.execution\.succeeded$/, from);
    const [ran] = getNewCompactionRequests(count);
    assert.ok(!JSON.stringify(ran.body).includes('INSTRUCTION-REFUSED'));

    model.enqueue({ kind: 'text', text: 'ok' });
    await say(sessionId, 'more to say');
    const again = getCompactionRequests().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-SENT-AGAIN')).type, 'session.compaction.ended');
    assertOurPrompt(getNewCompactionRequests(again)[0], summaryUpdatePromptOpening, 'INSTRUCTION-SENT-AGAIN');
  });

  test('the same id sent again is the same compaction while pending, and alreadyStarted after it ran', async () => {
    const sessionId = await createTalkedSession();
    model.enqueue({ kind: 'hang', text: 'working' });
    const from = server.events.events.length;
    await post(sessionId, 'a long one');
    await waitForSessionEvent(sessionId, /^session\.text\.delta$/, from);
    const id = createAscendingId();
    const count = getCompactionRequests().length;
    const first = await compactByRpc(sessionId, id, 'INSTRUCTION-SAME');
    const second = await compactByRpc(sessionId, id, 'INSTRUCTION-SAME');
    assert.equal(first.output?.id, id, first.response.text);
    assert.deepEqual(second.output, first.output, second.response.text);
    model.releaseHanging();
    await waitForSessionEvent(sessionId, /^session\.compaction\.ended$/, from);
    await waitForSessionEvent(sessionId, /^session\.execution\.succeeded$/, from);
    const third = await compactByRpc(sessionId, id, 'INSTRUCTION-SAME');
    assert.match(third.response.text, /alreadyStarted/);
    await sleep(500);
    const requests = getNewCompactionRequests(count);
    assert.equal(requests.length, 1);
    assertOurPrompt(requests[0], summaryPromptOpening, 'INSTRUCTION-SAME');
  });

  test('a compaction that failed is sent again under a new id and carries the instruction', async () => {
    const sessionId = await createTalkedSession();
    model.enqueueCompaction({ kind: 'error', status: 400, body: { error: { message: 'refused on purpose', type: 'invalid_request_error' } } });
    assert.equal((await compact(sessionId, 'INSTRUCTION-RETRIED')).type, 'session.compaction.failed');
    const count = getCompactionRequests().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-RETRIED')).type, 'session.compaction.ended');
    assertOurPrompt(getNewCompactionRequests(count)[0], summaryPromptOpening, 'INSTRUCTION-RETRIED');
  });

  test('a compaction the server refuses is an error to the caller', async () => {
    const sessionId = await createTalkedSession();
    const answer = await compactByRpc(sessionId, 'not-a-message-id', 'INSTRUCTION-BOGUS');
    assert.match(answer.response.text, /compactionRefused/);
  });

  test('a compaction asked while a turn runs that first compacts by itself leaves the instruction to its own', async () => {
    const sessionId = await createTalkedSession('some history to summarize');
    model.enqueue({ ...contextOverflowError, delayMs: 2000 }, { kind: 'text', text: 'done after the overflow' });
    const count = getCompactionRequests().length;
    const primaryCount = model.requests.filter((entry) => entry.kind === 'primary').length;
    const from = server.events.events.length;
    await post(sessionId, 'one more question');
    await model.waitForPrimaryRequest(primaryCount + 1);
    const answer = await compactByRpc(sessionId, createAscendingId(), 'INSTRUCTION-WAITING');
    assert.ok(answer.output, answer.response.text);
    await waitForSessionEvent(sessionId, /^session\.execution\.succeeded$/, from);
    await model.waitForRequest('compaction', count + 2);
    const [own, asked] = getNewCompactionRequests(count);
    assert.ok(!JSON.stringify(own.body).includes('INSTRUCTION-WAITING'), 'the compaction after the overflow has no instruction');
    assert.ok(getInputTexts(asked.body.input?.at(-1))[0].endsWith('INSTRUCTION-WAITING'));
  });

  test('a session of another folder is not compacted from here', async () => {
    const sessionId = await createSession({ location: { directory: server.projects[1] } });
    await waitForPing(server, server.projects[1], () => true);
    const count = getCompactionRequests().length;
    for (const [method, input] of [['compact', { sessionID: sessionId, id: createAscendingId() }], ['setSessionFlags', { sessionID: sessionId, selfReviewOff: true }]] as const) {
      const answer = await rpc(method, input, server.projects[0]);
      assert.match(answer.response.text, /sessionNotHere/);
      assert.ok(answer.response.text.includes(server.projects[1]), answer.response.text);
    }
    assert.equal(getCompactionRequests().length, count);
  });

  test('a deleted session is a declared error of every method that names one', async () => {
    const sessionId = await createTalkedSession();
    assert.ok((await server.request('DELETE', `/api/session/${sessionId}`)).status < 300);
    for (const [method, input] of [['compact', { id: createAscendingId() }], ['setSessionFlags', { selfReviewOff: true }], ['takeSkillsGivenTwiceNote', {}]] as const) {
      const answer = await rpc(method, { sessionID: sessionId, ...input });
      assert.match(answer.response.text, /sessionNotFound/, method);
    }
  });

  test('a conversation that cannot be read fails a compaction with an instruction and says why; the next one, with none, runs', async () => {
    const sessionId = await createTalkedSession();
    try {
      await installUnreadable();
      const before = model.requests.length;
      const failed = await compact(sessionId, 'INSTRUCTION-UNREAD');
      assert.equal(failed.type, 'session.compaction.failed');
      assert.match(JSON.stringify(failed.data), /Charness could not read the conversation to add the instruction/);
      assert.deepEqual(model.requests.slice(before).filter((request) => request.kind !== 'title'), []);
      await assertNoInstructionWaits(sessionId);
    } finally {
      await installRepaired();
    }
  });

  test('a waiting compaction that is cancelled never runs, and its instruction fails no later one', async () => {
    const sessionId = await createTalkedSession();
    model.enqueue({ kind: 'hang', text: 'working' });
    const from = server.events.events.length;
    await post(sessionId, 'a long one');
    await waitForSessionEvent(sessionId, /^session\.text\.delta$/, from);
    const id = createAscendingId();
    const count = getCompactionRequests().length;
    const asked = await compactByRpc(sessionId, id, 'INSTRUCTION-CANCELLED');
    assert.equal(asked.output?.id, id, asked.response.text);
    const answer = await server.request('DELETE', `/api/session/${sessionId}/inbox/${id}`);
    assert.equal(answer.status, 204, answer.text);
    const cancelled = await waitForSessionEvent(sessionId, /^session\.inbox\.cancelled$/, from);
    assert.deepEqual(cancelled.data, { sessionID: sessionId, inboxID: id });
    model.releaseHanging();
    await waitForSessionEvent(sessionId, /^session\.execution\.succeeded$/, from);
    assert.equal(getCompactionRequests().length, count);
    try {
      await installUnreadable();
      await assertNoInstructionWaits(sessionId);
    } finally {
      await installRepaired();
    }
  });

  test('the self-review switched off on a session is off for its sub-agent too, and on again when switched back', async () => {
    const parentId = await createTalkedSession();
    const childId = await createSession({ parentID: parentId });
    model.enqueue({ kind: 'text', text: 'the sub-agent answers' });
    await say(childId, 'do the sub task');
    for (const selfReviewOff of [true, false]) {
      const set = await rpc('setSessionFlags', { sessionID: parentId, selfReviewOff });
      assert.deepEqual(set.output, {}, set.response.text);
      model.enqueue({ kind: 'text', text: 'ok' });
      await say(childId, 'one more step');
      const count = getCompactionRequests().length;
      assert.equal((await compact(childId)).type, 'session.compaction.ended');
      const prompt = getInputTexts(getNewCompactionRequests(count)[0].body.input?.at(-1))[0];
      assert.equal(prompt.includes(compactionGapsStartMarker), !selfReviewOff);
      assert.ok(prompt.includes(compactionOpenWorkGuidance));
    }
  });

  test('every model call of these tests was one a test expected', () => {
    assert.deepEqual(model.unscripted.map((request) => getRequestTexts(request).at(-1)?.slice(0, 200)), []);
  });
});

describe('the compaction of Claude inside OpenCode with the Charness plugin', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let root: string;
  let folder: PluginFolder;
  let server: OpenCodeV2Server;
  let fake: FakeClaude;
  const { createSession, say, compact } = createPluginSessions(() => server);

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-compaction-live-')));
    folder = createPluginFolder();
    fake = createFakeClaude(root);
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      plugins: [folder.directory, createTestPlugin(root, 'call-mutator', callMutatorSource)],
      environment: fake.environment,
      config: { compaction: compactionConfig },
    });
    await waitForPing(server, server.projects[0], () => true);
    await connectFakeClaude(server, server.projects[0]);
  });

  after(async () => {
    await server?.stop();
    folder?.remove();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const createClaudeSession = () => createSession({ model: { providerID: claudeAgentProviderId, id: 'opus' } });

  /** The stand-in was sent our prompt, once, with the instruction, and nothing of OpenCode's. */
  const assertOurClaudePrompt = (messageCount: number, instruction: string) => {
    const sent = fake.readMessages().slice(messageCount).map((texts) => texts.join('\n')).filter((text) => text.includes(instruction));
    assert.equal(sent.length, 1, JSON.stringify(fake.readMessages().slice(messageCount)).slice(0, 2000));
    const [text] = sent;
    assert.equal(countOccurrences(text, summaryPromptOpening) + countOccurrences(text, summaryUpdatePromptOpening), 1);
    for (const opening of openCodeSummaryOpenings) assert.equal(countOccurrences(text, opening), 0, opening);
    assert.ok(text.includes('<template>'));
  };

  test('the same prompt arrives, also right after an update of the plugin', async () => {
    const sessionId = await createClaudeSession();
    await say(sessionId, 'remember the colour teal');
    let count = fake.readMessages().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-CLAUDE')).type, 'session.compaction.ended');
    assertOurClaudePrompt(count, 'INSTRUCTION-CLAUDE');

    const installed = folder.installLabelled('updated under claude');
    await waitForPing(server, server.projects[0], (ping: PingResult) => ping.build === installed.buildHash);
    await say(sessionId, 'and the shape is a circle');
    count = fake.readMessages().length;
    assert.equal((await compact(sessionId, 'INSTRUCTION-UPDATED')).type, 'session.compaction.ended');
    assertOurClaudePrompt(count, 'INSTRUCTION-UPDATED');
  });

  test('a prompt that opens differently fails a manual compaction and nothing is sent', async () => {
    const sessionId = await createClaudeSession();
    await say(sessionId, 'MUTATE-reword');
    const count = fake.readMessages().length;
    const ended = await compact(sessionId, 'INSTRUCTION-LOST');
    assert.equal(ended.type, 'session.compaction.failed');
    assert.match(JSON.stringify(ended.data), /Charness could not put its compaction prompt into the request/);
    // The server names the conversation on its own time: that request is not the compaction's.
    assert.deepEqual(fake.readMessages().slice(count).filter((texts) => !texts.join('\n').endsWith('Reply with only the title.')), []);
  });
});
