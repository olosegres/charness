/**
 * @description The skills that come back after a compaction on the pinned OpenCode 2 with the Charness plugin loaded
 * (`CHARNESS_OPENCODE2_BIN`; needs `yarn build`): one message right behind the summary, the same in every later request;
 * what it holds when a skill changed, went away, is in the context already, or when the plugin has no record of the
 * conversation; the note of a skill given twice. Every assertion reads the captured request or the plugin's answer.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { compactionSkillsBlockEndMarker, compactionSkillsBlockStartMarker } from '../opencodePlugin/compactionGuidance';
import { skillsRestoreHeader } from '../opencodePlugin/skillsRestoreText';
import { resolveOpenCodeV2Binary } from './openCodeV2Harness/binary';
import { createPluginFolder, waitForPing, type PluginFolder } from './openCodeV2Harness/charnessPlugin';
import { createAscendingId, createPluginSessions } from './openCodeV2Harness/pluginSessions';
import { contextOverflowError, getInputTexts, startScriptedModel, type CapturedModelRequest, type ScriptedModelServer } from './openCodeV2Harness/scriptedModel';
import { getLocationQuery, startOpenCodeV2Server, type OpenCodeV2Server } from './openCodeV2Harness/server';

const binary = resolveOpenCodeV2Binary();
/** Longer than what the server keeps of a tool's output beside a summary. */
const skillLineCount = 60;
const statusInContext = 'its full text is already in your context';
const statusUnavailable = 'was loaded before but is not available now';

/** The text of a skill: its lines are unlike any other skill's. */
function createSkillBody(name: string, version = 'first'): string {
  return Array.from({ length: skillLineCount }, (_, index) => `${name.toUpperCase()} rule ${index} of the ${version} version: keep to it.`).join('\n');
}

function createSummary(skillNames: readonly string[]): string {
  return ['## Objective', '- scripted summary', compactionSkillsBlockStartMarker, ...skillNames, compactionSkillsBlockEndMarker].join('\n');
}

