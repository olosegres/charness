/**
 * @description The switch from OpenCode 1 to OpenCode 2 run for real, for the process-level flows (`openCodeSwitchE2e.test.ts`,
 * `openCodeSwitchStartE2e.test.ts`, `openCodeSwitchTroubleE2e.test.ts`, `openCodeSwitchHotE2e.test.ts`): the built charness on OpenCode 1 with its own servers (the relays of
 * `fakeOpenCodeLogins.ts`), a loopback host with the archive of OpenCode 2, and the stand-in servers of OpenCode 2.
 *
 * Accounts on OpenCode 1: the login that is no account has an API key of Fake AI and a browser sign-in of OpenAI, «Work» a browser sign-in
 * of OpenAI, «Second» an API key of OpenAI.
 *
 * Nothing in the bot starts the switch yet, so the instance runs with a preload: it takes commands (`start`, `cancel`, `retry`) from a file,
 * writes the status into another, and can end the process, throw, or wait at any effect of the switch (`OpenCodeSwitchPorts`).
 *
 * Matches neither runner glob.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { OpenCodeSwitchPorts, OpenCodeSwitchStart, OpenCodeSwitchStatus } from '../../opencodeSwitch/switchTypes';
import { getOpenCodeV2StoreDataHome } from '../../openCodeV2/storePaths';
import { getOpenCodeV1ProfilesRoot } from '../../utils/openCodeProfiles';
import type { AgentData } from '../../state';
import { enDict } from '../../i18n/en';
import { startCharnessOnInstance, type InstanceLaunch, type PersistedState } from '../e2e/fallbackFlowKit';
import { builtCliPath, getFreeFixedPort, getFreePort, getTmuxEnv, getTmuxSocketDir, listTmuxServerSocketNames, readJsonLines } from '../e2e/isolatedCharness';
import { fakeClaudeLogFileNames, type FakeClaudePrompt } from '../jiraE2e/fakeClaudeContract';
import { buildFakeChatGptCredential, fakeStoreAccountName, writeFakeOpenCodeLoginsCli } from './fakeOpenCodeLogins';
import { FakeOpenCodeServer, type FakeOpenCodePrompt } from './fakeOpenCodeServer';
import type { OpenCodeV2FlowOptions } from './openCodeV2FlowKit';
import { getTopicKey, mainModel, OpenCodeV2MoveFlow, otherModel, type MoveTopic, type StoreName } from './openCodeV2MoveKit';

export interface SwitchTopic extends MoveTopic {
  /** Marks what was said in it before the switch. */
  label: string;
  store: StoreName;
  /** What its conversation on OpenCode 1 runs; unless named, a model its account has an API key or the only sign-in for. */
  model?: { providerID: string; id: string };
}

export function createSwitchTopic(threadId: number, label: string, store: StoreName): SwitchTopic {
  return { threadId, folder: `ocswitch-${label.toLowerCase()}`, label, store };
}

/** An effect of the switch at which the instance stops behaving, until {@link OpenCodeSwitchFlow.clearFaults}. */
export interface SwitchFault {
  port: keyof OpenCodeSwitchPorts;
  /** `after`: the effect has happened, and nothing knows it yet. */
  when: 'before' | 'after';
  /** `skip`: it does not happen, and seems to have. `hold`: it waits as long as the fault is there. */
  act: 'kill' | 'throw' | 'skip' | 'hold';
  /** Which call of it since the process began, from 1; every one unless named. */
  call?: number;
  /** The `code` of what is thrown. */
  code?: string;
}

/** What the instance says of its switch. */
interface ReportedStatus {
  /** Another one after every restart, also one that keeps the pid. */
  image: string;
  /** The last command it took, and what the call answered at once: whether anything was begun, or how `retry` ended. */
  handled: number;
  answer: boolean | null;
  status: OpenCodeSwitchStatus;
}

const formerVersion = '1.17.11';
const formerModels = [`${otherModel.providerID}/${otherModel.id}`, `openai/${mainModel}`];
export const keyOfDefaultLogin = 'sk-former-fakeai-0123456789';
export const keyOfSecond = 'sk-former-openai-0123456789';
/** A key of the machine's own: nothing may be charged to it for a login that has a sign-in of its own. */
export const keyOfEnvironment = 'sk-environment-openai-0123456789';
const pollMs = 20;
const claudeTimeoutMs = 60 * 1000;
/** The supervisor compiles the checkout first. */
const hotBootTimeoutMs = 3 * 60 * 1000;
const newServerScript = 'fakeOpenCodeV2Serve';
const formerServerScript = 'opencode-logins.cjs';

