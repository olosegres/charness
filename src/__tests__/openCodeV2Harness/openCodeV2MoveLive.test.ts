/**
 * @description An OpenCode 2 conversation goes from one account to another on the REAL pinned binary, each account a server of the
 * bot on a store of its own, with the Charness plugin loaded (needs `yarn build`: the plugin under test is the built one). The
 * history, a tool result, a sub-agent's session, the title, the model, the effort and the folder arrive, and the next model request
 * carries them, paid by the new account; back and forth with new turns on each; a conversation and its fork; after a compaction the
 * summary and the skill it named; nothing that only the old login's provider can read; no background command that runs on; and from
 * the middle of a turn the part of the answer written so far. An account that is removed gives up every conversation the same way; a copy half
 * deleted at the destination does not stand in the way.
 *
 * The same move broken off at every call, on a stand-in server: `../openCodeV2Move.test.ts`; its ways in through a topic:
 * `../openCodeV2MoveE2e.test.ts`, `../openCodeV2MoveFollowE2e.test.ts`.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OpenCodeV2SessionInfo, OpenCodeV2SessionTransfer } from '../../openCodeV2/client';
import { listOpenCodeV2ServerConversations, OpenCodeV2Conversations } from '../../openCodeV2/moveConversation';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { createOpenCodeV2Server } from '../../openCodeV2/openCodeV2Server';
import { OpenCodeV2PromptStore } from '../../openCodeV2/promptStore';
import { deleteOpenCodeV2StoreAside, moveOpenCodeV2StoreAside } from '../../openCodeV2/removeStore';
import { readOpenCodeV2ConversationCopy } from '../../openCodeV2/storeDatabase';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store } from '../../openCodeV2/storePaths';
import { compactionSkillsBlockEndMarker, compactionSkillsBlockStartMarker } from '../../opencodePlugin/compactionGuidance';
import { skillsRestoreHeader } from '../../opencodePlugin/skillsRestoreText';
import type { SessionKey } from '../../sessionKey';
import type { AgentApiErrorClass } from '../../types';
import { clearModelPref } from '../../utils/openCodePrefs';
import { createOpenCodeProfile, getOpenCodeProfile } from '../../utils/openCodeProfiles';
import { getTestDataDir } from '../testOwnedDirectory';
import { resolveOpenCodeV2Binary } from './binary';
import { activateOpenCodeV2, installBotServerBinary } from './botServerBinary';
import { defaultCompactionSummary, getInputTexts, startScriptedModel, type CapturedModelRequest, type ScriptedModelOptions, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { killUntilGone, listProcessesWithEnvironmentEntry, writeConfig } from './server';

const binary = resolveOpenCodeV2Binary();
const waitLimitMs = 30_000;
const waitStepMs = 50;
const providerId = 'openai';
const modelId = 'move-main';
const variantHeader = 'x-test-variant';
const skillName = 'alpha';
const skillBody = Array.from({ length: 40 }, (_, index) => `ALPHA rule ${index}: keep to it.`).join('\n');
const storeNames = [defaultOpenCodeV2StoreName, 'work', 'second'];
/** An account for the same provider that nobody is signed in to. */
const signedOutStoreName = 'signed-out';
/** An account of the one test that stops its server for good. */
const stoppedStoreName = 'stopped';
/** An account that is removed. */
const removedStoreName = 'removed';
/** An account another person signs in to. */
const sharedStoreName = 'shared';
const allStoreNames = [...storeNames, signedOutStoreName, stoppedStoreName, removedStoreName, sharedStoreName];
const otherProviderId = 'anthropic';
const otherModelId = 'claude-made-up';
/** The bot's own environment has it, as an operator may. */
const otherProviderKey = 'sk-made-up-key-of-the-environment';

/** A provider behind the chat API, which sends its thoughts in a field of its own choice. */
const chatProviderId = 'made-up-chat';
const chatModelId = 'thinks-aloud';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const getVariant = (id: string) => ({ id, headers: { [variantHeader]: id } });
const createKey = (thread: string): SessionKey => ({ platform: 'telegram', space: '-1001111111111', thread });
const getAccountKey = (storeName: string) => `sk-made-up-key-of-${storeName}`;

interface ChatModelServer {
  baseUrl: string;
  /** The bodies of the requests, oldest first. */
  requests: string[];
  close(): void;
}

