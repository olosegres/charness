/**
 * @description What the Charness plugin keeps and changes around a compaction, on a fake server: which text is replaced, a
 * request that must not be touched, what stays in storage after an instruction is refused or left over, the self-review setting a
 * sub-agent takes from its parent, the model the server chooses for a session with none of its own, and what a request keeps of the
 * answers a former login paid for. What the pinned binary does
 * with it: `openCodePluginCompactionLive.test.ts`, `openCodeV2Harness/openCodeV2ReloadLive.test.ts`,
 * `openCodeV2Harness/openCodeV2MoveLive.test.ts` › "another person signs in to the same account".
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { handleCompaction, handleCompactionHttpRequest, wrapClaudeAgentModel } from '../opencodePlugin/compactionHooks';
import { createCompactHandler, createSetSessionFlagsHandler, createTakeSkillsGivenTwiceNoteHandler } from '../opencodePlugin/compactionRpc';
import { removeFormerLoginData } from '../opencodePlugin/formerLoginData';
import { handleModelResolve } from '../opencodePlugin/keepChosenModel';
import type { HttpRequestEvent, JsonValue, LanguageEvent, LanguageModelCall, ModelRequestEvent, ModelResolveEvent, ModelRef, PluginContext, RequestMessage, RpcCallContext, SessionMessage } from '../opencodePlugin/openCodeApi';
import plugin from '../opencodePlugin/plugin';
import { createWithReplacedPrompt, openCodeSummaryOpenings } from '../opencodePlugin/replaceCompactionPrompt';
import { recordLoadedSkills, restoreSkills } from '../opencodePlugin/restoreSkills';
import { charnessRpc } from '../opencodePlugin/rpc';
import { checkIsSelfReviewOn, getFlagsKey, getGivenTwiceKey, getInstructionKey, getSkillsKey, removeSessionState } from '../opencodePlugin/sessionState';
import { summaryPromptOpening } from '../opencodePlugin/summaryPrompt';

const folder = '/projects/one';
const defaultModel: ModelRef = { providerID: 'openai', id: 'main' };
const [firstOpening, updateOpening] = openCodeSummaryOpenings;

interface FakeServer {
  context: PluginContext;
  storage: Map<string, JsonValue>;
  /** The session's messages as `session.context` answers them; `null` makes it fail. */
  messages: SessionMessage[] | null;
  parents: Map<string, string>;
  /** The session each fork was made from. */
  forkSources: Map<string, string>;
  /** Sessions that are not in this store any more. */
  goneSessions: Set<string>;
  /** What pays for each provider's calls; `null` makes asking fail. */
  logins: Map<string, string> | null;
  /** The models of the sessions that have one of their own. */
  models: Map<string, ModelRef>;
  /** What `session.get` throws, when it does. */
  sessionError?: Error & { _tag?: string };
  /** What `session.compact` does: answers this id (default: the asked one) or throws this. */
  compaction: { admittedId?: string; error?: Error & { _tag?: string } };
}

