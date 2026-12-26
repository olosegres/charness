/**
 * @description The bot's OpenCode 2 client (`openCodeV2/client.ts`) against the REAL pinned binary: the server check reads the
 * pin; a session created with the body location lives in that folder and is found again after a server restart (resume); sessions
 * of a folder and messages of a session come back whole across pages, each session with its own `location.directory`; a prompt with
 * the bot's own id is admitted once — the same id again does not add a second item — the retry answers the first item (200; 409 only
 * for the id reused in another session); a prompt that does not resume waits in the inbox, outside the history, until it is deleted;
 * the model catalog of a folder lists what the server can run there (a folder's own models: `openCodeV2ServerLive.test.ts`), and the
 * folder's plugins are listed no sooner than the config's models are; the old
 * V1 path answers no OpenCode 1 health JSON (so a V2 server is never taken for V1).
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { resolveOpenCodeV2Binary } from './binary';
import { getEventSessionId } from './eventStream';
import { scriptedModelId, scriptedProviderId, startOpenCodeV2Server, type OpenCodeV2Server } from './server';
import { checkIsOpenCodeV2Error, OpenCodeV2Client } from '../../openCodeV2/client';
import { checkOpenCodeServer } from '../../openCodeV2/serverCheck';
import { createOpenCodeMessageId } from '../../utils/openCodeMessageId';
import { pinnedOpenCodeV2Version } from '../../openCodeV2/pin';
import { getTurnClearance } from '../turnClearance';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 180_000;
/** Folders no other test asks about: a folder is loaded once. */
const untouchedProjects = ['load-1', 'load-2', 'load-3', 'load-4', 'load-5'];