function buildPreload(directory: string): string {
  return `
    const fs = require('node:fs');
    const path = require('node:path');
    const Module = require('node:module');
    const load = Module._load;
    const directory = ${JSON.stringify(directory)};
    const read = (name, otherwise) => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { return otherwise; }
    };
    const write = (name, value) => {
      fs.writeFileSync(path.join(directory, name + '.next'), JSON.stringify(value));
      fs.renameSync(path.join(directory, name + '.next'), path.join(directory, name));
    };
    const image = process.pid + ' ' + Date.now();
    const calls = new Map();
    const find = (port, when, call) => read('faults.json', []).find((fault) => fault.port === port && fault.when === when && (fault.call === undefined || fault.call === call));
    const strike = (fault) => {
      console.log('[flow] ' + fault.act + ' ' + fault.when + ' ' + fault.port);
      if (fault.act === 'kill') {
        process.kill(process.pid, 'SIGKILL');
        // The signal ends the process, but not within this tick for sure.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      if (fault.act === 'throw') throw Object.assign(new Error('the flow has ' + fault.port + ' fail'), { code: fault.code });
    };
    const holdOn = async (port, when, call) => {
      console.log('[flow] hold ' + when + ' ' + port);
      while (find(port, when, call)?.act === 'hold') await new Promise((resolve) => setTimeout(resolve, ${pollMs}));
    };
    const wrap = (port, effect) => (...args) => {
      const call = (calls.get(port) ?? 0) + 1;
      calls.set(port, call);
      const before = find(port, 'before', call);
      if (before && before.act !== 'hold') strike(before);
      const result = before?.act === 'skip' ? undefined : before?.act === 'hold' ? holdOn(port, 'before', call).then(() => effect(...args)) : effect(...args);
      if (typeof result?.then !== 'function') {
        const after = find(port, 'after', call);
        if (after) strike(after);
        return result;
      }
      return result.then(async (value) => {
        const after = find(port, 'after', call);
        if (after?.act === 'hold') await holdOn(port, 'after', call);
        else if (after) strike(after);
        return value;
      });
    };
    Module._load = function (...args) {
      const loaded = load.apply(this, args);
      if (typeof loaded?.pickAsset === 'function' && !loaded.isOfTheFlow) {
        loaded.isOfTheFlow = true;
        loaded.pickAsset = () => read('asset.json', null);
      }
      if (typeof loaded?.createOpenCodeSwitch === 'function' && !loaded.isOfTheFlow) {
        loaded.isOfTheFlow = true;
        const create = loaded.createOpenCodeSwitch;
        loaded.createOpenCodeSwitch = (ports) => {
          const wrapped = Object.fromEntries(Object.entries(ports).map(([name, effect]) => [name, typeof effect === 'function' ? wrap(name, effect) : effect]));
          const openCodeSwitch = create(wrapped);
          let reported = '';
          let answer = null;
          const report = () => {
            const status = { image, handled: read('handled.json', 0), answer, status: openCodeSwitch.getStatus() };
            const text = JSON.stringify(status);
            if (text === reported) return;
            reported = text;
            write('status.json', status);
          };
          const obey = () => {
            const command = read('command.json', null);
            if (command === null || command.serial <= read('handled.json', 0)) return;
            write('handled.json', command.serial);
            const result = openCodeSwitch[command.name](command.request);
            answer = typeof result === 'boolean' ? result : result !== null;
            Promise.resolve(result).then((value) => {
              if (typeof value === 'boolean') answer = value;
            }).catch((error) => console.error('[flow] ' + command.name + ' failed', error));
          };
          const carryOver = openCodeSwitch.carryOver;
          return {
            ...openCodeSwitch,
            // The bot's state is loaded by then.
            carryOver: async () => {
              setInterval(() => { obey(); report(); }, ${pollMs}).unref();
              await carryOver();
            },
          };
        };
      }
      return loaded;
    };
  `;
}

/** How the archive's host answers; `silent`: it takes the request, and answers once it is set to another way. */
export type ArchiveHost = 'good' | 'brokenOff' | 'otherContent' | 'otherVersion' | 'silent';

