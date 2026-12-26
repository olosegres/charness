/**
 * @description The fake OpenCode 2 server (`openCodeE2e/fakeOpenCodeV2Server.ts`) answers the bot's client as the real one
 * does, and refuses a folder given the wrong way: what every flow and adapter test on it stands on. The same calls against the
 * real binary: `openCodeV2Harness/openCodeV2ClientLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkIsOpenCodeV2Error, OpenCodeV2Client } from '../openCodeV2/client';
import { checkOpenCodeServer } from '../openCodeV2/serverCheck';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { getOpenCodeV2DatabasePath } from '../openCodeV2/storePaths';
import { readOpenCodeV2ConversationCopy } from '../openCodeV2/storeDatabase';
import { openEventStream } from './openCodeV2Harness/eventStream';
import { fakeStoreHeaderName } from './openCodeE2e/fakeOpenCodeV2SignIns';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';

describe('the fake OpenCode 2 server', () => {
  let fake: FakeOpenCodeV2Server;
  let client: OpenCodeV2Client;
  const folder = os.tmpdir();

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-fake-'));
  const createStore = () => fs.mkdtempSync(path.join(root, 'store-'));
  const connectTo = (store: string) => new OpenCodeV2Client({
    baseUrl: fake.url,
    password: 'pw',
    fetch: (input, init) => fetch(input, { ...init, headers: { ...init?.headers, [fakeStoreHeaderName]: store } }),
  });

  before(async () => {
    fake = await startFakeOpenCodeV2Server({ password: 'pw' });
    client = new OpenCodeV2Client({ baseUrl: fake.url, password: 'pw' });
  });

  after(async () => {
    await fake?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('the check reads the pin and refuses a wrong password', async () => {
    assert.deepEqual(await checkOpenCodeServer(fake.url, client.authorization), { kind: 'ok', version: pinnedOpenCodeV2Version });
    assert.deepEqual(await checkOpenCodeServer(fake.url, 'Basic eDp5'), { kind: 'unauthorized' });
  });

  test('sessions, models and the event stream through the client', async () => {
    const session = await client.createSession({ directory: folder, title: 'T' });
    assert.equal((await client.getSession(session.id)).location.directory, folder);
    assert.equal((await client.createSession({ directory: folder, id: session.id })).id, session.id);
    assert.deepEqual((await client.listSessions({ directory: folder })).map((entry) => entry.id), [session.id]);
    assert.deepEqual((await client.listModels(folder)).map((model) => `${model.providerID}/${model.id}`), ['openai/gpt-5.4']);
    assert.deepEqual(await client.getActiveSessions(), {});

    const events = await openEventStream(fake.url, client.authorization);
    fake.emit('session.renamed', { sessionID: session.id, title: 'New' }, folder);
    const renamed = await events.waitFor((event) => event.type === 'session.renamed', { timeoutMs: 5_000 });
    events.close();
    assert.equal(renamed.data.title, 'New');
    assert.deepEqual(fake.unhandled, []);
  });

  test('each store has conversations of its own: one is unknown to the others, and a copy under the same id goes its own way', async () => {
    const [oneStore, otherStore] = [createStore(), createStore()];
    const [one, other] = [connectTo(oneStore), connectTo(otherStore)];
    const { id } = await one.createSession({ directory: folder });
    await assert.rejects(other.getSession(id), (error: unknown) => checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError'));
    assert.deepEqual(await other.listSessions({ directory: folder }), []);

    await other.createSession({ directory: folder, id });
    await one.prompt(id, { id: 'msg_one', text: 'to the first', clearance: null });
    assert.deepEqual(await other.listInbox(id), []);
    const streams = await Promise.all([oneStore, otherStore].map((store) => openEventStream(fake.url, one.authorization, { [fakeStoreHeaderName]: store })));
    fake.getStoreData(oneStore).activeSessionIds.add(id);
    fake.getStoreData(oneStore).emit('session.inbox.delivered', { sessionID: id, inboxID: 'msg_one' });
    assert.deepEqual([Object.keys(await one.getActiveSessions()), Object.keys(await other.getActiveSessions())], [[id], []]);
    assert.deepEqual([oneStore, otherStore].map((store) => fake.getStoreData(store).messages.get(id)?.length ?? 0), [1, 0]);
    fake.getStoreData(otherStore).emit('session.renamed', { sessionID: id, title: 'Copy' });
    const heard = await Promise.all(streams.map((stream) => stream.waitFor((event) => event.type.startsWith('session.'), { timeoutMs: 5_000 })));
    for (const stream of streams) stream.close();
    assert.deepEqual(heard.map((event) => event.type), ['session.inbox.delivered', 'session.renamed'], 'each server tells of its own');
    assert.deepEqual(fake.sessions.filter((session) => session.id === id), [], 'the default store has neither');
  });

  test('a conversation goes from one store to another whole, and the stores\' databases say where it lies', async () => {
    const [fromStore, toStore] = [createStore(), createStore()];
    const [from, to] = [connectTo(fromStore), connectTo(toStore)];
    const readCopy = (store: string, id: string) => readOpenCodeV2ConversationCopy(getOpenCodeV2DatabasePath(store), id);
    const { id } = await from.createSession({ directory: folder, title: 'Moved' });
    fake.getStoreData(fromStore).sessions.push({ id: 'ses_child', directory: folder, parentID: id, created: 5 });
    fake.getStoreData(fromStore).messages.set(id, [{ id: 'msg_moved', type: 'user', text: 'hello' }]);
    assert.deepEqual(readCopy(toStore, id), { kind: 'missing' });
    fake.syncStores();
    assert.deepEqual([readCopy(fromStore, id), readCopy(fromStore, 'ses_child')], [{ kind: 'read', value: { archivedAt: null } }, { kind: 'read', value: { archivedAt: null } }]);

    await from.setSessionArchived(id, true);
    const archived = await from.getSession(id);
    assert.deepEqual(readCopy(fromStore, id), { kind: 'read', value: { archivedAt: archived.time.archived } });
    assert.equal((await from.listSessions({ directory: folder })).some((session) => session.id === id), true, 'an archived conversation is listed all the same');
    const [conversation, child] = [await from.exportSession(id), await from.exportSession('ses_child')];
    await assert.rejects(to.importSession(child), (error: unknown) => checkIsOpenCodeV2Error(error, 404, 'SessionNotFoundError'), 'a child before its parent');
    await to.importSession({ ...conversation, info: { ...conversation.info, time: { ...conversation.info.time, archived: 1 } } });
    await to.importSession(child);
    assert.deepEqual(readCopy(toStore, id), { kind: 'read', value: { archivedAt: 1 } });
    await assert.rejects(to.importSession(conversation), (error: unknown) => checkIsOpenCodeV2Error(error, 409), 'the id is taken');
    await assert.rejects(to.importSession({ ...conversation, info: { ...conversation.info, id: 'ses_other' } }), (error: unknown) => checkIsOpenCodeV2Error(error, 409), 'its messages are taken');
    await to.setSessionArchived(id, false);
    const moved = await to.getSession(id);
    assert.deepEqual([moved.title, moved.location.directory, moved.time.archived], ['Moved', folder, undefined]);
    assert.ok(moved.time.updated > archived.time.updated, 'an import renews the update time');
    assert.deepEqual((await to.listMessages(id, {}, 10)).map((message) => message.id), ['msg_moved']);

    await to.deleteSession(id);
    await to.deleteSession(id);
    assert.deepEqual([readCopy(toStore, id), readCopy(toStore, 'ses_child')], [{ kind: 'read', value: null }, { kind: 'read', value: null }], 'the sub-agents go with it');
    assert.deepEqual(fake.unhandled, []);
  });

  test('a folder given the wrong way or missing is refused; an unknown route is noted', async () => {
    await assert.rejects(client.request('GET', '/api/model', { query: { directory: folder } }), (error: unknown) => checkIsOpenCodeV2Error(error, 400));
    await assert.rejects(client.request('POST', '/api/session', { body: { directory: folder } }), (error: unknown) => checkIsOpenCodeV2Error(error, 400));
    await assert.rejects(client.listModels('/nonexistent-ocv2-folder'), (error: unknown) => checkIsOpenCodeV2Error(error, 404, 'LocationNotFoundError'));
    await assert.rejects(client.request('GET', '/api/nothing'), (error: unknown) => checkIsOpenCodeV2Error(error, 404));
    assert.deepEqual(fake.unhandled, ['GET /api/nothing']);
  });
});