function createFakeServer(): FakeServer {
  const storage = new Map<string, JsonValue>();
  const server: FakeServer = {
    storage,
    messages: [],
    parents: new Map(),
    forkSources: new Map(),
    goneSessions: new Set(),
    logins: new Map(),
    models: new Map(),
    compaction: {},
    context: {
      location: { directory: folder },
      rpc: { register: async () => ({}) },
      storage: {
        get: async (key) => storage.get(key),
        set: async (key, value) => { storage.set(key, value); },
        remove: async (key) => { storage.delete(key); },
        // One entry a page, so that paging is what a caller has to do.
        scan: async ({ prefix, after }) => {
          const keys = [...storage.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort();
          return { entries: keys.slice(0, 1).map((key) => ({ key, value: storage.get(key) ?? null })), ...(keys.length > 1 ? { next: keys[0] } : {}) };
        },
      },
      session: {
        get: async ({ sessionID }) => {
          if (server.sessionError) throw server.sessionError;
          if (server.goneSessions.has(sessionID)) throw new Error(`Session not found: ${sessionID}`);
          const forkSource = server.forkSources.get(sessionID);
          return { id: sessionID, ...(forkSource === undefined ? {} : { fork: { sessionID: forkSource } }), parentID: server.parents.get(sessionID), model: server.models.get(sessionID), location: { directory: folder } };
        },
        switchModel: async ({ sessionID, model }) => { server.models.set(sessionID, model); },
        context: async () => {
          if (server.messages === null) throw new Error('the session cannot be read');
          return server.messages;
        },
        compact: async ({ id }) => {
          if (server.compaction.error) throw server.compaction.error;
          return { id: server.compaction.admittedId ?? id };
        },
        hook: async () => ({}),
      },
      integration: {
        connection: {
          active: async (id) => {
            if (server.logins === null) throw new Error('the logins cannot be read');
            const login = server.logins.get(id);
            return login === undefined ? undefined : { type: 'credential', id: login };
          },
        },
      },
      skill: { list: async () => ({ data: [] }) },
      websearch: { transform: async () => ({}), reload: async () => {} },
      aisdk: { hook: async () => ({}) },
      tool: { transform: async () => ({}) },
      model: { list: async () => ({ data: [] }) },
      experimental: { generate: { text: async () => ({ text: '' }) } },
      event: { subscribe: () => (async function* () {})() },
    },
  };
  return server;
}

const rpcContext: RpcCallContext = { error: (name, _message, data) => ({ error: name, data }) };

function createRunningCompaction(id: string, reason: 'manual' | 'auto'): SessionMessage {
  return { id, type: 'compaction', status: 'running', reason };
}

function createCompactionRequestEvent(sessionId: string, headers: Record<string, string> = {}): HttpRequestEvent {
  const body = JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_text', text: `${firstOpening} into a summary.` }] }] });
  return { sessionID: sessionId, kind: 'compaction', request: new Request('http://127.0.0.1/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }) };
}

describe('replacing OpenCode\'s prompt in a request', () => {
  test('only the last text that begins with an opening is replaced, and the request given stays as it was', () => {
    const request = { input: [{ content: `${firstOpening}, quoted` }, { content: [{ text: `${updateOpening}.` }] }, { content: 'nudge' }], other: 1 };
    const original = JSON.stringify(request);
    const replaced = createWithReplacedPrompt(request, 'OURS');
    assert.deepEqual(replaced, { input: [{ content: `${firstOpening}, quoted` }, { content: [{ text: 'OURS' }] }, { content: 'nudge' }], other: 1 });
    assert.equal(JSON.stringify(request), original);
  });

  test('a request without a prompt of OpenCode, or with one only mid-text, gives nothing', () => {
    assert.equal(createWithReplacedPrompt({ input: [{ content: `said: ${firstOpening}` }] }, 'OURS'), null);
  });
});

describe('the compaction hooks', () => {
  test('a request signed for AWS keeps its body: the signature covers it', async () => {
    const server = createFakeServer();
    server.messages = [createRunningCompaction('msg_1', 'manual')];
    await handleCompaction(server.context, { sessionID: 'ses_aws', model: defaultModel, messages: [] });
    const event = createCompactionRequestEvent('ses_aws', { authorization: 'AWS4-HMAC-SHA256 Credential=example' });
    const { request } = event;
    await handleCompactionHttpRequest(event);
    assert.equal(event.request, request);
  });

  test('the instruction of a manual compaction does not reach the next one when its hook fails', async () => {
    const server = createFakeServer();
    server.messages = [createRunningCompaction('msg_1', 'manual')];
    server.storage.set(getInstructionKey('ses_a', 'msg_1'), 'INSTRUCTION-ONE');
    await handleCompaction(server.context, { sessionID: 'ses_a', model: defaultModel, messages: [] });
    const manual = createCompactionRequestEvent('ses_a');
    await handleCompactionHttpRequest(manual);
    const manualBody = await manual.request.text();
    assert.ok(manualBody.includes('INSTRUCTION-ONE'));
    assert.ok(manualBody.includes(summaryPromptOpening));

    // The automatic one cannot read the session.
    server.messages = null;
    await handleCompaction(server.context, { sessionID: 'ses_a', model: defaultModel, messages: [] });
    const automatic = createCompactionRequestEvent('ses_a');
    const sent = automatic.request;
    await handleCompactionHttpRequest(automatic);
    assert.equal(automatic.request, sent);
  });

  test('a compaction with its own instruction drops the older ones left over; one without leaves a waiting one', async () => {
    const server = createFakeServer();
    server.storage.set(getInstructionKey('ses_a', 'msg_1'), 'never ran');
    server.storage.set(getInstructionKey('ses_a', 'msg_2'), 'also never ran');
    server.storage.set(getInstructionKey('ses_a', 'msg_3'), 'waiting');
    server.messages = [createRunningCompaction('msg_9', 'auto')];
    const getInstructionKeys = () => [...server.storage.keys()].filter((key) => key.includes('/instruction/'));
    await handleCompaction(server.context, { sessionID: 'ses_a', model: defaultModel, messages: [] });
    assert.equal(getInstructionKeys().length, 3);
    server.messages = [createRunningCompaction('msg_3', 'manual')];
    await handleCompaction(server.context, { sessionID: 'ses_a', model: defaultModel, messages: [] });
    assert.deepEqual(getInstructionKeys(), []);
    const request = createCompactionRequestEvent('ses_a');
    await handleCompactionHttpRequest(request);
    const body = await request.request.text();
    assert.ok(body.includes('waiting'));
  });

  test('a session that cannot be read fails the compaction while an instruction waits, and only then', async () => {
    const server = createFakeServer();
    server.messages = null;
    server.storage.set(getInstructionKey('ses_other', 'msg_1'), 'of another session');
    await handleCompaction(server.context, { sessionID: 'ses_a', model: defaultModel, messages: [] });
    server.storage.set(getInstructionKey('ses_a', 'msg_1'), 'waiting');
    await assert.rejects(handleCompaction(server.context, { sessionID: 'ses_a', model: defaultModel, messages: [] }), /Charness could not read the conversation to add the instruction given for its compaction/);
    assert.equal(server.storage.get(getInstructionKey('ses_a', 'msg_1')), 'waiting');
  });
});

describe('the events the plugin follows', () => {
  test('a manual compaction that failed or was cancelled takes its instruction with it; a failed automatic one, or a cancelled message, takes none', async () => {
    const server = createFakeServer();
    for (const id of ['msg_1', 'msg_2', 'msg_3']) server.storage.set(getInstructionKey('ses_a', id), id);
    server.context.event.subscribe = () => (async function* () {
      yield { type: 'session.compaction.failed', data: { sessionID: 'ses_a' } };
      yield { type: 'session.compaction.started', data: { sessionID: 'ses_a', inputID: 'msg_2' } };
      yield { type: 'session.compaction.failed', data: { sessionID: 'ses_a', inputID: 'msg_1' } };
      yield { type: 'session.inbox.delivered', data: { sessionID: 'ses_a', inboxID: 'msg_2' } };
      yield { type: 'session.inbox.cancelled', data: { sessionID: 'ses_a', inboxID: 'msg_9' } };
      yield { type: 'session.inbox.cancelled', data: { sessionID: 'ses_a', inboxID: 'msg_3' } };
    })();
    await plugin.setup(server.context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...server.storage.keys()], [getInstructionKey('ses_a', 'msg_2')]);
  });
});

describe('a claude-agent compaction call that holds no prompt of OpenCode', () => {
  /** What the wrapped model was called with, after a compaction hook of the given reason. */
  const callModel = async (reason: 'manual' | 'auto', sessionId: string) => {
    const server = createFakeServer();
    server.messages = [createRunningCompaction('msg_1', reason)];
    await handleCompaction(server.context, { sessionID: sessionId, model: defaultModel, messages: [] });
    const calls: LanguageModelCall[] = [];
    const model = { doStream: async (call: LanguageModelCall) => { calls.push(call); return {}; } };
    const event: LanguageEvent = { model: { id: 'opus' }, sdk: { languageModel: () => model } };
    wrapClaudeAgentModel(event);
    const call: LanguageModelCall = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'reworded' }] }],
      headers: { 'x-opencode-claude-agent-kind': 'compaction', 'x-opencode-session-id': sessionId },
    };
    const outcome = await event.language?.doStream(call).then(() => 'sent', () => 'failed');
    return { outcome, calls, call };
  };

  test('a manual one fails and nothing is sent', async () => {
    const { outcome, calls } = await callModel('manual', 'ses_claude_manual');
    assert.equal(outcome, 'failed');
    assert.equal(calls.length, 0);
  });

  test('an automatic one goes out as it was', async () => {
    const { outcome, calls, call } = await callModel('auto', 'ses_claude_auto');
    assert.equal(outcome, 'sent');
    assert.deepEqual(calls, [call]);
  });
});