/** Answers every request with a thought in the field `reasoning` and a text. */
async function startChatModel(): Promise<ChatModelServer> {
  const requests: string[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString('utf8'));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (choice: object) => response.write(`data: ${JSON.stringify({ id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: chatModelId, choices: [{ index: 0, ...choice }] })}\n\n`);
    send({ delta: { role: 'assistant', reasoning: 'THOUGHT-ALOUD' }, finish_reason: null });
    send({ delta: { content: 'ANSWER-ALOUD' }, finish_reason: null });
    send({ delta: {}, finish_reason: 'stop' });
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** What must be the same on both accounts: all of the record but the times a move sets and the server's own id of the folder. */
function getLastingInfo({ time, projectID: _projectID, ...info }: OpenCodeV2SessionInfo): object {
  return { ...info, created: time.created };
}

/** The history as another account gets it: with nothing in it that only the provider can read, or only for the login that asked. */
function getWithoutProviderData(messages: OpenCodeV2SessionTransfer['messages']): unknown {
  return JSON.parse(JSON.stringify(messages, (name, value: unknown) => (name === 'native' ? undefined : value)));
}

describe('an OpenCode 2 conversation moved between accounts, on the real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let root: string;
  let project: string;
  let model: ScriptedModelServer;
  let chatModel: ChatModelServer;
  /** What a test answers ahead of the scripted queue. */
  let respond: ScriptedModelOptions['respond'];
  const adapters = new Map<string, OpenCodeV2Adapter>();
  let conversations: OpenCodeV2Conversations;
  const outputs: Array<{ thread: string; text: string }> = [];
  const failures: Array<{ thread: string; error: AgentApiErrorClass }> = [];
  const usedKeys = new Set<SessionKey>();

  const getAdapter = (storeName: string): OpenCodeV2Adapter => {
    const adapter = adapters.get(storeName);
    assert.ok(adapter, storeName);
    return adapter;
  };

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + waitLimitMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(outputs.slice(-5))}`);
      await sleep(waitStepMs);
    }
  }

  const getPrimaryRequests = () => model.requests.filter((request) => request.kind === 'primary');
  const getInput = (request: CapturedModelRequest) => JSON.stringify(request.body.input ?? []);

  /** One prompt of the topic, answered by `turns`; the last model request it took. */
  async function ask(storeName: string, key: SessionKey, text: string, ...turns: ScriptedTurn[]): Promise<CapturedModelRequest> {
    const adapter = getAdapter(storeName);
    const from = getPrimaryRequests().length;
    model.enqueue(...turns);
    adapter.sendInput(key, text);
    await waitUntil(() => getPrimaryRequests().length >= from + Math.max(turns.length, 1), `the model is asked «${text}» on ${storeName}`);
    await waitUntil(() => !adapter.checkIsBusy(key) && !adapter.checkIsWorking(key), `the turn of «${text}» ends on ${storeName}`);
    const request = getPrimaryRequests().at(-1);
    assert.ok(request);
    assert.equal(request.headers.authorization, `Bearer ${getAccountKey(storeName)}`, 'the account the topic is on pays');
    return request;
  }

  async function start(storeName: string, key: SessionKey): Promise<string> {
    usedKeys.add(key);
    const adapter = getAdapter(storeName);
    assert.equal(await adapter.setModel(key, `${providerId}/${modelId}`), null);
    await adapter.startSession(key, project);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    return sessionId;
  }

  /** The topic's change of account, as the bot makes it. */
  async function move(key: SessionKey, sessionId: string, from: string, to: string): Promise<void> {
    await getAdapter(from).stopSessionForResume(key);
    await getAdapter(to).resumeSession(key, project, sessionId);
  }

  async function exportFrom(storeName: string, sessionId: string): Promise<OpenCodeV2SessionTransfer> {
    const client = await getAdapter(storeName).connectClient();
    return client.exportSession(sessionId);
  }

  /** The accounts whose copy of the conversation is live. */
  async function listLiveStores(sessionId: string): Promise<string[]> {
    const live: string[] = [];
    for (const storeName of storeNames) {
      const client = await getAdapter(storeName).connectClient();
      const sessions = await client.listSessions({ directory: project });
      if (sessions.some((session) => session.id === sessionId && session.time.archived === undefined)) live.push(storeName);
    }
    return live;
  }

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-move-')));
    project = path.join(root, 'project');
    const home = path.join(root, 'home');
    const skillFolder = path.join(project, '.opencode', 'skills', skillName);
    fs.mkdirSync(skillFolder, { recursive: true });
    fs.writeFileSync(path.join(skillFolder, 'SKILL.md'), `---\nname: ${skillName}\ndescription: the ${skillName} skill\n---\n${skillBody}\n`);
    fs.writeFileSync(path.join(project, 'notes.txt'), 'WORDS-OF-THE-FILE');
    const dataDirectory = getTestDataDir();
    activateOpenCodeV2(dataDirectory);
    installBotServerBinary(dataDirectory, binary.binaryPath);
    model = await startScriptedModel({ respond: (request) => respond?.(request) });
    chatModel = await startChatModel();
    writeConfig(path.join(home, '.config'), model.baseUrl, {
      config: {
        model: null,
        providers: {
          [providerId]: {
            package: '@ai-sdk/openai',
            settings: { baseURL: model.baseUrl },
            models: { [modelId]: { name: 'Main', limit: { context: 200_000, output: 32_000 }, variants: [getVariant('low'), getVariant('high')] } },
          },
          [otherProviderId]: {
            package: '@ai-sdk/openai',
            settings: { baseURL: model.baseUrl },
            models: { [otherModelId]: { name: 'Other', limit: { context: 200_000, output: 32_000 } } },
          },
          [chatProviderId]: {
            package: '@ai-sdk/openai-compatible',
            settings: { baseURL: chatModel.baseUrl, apiKey: 'sk-made-up-key-of-the-chat-model' },
            models: { [chatModelId]: { name: 'Chat', limit: { context: 200_000, output: 32_000 } } },
          },
        },
      },
    });
    const environment = { PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: otherProviderKey };
    conversations = new OpenCodeV2Conversations({
      dataDirectory,
      listStores: () => ({ storeNames: allStoreNames, unreadNames: [] }),
      getHome: getAdapter,
      promptStore: new OpenCodeV2PromptStore(dataDirectory),
    });
    for (const storeName of allStoreNames) {
      if (storeName !== defaultOpenCodeV2StoreName) createOpenCodeProfile(dataDirectory, storeName, storeName, providerId);
      const adapter = new OpenCodeV2Adapter({
        profile: storeName === defaultOpenCodeV2StoreName ? undefined : getOpenCodeProfile(dataDirectory, storeName),
        conversations,
        env: environment,
        createServer: (options) => createOpenCodeV2Server({ ...options, env: environment }),
      });
      adapter.on('output', (key: SessionKey, text: string) => outputs.push({ thread: key.thread ?? '', text }));
      adapter.on('apiError', (key: SessionKey, error: AgentApiErrorClass) => failures.push({ thread: key.thread ?? '', error }));
      adapters.set(storeName, adapter);
    }
    await Promise.all(storeNames.map(async (storeName) => {
      const connected = await getAdapter(storeName).connectProvider(createKey('1'), providerId, getAccountKey(storeName));
      assert.deepEqual(connected, { kind: 'connected' }, storeName);
    }));
  });

  afterEach(() => {
    respond = undefined;
    model.releaseHanging();
  });

  after(async () => {
    for (const adapter of adapters.values()) {
      for (const key of usedKeys) await adapter.stopSessionAndWait(key);
      await adapter.stopProfileServer();
    }
    for (const storeName of allStoreNames) {
      await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(getTestDataDir(), storeName).data}`), 5_000);
    }
    await model?.close();
    chatModel?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** The agent starts a command that runs on after its turn; the file it makes at its end tells that it was not stopped. */
  async function startCommand(storeName: string, key: SessionKey, seconds: number): Promise<{ endFile: string }> {
    const endFile = path.join(root, `command-of-${key.thread}`);
    const adapter = getAdapter(storeName);
    const from = getPrimaryRequests().length;
    model.enqueue({ kind: 'toolCall', name: 'shell', input: { command: `sleep ${seconds}; touch ${endFile}; echo COMMAND-IS-DONE`, background: true, description: 'a long one' } }, { kind: 'text', text: 'STARTED' });
    adapter.sendInput(key, 'start the command');
    await waitUntil(() => getPrimaryRequests().length >= from + 2 && !adapter.checkIsBusy(key), 'the turn that started the command ends');
    return { endFile };
  }

  const wholeKey = createKey('11');
  let wholeId = '';

  test('everything of the conversation arrives, and the next turn sees it, on the new account\'s login', async () => {
    wholeId = await start('work', wholeKey);
    await getAdapter('work').setEffort(wholeKey, 'high');
    await ask('work', wholeKey, 'WHOLE-1 read the notes', { kind: 'toolCall', name: 'read', input: { path: 'notes.txt', intent: 'read the notes' } }, { kind: 'text', text: 'ANSWER-WHOLE-1' });
    respond = (request) => {
      if (request.kind !== 'primary') return undefined;
      const input = getInput(request);
      if (!input.includes('DELEGATE-IT')) return { kind: 'text', text: 'WORDS-OF-THE-CHILD' };
      return input.includes('do the child job') ? { kind: 'text', text: 'ANSWER-DELEGATED' } : { kind: 'toolCall', name: 'subagent', input: { agent: 'general', description: 'child job', prompt: 'do the child job' } };
    };
    await ask('work', wholeKey, 'DELEGATE-IT');
    await waitUntil(() => outputs.some((output) => output.text.includes('ANSWER-DELEGATED')), 'the sub-agent\'s work is taken in');
    await waitUntil(() => !getAdapter('work').checkIsWorking(wholeKey) && !getAdapter('work').checkIsBusy(wholeKey), 'all of it is over');
    respond = undefined;
    const client = await getAdapter('work').connectClient();
    await client.renameSession(wholeId, 'The person\'s own title');
    const before = await exportFrom('work', wholeId);
    const [childBefore] = await client.listSessions({ parentID: wholeId });
    assert.ok(childBefore);

    await move(wholeKey, wholeId, 'work', 'second');
    const moved = await exportFrom('second', wholeId);
    assert.deepEqual(getLastingInfo(moved.info), getLastingInfo(before.info));
    assert.equal(moved.info.title, 'The person\'s own title');
    assert.deepEqual(moved.info.model, { providerID: providerId, id: modelId, variant: 'high' });
    assert.equal(moved.info.location.directory, project);
    assert.deepEqual(moved.messages, getWithoutProviderData(before.messages));
    const destination = await getAdapter('second').connectClient();
    const children = await destination.listSessions({ parentID: wholeId });
    assert.deepEqual(children.map((child) => child.id), [childBefore.id]);
    const child = await exportFrom('second', childBefore.id);
    assert.match(JSON.stringify(child.messages), /WORDS-OF-THE-CHILD/);
    assert.deepEqual(await listLiveStores(wholeId), ['second']);

    const next = await ask('second', wholeKey, 'WHOLE-2 go on', { kind: 'text', text: 'ANSWER-WHOLE-2' });
    for (const text of ['WHOLE-1 read the notes', 'WORDS-OF-THE-FILE', 'ANSWER-WHOLE-1', 'WORDS-OF-THE-CHILD', 'ANSWER-DELEGATED']) assert.ok(getInput(next).includes(text), text);
    assert.deepEqual([next.body.model, next.headers[variantHeader]], [modelId, 'high']);
  });

  test('back on the first account with a turn from each: the older copy there is replaced by the whole one', async () => {
    await move(wholeKey, wholeId, 'second', 'work');
    const back = await ask('work', wholeKey, 'WHOLE-3 back', { kind: 'text', text: 'ANSWER-WHOLE-3' });
    for (const text of ['ANSWER-WHOLE-1', 'WHOLE-2 go on', 'ANSWER-WHOLE-2']) assert.ok(getInput(back).includes(text), text);
    await move(wholeKey, wholeId, 'work', defaultOpenCodeV2StoreName);
    const onDefault = await ask(defaultOpenCodeV2StoreName, wholeKey, 'WHOLE-4 on', { kind: 'text', text: 'ANSWER-WHOLE-4' });
    const input = getInput(onDefault);
    for (const text of ['WHOLE-1 read', 'WHOLE-2 go on', 'WHOLE-3 back', 'ANSWER-WHOLE-3']) assert.equal(input.split(text).length - 1, 1, `${text}: once`);
    assert.deepEqual(await listLiveStores(wholeId), [defaultOpenCodeV2StoreName]);
  });

  test('a deletion cut in the middle left the sub-agent\'s session without its parent there: the conversation comes back all the same', async () => {
    const source = await getAdapter(defaultOpenCodeV2StoreName).connectClient();
    const destination = await getAdapter('second').connectClient();
    const [child] = await source.listSessions({ parentID: wholeId });
    assert.ok(child);
    for (const id of [wholeId, child.id]) await destination.importSession(await source.exportSession(id));
    // The server's own first step of a deletion: the row, and by its foreign keys the messages; the sub-agents follow one by one.
    const database = new DatabaseSync(getOpenCodeV2Store(getTestDataDir(), 'second').databasePath);
    database.prepare('DELETE FROM session_v2 WHERE id = ?').run(wholeId);
    database.close();
    const orphan = await destination.getSession(child.id);
    assert.equal(orphan.parentID, wholeId, 'precondition: it is there, with no parent');
    await assert.rejects(destination.getSession(wholeId));

    await move(wholeKey, wholeId, defaultOpenCodeV2StoreName, 'second');
    assert.deepEqual(await listLiveStores(wholeId), ['second']);
    assert.deepEqual((await destination.listSessions({ parentID: wholeId })).map(({ id }) => id), [child.id]);
    await move(wholeKey, wholeId, 'second', defaultOpenCodeV2StoreName);
  });

  test('a conversation and its fork go each by itself, and both arrive whole', async () => {
    const key = createKey('12');
    const originalId = await start('work', key);
    await ask('work', key, 'FORK-1 before the fork', { kind: 'text', text: 'ANSWER-FORK-1' });
    const forkId = await getAdapter('work').forkSession(key);
    assert.ok(forkId);
    assert.notEqual(forkId, originalId);
    await ask('work', key, 'FORK-2 in the fork', { kind: 'text', text: 'ANSWER-FORK-2' });

    await move(key, forkId, 'work', 'second');
    assert.deepEqual([await listLiveStores(forkId), await listLiveStores(originalId)], [['second'], ['work']]);
    const inFork = await ask('second', key, 'FORK-3', { kind: 'text', text: 'ANSWER-FORK-3' });
    for (const text of ['FORK-1 before the fork', 'ANSWER-FORK-2']) assert.ok(getInput(inFork).includes(text), text);

    const originalKey = createKey('13');
    usedKeys.add(originalKey);
    await getAdapter('second').resumeSession(originalKey, project, originalId);
    assert.deepEqual(await listLiveStores(originalId), ['second']);
    const inOriginal = await ask('second', originalKey, 'FORK-4', { kind: 'text', text: 'ANSWER-FORK-4' });
    assert.ok(getInput(inOriginal).includes('ANSWER-FORK-1'));
    assert.ok(!getInput(inOriginal).includes('FORK-2 in the fork'), 'the original has nothing of the fork');
  });

  test('after a compaction the summary arrives, and the skill it named comes back in full', async () => {
    const key = createKey('14');
    const sessionId = await start('work', key);
    await ask('work', key, 'SKILL-1 load it', { kind: 'toolCall', name: 'skill', input: { id: skillName } }, { kind: 'text', text: 'ANSWER-SKILL-1' });
    model.enqueueCompaction({ kind: 'text', text: [defaultCompactionSummary, 'SUMMARY-MARK', compactionSkillsBlockStartMarker, skillName, compactionSkillsBlockEndMarker].join('\n') });
    const compacted = await getAdapter('work').compactContext(key);
    assert.equal(compacted.ok, true, JSON.stringify(compacted));

    await move(key, sessionId, 'work', 'second');
    const next = await ask('second', key, 'SKILL-2 go on', { kind: 'text', text: 'ANSWER-SKILL-2' });
    const texts = (next.body.input ?? []).map((item) => getInputTexts(item).join(''));
    assert.ok(texts.some((text) => text.includes('SUMMARY-MARK')), 'the summary');
    const restores = texts.filter((text) => text.startsWith(skillsRestoreHeader));
    assert.equal(restores.length, 1);
    assert.ok(restores[0].includes(skillBody), 'the whole text of the skill');
  });

  test('what only the old login\'s provider can read stays behind: a provider that refuses it answers on the new account', async () => {
    const key = createKey('20');
    const encrypted = 'ENCRYPTED-FOR-ONE-LOGIN';
    const sessionId = await start('work', key);
    await ask('work', key, 'THINK-0', { kind: 'toolCall', name: 'read', input: { path: 'notes.txt', intent: 'read the notes' } }, { kind: 'text', text: 'ANSWER-THINK-0' });
    await ask('work', key, 'THINK-1', { kind: 'text', text: 'ANSWER-THINK-1', reasoning: 'THE-READABLE-SUMMARY', encryptedReasoning: encrypted });
    const onTheOld = await ask('work', key, 'THINK-2', { kind: 'text', text: 'ANSWER-THINK-2' });
    const listProviderIds = (request: CapturedModelRequest) => (request.body.input ?? []).flatMap((item) => Reflect.get(Object(item), 'id') ?? []);
    assert.ok(getInput(onTheOld).includes(encrypted) && listProviderIds(onTheOld).length >= 4, 'the old login gets its own back');

    await move(key, sessionId, 'work', 'second');
    respond = (request) => (getInput(request).includes(encrypted)
      ? { kind: 'error', status: 400, body: { error: { message: 'The encrypted content could not be verified', type: 'invalid_request_error', code: 'invalid_encrypted_content' } } }
      : undefined);
    const next = await ask('second', key, 'THINK-3', { kind: 'text', text: 'ANSWER-THINK-3' });
    assert.deepEqual(listProviderIds(next), []);
    assert.ok(!getInput(next).includes(encrypted) && !getInput(next).includes('"type":"reasoning"'), 'no thought is sent, not even a part of one');
    for (const text of ['WORDS-OF-THE-FILE', 'ANSWER-THINK-0', 'ANSWER-THINK-1', 'ANSWER-THINK-2']) assert.ok(getInput(next).includes(text), text);
    const { messages } = await exportFrom('second', sessionId);
    assert.ok(JSON.stringify(messages).includes('THE-READABLE-SUMMARY'), 'what the person could read of the thought is there');
    model.enqueueCompaction({ kind: 'text', text: defaultCompactionSummary });
    const compacted = await getAdapter('second').compactContext(key);
    assert.equal(compacted.ok, true, JSON.stringify(compacted));
  });

  test('a thought goes out in the field its provider sends it in, after a move too', async () => {
    const key = createKey('21');
    usedKeys.add(key);
    const askChat = async (storeName: string, text: string): Promise<string> => {
      const from = chatModel.requests.length;
      const adapter = getAdapter(storeName);
      adapter.sendInput(key, text);
      // The title of the conversation may be asked of the same model.
      await waitUntil(() => chatModel.requests.slice(from).some((body) => body.includes(text)) && !adapter.checkIsWorking(key), `the turn of «${text}» ends on ${storeName}`);
      const body = chatModel.requests.slice(from).filter((request) => request.includes(text)).at(-1);
      assert.ok(body);
      return body;
    };
    assert.equal(await getAdapter('work').setModel(key, `${chatProviderId}/${chatModelId}`), null);
    await getAdapter('work').startSession(key, project);
    const sessionId = getAdapter('work').getOpenCodeSessionId(key);
    assert.ok(sessionId);
    await askChat('work', 'ALOUD-1');
    const thought = '"reasoning":"THOUGHT-ALOUD"';
    const onTheOld = await askChat('work', 'ALOUD-2');
    assert.ok(onTheOld.includes(thought), 'precondition: the server sends it back that way');
    await move(key, sessionId, 'work', 'second');
    assert.equal(await getAdapter('second').setModel(key, `${chatProviderId}/${chatModelId}`), null);
    const onTheNew = await askChat('second', 'ALOUD-3');
    assert.equal(onTheNew.split(thought).length - 1, 2, onTheNew);
    assert.ok(!onTheNew.includes('reasoning_content'));
  });

  test('another person signs in to the same account: the conversation, its compaction and a fork go on without what only the former login could read', async () => {
    const key = createKey('61');
    const adapter = getAdapter(sharedStoreName);
    const [formerThought, ownThought] = ['ENCRYPTED-FOR-THE-FORMER', 'ENCRYPTED-FOR-THE-NEXT'];
    const nextKey = 'sk-made-up-key-of-another-person';
    assert.deepEqual(await adapter.connectProvider(key, providerId, getAccountKey(sharedStoreName)), { kind: 'connected' });
    await start(sharedStoreName, key);
    await ask(sharedStoreName, key, 'PERSON-1', { kind: 'text', text: 'ANSWER-PERSON-1', reasoning: 'THE-FORMER-SUMMARY', encryptedReasoning: formerThought });
    const before = await ask(sharedStoreName, key, 'PERSON-2', { kind: 'text', text: 'ANSWER-PERSON-2' });
    assert.ok(getInput(before).includes(formerThought), 'precondition: the login gets its own thought back');
    const forkedId = adapter.getOpenCodeSessionId(key);
    assert.ok(forkedId);
    const forkId = await adapter.forkSession(key);
    assert.ok(forkId);
    await adapter.resumeSession(key, project, forkedId);

    assert.deepEqual(await adapter.connectProvider(key, providerId, nextKey), { kind: 'connected' });
    respond = (request) => (getInput(request).includes(formerThought)
      ? { kind: 'error', status: 400, body: { error: { message: 'The encrypted content could not be verified', type: 'invalid_request_error', code: 'invalid_encrypted_content' } } }
      : undefined);
    async function askAsNext(text: string, turn: ScriptedTurn): Promise<string> {
      const from = getPrimaryRequests().length;
      model.enqueue(turn);
      adapter.sendInput(key, text);
      await waitUntil(() => getPrimaryRequests().length > from && !adapter.checkIsWorking(key), `the turn of «${text}» ends`);
      const request = getPrimaryRequests().at(-1);
      assert.ok(request);
      assert.equal(request.headers.authorization, `Bearer ${nextKey}`);
      return getInput(request);
    }
    const first = await askAsNext('PERSON-3', { kind: 'text', text: 'ANSWER-PERSON-3', reasoning: 'THE-NEXT-SUMMARY', encryptedReasoning: ownThought });
    assert.ok(!first.includes(formerThought), 'the former login\'s thought is not sent');
    for (const text of ['ANSWER-PERSON-1', 'ANSWER-PERSON-2']) assert.ok(first.includes(text), text);
    const second = await askAsNext('PERSON-4', { kind: 'text', text: 'ANSWER-PERSON-4' });
    assert.ok(second.includes(ownThought) && !second.includes(formerThought), 'its own thoughts it gets back');
    model.enqueueCompaction({ kind: 'text', text: defaultCompactionSummary });
    const compacted = await adapter.compactContext(key);
    assert.equal(compacted.ok, true, JSON.stringify(compacted));

    await adapter.resumeSession(key, project, forkId);
    const inFork = await askAsNext('PERSON-5 in the fork', { kind: 'text', text: 'ANSWER-PERSON-5' });
    assert.ok(inFork.includes('ANSWER-PERSON-2') && !inFork.includes(formerThought), 'the fork of before goes on too');
  });

  test('a fork whose source went to another account before the fork was asked: it goes on, also after another person signs in', async () => {
    const [key, otherKey] = [createKey('64'), createKey('65')];
    const adapter = getAdapter(sharedStoreName);
    const [formerThought, ownThought] = ['ENCRYPTED-BEFORE-THE-FORK', 'ENCRYPTED-IN-THE-FORK'];
    const signIn = async (accountKey: string) => assert.deepEqual(await adapter.connectProvider(key, providerId, accountKey), { kind: 'connected' });
    await signIn(getAccountKey(sharedStoreName));
    const sourceId = await start(sharedStoreName, key);
    await ask(sharedStoreName, key, 'SOURCE-1', { kind: 'text', text: 'ANSWER-SOURCE-1', reasoning: 'A-SUMMARY', encryptedReasoning: formerThought });
    const forkId = await adapter.forkSession(key);
    assert.ok(forkId);
    usedKeys.add(otherKey);
    await getAdapter(defaultOpenCodeV2StoreName).resumeSession(otherKey, project, sourceId);
    const inFork = await ask(sharedStoreName, key, 'FORK-1', { kind: 'text', text: 'ANSWER-FORK-1', reasoning: 'A-SUMMARY', encryptedReasoning: ownThought });
    assert.ok(getInput(inFork).includes('ANSWER-SOURCE-1'), 'the words of the source');
    assert.ok(getInput(await ask(sharedStoreName, key, 'FORK-2', { kind: 'text', text: 'ANSWER-FORK-2' })).includes(ownThought), 'its own thoughts it gets back');

    await signIn('sk-made-up-key-of-a-third-person');
    const from = getPrimaryRequests().length;
    for (const text of ['FORK-3', 'FORK-4']) {
      model.enqueue({ kind: 'text', text: `ANSWER-${text}` });
      adapter.sendInput(key, text);
      await waitUntil(() => outputs.some((output) => output.text.includes(`ANSWER-${text}`)) && !adapter.checkIsWorking(key), `«${text}» is answered`);
    }
    const requests = getPrimaryRequests().slice(from).map(getInput);
    assert.equal(requests.length, 2);
    for (const input of requests) assert.ok(input.includes('ANSWER-FORK-1') && !input.includes(formerThought) && !input.includes(ownThought), input);
  });

  test('/esc leaves a background command running; /quit ends it, and nothing asks the model afterwards', async () => {
    const key = createKey('63');
    await start('work', key);
    const commandMs = 6_000;
    const { endFile } = await startCommand('work', key, commandMs / 1_000);
    const startedAt = Date.now();
    getAdapter('work').sendEscape(key);
    await sleep(1_000);
    assert.equal(getAdapter('work').getPendingWork(key)?.backgroundTasks.length, 1, 'it runs on after /esc');
    respond = (request) => (request.kind === 'primary' ? { kind: 'text', text: 'ANSWER-TO-THE-REPORT' } : undefined);
    await getAdapter('work').stopSessionAndWait(key);
    const stoppedInMs = Date.now() - startedAt;
    assert.ok(stoppedInMs < commandMs, `precondition: it was stopped before its own end (${stoppedInMs} ms)`);
    const askedBefore = model.requests.length;
    await sleep(commandMs - stoppedInMs + 1_500);
    assert.deepEqual([fs.existsSync(endFile), model.requests.length - askedBefore], [false, 0]);
  });

  test('a background command counts as work; the move ends it, and nothing runs on for the conversation where it was', async () => {
    const key = createKey('17');
    const sessionId = await start('work', key);
    const commandMs = 5_000;
    const { endFile } = await startCommand('work', key, commandMs / 1_000);
    await waitUntil(() => getAdapter('work').getBackgroundWorkSignals(key).some((signal) => signal.kind === 'backgroundTasks'), 'the command is work');
    // Whatever turn the report of the ended command starts gets an answer: none may come once the conversation has moved.
    respond = (request) => (request.kind === 'primary' ? { kind: 'text', text: 'ANSWER-TO-THE-REPORT' } : undefined);
    await move(key, sessionId, 'work', 'second');
    const askedBefore = model.requests.length;
    await sleep(commandMs + 1_500);
    assert.deepEqual(model.requests.slice(askedBefore).map((request) => request.headers.authorization), [], 'the model is asked nothing more');
    assert.equal(fs.existsSync(endFile), false, 'the command did not run to its end');
    const source = await getAdapter('work').connectClient();
    await assert.rejects(source.getSession(sessionId), /SessionNotFoundError/, 'no copy is left there');
    respond = undefined;
    const next = await ask('second', key, 'COMMAND-2 go on', { kind: 'text', text: 'ANSWER-COMMAND-2' });
    assert.match(getInput(next), /background-result[^>]*cancelled/, 'the agent reads what became of its command');
  });

  test('a command that ends by itself is work until its report was read', async () => {
    const key = createKey('18');
    await start('work', key);
    const { endFile } = await startCommand('work', key, 2);
    assert.equal(getAdapter('work').checkIsWorking(key), true);
    model.enqueue({ kind: 'text', text: 'ANSWER-TO-THE-RESULT' });
    await waitUntil(() => outputs.some((output) => output.text.includes('ANSWER-TO-THE-RESULT')), 'the report is read');
    assert.equal(fs.existsSync(endFile), true);
    await waitUntil(() => !getAdapter('work').checkIsWorking(key), 'then it is no work any more');
  });

  test('what the conversation may do is as strict on the new account as on the old one', async () => {
    const key = createKey('22');
    const sessionId = await start('work', key);
    const client = await getAdapter('work').connectClient();
    const permissions = [{ action: 'shell', resource: '*', effect: 'deny' }];
    await client.request('PATCH', `/api/session/${sessionId}`, { body: { permissions }, isUnwrapped: true });
    const before = await exportFrom('work', sessionId);
    assert.deepEqual(Reflect.get(before.info, 'permissions'), permissions, 'precondition');

    await move(key, sessionId, 'work', 'second');
    const moved = await exportFrom('second', sessionId);
    assert.deepEqual(Reflect.get(moved.info, 'permissions'), permissions);
    const mark = path.join(root, 'must-not-be-made');
    const next = await ask('second', key, 'ALLOWED-1 make it', { kind: 'text', text: 'ANSWER-ALLOWED-1' });
    assert.ok(!(next.body.tools ?? []).some((tool) => Reflect.get(Object(tool), 'name') === 'shell'), 'the denied tool is not offered');
    await ask('second', key, 'ALLOWED-2 all the same', { kind: 'toolCall', name: 'shell', input: { command: `touch ${mark}`, description: 'make it' } }, { kind: 'text', text: 'ANSWER-ALLOWED-2' });
    assert.equal(fs.existsSync(mark), false, 'nor does it run');
  });

  test('from another provider, whose key the bot has in its environment, to a signed-out account: that key pays nothing any more', async () => {
    const key = createKey('23');
    usedKeys.add(key);
    const from = getAdapter('work');
    assert.equal(await from.setModel(key, `${otherProviderId}/${otherModelId}`), null);
    await from.startSession(key, project);
    const sessionId = from.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    const askedWith = (request: CapturedModelRequest) => [request.headers.authorization, request.body.model];
    model.enqueue({ kind: 'text', text: 'ANSWER-PAYER-1' });
    from.sendInput(key, 'PAYER-1 hello');
    await waitUntil(() => outputs.some((output) => output.text.includes('ANSWER-PAYER-1')) && !from.checkIsBusy(key), 'the other provider answers');
    const paidBefore = getPrimaryRequests().at(-1);
    assert.ok(paidBefore);
    assert.deepEqual(askedWith(paidBefore), [`Bearer ${otherProviderKey}`, otherModelId], 'precondition: the key is there and pays');

    // What the bot does with a pick of another provider when a person taps the account.
    clearModelPref(key);
    const asked = model.requests.length;
    const to = getAdapter(signedOutStoreName);
    await move(key, sessionId, 'work', signedOutStoreName);
    to.sendInput(key, 'PAYER-2 go on');
    await waitUntil(() => failures.some(({ thread }) => thread === key.thread) || model.requests.length > asked, 'the message is dealt with');
    const compaction = await to.compactContext(key);
    await sleep(1_000);
    assert.deepEqual(model.requests.slice(asked).map(askedWith), [], 'nothing is asked');
    assert.deepEqual([failures.filter(({ thread }) => thread === key.thread).map(({ error }) => error), compaction.ok], [[{ kind: 'auth', signedOutProvider: providerId, isNothingSent: true }], false]);

    assert.deepEqual(await to.connectProvider(key, providerId, getAccountKey(signedOutStoreName)), { kind: 'connected' });
    respond = (request) => (request.kind === 'primary' ? { kind: 'text', text: 'ANSWER-PAYER-3' } : undefined);
    to.sendInput(key, 'PAYER-3 after the sign-in');
    await waitUntil(() => outputs.some((output) => output.text.includes('ANSWER-PAYER-3')) && !to.checkIsBusy(key), 'the account answers');
    const paidAfter = getPrimaryRequests().slice(-1);
    assert.deepEqual(new Set(model.requests.slice(asked).map((request) => request.headers.authorization)), new Set([`Bearer ${getAccountKey(signedOutStoreName)}`]));
    for (const text of ['PAYER-1 hello', 'PAYER-2 go on', 'PAYER-3 after']) assert.ok(getInput(paidAfter[0]).includes(text), text);
  });

  // A move does without this read as long as every server runs, so nothing else here fails when a new version names its table otherwise.
  test('the bot reads in the database itself which account has a conversation, with the server up and stopped', async () => {
    const key = createKey('21');
    assert.deepEqual(await getAdapter(stoppedStoreName).connectProvider(key, providerId, getAccountKey(stoppedStoreName)), { kind: 'connected' });
    const sessionId = await start(stoppedStoreName, key);
    const read = (id = sessionId) => readOpenCodeV2ConversationCopy(getOpenCodeV2Store(getTestDataDir(), stoppedStoreName).databasePath, id);
    assert.deepEqual(read(), { kind: 'read', value: { archivedAt: null } });
    assert.deepEqual(read('ses_nobody_has'), { kind: 'read', value: null });
    const client = await getAdapter(stoppedStoreName).connectClient();
    await client.setSessionArchived(sessionId, true);
    const { time } = await client.getSession(sessionId);
    assert.ok(time.archived);
    assert.deepEqual(read(), { kind: 'read', value: { archivedAt: time.archived } });
    await client.setSessionArchived(sessionId, false);
    await getAdapter(stoppedStoreName).stopSessionForResume(key);
    await getAdapter(stoppedStoreName).stopProfileServer();
    assert.deepEqual(read(), { kind: 'read', value: { archivedAt: null } });
  });

  test('`/sessions` reads every account\'s database: each conversation once, by when it was used last, which a move does not change', async () => {
    const [movedKey, stayingKey] = [createKey('41'), createKey('42')];
    const movedId = await start('default', movedKey);
    await ask('default', movedKey, 'LISTED-1 hello', { kind: 'text', text: 'hi' });
    const stayingId = await start('second', stayingKey);
    await ask('second', stayingKey, 'LISTED-2 hello', { kind: 'text', text: 'hi' });
    const list = async (storeName: string) => {
      const { sessions, unreadAccounts } = await getAdapter(storeName).getSessionsOfAccounts(movedKey, project);
      assert.deepEqual(unreadAccounts, []);
      return sessions.filter(({ id }) => id === movedId || id === stayingId);
    };
    const before = await list('work');
    assert.deepEqual(before.map(({ id }) => id), [stayingId, movedId], 'the one used last first');
    assert.ok(before.every(({ title, id }) => title !== id), 'by their titles');
    await move(movedKey, movedId, 'default', 'work');
    for (const storeName of storeNames) assert.deepEqual(await list(storeName), before, `the same on ${storeName}`);
    const client = await getAdapter('work').connectClient();
    const listed = await listOpenCodeV2ServerConversations(client, project);
    const entry = listed.find(({ id }) => id === movedId);
    assert.equal(entry?.usedAt, before[1].updatedAt.getTime(), 'as its server tells it');
  });

  test('a removed account: every conversation goes on on the default login, also one no topic holds and one whose command still ran; no login and no server is left, and a long output is still read where the history says it is', async () => {
    const [awakeKey, leftKey, lateKey] = [createKey('51'), createKey('52'), createKey('53')];
    const adapter = getAdapter(removedStoreName);
    for (const accountKey of ['sk-made-up-first-key', getAccountKey(removedStoreName)]) {
      assert.deepEqual(await adapter.connectProvider(awakeKey, providerId, accountKey), { kind: 'connected' });
    }
    const leftId = await start(removedStoreName, leftKey);
    await ask(removedStoreName, leftKey, 'LEFT-1 hello', { kind: 'text', text: 'ANSWER-LEFT-1' });
    await ask(removedStoreName, leftKey, 'LEFT-2 count', { kind: 'toolCall', name: 'shell', input: { command: 'seq 1 60000', description: 'much' } }, { kind: 'text', text: 'ANSWER-LEFT-2' });
    const commandMs = 6_000;
    const { endFile } = await startCommand(removedStoreName, leftKey, commandMs / 1_000);
    await adapter.stopSessionAndWait(leftKey);
    const awakeId = await start(removedStoreName, awakeKey);
    await ask(removedStoreName, awakeKey, 'AWAKE-1 hello', { kind: 'text', text: 'ANSWER-AWAKE-1' });

    adapter.setBeingRemoved(true);
    await assert.rejects(adapter.startSession(lateKey, project), /is being removed/);
    assert.deepEqual(adapter.listTopicsAwake(), [awakeKey]);
    await adapter.stopSessionForResume(awakeKey);
    respond = (request) => (request.kind === 'primary' ? { kind: 'text', text: 'ANSWER-TO-THE-REPORT' } : undefined);
    await conversations.bringAll(adapter, getAdapter(defaultOpenCodeV2StoreName));
    const askedBefore = model.requests.length;
    const { root: storeRoot, data } = getOpenCodeV2Store(getTestDataDir(), removedStoreName);
    await adapter.stopProfileServer();
    const aside = moveOpenCodeV2StoreAside(getTestDataDir(), removedStoreName);
    assert.ok(aside);
    await deleteOpenCodeV2StoreAside(getTestDataDir(), aside);
    adapters.delete(removedStoreName);
    const listFolder = (...names: string[]) => fs.readdirSync(path.join(storeRoot, ...names), { withFileTypes: true }).map((entry) => `${entry.name}${entry.isSymbolicLink() ? ' (a link)' : ''}`);
    assert.deepEqual([listFolder(), listFolder('data'), listFolder('data', 'opencode')], [['data'], ['opencode'], ['shell (a link)']], 'only the way to the outputs is left');
    assert.deepEqual([fs.existsSync(aside), listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${data}`).length], [false, 0]);
    await sleep(commandMs);
    assert.deepEqual([model.requests.length - askedBefore, fs.existsSync(endFile)], [0, false], 'nothing of the account runs on');
    respond = undefined;

    for (const [key, sessionId, words] of [[awakeKey, awakeId, 'AWAKE-1'], [leftKey, leftId, 'LEFT-1']] as const) {
      assert.deepEqual(await listLiveStores(sessionId), [defaultOpenCodeV2StoreName]);
      await getAdapter(defaultOpenCodeV2StoreName).resumeSession(key, project, sessionId);
      const next = await ask(defaultOpenCodeV2StoreName, key, `NEXT of ${words}`, { kind: 'text', text: 'ok' });
      for (const text of [`${words} hello`, `ANSWER-${words}`]) assert.equal(getInput(next).split(text).length - 1, 1, `${text}: once`);
    }
    const [askedLast] = getPrimaryRequests().slice(-1);
    const outputPath = getInput(askedLast).split(storeRoot)[1]?.match(/^[\w./-]+/)?.[0];
    assert.ok(outputPath, 'the history names the file');
    const read = await ask(defaultOpenCodeV2StoreName, leftKey, 'READ it', { kind: 'toolCall', name: 'read', input: { path: `${storeRoot}${outputPath}`, offset: 59_990, limit: 5, intent: 'read the rest' } }, { kind: 'text', text: 'ok' });
    assert.match(getInput(read), /59992/, 'the agent reads the end of it');
  });

  test('OpenCode\'s own automations are off: none can be made, and the agent is offered none', async () => {
    const key = createKey('19');
    const sessionId = await start('work', key);
    const client = await getAdapter('work').connectClient();
    const automation = { sessionID: sessionId, name: 'later', trigger: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() }, action: { type: 'prompt', prompt: 'AUTOMATION' } };
    await assert.rejects(client.request('POST', '/api/experimental/automation', { body: automation }), / 403 /);
    const asked = await ask('work', key, 'AUTOMATION-1', { kind: 'text', text: 'ANSWER-AUTOMATION' });
    const offered = (asked.body.tools ?? []).map((tool) => String(Reflect.get(Object(tool), 'name')));
    assert.ok(offered.includes('shell'), offered.join(' '));
    assert.deepEqual(offered.filter((name) => /automation|schedule_?(create|wakeup)/i.test(name)), []);
  });

  test('taken up elsewhere in the middle of a turn: the turn ends and the part of the answer written so far arrives', async () => {
    const key = createKey('15');
    const sessionId = await start('work', key);
    model.enqueue({ kind: 'hang', text: 'HALF-OF-THE-ANSWER' });
    getAdapter('work').sendInput(key, 'HALF-1 a long one');
    await waitUntil(() => model.hangingCount() === 1 && outputs.some((output) => output.text.includes('HALF-OF-THE-ANSWER')), 'the answer has begun');

    // Another topic, on the other account, picks the conversation while it works.
    const otherKey = createKey('16');
    usedKeys.add(otherKey);
    await getAdapter('second').resumeSession(otherKey, project, sessionId);
    assert.equal(getAdapter('work').checkIsActive(key), false, 'the topic that had it lets go');
    assert.equal(model.hangingCount(), 0, 'the turn does not run on where the conversation was');
    assert.deepEqual(await listLiveStores(sessionId), ['second']);
    const next = await ask('second', otherKey, 'HALF-2 go on', { kind: 'text', text: 'ANSWER-HALF-2' });
    for (const text of ['HALF-1 a long one', 'HALF-OF-THE-ANSWER']) assert.ok(getInput(next).includes(text), text);
  });
});