describe('the skills restored after a compaction', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let folder: PluginFolder;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  const { createSession, waitForSessionEvent, post, say, rpc, compactByRpc, compact } = createPluginSessions(() => server);

  const getSkillFolder = (name: string) => path.join(server.projects[0], '.opencode', 'skills', name);

  const writeSkill = (name: string, body: string) => {
    fs.mkdirSync(getSkillFolder(name), { recursive: true });
    fs.writeFileSync(path.join(getSkillFolder(name), 'SKILL.md'), `---\nname: ${name}\ndescription: the ${name} skill\n---\n${body}\n`);
  };

  /** Wait until the server offers the skill with this text, or (`null`) no longer offers it. */
  const waitForSkill = async (name: string, body: string | null) => {
    const deadline = Date.now() + 30_000;
    let isThere = false;
    while (!isThere) {
      const listed = await server.request<{ data: Array<{ name: string; content: string }> }>('GET', `/api/skill?${getLocationQuery(server.projects[0])}`);
      const skill = listed.json?.data.find((entry) => entry.name === name);
      isThere = body === null ? skill === undefined : skill?.content.trimEnd() === body;
      if (isThere) return;
      assert.ok(Date.now() < deadline, `the server did not pick the skill ${name} up: ${listed.text.slice(0, 300)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  before(async () => {
    folder = createPluginFolder();
    model = await startScriptedModel();
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', model, plugins: [folder.directory], config: { compaction: { background: false } } });
    for (const name of ['alpha', 'beta', 'gamma', 'delta']) writeSkill(name, createSkillBody(name));
    await waitForPing(server, server.projects[0], () => true);
    for (const name of ['alpha', 'beta', 'gamma', 'delta']) await waitForSkill(name, createSkillBody(name));
  });

  after(async () => {
    await server?.stop();
    await model?.close();
    folder?.remove();
  });

  const getPrimaryRequests = () => model.requests.filter((entry) => entry.kind === 'primary');

  const getLastPrimaryRequest = (): CapturedModelRequest => {
    const request = getPrimaryRequests().at(-1);
    assert.ok(request);
    return request;
  };

  /** A turn in which the model loads the skill with the tool. */
  const loadSkill = async (sessionId: string, name: string) => {
    model.enqueue({ kind: 'toolCall', name: 'skill', input: { id: name } }, { kind: 'text', text: 'loaded' });
    await say(sessionId, `load ${name}`);
  };

  /** A plain turn; answers the request it sent. */
  const talk = async (sessionId: string, text = 'go on', extra: object = {}) => {
    model.enqueue({ kind: 'text', text: 'ok' });
    await say(sessionId, text, extra);
    return getLastPrimaryRequest();
  };

  const compactSession = async (sessionId: string, summarySkills: readonly string[] = []) => {
    model.enqueueCompaction({ kind: 'text', text: createSummary(summarySkills) });
    assert.equal((await compact(sessionId)).type, 'session.compaction.ended');
  };

  /** The one restore of the request, which stands right behind the summary; `undefined` when the request has none. */
  const readRestore = (request: CapturedModelRequest): string | undefined => {
    const items = (request.body.input ?? []).map((item) => getInputTexts(item).join(''));
    const restores = items.filter((text) => text.startsWith(skillsRestoreHeader));
    assert.ok(restores.length <= 1, `${restores.length} restores in one request`);
    if (restores.length === 0) return undefined;
    const checkpoint = items.findIndex((text) => text.startsWith('<conversation-checkpoint>'));
    assert.ok(checkpoint >= 0);
    assert.equal(items.indexOf(restores[0]), checkpoint + 1);
    return restores[0];
  };

  const assertRestored = (restore: string | undefined, name: string, body = createSkillBody(name)) => {
    assert.ok(restore?.includes(`## Skill: ${name}\nBase directory for this skill: ${getSkillFolder(name)}`), restore?.slice(0, 600));
    assert.ok(restore?.includes(body), `the whole text of ${name}`);
  };

  let firstSession = '';
  let firstRestore = '';

  test('the restore follows the summary in the next and every later request, tool continuations included', async () => {
    firstSession = await createSession();
    await loadSkill(firstSession, 'alpha');
    await compactSession(firstSession);
    const next = await talk(firstSession);
    const restore = readRestore(next);
    assertRestored(restore, 'alpha');
    firstRestore = restore ?? '';

    model.enqueue({ kind: 'toolCall', name: 'shell', input: { command: 'echo continued' } }, { kind: 'text', text: 'ok' });
    const count = getPrimaryRequests().length;
    await say(firstSession, 'run something');
    const [call, continuation] = getPrimaryRequests().slice(count);
    assert.equal(readRestore(call), firstRestore);
    assert.equal(readRestore(continuation), firstRestore);
  });

  test('the next compaction sends the request as it was, and the skill loaded before the first one stays', async () => {
    const previous = await talk(firstSession, 'one more');
    const count = model.requests.filter((entry) => entry.kind === 'compaction').length;
    await compactSession(firstSession);
    const compaction = await model.waitForRequest('compaction', count + 1);
    const sent = previous.body.input ?? [];
    assert.deepEqual(compaction.body.input?.slice(0, sent.length), sent);
    assert.match(getInputTexts(compaction.body.input?.at(-1))[0], /each to be named in the loaded-skills block: alpha$/);
    assert.equal(readRestore(await talk(firstSession)), firstRestore);
  });

  test('a compaction that waited while the turn compacted by itself gives back what was loaded before both', async () => {
    const sessionId = await createSession();
    await loadSkill(sessionId, 'alpha');
    // Neither summary names a skill, so only the records can bring it back.
    model.enqueueCompaction({ kind: 'text', text: createSummary([]) }, { kind: 'text', text: createSummary([]) });
    model.enqueue({ ...contextOverflowError, delayMs: 2000 }, { kind: 'text', text: 'done after the overflow' });
    const count = getPrimaryRequests().length;
    const from = server.events.events.length;
    await post(sessionId, 'one more question');
    await model.waitForPrimaryRequest(count + 1);
    const id = createAscendingId();
    assert.equal((await compactByRpc(sessionId, id)).output?.id, id);
    const own = await waitForSessionEvent(sessionId, /^session\.compaction\.ended$/, from);
    const asked = await waitForSessionEvent(sessionId, /^session\.compaction\.(ended|failed)$/, server.events.events.indexOf(own) + 1);
    assert.deepEqual([own.data?.reason, asked.type, asked.data?.reason], ['auto', 'session.compaction.ended', 'manual']);
    assertRestored(readRestore(await talk(sessionId)), 'alpha');
  });

  test('after a restart of the server the restore is the same text', async () => {
    await server.restart();
    await waitForPing(server, server.projects[0], () => true);
    assert.equal(readRestore(await talk(firstSession)), firstRestore);
  });

  test('a conversation that loaded no skill gets no restore', async () => {
    const sessionId = await createSession();
    await talk(sessionId);
    await compactSession(sessionId);
    assert.equal(readRestore(await talk(sessionId)), undefined);
  });

  test('a changed skill comes back with its new text, a removed one is named as not available', async () => {
    const sessionId = await createSession();
    await loadSkill(sessionId, 'gamma');
    await loadSkill(sessionId, 'delta');
    writeSkill('gamma', createSkillBody('gamma', 'second'));
    fs.rmSync(getSkillFolder('delta'), { recursive: true });
    await waitForSkill('gamma', createSkillBody('gamma', 'second'));
    await waitForSkill('delta', null);
    await compactSession(sessionId);
    const restore = readRestore(await talk(sessionId));
    assertRestored(restore, 'gamma', createSkillBody('gamma', 'second'));
    assert.ok(restore?.includes(`- delta: ${statusUnavailable}`), restore?.slice(0, 600));
    assert.ok(!restore?.includes(createSkillBody('delta')));
    writeSkill('gamma', createSkillBody('gamma'));
    writeSkill('delta', createSkillBody('delta'));
    await waitForSkill('gamma', createSkillBody('gamma'));
    await waitForSkill('delta', createSkillBody('delta'));
  });

  test('a skill the kept tail holds whole, or one loaded again since, is only named', async () => {
    const attached = await createSession();
    // Something older to summarize, so that the exchange with the skill is kept beside the summary.
    await talk(attached, 'first of all');
    await talk(attached, 'use it', { skills: [{ id: 'beta' }] });
    await compactSession(attached);
    const keptRequest = await talk(attached);
    assert.ok((keptRequest.body.input ?? []).some((item) => getInputTexts(item).join('').includes(`<recent-context>\n[Skill activated: beta]`)), 'the exchange with the skill is kept beside the summary');
    const kept = readRestore(keptRequest);
    assert.ok(kept?.includes(`- beta: ${statusInContext}`), kept?.slice(0, 600));
    assert.ok(!kept?.includes(createSkillBody('beta')));

    const reloaded = await createSession();
    await loadSkill(reloaded, 'alpha');
    await compactSession(reloaded);
    const restore = readRestore(await talk(reloaded, 'again', { skills: [{ id: 'alpha' }] }));
    assert.ok(restore?.includes(`- alpha: ${statusInContext}`), restore?.slice(0, 600));
    assert.ok(!restore?.includes(createSkillBody('alpha')));
  });

  test('a fork and an imported conversation get the skills their summary names', async () => {
    const sessionId = await createSession();
    await loadSkill(sessionId, 'alpha');
    await loadSkill(sessionId, 'beta');
    await compactSession(sessionId, ['beta']);
    const own = readRestore(await talk(sessionId));
    assertRestored(own, 'alpha');
    assertRestored(own, 'beta');

    const forked = await server.request<{ data: { id: string } }>('POST', `/api/session/${sessionId}/fork`, {});
    assert.equal(forked.status, 200, forked.text);
    const fork = readRestore(await talk(forked.json?.data.id ?? ''));
    assertRestored(fork, 'beta');
    assert.ok(!fork?.includes('alpha'), fork?.slice(0, 600));

    const exported = await server.request<{ data: { info: object; messages: object[] } }>('GET', `/api/experimental/session/${sessionId}/export`);
    assert.equal(exported.status, 200, exported.text.slice(0, 300));
    // Deleting the session takes its records: the same conversation imported again has none.
    assert.ok((await server.request('DELETE', `/api/session/${sessionId}`)).status < 300);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const imported = await server.request<{ data: { id: string } }>('POST', '/api/experimental/session/import', { ...exported.json?.data, location: { directory: server.projects[0] } });
    assert.equal(imported.status, 200, imported.text.slice(0, 300));
    assert.equal(imported.json?.data.id, sessionId);
    const restored = readRestore(await talk(imported.json?.data.id ?? ''));
    assertRestored(restored, 'beta');
    assert.ok(!restored?.includes('alpha'), restored?.slice(0, 600));
  });

  test('a skill given in full that stands in the request once more is noted, once', async () => {
    const sessionId = await createSession();
    await loadSkill(sessionId, 'alpha');
    await compactSession(sessionId);
    await talk(sessionId);
    assert.deepEqual((await rpc('takeSkillsGivenTwiceNote', { sessionID: sessionId })).output, { note: null });
    await loadSkill(sessionId, 'alpha');
    const taken = await rpc<{ note: { summaryId: string; skills: Array<{ name: string; chars: number }> } | null }>('takeSkillsGivenTwiceNote', { sessionID: sessionId });
    assert.match(taken.output?.note?.summaryId ?? '', /^msg_/, taken.response.text);
    assert.deepEqual(taken.output?.note?.skills, [{ name: 'alpha', chars: createSkillBody('alpha').length }]);
    await talk(sessionId);
    assert.deepEqual((await rpc('takeSkillsGivenTwiceNote', { sessionID: sessionId })).output, { note: null });
  });

  test('every model call of these tests was one a test expected, and none is missing', () => {
    assert.deepEqual(model.unscripted, []);
    assert.equal(model.pending(), 0, 'and no answer was left over: from the first one on, each would have gone to the wrong question');
  });
});