describe('the compact method and what it leaves in storage', () => {
  const run = async (server: FakeServer) => createCompactHandler(server.context)({ sessionID: 'ses_a', id: 'msg_5', instruction: 'mine' }, rpcContext);

  test('admitted: the instruction waits under the compaction\'s id', async () => {
    const server = createFakeServer();
    assert.deepEqual(await run(server), { id: 'msg_5' });
    assert.deepEqual([...server.storage], [[getInstructionKey('ses_a', 'msg_5'), 'mine']]);
  });

  test('another compaction is pending, or the server refuses: nothing is left', async () => {
    const pending = createFakeServer();
    pending.compaction = { admittedId: 'msg_4' };
    assert.deepEqual(await run(pending), { error: 'anotherCompactionPending', data: { id: 'msg_4' } });
    assert.equal(pending.storage.size, 0);

    const refused = createFakeServer();
    refused.compaction = { error: new Error('the session is closed') };
    assert.deepEqual(await run(refused), { error: 'compactionRefused', data: { message: 'the session is closed' } });
    assert.equal(refused.storage.size, 0);
  });

  test('the compaction started already: an instruction it has not taken yet stays, one it took does not come back', async () => {
    const server = createFakeServer();
    server.compaction = { error: Object.assign(new Error('conflict'), { _tag: 'Session.CompactionConflictError' }) };
    const key = getInstructionKey('ses_a', 'msg_5');
    server.storage.set(key, 'mine');
    assert.deepEqual(await run(server), { error: 'alreadyStarted', data: {} });
    assert.deepEqual([...server.storage], [[key, 'mine']]);
    server.storage.delete(key);
    assert.deepEqual(await run(server), { error: 'alreadyStarted', data: {} });
    assert.equal(server.storage.size, 0);
  });

  test('sent again while it waits and refused then: the instruction it waits with stays as the first call stored it', async () => {
    const server = createFakeServer();
    const key = getInstructionKey('ses_a', 'msg_5');
    assert.deepEqual(await run(server), { id: 'msg_5' });
    server.sessionError = new Error('a passing error');
    assert.deepEqual(await run(server), { error: 'compactionRefused', data: { message: 'a passing error' } });
    assert.deepEqual([...server.storage], [[key, 'mine']]);

    server.sessionError = undefined;
    server.compaction = { error: new Error('refused this time') };
    assert.deepEqual(await run(server), { error: 'compactionRefused', data: { message: 'refused this time' } });
    assert.deepEqual([...server.storage], [[key, 'mine']]);

    server.storage.set(key, 'worded otherwise by the first call');
    assert.deepEqual(await run(server), { error: 'compactionRefused', data: { message: 'refused this time' } });
    assert.deepEqual([...server.storage], [[key, 'worded otherwise by the first call']]);
  });

  test('sent again with another instruction just as the compaction takes the first one: the first does not come back', async () => {
    const server = createFakeServer();
    const key = getInstructionKey('ses_a', 'msg_5');
    server.storage.set(key, 'worded otherwise by the first call');
    server.context.session.compact = async () => {
      server.storage.delete(key);
      throw Object.assign(new Error('conflict'), { _tag: 'Session.CompactionConflictError' });
    };
    assert.deepEqual(await run(server), { error: 'alreadyStarted', data: {} });
    assert.deepEqual([...server.storage], []);
  });

  test('a session that is unknown or deleted is a declared error of every method that names one', async () => {
    const server = createFakeServer();
    server.sessionError = Object.assign(new Error('no such session'), { _tag: 'Session.NotFoundError' });
    const expected = { error: 'sessionNotFound', data: {} };
    assert.deepEqual(await run(server), expected);
    assert.deepEqual(await createSetSessionFlagsHandler(server.context)({ sessionID: 'ses_a', selfReviewOff: true }, rpcContext), expected);
    assert.deepEqual(await createTakeSkillsGivenTwiceNoteHandler(server.context)({ sessionID: 'ses_a' }, rpcContext), expected);
    assert.equal(server.storage.size, 0);
    for (const method of ['compact', 'setSessionFlags', 'takeSkillsGivenTwiceNote']) assert.ok(charnessRpc.methods[method].errors?.sessionNotFound, method);
  });
});

