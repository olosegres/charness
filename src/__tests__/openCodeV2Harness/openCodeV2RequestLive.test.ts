/**
 * @description Requests of tool servers and the web search consent on the REAL pinned binary: the bot's own modules
 * (`connectors/telegram/commands/toolRequests.ts`, `webSearchConsent.ts`) over the adapter, their buttons tapped in a recording
 * topic, and a stand-in MCP server that reads what it was answered. A search goes to two stand-in providers
 * (`fakeSearchPlugin`), never to the network.
 *
 * Run: `yarn build`, then `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case:
 * N/A — Charness has no Jira tracker.
 */

import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { createToolRequests } from '../../connectors/telegram/commands/toolRequests';
import { createWebSearchConsent } from '../../connectors/telegram/commands/webSearchConsent';
import { t } from '../../i18n';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { keyToString, type SessionKey } from '../../sessionKey';
import { createSerialQueue } from '../../utils/serialQueue';
import { buildToolRequestScreen } from '../../utils/toolRequestScreen';
import { createCommandHarness, type CommandHarness } from '../commandModuleHarness';
import { resolveOpenCodeV2Binary } from './binary';
import { createPluginFolder, waitForPing, type PluginFolder } from './charnessPlugin';
import { startScriptedModel, type CapturedModelRequest, type ScriptedModelServer, type ScriptedTurn } from './scriptedModel';
import { getLocationQuery, startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const stepTimeoutMs = 180_000;
const waitStepMs = 50;
/** A message written after everything the recording topic was shown. */
const laterMessageId = 1_000_000;
/** Longer than every batch window of the rendering. */
const quietMs = 1_000;
const shortenedWaitMs = 3_000;
/** The server's own minute for the web search consent, and room for it to close the search. */
const consentTimeoutMs = 90_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The last item the server put to the model: what this call is about. */
const getLastItem = (request: CapturedModelRequest | undefined): { type?: string; output?: string } => Object(Object(request?.body).input?.at(-1) ?? null);
const getLastInput = (request: CapturedModelRequest | undefined) => JSON.stringify(getLastItem(request));

/**
 * @description The bot around one server: the adapter, the two request modules over it and a recording topic. Events of an
 * adapter a later one replaced (the bot restarted) reach nothing.
 */
class BotAround {
  adapter!: OpenCodeV2Adapter;
  private readonly adapters: OpenCodeV2Adapter[] = [];
  private readonly outputs = new Map<string, string[]>();
  private readonly queue = createSerialQueue();
  readonly toolRequests: ReturnType<typeof createToolRequests>;
  /** As `toolRequests`, with a short question wait: for the one test that lets a wait end. */
  readonly hurriedToolRequests: ReturnType<typeof createToolRequests>;
  isHurried = false;
  readonly consent: ReturnType<typeof createWebSearchConsent>;

  constructor(private readonly harness: CommandHarness, private readonly getServer: () => OpenCodeV2Server) {
    const requestPorts = {
      ...harness.core,
      getState: () => harness.state,
      getRequestAdapter: () => this.adapter,
      listWebSearchForms: () => this.adapter.getWebSearchForms(),
      checkHasButtons: () => true,
      runQuestionLifecycleOp: <TResult>(_key: SessionKey, op: () => Promise<TResult>) => this.queue.run(op),
      landStreamedOutput: async () => {},
      pinMessage: async () => {},
      unpinMessage: async () => {},
      getQuestionWaitChoice: () => 'tenMinutes' as const,
      // The agent's own question is not part of these tests: a request never stands in line behind one.
      checkHasPendingQuestion: () => false,
      postQuestion: () => assert.fail('no question of the agent is held'),
      closeReAskedQuestion: () => {},
      checkIsRequestBackend: () => true,
      checkIsConversationUp: () => true,
      getTopicName: () => null,
    };
    this.toolRequests = createToolRequests({ ...requestPorts, shortenedWaitMs: undefined });
    this.hurriedToolRequests = createToolRequests({ ...requestPorts, shortenedWaitMs });
    this.consent = createWebSearchConsent(requestPorts);
  }

  texts(key: SessionKey): string[] {
    let texts = this.outputs.get(keyToString(key));
    if (!texts) this.outputs.set(keyToString(key), texts = []);
    return texts;
  }

  createAdapter(): OpenCodeV2Adapter {
    const server = this.getServer();
    const created = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { OPENCODE_PASSWORD: server.password } });
    this.adapters.push(created);
    this.adapter = created;
    const failed = (error: unknown) => assert.fail(`the bot's module failed: ${error instanceof Error ? error.stack : String(error)}`);
    const ifCurrent = (run: () => Promise<void>) => {
      if (created === this.adapter) run().catch(failed);
    };
    created.on('output', (key: SessionKey, text: string) => {
      if (created === this.adapter) this.texts(key).push(text);
    });
    const getRequests = () => (this.isHurried ? this.hurriedToolRequests : this.toolRequests);
    created.on('toolRequest', (key: SessionKey, request) => ifCurrent(() => getRequests().handleToolRequest(key, request)));
    created.on('webSearchConsent', (key: SessionKey, request) => ifCurrent(() => this.consent.handleConsent(key, request)));
    created.on('requestClosed', (key: SessionKey, formId: string) => ifCurrent(() => getRequests().handleRequestClosed(key, formId)));
    return created;
  }

  /** End every conversation and forget what the topics got. */
  async reset(keys: readonly SessionKey[]): Promise<void> {
    for (const created of this.adapters) {
      for (const key of keys) await created.stopSessionAndWait(key);
    }
    this.adapters.splice(0, this.adapters.length, this.adapter);
    this.isHurried = false;
    this.outputs.clear();
    for (const key of keys) this.harness.state.setToolRequests(key, []);
    this.harness.state.setWebSearchConsent(undefined);
    this.harness.replies.length = 0;
    this.harness.edits.length = 0;
    this.harness.foreignChatKey = null;
  }

  async waitUntil(check: () => boolean | Promise<boolean>, label: string, timeoutMs = stepTimeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) {
        const seen = JSON.stringify({ outputs: [...this.outputs], replies: this.harness.replies.map(({ text }) => text) });
        assert.fail(`did not happen: ${label}; ${seen}\n${this.getServer().log().slice(-2000)}`);
      }
      await sleep(waitStepMs);
    }
  }

  /** The turn of the topic is over and everything of it has been posted. */
  async waitForTurnEnd(key: SessionKey): Promise<void> {
    await this.waitUntil(() => !this.adapter.checkIsBusy(key), 'the turn ends');
    await sleep(quietMs);
  }
}