describe('the OpenCode 2 client on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let server: OpenCodeV2Server;
  let client: OpenCodeV2Client;

  before(async () => {
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', projects: ['alpha', 'beta', ...untouchedProjects] });
    client = new OpenCodeV2Client({ baseUrl: server.baseUrl, password: server.password });
  });

  after(async () => {
    await server?.stop();
  });

  test('the server check reads the pin; the V1 health path answers no OpenCode 1 JSON', async () => {
    assert.deepEqual(await checkOpenCodeServer(server.baseUrl, server.authorization), { kind: 'ok', version: pinnedOpenCodeV2Version });
    assert.deepEqual(await checkOpenCodeServer(server.baseUrl, 'Basic d3Jvbmc6d3Jvbmc='), { kind: 'unauthorized' });
    const health = await server.request('GET', '/global/health');
    assert.equal(health.json === undefined || typeof (health.json as { healthy?: unknown }).healthy !== 'boolean', true, `V2 /global/health: ${health.status} ${health.contentType}`);
  });

  test('create with the body location, then found again after a restart; each session keeps its folder', async () => {
    const [alpha, beta] = server.projects;
    const inAlpha = await client.createSession({ directory: alpha, title: 'in alpha' });
    const inBeta = await client.createSession({ directory: beta });
    assert.equal(inAlpha.location.directory, alpha);
    assert.equal(inBeta.location.directory, beta);
    const retried = await client.createSession({ directory: alpha, id: inAlpha.id });
    assert.equal(retried.id, inAlpha.id, 'a create retried with the same id returns the same session');

    await server.restart();
    client = new OpenCodeV2Client({ baseUrl: server.baseUrl, password: server.password });
    const resumed = await client.getSession(inAlpha.id);
    assert.equal(resumed.location.directory, alpha);
    assert.equal(resumed.title, 'in alpha');
    const missing = await client.getSession('ses_0000000000000000000000000').catch((error: unknown) => error);
    assert.ok(checkIsOpenCodeV2Error(missing, 404), String(missing));
  });

  test('sessions of a folder and messages of a session come back whole across pages', async () => {
    const [, beta] = server.projects;
    const made = [];
    for (let index = 0; index < 3; index += 1) made.push(await client.createSession({ directory: beta, title: `page ${index}` }));
    const listed = await client.listSessions({ directory: beta, limit: 2 });
    for (const session of made) assert.ok(listed.some((entry) => entry.id === session.id), `${session.id} listed`);
    assert.ok(listed.every((entry) => entry.location.directory === beta), 'only the folder\'s sessions');
    assert.equal(new Set(listed.map((entry) => entry.id)).size, listed.length, 'no session twice across pages');

    const session = made[0];
    for (const text of ['first prompt', 'second prompt']) {
      server.model.enqueue({ kind: 'text', text: `answer to ${text}` });
      const start = server.events.events.length;
      await client.prompt(session.id, { id: createOpenCodeMessageId(null), text, clearance: await getTurnClearance() });
      await server.events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === session.id, { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    }
    const messages = await client.listMessages(session.id, { limit: 2 });
    const users = messages.filter((message) => message.type === 'user').map((message) => message.text);
    assert.deepEqual(users, ['second prompt', 'first prompt'], 'newest first, both pages');
    assert.equal(new Set(messages.map((message) => message.id)).size, messages.length);
    assert.ok(messages.some((message) => message.type === 'assistant'));
  });

  test('a prompt with the bot\'s id is admitted once; the same id again answers the first item; another session refuses the id', async () => {
    const session = await client.createSession({ directory: server.projects[0] });
    server.model.enqueue({ kind: 'text', text: 'only once' });
    const id = createOpenCodeMessageId(null);
    const start = server.events.events.length;
    const admitted = await client.prompt(session.id, { id, text: 'once please', clearance: await getTurnClearance() });
    assert.equal(admitted.id, id, 'the server keeps the bot\'s id');
    // Measured on 2.5.1 (2026-12-23): a same-id retry in the same session answers 200 with the item admitted first, not
    // 409; 409 is the answer when the id is reused in ANOTHER session (below): the id belongs to something else.
    const again = await client.prompt(session.id, { id, text: 'once please', clearance: await getTurnClearance() });
    assert.equal(again.id, id, 'the retry answers the first item');
    await server.events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === session.id, { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    const users = (await client.listMessages(session.id)).filter((message) => message.type === 'user');
    assert.equal(users.length, 1, 'one user message');
    assert.equal(server.model.requests.filter((request) => request.kind === 'primary' && JSON.stringify(request.body.input).includes('once please')).length, 1, 'one model call carried it');
    const reused = await client.prompt((await client.createSession({ directory: server.projects[0] })).id, { id, text: 'elsewhere', clearance: await getTurnClearance() }).catch((error: unknown) => error);
    assert.ok(checkIsOpenCodeV2Error(reused, 409), `the id reused in another session is refused with 409: ${String(reused)}`);
  });

  test('a prompt that does not resume waits in the inbox, outside the history, and can be deleted', async () => {
    const session = await client.createSession({ directory: server.projects[0] });
    const id = createOpenCodeMessageId(null);
    await client.prompt(session.id, { id, text: 'wait here', clearance: null });
    assert.deepEqual((await client.listInbox(session.id)).map((item) => [item.id, item.payload?.text]), [[id, 'wait here']]);
    assert.equal(await client.getMessage(session.id, id), null, 'not in the history while it waits');
    await client.deleteInboxItem(session.id, id);
    assert.deepEqual(await client.listInbox(session.id), []);
    await client.deleteInboxItem(session.id, id);

    server.model.enqueue({ kind: 'text', text: 'ran' });
    const ran = createOpenCodeMessageId(null);
    const start = server.events.events.length;
    await client.prompt(session.id, { id: ran, text: 'run now', clearance: await getTurnClearance() });
    await server.events.waitFor((event) => event.type === 'session.execution.succeeded' && getEventSessionId(event) === session.id, { fromIndex: start, timeoutMs: turnTimeoutMs, label: 'execution.succeeded' });
    assert.equal((await client.getMessage(session.id, ran))?.text, 'run now');
  });

  test('the model catalog of a folder lists the models the server can run there', async () => {
    const models = await client.listModels(server.projects[0]);
    const scripted = models.find((model) => model.providerID === scriptedProviderId && model.id === scriptedModelId);
    assert.ok(scripted, `the scripted model is listed: ${models.map((model) => `${model.providerID}/${model.id}`).join(', ')}`);
    assert.ok(Array.isArray(scripted.variants));
    const missingFolder = await client.listModels('/nonexistent-ocv2-folder').catch((error: unknown) => error);
    assert.ok(checkIsOpenCodeV2Error(missingFolder, 404, 'LocationNotFoundError'), `a folder that does not exist: ${String(missingFolder)}`);
  });

  test('a folder\'s plugins are listed only once the config\'s models are: what tells the client that a folder is loaded', async () => {
    for (const directory of server.projects.slice(-untouchedProjects.length)) {
      const deadline = Date.now() + turnTimeoutMs;
      let isBuiltInAloneSeen = false;
      let isLoaded = false;
      while (!isLoaded) {
        assert.ok(Date.now() < deadline, `${directory} is still being loaded`);
        const plugins = await client.request<unknown[]>('GET', '/api/plugin', { locationDirectory: directory });
        const models = await client.request<Array<{ providerID: string }>>('GET', '/api/model', { locationDirectory: directory });
        isLoaded = plugins.length > 0;
        const isWhole = models.some((model) => model.providerID === scriptedProviderId);
        if (models.length > 0 && !isWhole) isBuiltInAloneSeen = true;
        if (isLoaded) assert.ok(isWhole, `${directory}: the plugins are listed, the config's models are not`);
      }
      if (isBuiltInAloneSeen) return;
    }
    assert.fail('precondition: no folder was seen with the built-in models alone');
  });

  test('set model with a variant and interrupt answer as the client reads them', async () => {
    const session = await client.createSession({ directory: server.projects[0] });
    await client.setModel(session.id, { providerID: scriptedProviderId, id: scriptedModelId });
    const idle = await client.interrupt(session.id);
    assert.equal(idle.interrupted, false, 'nothing ran');
  });
});