describe('the model the server chooses for a session with none of its own', () => {
  const chosen = { providerID: 'openai', id: 'gpt' };
  const createEvent = (sessionID: string, kind: ModelResolveEvent['kind'] = 'primary'): ModelResolveEvent => ({ sessionID, kind, model: { ...chosen } });

  /** A server whose catalog has the model with `variants`; `ses_a` was told `effortLevels`. */
  async function createServer(variants: string[], effortLevels = ['high', 'low']): Promise<FakeServer> {
    const server = createFakeServer();
    server.context.model.list = async () => ({
      data: [
        { id: 'gpt', providerID: 'other', status: 'active', enabled: true, time: { released: 0 }, variants: [{ id: 'high' }] },
        { ...chosen, status: 'active', enabled: true, time: { released: 0 }, variants: variants.map((id) => ({ id })) },
      ],
    });
    await createSetSessionFlagsHandler(server.context)({ sessionID: 'ses_a', selfReviewOff: true, effortLevels }, rpcContext);
    return server;
  }

  test('it becomes the session\'s own before its first call, with the first effort it offers; the setting beside it stays', async () => {
    const server = await createServer(['max', 'low']);
    const event = createEvent('ses_a');
    await handleModelResolve(server.context, event);
    assert.deepEqual(event.model, { ...chosen, variant: 'low' });
    assert.deepEqual(server.models.get('ses_a'), { ...chosen, variant: 'low' });
    assert.equal(await checkIsSelfReviewOn(server.context, 'ses_a'), false);
  });

  test('a model that offers none of the efforts, or a topic that asks for none, keeps the model alone', async () => {
    for (const server of [await createServer(['max']), await createServer(['low'], [])]) {
      const event = createEvent('ses_a');
      await handleModelResolve(server.context, event);
      assert.deepEqual(event.model, chosen);
      assert.deepEqual(server.models.get('ses_a'), chosen);
    }
  });

  test('a title, a sub-agent and a session told nothing are left alone', async () => {
    const server = await createServer(['high']);
    server.parents.set('ses_child', 'ses_a');
    const events = [createEvent('ses_a', 'title'), createEvent('ses_child'), createEvent('ses_b')];
    for (const event of events) await handleModelResolve(server.context, event);
    assert.deepEqual(events.map((event) => event.model), events.map(() => chosen));
    assert.equal(server.models.size, 0);
  });

  test('a session that has a model keeps it with its effort, whatever it was told before', async () => {
    const server = await createServer(['low', 'high']);
    server.models.set('ses_a', { ...chosen, variant: 'low' });
    const event: ModelResolveEvent = { ...createEvent('ses_a'), model: { ...chosen, variant: 'low' } };
    await handleModelResolve(server.context, event);
    assert.equal(event.model.variant, 'low');
    assert.equal(server.models.get('ses_a')?.variant, 'low');
  });

  test('a model that cannot be kept does not stop the call', async () => {
    const server = await createServer(['high']);
    server.context.session.switchModel = async () => { throw new Error('no storage'); };
    const event = createEvent('ses_a');
    await handleModelResolve(server.context, event);
    assert.deepEqual(event.model, chosen);
  });
});