describe('requests of tool servers on the OpenCode 2 real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let harness: CommandHarness;
  let key: SessionKey;
  let otherKey: SessionKey;
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let bot: BotAround;
  let folder: string;

  const records = (of: SessionKey = key) => harness.state.getToolRequests()[keyToString(of)] ?? [];

  before(async () => {
    harness = await createCommandHarness();
    key = harness.key;
    otherKey = { ...harness.key, thread: '222' };
    model = await startScriptedModel({
      respond: (request) => (request.kind === 'primary' && getLastInput(request).includes('keep busy') ? { kind: 'hang', text: 'busy' } : undefined),
    });
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', projects: ['requests'], model });
    [folder] = server.projects;
    bot = new BotAround(harness, () => server);
    bot.createAdapter();
    await addToolServer('tracker', false);
    await addToolServer('desk', true);
  });

  afterEach(async () => {
    await bot.reset([key, otherKey]);
    model.releaseHanging();
  });

  after(async () => {
    await server?.stop();
    await model?.close();
    await harness?.stop();
  });

  async function addToolServer(name: string, codemode: boolean): Promise<void> {
    const added = await server.request('PUT', `/api/experimental/mcp/${name}?${getLocationQuery(folder)}`, {
      config: { type: 'local', command: [process.execPath, path.join(__dirname, 'elicitingMcpServer.js')], codemode, protocol: 'legacy' },
    });
    assert.ok(added.status < 300, added.text);
    await bot.waitUntil(async () => {
      const listed = await server.request<{ data: Array<{ name: string; status: { status: string } }> }>('GET', `/api/mcp?${getLocationQuery(folder)}`);
      return (listed.json?.data ?? []).some((entry) => entry.name === name && entry.status.status === 'connected');
    }, `the tool server ${name}`);
  }

  async function waitForScreen(of: SessionKey = key): Promise<void> {
    await bot.waitUntil(() => (records(of)[0]?.messageId ?? null) !== null, 'the request is asked');
  }

  /** What the field asked now shows: its message and the captions of its buttons. */
  function readScreen(of: SessionKey = key) {
    const record = records(of)[0];
    assert.ok(record && record.messageId !== null, 'a request is asked');
    const screen = buildToolRequestScreen(record);
    assert.ok(screen);
    return { record, messageId: record.messageId, text: screen.text.text, buttons: screen.buttons.flat() };
  }

  async function tap(caption: string): Promise<void> {
    const { messageId, buttons } = readScreen();
    const button = buttons.find(({ label }) => label === caption);
    assert.ok(button, `the button «${caption}» among ${JSON.stringify(buttons.map(({ label }) => label))}`);
    const before = JSON.stringify(records()[0]);
    await harness.tapButton(messageId, button.data);
    await bot.waitUntil(() => JSON.stringify(records()[0]) !== before && records()[0]?.messageId !== null, `«${caption}» is taken`);
  }

  const type = (text: string) => bot.toolRequests.handleRequestText(key, { text, messageId: laterMessageId, replyToMessageId: null, isForwarded: false, isStartText: false, talkerName: null });

  /**
   * The turn of `key` calls `tool`, then says `after` (`null`: the turn is stopped before the model is asked again); resolves
   * with where the model's requests of it start.
   */
  async function startCall(tool: ScriptedTurn, after: string | null): Promise<number> {
    await bot.adapter.startSession(key, folder);
    const from = model.requests.length;
    model.enqueue(tool, ...(after === null ? [] : [{ kind: 'text' as const, text: after }]));
    bot.adapter.sendInput(key, 'do it');
    return from;
  }

  const callTracker = (form: string): ScriptedTurn => ({ kind: 'toolCall', name: 'tracker_ask', input: { form } });

  /** What the tool server was answered, as the agent read it. */
  function readAsked(from: number): { action?: string; content?: Record<string, unknown> } {
    const outputs = model.requests.slice(from).map((request) => getLastItem(request).output ?? '');
    const output = outputs.find((text) => text.includes('ASKED:'));
    assert.ok(output, `the tool's result among ${JSON.stringify(outputs)}`);
    const found = /ASKED: (\{.*\})/.exec(output);
    assert.ok(found, output);
    return JSON.parse(found[1]);
  }

  async function readFormState(formId: string): Promise<{ status: string; answer?: Record<string, unknown> }> {
    const read = await server.request<{ data: { state: { status: string; answer?: Record<string, unknown> } } }>('GET', `/api/session/global/form/${formId}?${getLocationQuery(folder)}`);
    assert.ok(read.json?.data, read.text);
    return read.json.data.state;
  }

  /** A second topic of the folder works too: only what each runs tells the two apart. */
  async function keepOtherTopicBusy(): Promise<void> {
    await bot.adapter.startSession(otherKey, folder);
    bot.adapter.sendInput(otherKey, 'keep busy');
    await bot.waitUntil(() => model.hangingCount() > 0, 'the other turn hangs');
  }

  test('two topics in one folder: the calling one is asked every field type, and the server reads typed answers', async () => {
    await keepOtherTopicBusy();
    const from = await startCall(callTracker('ticket'), 'Filed.');
    await waitForScreen();
    assert.equal(records()[0].server, 'tracker');
    assert.deepEqual(records(otherKey), []);
    assert.ok(readScreen().text.includes('File a ticket?'), readScreen().text);

    await tap('2 Beta');
    await tap('1 bug');
    await tap(t('toolRequest.doneButton'));
    await tap(t('toolRequest.defaultMark', { label: '2' }));
    assert.equal(await type('1.5'), 'consumed');
    await tap(t('toolRequest.yesButton'));
    assert.equal(await type('ab'), 'consumed');
    assert.equal(harness.replies.at(-1)?.text, t('toolRequest.invalid.tooShort', { count: 3 }));
    assert.equal(records().length, 1, 'still open');
    assert.equal(await type('Broken build'), 'consumed');
    await bot.waitForTurnEnd(key);

    assert.deepEqual(readAsked(from), { action: 'accept', content: { project: 'beta', labels: ['bug'], count: 2, ratio: 1.5, urgent: true, summary: 'Broken build' } });
    assert.ok(bot.texts(key).includes('Filed.'), JSON.stringify(bot.texts(key)));
    assert.deepEqual(records(), []);
  });

  /** Tap a button that ends the request. */
  async function tapLast(caption: string): Promise<void> {
    const { messageId, buttons } = readScreen();
    const button = buttons.find(({ label }) => label === caption);
    assert.ok(button, `the button «${caption}»`);
    await harness.tapButton(messageId, button.data);
    await bot.waitUntil(() => records().length === 0, `«${caption}» ends the request`);
  }

  test('a link: who asks, why, the site and its address in the message, Done accepts', async () => {
    const from = await startCall(callTracker('link'), 'Signed in.');
    await waitForScreen();
    assert.ok(readScreen().text.endsWith(`\n${t('toolRequest.linkHost', { host: 'example.com' })}\nhttps://example.com/sign-in`), readScreen().text);
    await tapLast(t('toolRequest.doneButton'));
    await bot.waitForTurnEnd(key);
    assert.equal(readAsked(from).action, 'accept');
  });

  test('a request of a call made from code is the calling topic\'s; Cancel reaches the server and the turn goes on', async () => {
    await keepOtherTopicBusy();
    const from = await startCall({ kind: 'toolCall', name: 'execute', input: { code: 'return await tools.desk.ask({ form: "link" })' } }, 'Left it.');
    await waitForScreen();
    assert.equal(records()[0].server, 'desk');
    assert.deepEqual(records(otherKey), []);
    await tapLast(t('toolRequest.cancelButton'));
    await bot.waitForTurnEnd(key);
    assert.equal(readAsked(from).action, 'cancel');
    assert.ok(bot.texts(key).includes('Left it.'), JSON.stringify(bot.texts(key)));
  });

  test('a message instead of an answer cancels the request and goes to the agent', async () => {
    const from = await startCall(callTracker('ticket'), 'Left it.');
    await waitForScreen();
    assert.equal(await type('never mind'), 'dropped');
    await bot.waitForTurnEnd(key);
    assert.equal(readAsked(from).action, 'cancel');
    assert.ok(bot.texts(key).includes('Left it.'), JSON.stringify(bot.texts(key)));
    assert.ok(harness.replies.some(({ text }) => text === t('toolRequest.dropped')));
  });

  const deployFields = [
    { key: 'target', title: 'Target', type: 'string', required: true, custom: false, options: [{ value: 'staging', label: 'Staging' }, { value: 'prod', label: 'Prod' }] },
    { key: 'reason', title: 'Reason', type: 'string', required: true, when: [{ key: 'target', op: 'eq', value: 'prod' }] },
    { key: 'note', title: 'Note', type: 'string', when: [{ key: 'target', op: 'neq', value: 'prod' }] },
    { key: 'origin', type: 'string', hidden: true, default: 'bot' },
    { key: 'dryRun', title: 'Dry run', type: 'boolean' },
  ];

  /** A tool server's form made through the API, while the topic is the only one of the folder at work. */
  async function createDeployForm(): Promise<string> {
    await bot.adapter.startSession(key, folder);
    bot.adapter.sendInput(key, 'keep busy');
    await bot.waitUntil(() => model.hangingCount() > 0, 'the turn hangs');
    const created = await server.request<{ data: { id: string } }>('POST', `/api/session/global/form?${getLocationQuery(folder)}`, {
      title: 'Deploy', metadata: { kind: 'mcp-elicitation', server: 'planner', message: 'Deploy?' }, fields: deployFields,
    });
    assert.ok(created.json?.data, created.text);
    await waitForScreen();
    return created.json.data.id;
  }

  test('`when`, a hidden default and a field that is not required, as the server itself checks them', async () => {
    const formId = await createDeployForm();
    await tap('1 Staging');
    assert.ok(readScreen().text.includes('Note'), 'the reason is not asked for staging');
    await tap(t('toolRequest.skipButton'));
    assert.ok(readScreen().text.includes('Dry run'), 'the hidden field is not asked');
    await tapLast(t('toolRequest.skipButton'));
    await bot.waitUntil(async () => (await readFormState(formId)).status === 'answered', 'the form is answered');
    assert.deepEqual((await readFormState(formId)).answer, { target: 'staging', origin: 'bot' });
  });

  test('an answer the server does not take leaves the form open; the required one is asked and accepted', async () => {
    const formId = await createDeployForm();
    assert.equal(await bot.adapter.answerFormRequest(formId, { target: 'prod' }), 'refused');
    assert.equal((await readFormState(formId)).status, 'pending');
    await tap('2 Prod');
    assert.ok(readScreen().text.includes('Reason'), readScreen().text);
    assert.ok(!readScreen().buttons.some(({ label }) => label === t('toolRequest.skipButton')), 'required');
    assert.equal(await type('hotfix'), 'consumed');
    assert.ok(readScreen().text.includes('Dry run'), 'no note for prod');
    await tapLast(t('toolRequest.yesButton'));
    await bot.waitUntil(async () => (await readFormState(formId)).status === 'answered', 'the form is answered');
    assert.deepEqual((await readFormState(formId)).answer, { target: 'prod', reason: 'hotfix', origin: 'bot', dryRun: true });
  });

  test('a form the bot cannot show is cancelled, one line in the topic, the turn goes on', async () => {
    const from = await startCall(callTracker('crowded'), 'Without a pick.');
    await bot.waitForTurnEnd(key);
    assert.equal(readAsked(from).action, 'cancel');
    const line = t('openCodeServer.formNotShownNotice', { server: '`tracker`' });
    assert.equal(bot.texts(key).filter((text) => text === line).length, 1, JSON.stringify(bot.texts(key)));
    assert.deepEqual(records(), []);
  });

  for (const stop of ['/esc', '/quit']) {
    test(`${stop} with a request open: the server gets the cancel and the message loses its buttons`, async () => {
      await startCall(callTracker('ticket'), null);
      await waitForScreen();
      const [{ formId }] = records();
      if (stop === '/esc') bot.adapter.sendSignal(key, 'SIGINT');
      else await bot.adapter.stopSessionAndWait(key);
      await bot.waitUntil(async () => (await readFormState(formId)).status === 'cancelled', 'the form is cancelled');
      await bot.waitUntil(() => harness.edits.some(({ text }) => text.endsWith(t('toolRequest.closed'))), 'the message is closed');
      assert.deepEqual(records(), []);
    });
  }

  test('the wait is over: the server gets the cancel, the turn goes on', async () => {
    bot.isHurried = true;
    const from = await startCall(callTracker('ticket'), 'No answer came.');
    await waitForScreen();
    await bot.waitUntil(() => records().length === 0, 'the wait ends');
    await bot.waitForTurnEnd(key);
    assert.equal(readAsked(from).action, 'cancel');
    assert.ok(bot.texts(key).includes('No answer came.'), JSON.stringify(bot.texts(key)));
    assert.ok(harness.edits.some(({ text }) => text.endsWith(t('toolRequest.timedOut', { wait: t('questionWait.tenMinutes') }))));
  });

  test('the bot restarts with a request open: the same message still answers it, nothing is asked twice', async () => {
    const from = await startCall(callTracker('ticket'), 'Filed after the restart.');
    await waitForScreen();
    const sessionId = bot.adapter.getOpenCodeSessionId(key) ?? '';
    const [{ formId, messageId }] = records();
    const posted = harness.replies.length;
    bot.createAdapter();
    bot.toolRequests.restoreToolRequests();
    await bot.adapter.resumeSession(key, folder, sessionId);
    await sleep(quietMs * 3);
    assert.equal(harness.replies.length, posted, 'nothing asked again');
    assert.equal(records()[0].messageId, messageId);

    await tap('1 Alpha');
    await tap('2 ui');
    await tap(t('toolRequest.doneButton'));
    await tap(t('toolRequest.skipButton'));
    await tap(t('toolRequest.skipButton'));
    await tap(t('toolRequest.skipButton'));
    assert.equal(await type('Later'), 'consumed');
    await bot.waitUntil(async () => (await readFormState(formId)).status === 'answered', 'the form is answered');
    await bot.waitForTurnEnd(key);
    assert.deepEqual(readAsked(from), { action: 'accept', content: { project: 'alpha', labels: ['ui'], summary: 'Later' } });
  });
});