export class OpenCodeSwitchFlow extends OpenCodeV2MoveFlow {
  /** What stands behind every OpenCode 1 server of the bot. */
  readonly former = new FakeOpenCodeServer({ version: formerVersion, models: formerModels, defaultModel: formerModels[0], isUserMessageAnnounced: true });
  private archiveServer: http.Server | null = null;
  private unansweredArchiveRequests: http.ServerResponse[] = [];
  /** How often the archive was asked for. */
  archiveRequestCount = 0;
  /** The bot talks to one server that is not its own, whatever the account's name. */
  private isServerForeign = false;
  private archiveHost: ArchiveHost = 'good';
  private readonly archives = new Map<ArchiveHost, Buffer>();
  private launch: InstanceLaunch | null = null;
  private commandCount = 0;
  private answerCount = 0;

  /** @param others topics the flow opens by itself. */
  constructor(prefix: string, readonly topics: readonly SwitchTopic[], { others = [], timings }: { others?: readonly MoveTopic[]; timings?: OpenCodeV2FlowOptions['timings'] } = {}) {
    super(prefix, [...topics, ...others], { openCodeSwitchIdlePollMs: 50, openCodeServerUpBudgetMs: 1000, ...timings });
  }

  // — The instance —

  /** `setUp`, with the bot on OpenCode 1. `isServerForeign`: a server that is not the bot's own listens at its address already. */
  async setUpFormer({ isServerForeign = false } = {}): Promise<void> {
    this.isServerForeign = isServerForeign;
    await this.setUp();
    const layout = this.getLayout();
    const { dataDir, binDir, envFile, testRoot, instanceHome } = layout;
    fs.rmSync(path.join(dataDir, 'opencode2'), { recursive: true });
    fs.rmSync(path.join(dataDir, 'tools'), { recursive: true });

    const serverPort = await getFreeFixedPort();
    const upstream = await this.former.start(isServerForeign ? serverPort : await getFreePort());
    fs.rmSync(path.join(binDir, 'opencode'));
    writeFakeOpenCodeLoginsCli(layout, { version: formerVersion, upstream, models: formerModels });
    // A password of the operator's would make the server at the address theirs.
    const env = fs.readFileSync(envFile, 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith('OPENCODE_PASSWORD='));
    fs.writeFileSync(envFile, [...env, `OPENCODE_URL=http://127.0.0.1:${serverPort}`, `OPENAI_API_KEY=${keyOfEnvironment}`, ''].join('\n'));

    this.writeSignIns(path.join(instanceHome, '.local', 'share'), {
      [otherModel.providerID]: { type: 'api', key: keyOfDefaultLogin }, openai: buildFakeChatGptCredential(fakeStoreAccountName),
    });
    this.addFormerAccount('work', 'Work', buildFakeChatGptCredential('work'));
    this.addFormerAccount('second', 'Second', { type: 'api', key: keyOfSecond });

    fs.mkdirSync(this.getControlDirectory());
    fs.writeFileSync(path.join(testRoot, 'switch.cjs'), buildPreload(this.getControlDirectory()));
    await this.startArchiveHost();
    this.setArchiveHost('good');
  }

  private addFormerAccount(id: string, label: string, signIn: object): void {
    const folder = path.join(getOpenCodeV1ProfilesRoot(this.getLayout().dataDir), id);
    this.writeSignIns(folder, { openai: signIn });
    fs.writeFileSync(path.join(folder, 'provider'), 'openai');
    fs.writeFileSync(path.join(folder, 'label'), label);
  }