describe('the record of loaded skills', () => {
  const offered = [{ id: 'alpha', name: 'alpha', content: 'ALPHA', path: '/skills/alpha/SKILL.md' }, { id: 'beta', name: 'beta', content: 'BETA', path: '/skills/beta/SKILL.md' }];

  /** A request of a conversation whose checkpoint `compactionId` wrote a summary naming `names`. */
  const createRequest = (sessionId: string, compactionId: string, names: string[]): ModelRequestEvent => ({
    sessionID: sessionId,
    model: defaultModel,
    messages: [{
      id: compactionId,
      role: 'user',
      content: [{ type: 'text', text: `<conversation-checkpoint>\n<summary>\n${['<<<LOADED_SKILLS>>>', ...names, '<<<END_LOADED_SKILLS>>>'].join('\n')}\n</summary>\n</conversation-checkpoint>` }],
    }],
  });

  const getRestoreText = (event: ModelRequestEvent): string => {
    const content = event.messages[1]?.content;
    return Array.isArray(content) ? content[0]?.text ?? '' : '';
  };

  test('a checkpoint with no record of its own takes the names of its summary, whatever older records say', async () => {
    const server = createFakeServer();
    server.context.skill.list = async () => ({ data: offered });
    server.storage.set(getSkillsKey('ses_a', 'msg_1'), { names: ['alpha'] });
    const event = createRequest('ses_a', 'msg_5', ['beta']);
    await restoreSkills(server.context, event);
    assert.match(getRestoreText(event), /## Skill: beta/);
    assert.doesNotMatch(getRestoreText(event), /alpha/);
  });

  test('with a record, a name only the summary holds is named, not given', async () => {
    const server = createFakeServer();
    server.context.skill.list = async () => ({ data: offered });
    server.storage.set(getSkillsKey('ses_a', 'msg_5'), { names: ['alpha'] });
    const event = createRequest('ses_a', 'msg_5', ['alpha', 'beta']);
    await restoreSkills(server.context, event);
    assert.match(getRestoreText(event), /## Skill: alpha/);
    assert.match(getRestoreText(event), /- beta: not restored here: load it with the skill tool/);
    assert.doesNotMatch(getRestoreText(event), /## Skill: beta/);
  });

  test('a list of skills that fails names them and is asked again at the next request', async () => {
    const server = createFakeServer();
    server.context.skill.list = async () => { throw new Error('not now'); };
    const failed = createRequest('ses_a', 'msg_5', ['alpha']);
    await restoreSkills(server.context, failed);
    assert.match(getRestoreText(failed), /- alpha: not restored here/);
    server.context.skill.list = async () => ({ data: offered });
    const next = createRequest('ses_a', 'msg_5', ['alpha']);
    await restoreSkills(server.context, next);
    assert.match(getRestoreText(next), /## Skill: alpha/);
  });

  test('a compaction records what was loaded since the checkpoint ahead of the checkpoint\'s own, and drops older records', async () => {
    const server = createFakeServer();
    server.storage.set(getSkillsKey('ses_a', 'msg_1'), { names: ['gone'] });
    server.storage.set(getSkillsKey('ses_a', 'msg_5'), { names: ['alpha', 'beta'] });
    const names = await recordLoadedSkills(server.context, createRequest('ses_a', 'msg_5', []), 'msg_9', [
      { id: 'msg_5', type: 'compaction' },
      { id: 'msg_6', type: 'user', skills: [{ id: 'gamma', name: 'gamma' }] },
      { id: 'msg_7', type: 'assistant', content: [{ type: 'tool', name: 'skill', state: { status: 'completed', input: { id: 'beta' } } }, { type: 'tool', name: 'skill', state: { status: 'error', input: { id: 'broken' } } }] },
      { id: 'msg_8', type: 'skill', skill: 'delta', name: 'delta' },
    ]);
    assert.deepEqual(names, ['delta', 'beta', 'gamma', 'alpha']);
    assert.deepEqual([...server.storage.keys()].sort(), [getSkillsKey('ses_a', 'msg_5'), getSkillsKey('ses_a', 'msg_9')]);
  });

  test('a compaction that waited behind an automatic one, whose id is newer, keeps its own record', async () => {
    const server = createFakeServer();
    server.context.skill.list = async () => ({ data: offered });
    server.storage.set(getSkillsKey('ses_a', 'msg_1'), { names: ['gone'] });
    server.storage.set(getSkillsKey('ses_a', 'msg_7'), { names: ['alpha'] });
    await recordLoadedSkills(server.context, createRequest('ses_a', 'msg_7', []), 'msg_5', [
      { id: 'msg_7', type: 'compaction' },
      { id: 'msg_8', type: 'skill', skill: 'beta', name: 'beta' },
    ]);
    assert.deepEqual([...server.storage.keys()].sort(), [getSkillsKey('ses_a', 'msg_5'), getSkillsKey('ses_a', 'msg_7')]);
    // The summary names none of them: only the record can bring them back.
    const next = createRequest('ses_a', 'msg_5', []);
    await restoreSkills(server.context, next);
    assert.match(getRestoreText(next), /## Skill: beta/);
    assert.match(getRestoreText(next), /## Skill: alpha/);
  });

  test('a skill given in full is noted when a message or a tool result holds it too, not when anything else does', async () => {
    const createToolResult = (result: { type: string; value: JsonValue }): RequestMessage => ({ role: 'tool', content: [{ type: 'tool-result', result }] });
    const holders: Array<{ message: RequestMessage; isNoted: boolean }> = [
      { message: { role: 'user', content: 'see ALPHA' }, isNoted: true },
      { message: { role: 'user', content: [{ type: 'text', text: 'see ALPHA' }] }, isNoted: true },
      { message: createToolResult({ type: 'text', value: 'see ALPHA' }), isNoted: true },
      { message: createToolResult({ type: 'content', value: [{ type: 'file', uri: 'data:' }, { type: 'text', text: 'see ALPHA' }] }), isNoted: true },
      { message: createToolResult({ type: 'content', value: [{ type: 'file', uri: 'data:ALPHA' }] }), isNoted: false },
      { message: { role: 'user', content: 'nothing of it' }, isNoted: false },
    ];
    for (const [index, { message, isNoted }] of holders.entries()) {
      const server = createFakeServer();
      server.context.skill.list = async () => ({ data: offered });
      const event = createRequest('ses_a', 'msg_5', ['alpha']);
      event.messages.push(message);
      await restoreSkills(server.context, event);
      const note = server.storage.get(getGivenTwiceKey('ses_a'));
      assert.deepEqual(note, isNoted ? { summaryId: 'msg_5', skills: [{ name: 'alpha', chars: 5 }] } : undefined, `holder ${index}`);
    }
  });

  test('once the restore is built, a request asks for no skills', async () => {
    const server = createFakeServer();
    let listCount = 0;
    server.context.skill.list = async () => { listCount += 1; return { data: offered }; };
    await restoreSkills(server.context, createRequest('ses_a', 'msg_5', ['alpha']));
    assert.equal(listCount, 1);
    const next = createRequest('ses_a', 'msg_5', ['alpha']);
    await restoreSkills(server.context, next);
    assert.match(getRestoreText(next), /## Skill: alpha/);
    assert.equal(listCount, 1);
  });
});

describe('the state of a session', () => {
  test('the self-review setting is the session\'s own, else its nearest parent\'s, else on', async () => {
    const server = createFakeServer();
    server.parents.set('ses_child', 'ses_middle');
    server.parents.set('ses_middle', 'ses_topic');
    assert.equal(await checkIsSelfReviewOn(server.context, 'ses_child'), true);
    server.storage.set(getFlagsKey('ses_topic'), { selfReviewOff: true });
    assert.equal(await checkIsSelfReviewOn(server.context, 'ses_child'), false);
    server.storage.set(getFlagsKey('ses_middle'), { selfReviewOff: false });
    assert.equal(await checkIsSelfReviewOn(server.context, 'ses_child'), true);
  });

  test('a deleted session takes all its keys, and no other session\'s', async () => {
    const server = createFakeServer();
    for (const key of [getFlagsKey('ses_a'), getInstructionKey('ses_a', 'msg_1'), getInstructionKey('ses_a', 'msg_2'), getFlagsKey('ses_ab')]) server.storage.set(key, 'x');
    await removeSessionState(server.context, 'ses_a');
    assert.deepEqual([...server.storage.keys()], [getFlagsKey('ses_ab')]);
  });
});

describe('the answers a former login paid for', () => {
  const thought = { type: 'reasoning', text: 'READABLE', providerMetadata: { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'SECRET', blockType: 'thinking' } } };
  const createAnswer = (id: string): RequestMessage[] => [
    { id: `${id}_asked`, role: 'user', content: [{ type: 'text', text: 'ask' }] },
    {
      id,
      role: 'assistant',
      content: [thought, { type: 'text', text: 'said', providerMetadata: { openai: { itemId: 'msg_1', phase: 'final_answer' } } }, { type: 'tool-call', providerMetadata: { openai: { itemId: 'fc_1' } } }],
    },
    { role: 'tool', content: [{ type: 'tool-result', result: { type: 'text', value: 'done' }, providerMetadata: { openai: { itemId: 'out_1' } } }] },
  ];
  const bareAnswer = (id: string): RequestMessage[] => [
    { id: `${id}_asked`, role: 'user', content: [{ type: 'text', text: 'ask' }] },
    { id, role: 'assistant', content: [{ type: 'reasoning', text: 'READABLE' }, { type: 'text', text: 'said', providerMetadata: { openai: { phase: 'final_answer' } } }, { type: 'tool-call' }] },
    { role: 'tool', content: [{ type: 'tool-result', result: { type: 'text', value: 'done' } }] },
  ];
  /** The messages of one request as they go out. */
  async function send(server: FakeServer, sessionID: string, answerIds: string[], asked = defaultModel): Promise<RequestMessage[]> {
    const event: ModelRequestEvent = { sessionID, model: asked, messages: answerIds.flatMap(createAnswer) };
    await removeFormerLoginData(server.context, event);
    return event.messages;
  }

  /** A conversation that begins on this login. */
  const begin = (server: FakeServer, sessionID: string) => send(server, sessionID, []);

  test('go out without what only that login can use, from then on; the next login keeps its own', async () => {
    const server = createFakeServer();
    server.logins?.set('openai', 'crd_first');
    await begin(server, 'ses_1');
    assert.deepEqual(await send(server, 'ses_1', ['msg_1']), createAnswer('msg_1'));
    server.logins?.set('openai', 'crd_second');
    assert.deepEqual(await send(server, 'ses_1', ['msg_1', 'msg_2']), [...bareAnswer('msg_1'), ...bareAnswer('msg_2')]);
    assert.deepEqual(await send(server, 'ses_1', ['msg_1', 'msg_2', 'msg_3']), [...bareAnswer('msg_1'), ...bareAnswer('msg_2'), ...createAnswer('msg_3')]);
    await removeSessionState(server.context, 'ses_1');
    assert.deepEqual([...server.storage.keys()], [], 'a deleted session leaves nothing');
  });

  test('a thought still names the field its provider sends it in', async () => {
    const server = createFakeServer();
    const createThoughts = (providerMetadata: Record<string, Record<string, string>>): RequestMessage[] => [
      { id: 'msg_1', role: 'assistant', content: [{ type: 'reasoning', text: 'READABLE', providerMetadata }] },
    ];
    server.logins?.set('openai', 'crd_first');
    await send(server, 'ses_1', ['msg_1']);
    server.logins?.set('openai', 'crd_second');
    const event: ModelRequestEvent = { sessionID: 'ses_1', model: defaultModel, messages: createThoughts({ compatible: { reasoningField: 'reasoning', reasoningOpaque: 'SECRET' } }) };
    await removeFormerLoginData(server.context, event);
    assert.deepEqual(event.messages, createThoughts({ compatible: { reasoningField: 'reasoning' } }));
  });

  test('a turn on another provider in between is no other login, and hides none', async () => {
    const server = createFakeServer();
    server.logins?.set('openai', 'crd_first').set('anthropic', 'crd_other');
    await begin(server, 'ses_1');
    await send(server, 'ses_1', ['msg_1'], { providerID: 'anthropic', id: 'other' });
    assert.deepEqual(await send(server, 'ses_1', ['msg_1', 'msg_2']), [...createAnswer('msg_1'), ...createAnswer('msg_2')]);
    await send(server, 'ses_1', ['msg_1', 'msg_2'], { providerID: 'anthropic', id: 'other' });
    server.logins?.set('openai', 'crd_second');
    assert.deepEqual(await send(server, 'ses_1', ['msg_1']), bareAnswer('msg_1'));
  });

  test('a fork that was not asked before goes by its source, whose own answers have other ids', async () => {
    const server = createFakeServer();
    server.forkSources.set('ses_early_fork', 'ses_1').set('ses_fork', 'ses_1').set('ses_late_fork', 'ses_1');
    server.logins?.set('openai', 'crd_first');
    await begin(server, 'ses_1');
    assert.deepEqual(await send(server, 'ses_early_fork', ['msg_e1']), createAnswer('msg_e1'), 'the login is the one of its source');
    server.logins?.set('openai', 'crd_second');
    assert.deepEqual(await send(server, 'ses_fork', ['msg_f1']), bareAnswer('msg_f1'), 'the source was not asked on the new login yet');
    await send(server, 'ses_1', ['msg_1']);
    assert.deepEqual(await send(server, 'ses_late_fork', ['msg_l1']), bareAnswer('msg_l1'), 'the source was');
  });

  test('with nothing known of who asked, a fork whose source is gone among them, all answers up to now count as a former login\'s; the ones that follow do not', async () => {
    const server = createFakeServer();
    server.forkSources.set('ses_fork', 'ses_gone').set('ses_fork_of_fork', 'ses_unasked_fork').set('ses_unasked_fork', 'ses_1');
    server.goneSessions.add('ses_gone');
    server.logins?.set('openai', 'crd_first');
    await begin(server, 'ses_1');
    for (const sessionID of ['ses_fork', 'ses_fork_of_fork', 'ses_of_before']) {
      assert.deepEqual(await send(server, sessionID, ['msg_1']), bareAnswer('msg_1'), sessionID);
      assert.deepEqual(await send(server, sessionID, ['msg_1', 'msg_2']), [...bareAnswer('msg_1'), ...createAnswer('msg_2')], sessionID);
    }
  });

  test('a login that cannot be read changes nothing in the request', async () => {
    const server = createFakeServer();
    server.logins?.set('openai', 'crd_first');
    await begin(server, 'ses_1');
    server.logins = null;
    assert.deepEqual(await send(server, 'ses_1', ['msg_1']), createAnswer('msg_1'));
  });
});