describe('the web search consent on the OpenCode 2 real binary', { skip: binary.skipReason, timeout: 15 * 60_000 }, () => {
  let harness: CommandHarness;
  let keys: SessionKey[];
  let server: OpenCodeV2Server;
  let model: ScriptedModelServer;
  let pluginFolder: PluginFolder;
  let bot: BotAround;
  let folder: string;

  /** Where this test's requests start: the scripted model is every server's. */
  let from = 0;

  const readRecord = () => harness.state.getWebSearchConsent();

  before(async () => {
    harness = await createCommandHarness();
    keys = ['111', '222', '333'].map((thread) => ({ ...harness.key, thread }));
    pluginFolder = createPluginFolder();
    model = await startScriptedModel({
      respond: (request) => {
        if (request.kind !== 'primary') return undefined;
        if (getLastItem(request).type === 'function_call_output') return { kind: 'text', text: 'Searched.' };
        const asked = /search for (\w+)/.exec(getLastInput(request));
        return asked ? { kind: 'toolCall', name: 'websearch', input: { query: asked[1] } } : undefined;
      },
    });
    bot = new BotAround(harness, () => server);
  });

  /** The choice is the server's and stays: each test gets a server of its own. */
  beforeEach(async () => {
    server = await startOpenCodeV2Server({
      binaryPath: binary.binaryPath ?? '',
      model,
      plugins: ['-opencode.websearch.*', pluginFolder.directory, path.join(__dirname, 'fakeSearchPlugin')],
    });
    [folder] = server.projects;
    bot.createAdapter();
    from = model.requests.length;
    await waitForPing(server, folder, () => true, stepTimeoutMs);
  });

  afterEach(async () => {
    await bot.reset(keys);
    await server.stop();
  });

  after(async () => {
    pluginFolder?.remove();
    await model?.close();
    await harness?.stop();
  });

  /** The topic's turn searches the web for `query`. */
  async function search(key: SessionKey, query: string): Promise<void> {
    if (!bot.adapter.getOpenCodeSessionId(key)) await bot.adapter.startSession(key, folder);
    bot.adapter.sendInput(key, `search for ${query}`);
  }

  /** What the agent read of the search for `query`, once it has. */
  const readResult = (query: string): string | undefined => model.requests
    .slice(from)
    .map((request) => getLastItem(request).output)
    .find((output) => output !== undefined && output.includes(query));

  async function waitForResult(query: string): Promise<string> {
    await bot.waitUntil(() => readResult(query) !== undefined, `the search for ${query}`);
    return readResult(query) ?? '';
  }

  async function waitForQuestion(): Promise<void> {
    await bot.waitUntil(() => (readRecord()?.messageId ?? null) !== null, 'the web search question');
  }

  async function tap(value: string): Promise<void> {
    const record = readRecord();
    assert.ok(record && record.messageId !== null, 'the question is open');
    const index = record.options.findIndex((option) => option.value === value);
    assert.ok(index >= 0, `the option ${value} among ${JSON.stringify(record.options)}`);
    await harness.tapButton(record.messageId, `wsc_${record.id}_${index}`);
  }

  const questionsPosted = () => harness.replies.filter(({ text }) => text.startsWith('Web Search')).length;

  async function restartServer(): Promise<void> {
    await server.restart();
    await waitForPing(server, folder, () => true, stepTimeoutMs);
  }

  test('allowed within the minute: the search runs, and the next one, in another topic and after a server restart too, asks nothing', async () => {
    await search(keys[0], 'first');
    await waitForQuestion();
    assert.deepEqual(readRecord()?.options.map(({ value }) => value), ['allow', 'choose', 'disable']);
    await tap('allow');
    assert.match(await waitForResult('first'), /Fake (One|Two) on first/);
    assert.equal(readRecord(), undefined);

    await search(keys[1], 'second');
    assert.match(await waitForResult('second'), /Fake (One|Two) on second/);
    await restartServer();
    await search(keys[2], 'third');
    assert.match(await waitForResult('third'), /Fake (One|Two) on third/);
    assert.equal(questionsPosted(), 1);
  });

  test('«Choose another provider»: its list in the same message, and the picked one is kept', async () => {
    await search(keys[0], 'first');
    await waitForQuestion();
    await tap('choose');
    await bot.waitUntil(() => readRecord()?.step === 'provider', 'the providers');
    assert.deepEqual(readRecord()?.options.map(({ value }) => value).sort(), ['fakeone', 'faketwo']);
    await tap('faketwo');
    assert.match(await waitForResult('first'), /Fake Two on first/);
    await search(keys[1], 'second');
    assert.match(await waitForResult('second'), /Fake Two on second/);
    assert.equal(questionsPosted(), 1);
  });

  test('«Disable»: the agent is no longer offered the tool', async () => {
    const getOffered = () => JSON.stringify(Object(model.requests.filter((request) => request.kind === 'primary').at(-1)?.body).tools ?? []);
    await search(keys[0], 'first');
    await waitForQuestion();
    assert.ok(getOffered().includes('"websearch"'), 'offered before the choice');
    await tap('disable');
    await bot.waitForTurnEnd(keys[0]);
    const from = model.requests.length;
    bot.adapter.sendInput(keys[0], 'anything else?');
    model.enqueue({ kind: 'text', text: 'No.' });
    await bot.waitUntil(() => model.requests.length > from && bot.texts(keys[0]).includes('No.'), 'the next turn');
    assert.ok(!getOffered().includes('"websearch"'), getOffered());
  });

  test('a message within the minute rejects the question and goes to the agent', async () => {
    await search(keys[0], 'first');
    await waitForQuestion();
    assert.equal(await bot.consent.rejectByMessage(keys[1], laterMessageId), false, 'another topic\'s message');
    assert.equal(await bot.consent.rejectByMessage(keys[0], laterMessageId), true);
    bot.adapter.sendSignal(keys[0], 'SIGINT');
    model.enqueue({ kind: 'text', text: 'Doing that instead.' });
    bot.adapter.sendInput(keys[0], 'do that instead');
    await bot.waitUntil(() => bot.texts(keys[0]).includes('Doing that instead.'), 'the message runs');
    assert.equal(readRecord(), undefined);
    assert.ok(harness.edits.some(({ text }) => text.endsWith(t('toolRequest.dropped'))));
  });

  test('unanswered past the minute: one question for three searches, no «cannot show» line, and a late choice is the server\'s', async () => {
    await search(keys[0], 'first');
    await waitForQuestion();
    await search(keys[1], 'second');
    await search(keys[2], 'third');
    await bot.waitUntil(() => keys.every((key) => !bot.adapter.checkIsBusy(key)), 'all three searches give up', consentTimeoutMs * 2);
    await sleep(quietMs);
    assert.equal(questionsPosted(), 1);
    const [, lineEnd] = t('openCodeServer.formNotShownNotice', { server: '\u0000' }).split('\u0000');
    const all = keys.flatMap((key) => bot.texts(key));
    assert.ok(lineEnd.length > 0 && !all.some((text) => text.endsWith(lineEnd)), JSON.stringify(all));
    assert.ok(readRecord(), 'the question stays up');
    assert.equal(await bot.consent.rejectByMessage(keys[0], laterMessageId), false, 'nothing waits to interrupt');

    const label = readRecord()?.options.find((option) => option.value === 'allow')?.label ?? '';
    await tap('allow');
    assert.equal(readRecord(), undefined);
    assert.ok(harness.edits.at(-1)?.text.endsWith(t('webSearchConsent.saved', { label })), harness.edits.at(-1)?.text);
    await search(keys[0], 'fourth');
    assert.match(await waitForResult('fourth'), /Fake (One|Two) on fourth/);
    await restartServer();
    await search(keys[1], 'fifth');
    assert.match(await waitForResult('fifth'), /Fake (One|Two) on fifth/);
    assert.equal(questionsPosted(), 1);
  });
});