  private writeSignIns(dataHome: string, signIns: object): void {
    fs.mkdirSync(path.join(dataHome, 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(dataHome, 'opencode', 'auth.json'), JSON.stringify(signIns), { mode: 0o600 });
  }

  /** How the instance is started: the preload stays with it through its own restarts, and with every worker of a hot one. */
  private getLaunch(cliPath: string, cliArgs: readonly string[]): InstanceLaunch {
    const preload = path.join(this.getLayout().testRoot, 'switch.cjs');
    return { options: { launch: { file: '/usr/bin/env', args: [`NODE_OPTIONS=--require ${preload}`, process.execPath, cliPath, ...cliArgs] } } };
  }

  /** From now on it is `charness hot` of a checkout whose built CLI is `cliPath`. */
  setHot(cliPath: string): void {
    this.launch = { ...this.getLaunch(cliPath, ['hot']), bootTimeoutMs: hotBootTimeoutMs };
  }

  override async boot(): Promise<void> {
    this.setCharness(await startCharnessOnInstance(this.getLayout(), this.fakeTelegram, this.launch ?? this.getLaunch(builtCliPath, [])));
  }

  /** Stop the bot, change its state, start it again. */
  override async restart(edit: (state: PersistedState) => void = () => undefined): Promise<void> {
    await this.getCharness().stop();
    const statePath = path.join(this.getLayout().dataDir, 'state.json');
    const state: PersistedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    edit(state);
    fs.writeFileSync(statePath, JSON.stringify(state));
    await this.boot();
  }

  override async tearDown(): Promise<void> {
    await super.tearDown();
    await this.former.stop();
    this.archiveServer?.closeAllConnections();
    this.archiveServer?.close();
    assert.deepEqual(this.former.unhandled, [], 'the bot asked the fake OpenCode 1 for nothing it does not model');
  }

  /** The processes of this instance whose command line has `script`. */
  private listProcesses(script: string): number[] {
    const { testRoot } = this.getLayout();
    return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
      try {
        if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some((word) => word.includes(script))) return false;
        return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('serve') && fs.readFileSync(`/proc/${pid}/environ`, 'utf8').includes(testRoot);
      } catch {
        // Gone meanwhile, or another user's.
        return false;
      }
    });
  }

  listFormerServerPids = (): number[] => this.listProcesses(formerServerScript);
  /** By process, not by record: one whose record is gone would be a server nobody stops. */
  listNewServerPids = (): number[] => this.listProcesses(newServerScript);

  protected override stopServersSync(): void {
    for (const pid of [...this.listFormerServerPids(), ...this.listNewServerPids()]) process.kill(pid, 'SIGKILL');
  }

  // — The archive —

  private async startArchiveHost(): Promise<void> {
    const pack = (binary: string): Buffer => {
      const folder = fs.mkdtempSync(path.join(this.getLayout().testRoot, 'pack-'));
      fs.writeFileSync(path.join(folder, 'opencode'), binary, { mode: 0o755 });
      return execFileSync('tar', ['-czf', '-', '-C', folder, 'opencode']);
    };
    this.archives.set('good', pack(this.buildServerBinary()));
    this.archives.set('otherVersion', pack(this.buildServerBinary('2.0.0')));
    this.archiveServer = http.createServer((_request, response) => {
      this.archiveRequestCount += 1;
      this.answerArchiveRequest(response);
    });
    const server = this.archiveServer;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  }

  private answerArchiveRequest(response: http.ServerResponse): void {
    if (this.archiveHost === 'silent') {
      this.unansweredArchiveRequests.push(response);
      return;
    }
    const archive = this.archives.get(this.archiveHost === 'otherVersion' ? 'otherVersion' : 'good');
    assert.ok(archive);
    response.writeHead(200, { 'content-length': archive.length });
    if (this.archiveHost === 'brokenOff') {
      response.write(archive.subarray(0, archive.length / 2), () => response.destroy());
      return;
    }
    response.end(archive);
  }

  setArchiveHost(host: ArchiveHost): void {
    this.archiveHost = host;
    const address = this.archiveServer?.address();
    assert.ok(typeof address === 'object' && address !== null);
    const archive = this.archives.get(host === 'otherVersion' ? 'otherVersion' : 'good');
    assert.ok(archive);
    const sha256 = host === 'otherContent' ? '0'.repeat(64) : createHash('sha256').update(archive).digest('hex');
    this.writeControl('asset.json', { fileName: 'opencode.tar.gz', url: `http://127.0.0.1:${address.port}/opencode.tar.gz`, sha256 });
    if (host !== 'silent') for (const response of this.unansweredArchiveRequests.splice(0)) this.answerArchiveRequest(response);
  }

  /** The program file of OpenCode 2 is gone, and every server that ran from it. */
  loseBinary(): void {
    this.stopServersSync();
    fs.rmSync(path.join(this.getLayout().dataDir, 'tools'), { recursive: true });
  }

  // — The switch —

  private getControlDirectory(): string {
    return path.join(this.getLayout().testRoot, 'switch-control');
  }

  private writeControl(name: string, value: object): void {
    const file = path.join(this.getControlDirectory(), name);
    fs.writeFileSync(`${file}.flow`, JSON.stringify(value));
    fs.renameSync(`${file}.flow`, file);
  }

  setFaults(...faults: SwitchFault[]): void {
    this.writeControl('faults.json', faults);
  }

  clearFaults(): void {
    this.setFaults();
  }

  private readReport(): ReportedStatus | null {
    const file = path.join(this.getControlDirectory(), 'status.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  }

  getStatus(): OpenCodeSwitchStatus {
    const report = this.readReport();
    assert.ok(report, 'the instance has reported its status');
    return report.status;
  }

  async waitForStatus(description: string, check: (status: OpenCodeSwitchStatus) => boolean): Promise<OpenCodeSwitchStatus> {
    try {
      await this.waitFor(description, () => {
        const report = this.readReport();
        return report !== null && check(report.status);
      });
    } catch (error) {
      throw new Error(`the switch stands at ${JSON.stringify(this.readReport()?.status, null, 2)}`, { cause: error });
    }
    return this.getStatus();
  }

  /** Resolves what the call answered: whether something was begun. */
  async command(name: 'start' | 'cancel' | 'retry', request?: OpenCodeSwitchStart): Promise<boolean> {
    this.commandCount += 1;
    this.writeControl('command.json', { serial: this.commandCount, name, request });
    await this.waitFor(`«${name}» to be taken`, () => this.readReport()?.handled === this.commandCount);
    const answer = this.readReport()?.answer;
    assert.ok(typeof answer === 'boolean');
    return answer;
  }

  async startSwitch(): Promise<void> {
    assert.equal(await this.command('start', { message: null }), true, 'the switch is begun');
  }

  /** The bot runs OpenCode 2 and has nothing left to do. */
  async waitUntilSwitched(): Promise<void> {
    await this.waitForStatus('the switch to be done', ({ runs, setup }) => runs === 2 && !setup.isRunning && setup.failure === null && setup.openKeys.length === 0);
    await this.waitFor('the file of the switch to go', () => !fs.existsSync(this.getSwitchFilePath()));
  }

  /** The switch has ended, and OpenCode 1 runs on. */
  async waitUntilGivenUp(): Promise<OpenCodeSwitchStatus> {
    return this.waitForStatus('the switch to be given up', ({ runs, job, lastFailure }) => runs === 1 && job === null && lastFailure !== null);
  }

  /** The fault that kills has struck; the bot is started again without it. @param whileAway done in between. */
  async bootAfterKill(whileAway: () => void = () => undefined): Promise<void> {
    const { pid } = this.getCharness();
    await this.waitFor('the bot to be killed', () => !fs.existsSync(`/proc/${pid}`));
    assert.ok(this.getCharness().output.includes('[flow] kill '), 'by the flow');
    this.clearFaults();
    this.forgetStatus();
    whileAway();
    await this.boot();
  }

  /** Begin the switch and let it come as far as `port`, where it waits until {@link clearFaults}. */
  async startSwitchUpTo(port: keyof OpenCodeSwitchPorts): Promise<void> {
    await this.goOnUpTo(port, () => this.startSwitch());
  }

  /** The switch, begun and held somewhere, goes on as far as `port`, and waits there. */
  async goOnUpTo(port: keyof OpenCodeSwitchPorts, begin: () => Promise<void> = async () => undefined): Promise<void> {
    const line = `[flow] hold before ${port}`;
    const count = this.countLogLines(line);
    this.setFaults({ port, when: 'before', act: 'hold' });
    await begin();
    await this.waitFor(`the switch to stand ahead of ${port}`, () => this.countLogLines(line) > count);
  }

  /** Begin the switch; each of `messages` is written while the topics are held, and kept. The switch waits then ahead of its commit. */
  async startSwitchWithKept(messages: ReadonlyArray<[MoveTopic, string]>): Promise<void> {
    await this.startSwitchUpTo('collectConversations');
    for (const [topic, text] of messages) await this.sendKept(topic, text);
  }

  /** What an instance that is gone has said must not pass for the next one's words. */
  forgetStatus(): void {
    fs.rmSync(path.join(this.getControlDirectory(), 'status.json'), { force: true });
  }

  getActivationPath(): string {
    return path.join(this.getLayout().dataDir, 'opencode2', 'ACTIVE.json');
  }

  getSwitchFilePath(): string {
    return path.join(this.getLayout().dataDir, 'opencode2', 'switch.json');
  }

  // — Before the switch —

  /** Bind every topic, on its account, with a conversation behind it. */
  async openTopics(): Promise<void> {
    await this.boot();
    await Promise.all(this.topics.map((topic) => this.openTopic(topic)));
    await this.restart(({ agents = {} }) => {
      for (const topic of this.topics) {
        const agent: AgentData | undefined = agents[getTopicKey(topic)];
        assert.ok(agent, `${topic.label} has an agent`);
        if (topic.store !== 'default') agent.openCodeProfileId = topic.store;
      }
    });
    await Promise.all(this.topics.map((topic) => this.converse(topic, this.getEarlierMark(topic))));
  }

  getEarlierMark({ label }: SwitchTopic): string {
    return `${label}:EARLIER.`;
  }

  /** How many messages of the topic wait for OpenCode to be ready. */
  countKept(topic: MoveTopic): number {
    return this.readState().limitHeldPrompts?.[getTopicKey(topic)]?.length ?? 0;
  }

  /** The operator writes `texts`, and the bot keeps them. */
  async sendKept(topic: MoveTopic, ...texts: string[]): Promise<void> {
    const count = this.countKept(topic) + texts.length;
    for (const text of texts) this.fakeTelegram.pushOperatorMessage(topic.threadId, text);
    await this.waitFor(`${texts.join(', ')} to be kept`, () => this.countKept(topic) === count);
  }

  /** Whether the topic has a message with `words`. */
  checkIsTold(topic: MoveTopic, words: string): boolean {
    return this.createDriver(topic.threadId).listMessages().some(({ text }) => text.includes(words));
  }

  /** The topic waits for OpenCode: it keeps `text` too, and says why. */
  async assertKept(topic: MoveTopic, text: string, reason: string): Promise<void> {
    await this.sendKept(topic, text);
    await this.createDriver(topic.threadId).waitForMessage('why it waits', (message) => message.text.includes(`${reason}. ${enDict['openCodeSwitch.messageKept']}`));
  }

  /** {@link assertKept} while no topic can run: a command that would end the conversation is refused with the reason. */
  async assertHeld(topic: MoveTopic, text: string, reason: string): Promise<void> {
    await this.assertKept(topic, text, reason);
    await this.createDriver(topic.threadId).sendAndAwaitReply('/new', `is not ready: ${reason}.`);
  }

  /** What Claude was given that has `text`. */
  listClaudePrompts(text: string): string[] {
    return readJsonLines<FakeClaudePrompt>(path.join(this.getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).map((prompt) => prompt.text).filter((said) => said.includes(text));
  }

  async waitForClaude(text: string): Promise<void> {
    await this.getCharness().waitFor(`${text} to reach Claude`, claudeTimeoutMs, () => this.listClaudePrompts(text).length > 0);
  }

  /** Claude gets `text` once. @param isMoving the topic goes to Claude with it; else it is there already. */
  async assertClaudeAnswers(topic: MoveTopic, text: string, { isMoving = false } = {}): Promise<void> {
    this.fakeTelegram.pushOperatorMessage(topic.threadId, isMoving ? `/claude ${text}` : text);
    await this.waitForClaude(text);
    assert.equal(this.listClaudePrompts(text).length, 1);
  }

  listFormerPrompts(text: string): FakeOpenCodePrompt[] {
    return this.former.prompts.filter((prompt) => prompt.text.includes(text));
  }

  /** `text` reaches OpenCode 1 once, on the topic's account, and is answered. */
  async converse(topic: SwitchTopic, text: string): Promise<void> {
    this.fakeTelegram.pushOperatorMessage(topic.threadId, text);
    await this.awaitFormerPrompt(topic, text);
    this.answerFormerPrompt(topic, text);
    await this.createDriver(topic.threadId).waitForMessage(`the answer to ${text}`, (message) => message.text.includes(`Answer to ${text}`));
  }

  async awaitFormerPrompt(topic: SwitchTopic, text: string): Promise<void> {
    await this.waitFor(`${text} to reach OpenCode 1`, () => this.listFormerPrompts(text).length > 0);
    const login = topic.store === 'default' ? fakeStoreAccountName : topic.store;
    assert.deepEqual(this.listFormerPrompts(text).map((prompt) => prompt.login), [this.isServerForeign ? null : login], 'once, on its account');
  }

  answerFormerPrompt(topic: SwitchTopic, text: string): void {
    const [prompt] = this.listFormerPrompts(text);
    this.answerCount += 1;
    const messageId = `msg_former_${this.answerCount}`;
    const { providerID, id: modelID } = topic.model ?? (topic.store === 'default' ? otherModel : { providerID: 'openai', id: mainModel });
    this.former.beginText(prompt.sessionId, messageId, `${messageId}_text`, { providerID, modelID });
    this.former.streamText(prompt.sessionId, messageId, `${messageId}_text`, `Answer to ${text}`);
    this.former.endText(prompt.sessionId, messageId, `${messageId}_text`, 'stop');
    this.former.emitSessionIdle(prompt.sessionId);
  }

  // — After it —

  /**
   * Each of `texts` reached the topic's agent on OpenCode 2 once, on its account, in this order, the first behind what was said before the
   * switch.
   */
  async assertArrived(topic: SwitchTopic, texts: readonly string[], { isToldBefore = true } = {}): Promise<string> {
    const listCarriers = () => {
      const seen = new Set<string>();
      return this.listPrompts().filter(({ id, text }) => {
        if (seen.has(id) || !texts.some((one) => text.includes(one))) return false;
        seen.add(id);
        return true;
      });
    };
    const getAll = (): string => listCarriers().map(({ text }) => text).join('\n');
    await this.waitFor(`${texts.join(', ')} to reach OpenCode 2`, () => texts.every((text) => getAll().includes(text)));
    const all = getAll();
    const positions = [...(isToldBefore ? [this.getEarlierMark(topic)] : []), ...texts].map((text) => {
      const index = all.indexOf(text);
      assert.ok(index >= 0, `${text} in: ${all}`);
      return index;
    });
    for (const text of texts) assert.equal(all.split(text).length, 2, `${text} once in: ${all}`);
    assert.deepEqual(positions, [...positions].sort((one, other) => one - other), all);
    const sessionIds = [...new Set(listCarriers().map(({ sessionId }) => sessionId))];
    assert.equal(sessionIds.length, 1, 'one conversation');
    assert.deepEqual(this.listHomes(sessionIds[0]), [topic.store], 'on its account');
    return sessionIds[0];
  }

  // — From the start again —

  /** The Claude agents outlive the bot in the instance's own tmux server. */
  private stopAgentsSync(): void {
    const { tmuxTmpDir } = this.getLayout();
    const socketDir = getTmuxSocketDir(tmuxTmpDir);
    if (!fs.existsSync(socketDir)) return;
    for (const name of listTmuxServerSocketNames(tmuxTmpDir)) spawnSync('tmux', ['-S', path.join(socketDir, name), 'kill-server'], { env: getTmuxEnv(null) });
  }

  /** The instance as it is now, on OpenCode 1, is what {@link reset} brings back. */
  async keepAsFormer(): Promise<void> {
    await this.getCharness().stop();
    for (const folder of this.listKeptFolders()) fs.cpSync(folder.from, folder.kept, { recursive: true });
    await this.boot();
  }

  private listKeptFolders(): Array<{ from: string; kept: string }> {
    const { dataDir, instanceHome, testRoot } = this.getLayout();
    return [{ from: dataDir, kept: path.join(testRoot, 'kept-data') }, { from: path.join(instanceHome, '.local'), kept: path.join(testRoot, 'kept-home') }];
  }

  /** On OpenCode 1 again, as at {@link keepAsFormer}: no server, no login on OpenCode 2. */
  async reset(): Promise<void> {
    await this.getCharness().stop();
    this.stopServersSync();
    this.stopAgentsSync();
    this.clearFaults();
    for (const name of ['default', 'work', 'second'] as const) {
      const store = getOpenCodeV2StoreDataHome(this.getLayout().dataDir, name === 'default' ? undefined : name);
      for (const provider of ['openai', otherModel.providerID]) this.fake.signIns.removeLogins(store, provider);
      this.getStore(name).activeSessionIds.clear();
      this.getStore(name).inbox.length = 0;
    }
    for (const { from, kept } of this.listKeptFolders()) {
      fs.rmSync(from, { recursive: true, force: true });
      fs.cpSync(kept, from, { recursive: true, preserveTimestamps: true });
    }
    this.forgetStatus();
    await this.boot();
  }
}
