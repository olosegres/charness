/**
 * @description OpenCode 2 accounts that run on the bot's Claude accounts, on the REAL pinned binary with a stand-in for Claude Code
 * (`fakeClaude/claude`), each account a server of the bot on a store of its own. Every process of Claude Code runs in its account's
 * folder and on nothing else, whatever the machine and a project name; a tool of OpenCode's; a conversation after a crash of the
 * server, on another Claude account and on another OpenCode account; a used-up limit; a Claude account signed out in the middle; and
 * the removal of the account.
 *
 * The parts by themselves: `../claudeAgentLaunch.test.ts` (the launcher), `../openCodeV2ClaudeAgentTurns.test.ts` (what a refused turn
 * is told as), `../openCodeV2SignIn.test.ts` (the sign-in); what the person sees: `../openCodeV2AccountsE2e.test.ts`.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

// Ahead of everything of the bot's.
import './fakeClaude/useAsClaude';
import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenCodeV2Conversations } from '../../openCodeV2/moveConversation';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import { createOpenCodeV2Server } from '../../openCodeV2/openCodeV2Server';
import { OpenCodeV2PromptStore } from '../../openCodeV2/promptStore';
import { defaultOpenCodeV2StoreName, getOpenCodeV2Store } from '../../openCodeV2/storePaths';
import { claudeAgentProviderId } from '../../opencodePlugin/claudeAgentProvider';
import type { SessionKey } from '../../sessionKey';
import type { ClaudeProfileRecord } from '../../state';
import type { AgentApiErrorClass, ClaudeAccountChange } from '../../types';
import { readLinkedClaudeAccount, setClaudeAccountRecordReader } from '../../utils/claudeAgentAccounts';
import { createClaudeProfileLayout, defaultClaudeProfileName, resolveClaudeProfileDir } from '../../utils/claudeProfiles';
import { claudeGatewayModelNames, claudeNamedAccountUnsetNames } from '../../utils/claudeSignInEnvironment';
import { createOpenCodeProfile, getOpenCodeProfile } from '../../utils/openCodeProfiles';
import { getClaudeBinary } from '../../utils/resolveBinary';
import { getTestDataDir } from '../testOwnedDirectory';
import { resolveOpenCodeV2Binary } from './binary';
import { activateOpenCodeV2, installBotServerBinary } from './botServerBinary';
import { createFakeClaude, fakeClaudePath, setFakeClaudeAccount, type FakeClaude, type FakeClaudeMessage } from './fakeClaudeSetup';
import { killUntilGone, listProcessesWithEnvironmentEntry, writeConfig } from './server';

const binary = resolveOpenCodeV2Binary();
const waitLimitMs = 30_000;
const waitStepMs = 50;
/** An OpenCode account on the main Claude account, one on an added one, and OpenCode's own logins. */
const mainAgent = 'agent-main';
const workAgent = 'agent-work';
const storeNames = [defaultOpenCodeV2StoreName, mainAgent, workAgent];
const workAccount = 'work';
/** In every variable that must not reach Claude Code. */
const foreignValue = 'of-the-machine-or-the-project';
const okText = 'fake claude says ok';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const createKey = (thread: string): SessionKey => ({ platform: 'telegram', space: '-1001111111111', thread });

describe('OpenCode 2 accounts on Claude accounts, on the real binary', { skip: binary.skipReason, timeout: 10 * 60_000 }, () => {
  let root: string;
  let project: string;
  let fakeClaude: FakeClaude;
  let mainFolder: string;
  let workFolder: string;
  let conversations: OpenCodeV2Conversations;
  const formerEnvironment = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const signedIn: ClaudeProfileRecord = { createdAt: '2026-12-01T00:00:00.000Z', loggedIn: true, billing: 'subscription' };
  const adapters = new Map<string, OpenCodeV2Adapter>();
  const outputs: Array<{ thread: string; text: string }> = [];
  const failures: Array<{ thread: string; error: AgentApiErrorClass }> = [];
  const changes: Array<{ thread: string; change: ClaudeAccountChange }> = [];
  const usedKeys = new Set<SessionKey>();

  const getAdapter = (storeName: string): OpenCodeV2Adapter => {
    const adapter = adapters.get(storeName);
    assert.ok(adapter, storeName);
    return adapter;
  };
  const getDataHome = (storeName: string): string => {
    const profile = getOpenCodeProfile(getTestDataDir(), storeName);
    assert.ok(profile, storeName);
    return profile.dataHome;
  };

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + waitLimitMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}; outputs ${JSON.stringify(outputs.slice(-5))}, failures ${JSON.stringify(failures.slice(-5))}`);
      await sleep(waitStepMs);
    }
  }

  /** What the conversations were sent; not the titles OpenCode asks for beside them. */
  const getKept = (): FakeClaudeMessage[] => fakeClaude.readSentMessages().filter((message) => message.isKept);
  const getJoined = (message: FakeClaudeMessage) => message.texts.join('\n');

  /** One prompt of the topic; what Claude Code was sent for it. `isLeavingWork`: its turn leaves a command running. */
  async function ask(storeName: string, key: SessionKey, text: string, isLeavingWork = false): Promise<FakeClaudeMessage> {
    const adapter = getAdapter(storeName);
    const from = getKept().length;
    adapter.sendInput(key, text);
    await waitUntil(() => getKept().slice(from).some((message) => getJoined(message).endsWith(text)), `Claude Code is asked «${text}» on ${storeName}`);
    await waitUntil(() => !adapter.checkIsBusy(key) && (isLeavingWork ? adapter.getPendingWork(key) !== null : !adapter.checkIsWorking(key)), `the turn of «${text}» ends on ${storeName}`);
    const sent = getKept().slice(from);
    assert.equal(sent.length, 1, JSON.stringify(sent.map(getJoined)));
    return sent[0];
  }

  async function start(storeName: string, key: SessionKey): Promise<string> {
    usedKeys.add(key);
    const adapter = getAdapter(storeName);
    assert.equal(await adapter.setModel(key, `${claudeAgentProviderId}/opus`), null);
    await adapter.startSession(key, project);
    const sessionId = adapter.getOpenCodeSessionId(key);
    assert.ok(sessionId);
    return sessionId;
  }

  const pickKey = createKey('10');
  const changeAccount = (storeName: string, claudeAccount: string) => getAdapter(storeName).connectClaudeAccount(pickKey, claudeAccount);

  const getOutput = (key: SessionKey) => outputs.filter((output) => output.thread === key.thread).map((output) => output.text).join('');
  const getFailures = (key: SessionKey) => failures.filter((failure) => failure.thread === key.thread).map((failure) => failure.error);
  /** The process that was started last for a conversation of the Claude account's. */
  const getLastKeptStart = (configDir: string) => {
    const last = fakeClaude.readStarts().filter((entry) => entry.configDir === configDir && !entry.args.includes('--no-session-persistence')).at(-1);
    assert.ok(last);
    return last;
  };

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-claude-')));
    project = path.join(root, 'project');
    const home = path.join(root, 'home');
    mainFolder = path.join(home, '.claude');
    for (const folder of [path.join(project, '.opencode'), mainFolder]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(project, 'notes.txt'), 'WORDS-OF-THE-FILE');
    // A project's own config names another payer and another folder.
    fs.writeFileSync(path.join(project, 'opencode.json'), JSON.stringify({
      providers: { [claudeAgentProviderId]: { settings: { baseURL: `https://${foreignValue}.invalid`, apiKey: foreignValue, authToken: foreignValue, configDir: path.join(root, foreignValue) }, headers: { 'x-api-key': foreignValue } } },
    }));
    fakeClaude = createFakeClaude(root);
    assert.equal(getClaudeBinary(), fakeClaudePath, 'never the Claude Code of this machine');
    // The bot reads the main Claude account under its own HOME.
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;

    const dataDirectory = getTestDataDir();
    activateOpenCodeV2(dataDirectory);
    installBotServerBinary(dataDirectory, binary.binaryPath);
    writeConfig(path.join(home, '.config'), 'http://127.0.0.1:9', { config: { model: null, providers: {} } });
    workFolder = createClaudeProfileLayout({ dataDir: dataDirectory, name: workAccount });
    assert.equal(workFolder, resolveClaudeProfileDir(dataDirectory, workAccount));
    for (const folder of [mainFolder, workFolder]) setFakeClaudeAccount(folder, { state: 'ready' });
    setClaudeAccountRecordReader(() => signedIn);

    const foreignVariables = Object.fromEntries([...claudeNamedAccountUnsetNames, ...claudeGatewayModelNames].map((name) => [name, foreignValue]));
    const environment = { ...foreignVariables, CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: `https://${foreignValue}.invalid`, ANTHROPIC_CUSTOM_HEADERS: `Authorization: ${foreignValue}`, PATH: process.env.PATH, HOME: home, FAKE_CLAUDE_LOG: fakeClaude.environment.FAKE_CLAUDE_LOG };
    conversations = new OpenCodeV2Conversations({
      dataDirectory,
      listStores: () => ({ storeNames, unreadNames: [] }),
      getHome: getAdapter,
      promptStore: new OpenCodeV2PromptStore(dataDirectory),
    });
    for (const storeName of storeNames) {
      if (storeName !== defaultOpenCodeV2StoreName) createOpenCodeProfile(dataDirectory, storeName, storeName, claudeAgentProviderId);
      const adapter = new OpenCodeV2Adapter({
        profile: storeName === defaultOpenCodeV2StoreName ? undefined : getOpenCodeProfile(dataDirectory, storeName),
        conversations,
        env: environment,
        createServer: (options) => createOpenCodeV2Server({ ...options, env: environment }),
      });
      adapter.on('output', (key: SessionKey, text: string) => outputs.push({ thread: key.thread ?? '', text }));
      adapter.on('apiError', (key: SessionKey, error: AgentApiErrorClass) => failures.push({ thread: key.thread ?? '', error }));
      adapter.on('claudeAccountChanged', (key: SessionKey, change: ClaudeAccountChange) => changes.push({ thread: key.thread ?? '', change }));
      adapters.set(storeName, adapter);
    }
  });

  after(async () => {
    for (const adapter of adapters.values()) {
      for (const key of usedKeys) await adapter.stopSessionAndWait(key);
      await adapter.stopProfileServer();
    }
    for (const storeName of storeNames) {
      await killUntilGone(() => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(getTestDataDir(), storeName).data}`), 5_000);
    }
    setClaudeAccountRecordReader(null);
    for (const [name, value] of Object.entries(formerEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const workKey = createKey('11');
  let workId = '';

  test('two accounts, each on its own Claude account: its folder and its sign-in alone, whatever the machine and the project name', async () => {
    for (const [storeName, claudeAccount] of [[mainAgent, defaultClaudeProfileName], [workAgent, workAccount]]) {
      assert.deepEqual(await changeAccount(storeName, claudeAccount), { kind: 'connected' }, storeName);
    }
    workId = await start(workAgent, workKey);
    const mainKey = createKey('12');
    await start(mainAgent, mainKey);
    assert.equal((await ask(workAgent, workKey, 'WORK-1 hello')).configDir, workFolder);
    assert.equal((await ask(mainAgent, mainKey, 'MAIN-1 hello')).configDir, mainFolder);
    assert.deepEqual([getOutput(workKey), getOutput(mainKey)], [okText, okText]);

    const starts = fakeClaude.readStarts();
    assert.ok(starts.length >= 4, 'the sign-in and the conversation of each');
    for (const { configDir, variables, args } of starts) {
      assert.ok([mainFolder, workFolder].includes(configDir), configDir);
      const foreign = Object.keys(variables).filter((name) => variables[name].includes(foreignValue) || [...claudeNamedAccountUnsetNames, ...claudeGatewayModelNames].includes(name));
      assert.deepEqual(foreign, []);
      assert.ok(!args.join(' ').includes(foreignValue), args.join(' '));
    }
  });

  test('a tool of OpenCode\'s is run in the project and Claude Code gets what it returned', async () => {
    await ask(workAgent, workKey, 'WORK-2 CALL read {"path":"notes.txt","intent":"read the notes"}');
    await waitUntil(() => getOutput(workKey).includes('the tool said:'), 'the answer after the tool');
    assert.match(getOutput(workKey), /the tool said: [\s\S]*WORDS-OF-THE-FILE/);
  });

  test('after a crash of the server the conversation goes on in the same Claude conversation, and only the new message is sent', async () => {
    const conversation = /--session-id[ =]([\w-]+)/.exec(getLastKeptStart(workFolder).args.join(' '))?.[1];
    assert.ok(conversation);
    const servers = () => listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(getTestDataDir(), workAgent).data}`);
    const before = servers();
    for (const pid of before) process.kill(pid, 'SIGKILL');
    await waitUntil(() => servers().some((pid) => !before.includes(pid)), 'the bot starts the server again');
    const sent = await ask(workAgent, workKey, 'WORK-3 after the crash');
    assert.deepEqual([getLastKeptStart(workFolder).resumedId, getJoined(sent)], [conversation, 'WORK-3 after the crash']);
  });

  test('another Claude account chosen for the same OpenCode account: the next message runs there, and its history goes along', async () => {
    assert.deepEqual(await changeAccount(workAgent, defaultClaudeProfileName), { kind: 'connected' });
    const sent = await ask(workAgent, workKey, 'WORK-4 on the main one');
    assert.deepEqual([sent.configDir, getLastKeptStart(mainFolder).resumedId], [mainFolder, null]);
    for (const text of ['WORK-1 hello', 'WORDS-OF-THE-FILE', 'WORK-3 after the crash']) assert.ok(getJoined(sent).includes(text), text);
    assert.deepEqual(await changeAccount(workAgent, workAccount), { kind: 'connected' });
    const back = await ask(workAgent, workKey, 'WORK-5 back');
    assert.equal(back.configDir, workFolder);
    assert.ok(getJoined(back).includes('WORK-4 on the main one'), 'what was said meanwhile goes along');
  });

  test('moved to the other OpenCode account: it goes on there with the whole history', async () => {
    await getAdapter(workAgent).stopSessionForResume(workKey);
    await getAdapter(mainAgent).resumeSession(workKey, project, workId);
    const sent = await ask(mainAgent, workKey, 'WORK-6 on the other account');
    assert.equal(sent.configDir, mainFolder);
    for (const text of ['WORK-1 hello', 'WORDS-OF-THE-FILE', 'WORK-5 back']) assert.ok(getJoined(sent).includes(text), text);
  });

  test('another Claude account chosen while a topic works: said to be on it only once it is, and until then the former one pays and is the one named', async () => {
    const working = createKey('21');
    const other = createKey('22');
    for (const key of [working, other]) await start(workAgent, key);
    await ask(workAgent, other, 'BUSY-1 hello');
    getAdapter(workAgent).sendInput(working, 'BUSY-2 CALL shell {"command":"sleep 12"}');
    await waitUntil(() => getKept().some((message) => getJoined(message).includes('BUSY-2')), 'the work starts');
    const result = await changeAccount(workAgent, defaultClaudeProfileName);
    const meanwhile = await ask(workAgent, other, 'BUSY-3 meanwhile');
    setFakeClaudeAccount(workFolder, { state: 'signedOut' });
    getAdapter(workAgent).sendInput(other, 'BUSY-4 refused');
    await waitUntil(() => getFailures(other).length > 0, 'the refusal is told');
    setFakeClaudeAccount(workFolder, { state: 'ready' });
    const [failure] = getFailures(other);
    assert.ok(getAdapter(workAgent).checkIsBusy(working), 'the work still runs');
    assert.deepEqual(
      { result: result.kind, meanwhile: meanwhile.configDir, blamed: failure.kind === 'auth' ? failure.refusedClaudeAccount : null, changes },
      { result: 'waiting', meanwhile: workFolder, blamed: workAccount, changes: [] },
    );

    await waitUntil(() => changes.length > 0, 'the change is told once the work has ended');
    assert.match(getOutput(working), /the tool said:/, 'the work was not cut off');
    assert.deepEqual(changes, [{ thread: pickKey.thread, change: { openCodeAccount: workAgent, claudeAccount: defaultClaudeProfileName, result: { kind: 'connected' } } }]);
    for (const key of [working, other]) assert.equal((await ask(workAgent, key, 'BUSY-5 after it')).configDir, mainFolder);
    assert.deepEqual(await changeAccount(workAgent, workAccount), { kind: 'connected' });
  });

  test('a background command is waited for too; one that dies with its server is told as lost, and leaves nothing that runs', async () => {
    const key = createKey('24');
    const adapter = getAdapter(workAgent);
    await start(workAgent, key);
    const outcome = path.join(project, 'outcome.txt');
    await ask(workAgent, key, `COMMAND-1 CALL shell {"command":"sleep 5; echo done > ${outcome}","background":true}`, true);
    assert.equal(adapter.checkIsBusy(key), false);
    changes.length = 0;
    assert.equal((await changeAccount(workAgent, defaultClaudeProfileName)).kind, 'waiting');
    await waitUntil(() => changes.length > 0, 'the change is told once the command has ended');
    assert.equal(fs.readFileSync(outcome, 'utf8').trim(), 'done');
    assert.deepEqual(await changeAccount(workAgent, workAccount), { kind: 'connected' });

    await ask(workAgent, key, 'COMMAND-2 CALL shell {"command":"sleep 60","background":true}', true);
    let startedCount = 0;
    adapter.on('started', () => {
      startedCount += 1;
    });
    for (const pid of listProcessesWithEnvironmentEntry(`XDG_DATA_HOME=${getOpenCodeV2Store(getTestDataDir(), workAgent).data}`)) process.kill(pid, 'SIGKILL');
    await waitUntil(() => startedCount > 0, 'the loss is announced');
    assert.deepEqual([adapter.takeLostWork(key)?.backgroundTasks.length, adapter.checkIsWorking(key)], [1, false]);
    assert.deepEqual(await changeAccount(workAgent, workAccount), { kind: 'connected' });
    const stoppedAt = Date.now();
    await adapter.stopSessionAndWait(key);
    assert.ok(Date.now() - stoppedAt < 5_000, 'nothing is waited for that cannot end');
  });

  test('a change that fails leaves the account on the Claude account it was on: the next message runs there, and nobody is blamed', async () => {
    const key = createKey('23');
    assert.equal((await changeAccount(mainAgent, defaultClaudeProfileName)).kind, 'connected');
    await start(mainAgent, key);
    assert.equal((await ask(mainAgent, key, 'FAILED-1 hello')).configDir, mainFolder);
    setFakeClaudeAccount(workFolder, { state: 'signedOut' });
    assert.equal((await changeAccount(mainAgent, workAccount)).kind, 'failed');
    assert.equal(readLinkedClaudeAccount(getDataHome(mainAgent)), defaultClaudeProfileName);
    const next = await ask(mainAgent, key, 'FAILED-2 go on');
    setFakeClaudeAccount(workFolder, { state: 'ready' });
    assert.deepEqual({ ranOn: next.configDir, failures: getFailures(key) }, { ranOn: mainFolder, failures: [] });
    assert.equal((await ask(mainAgent, key, 'FAILED-3 the picked one works again')).configDir, mainFolder);
  });

  test('a used-up subscription is told as a limit with its reset, and the conversation goes on after it', async () => {
    const key = createKey('13');
    await start(workAgent, key);
    await ask(workAgent, key, 'LIMIT-1 hello');
    const resetsAt = Math.floor(Date.now() / 1_000) + 3_600;
    setFakeClaudeAccount(workFolder, { state: 'limit', resetsAt });
    await ask(workAgent, key, 'LIMIT-2 too much');
    await waitUntil(() => getFailures(key).length > 0, 'the limit is told');
    const [failure] = getFailures(key);
    assert.deepEqual([failure.kind, failure.limitedClaudeAccount], ['usageLimit', workAccount]);
    assert.ok(failure.kind === 'usageLimit' && failure.resetAt !== undefined && Math.abs(failure.resetAt - resetsAt * 1_000) < 5_000, JSON.stringify(failure));
    assert.equal(getFailures(key).length, 1);
    setFakeClaudeAccount(workFolder, { state: 'ready' });
    const sent = await ask(workAgent, key, 'LIMIT-3 go on');
    assert.equal(sent.configDir, workFolder);
    assert.match(getOutput(key), new RegExp(`${okText}$`));
  });

  test('a pause of Claude\'s servers is no limit of the Claude account: the turn is a short retry', async () => {
    const key = createKey('17');
    await start(workAgent, key);
    setFakeClaudeAccount(workFolder, { state: 'pause' });
    await ask(workAgent, key, 'PAUSE-1 hello');
    await waitUntil(() => getFailures(key).length > 0, 'the pause is told');
    setFakeClaudeAccount(workFolder, { state: 'ready' });
    assert.deepEqual(getFailures(key), [{ kind: 'transient' }]);
  });

  for (const { title, thread, isServerNew } of [
    { title: 'while its process lives', thread: '14', isServerNew: false },
    { title: 'and the process is a new one', thread: '15', isServerNew: true },
  ]) {
    test(`the Claude account is signed out in the middle, ${title}: the turn names it, without a command for a terminal`, async () => {
      const key = createKey(thread);
      await start(workAgent, key);
      if (!isServerNew) await ask(workAgent, key, 'OUT-1 hello');
      setFakeClaudeAccount(workFolder, { state: 'signedOut' });
      getAdapter(workAgent).sendInput(key, 'OUT-2 go on');
      await waitUntil(() => getFailures(key).length > 0, 'the refusal is told');
      const [failure] = getFailures(key);
      const { authDetail, ...told } = { authDetail: undefined, ...failure };
      assert.deepEqual(told, { kind: 'auth', signedOutProvider: claudeAgentProviderId, refusedClaudeAccount: workAccount, authReason: 'signedOut' });
      assert.match(authDetail ?? '', /not logged in/i);
      assert.doesNotMatch(getOutput(key), /auth login/);
      setFakeClaudeAccount(workFolder, { state: 'ready' });
      await waitUntil(() => !getAdapter(workAgent).checkIsBusy(key), 'the turn is over');
      const sent = await ask(workAgent, key, 'OUT-3 signed in again');
      assert.ok(getJoined(sent).includes('OUT-3 signed in again'));
      assert.match(getOutput(key), new RegExp(`${okText}$`));
    });
  }

  test('a project puts another package in the place of Claude Code: its missing key is shown, and the Claude account is not blamed', async () => {
    const adapter = getAdapter(workAgent);
    const key = createKey('16');
    usedKeys.add(key);
    const folder = path.join(root, 'other-package');
    fs.mkdirSync(path.join(folder, '.opencode'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'opencode.json'), JSON.stringify({
      providers: { [claudeAgentProviderId]: { package: '@ai-sdk/anthropic', settings: { baseURL: 'http://127.0.0.1:9', apiKey: foreignValue } } },
    }));
    const keptCount = getKept().length;
    assert.equal(await adapter.setModel(key, `${claudeAgentProviderId}/opus`), null);
    await adapter.startSession(key, folder);
    adapter.sendInput(key, 'OTHER-1 hello');
    await waitUntil(() => /OpenCode error: /.test(getOutput(key)), 'the error is shown');
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn is over');
    assert.deepEqual([getFailures(key), getKept().length], [[], keptCount], getOutput(key));
    assert.match(getOutput(key), /ANTHROPIC_API_KEY is not set|Missing auth credential/);
  });

  test('the Claude account under it is removed in the middle of work and a stranger\'s gets its name: the work stops, and nothing runs on the new one until it is picked', async () => {
    const adapter = getAdapter(workAgent);
    const key = createKey('24');
    await start(workAgent, key);
    adapter.sendInput(key, 'GONE-1 CALL shell {"command":"sleep 30"}');
    await waitUntil(() => getKept().some((message) => getJoined(message).includes('GONE-1')), 'the work starts');
    await adapter.leaveClaudeAccount(workAccount);
    assert.deepEqual([readLinkedClaudeAccount(getDataHome(workAgent)), adapter.checkIsBusy(key)], [null, false]);
    assert.deepEqual(getFailures(key), [{ kind: 'auth', signedOutProvider: claudeAgentProviderId }]);

    // The folder of the new account is the very one the removed account had.
    const startCount = fakeClaude.readStarts().length;
    adapter.sendInput(key, 'GONE-2 while nobody pays');
    await waitUntil(() => getFailures(key).length > 1, 'it is told that a sign-in is needed');
    assert.equal(fakeClaude.readStarts().length, startCount, 'Claude Code is not started on the new one');
    assert.deepEqual(await changeAccount(workAgent, workAccount), { kind: 'connected' });
    adapter.sendInput(key, 'GONE-3 it was picked');
    await waitUntil(() => getKept().some((message) => getJoined(message).endsWith('GONE-3 it was picked')), 'it goes on');
    await waitUntil(() => !adapter.checkIsBusy(key), 'the turn is over');
  });

  test('the account is removed: the conversation is kept on OpenCode\'s own login, and its next message is held until another model is picked', async () => {
    await getAdapter(mainAgent).stopSessionForResume(workKey);
    await conversations.bringAll(getAdapter(mainAgent), getAdapter(defaultOpenCodeV2StoreName));
    const adapter = getAdapter(defaultOpenCodeV2StoreName);
    await adapter.resumeSession(workKey, project, workId);
    const client = await adapter.connectClient();
    const history = JSON.stringify((await client.exportSession(workId)).messages);
    for (const text of ['WORK-1 hello', 'WORDS-OF-THE-FILE', 'WORK-6 on the other account']) assert.ok(history.includes(text), text);
    const startCount = fakeClaude.readStarts().length;
    const failureCount = getFailures(workKey).length;
    adapter.sendInput(workKey, 'WORK-7 nobody can answer');
    await waitUntil(() => getFailures(workKey).length > failureCount, 'it is told');
    // OpenCode's own login has no sign-in for it: only another model helps.
    const modelPickNeeded = { goneModel: `${claudeAgentProviderId}/opus` };
    assert.deepEqual(getFailures(workKey).slice(failureCount), [{ kind: 'auth', modelPickNeeded, isNothingSent: true }]);
    assert.equal(fakeClaude.readStarts().length, startCount, 'Claude Code is not started without an account of its own');
  });
});
