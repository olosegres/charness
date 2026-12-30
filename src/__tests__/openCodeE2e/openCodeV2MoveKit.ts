/**
 * @description What the flows of a conversation moving between OpenCode 2 accounts share (`openCodeV2MoveE2e.test.ts`,
 * `openCodeV2MoveFollowE2e.test.ts`): three accounts of OpenAI beside the default login («Work» and «Second» signed in, «Idle» not),
 * the stores a conversation has a live copy in, turns that leave their words in the history, and the picks a person makes on
 * `/limits`.
 *
 * Imported by the flows only; matches neither runner glob.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { enDict } from '../../i18n/en';
import { getOpenCodeV2StoreDataHome } from '../../openCodeV2/storePaths';
import { createOpenCodeProfile } from '../../utils/openCodeProfiles';
import type { FallbackChainEntry } from '../../utils/fallbackChain';
import { getStatePath, openLimitsBoard, readPersistedState, restartCharnessWithState, startCharnessOnInstance, type PersistedState } from '../e2e/fallbackFlowKit';
import type { FakeTelegramMessage } from '../telegramE2e/fakeTelegram';
import type { TopicDriver } from '../telegramE2e/topicDriver';
import type { FakeOpenCodeV2Model, FakeOpenCodeV2Request, FakeOpenCodeV2StoreData } from './fakeOpenCodeV2Server';
import { flowGroup, OpenCodeV2Flow, type FakeTurnError, type OpenCodeV2FlowOptions } from './openCodeV2FlowKit';

export interface MoveTopic {
  threadId: number;
  folder: string;
}

/** A store by its account's id; `default`: the login of OpenCode's own store. */
export type StoreName = 'default' | 'work' | 'second' | 'idle';

const storeNames: readonly StoreName[] = ['default', 'work', 'second', 'idle'];
export const mainModel = 'gpt-5.4';
export const miniModel = 'gpt-5.4-mini';
/** A model of a provider that needs no sign-in on any account. */
export const keylessModel = { providerID: 'anthropic', id: 'claude-sonnet' };
/** A model of a provider the accounts can sign in to beside their own. */
export const otherModel = { providerID: 'fakeai', id: 'fake-1' };
const flowModels: FakeOpenCodeV2Model[] = [
  { providerID: 'openai', id: mainModel, name: 'GPT-5.4' },
  { providerID: 'openai', id: miniModel, name: 'GPT-5.4 mini' },
  { ...keylessModel, name: 'Claude Sonnet' },
  { ...otherModel, name: 'Fake 1' },
];
/** In every notice of an account that needs signing in. */
export const signInWords = 'needs signing in again';
const fakeKey = 'sk-fake-key-of-the-flow-0123456789';
const usedUpQuota: FakeTurnError = { type: 'provider.quota', message: 'You exceeded your current quota.', status: 429 };
const quotaResetMs = 2 * 60 * 60 * 1000;

export function getTopicKey(topic: MoveTopic): string {
  return `${flowGroup.id}:${topic.threadId}`;
}

/** The rung of an OpenAI model on `store`. */
export function getRung(store: StoreName, modelId: string = mainModel): FallbackChainEntry {
  return { backend: 'opencode', providerId: 'openai', modelId, ...(store === 'default' ? {} : { account: store }) };
}

export class OpenCodeV2MoveFlow extends OpenCodeV2Flow {
  private turnCount = 0;

  constructor(prefix: string, topics: readonly MoveTopic[], timings?: OpenCodeV2FlowOptions['timings']) {
    super({ prefix, timings, folders: [...new Set(topics.map((topic) => topic.folder))], models: flowModels, isServerOwned: true, isSigningIn: true, isEndingInterrupted: true });
  }

  /** `setUp`, the accounts and their logins. */
  async setUpAccounts(): Promise<void> {
    await this.setUp();
    const { dataDir } = this.getLayout();
    createOpenCodeProfile(dataDir, 'work', 'Work', 'openai');
    createOpenCodeProfile(dataDir, 'second', 'Second', 'openai');
    createOpenCodeProfile(dataDir, 'idle', 'Idle', 'openai');
    for (const name of ['default', 'work', 'second'] as const) this.fake.signIns.addLogin(this.getDataHome(name), 'openai');
  }

  getDataHome(name: StoreName): string {
    return getOpenCodeV2StoreDataHome(this.getLayout().dataDir, name === 'default' ? undefined : name);
  }

  getStore(name: StoreName): FakeOpenCodeV2StoreData {
    return this.fake.getStoreData(this.getDataHome(name));
  }

  /** The stores whose copy of the conversation is not archived: one, whatever happened to it. */
  listHomes(sessionId: string): StoreName[] {
    return storeNames.filter((name) => this.getStore(name).sessions.some((session) => session.id === sessionId && session.archived === undefined));
  }

  /** The conversation lives in `name` alone, and its history there holds each of `texts` once, in this order. */
  assertLivesIn(sessionId: string, name: StoreName, texts: readonly string[]): void {
    assert.deepEqual(this.listHomes(sessionId), [name]);
    const history = JSON.stringify(this.getStore(name).messages.get(sessionId) ?? []);
    const counts = texts.map((text) => history.split(text).length - 1);
    assert.deepEqual(counts, texts.map(() => 1), `${texts.join(', ')} once each in ${history}`);
    const positions = texts.map((text) => history.indexOf(text));
    assert.deepEqual(positions, [...positions].sort((one, other) => one - other), `in this order: ${texts.join(', ')}`);
  }

  /** The posts of the message with `text`, one per id: where each went and on which conversation. */
  listArrivals(text: string): Array<{ store: StoreName | undefined; sessionId: string }> {
    return this.listPosts(text).map((request) => ({ store: storeNames.find((name) => this.getDataHome(name) === request.store), sessionId: request.path.split('/')[3] }));
  }

  /** Whether a server was asked to run the message with `text`, or still holds it: one posted to start nothing and taken back is neither. */
  checkIsTaken(text: string): boolean {
    return this.listPosts(text, (body) => Reflect.get(body, 'resume') !== false).length > 0
      || storeNames.some((name) => this.getStore(name).inbox.some((item) => item.text.includes(text)));
  }

  private listPosts(text: string, check: (body: object) => boolean = () => true): FakeOpenCodeV2Request[] {
    const posts = new Map<string, FakeOpenCodeV2Request>();
    for (const request of this.fake.requests) {
      if (request.method !== 'POST' || !request.path.endsWith('/prompt') || typeof request.body !== 'object' || request.body === null) continue;
      if (check(request.body) && JSON.stringify(request.body).includes(text)) posts.set(`${request.store} ${Reflect.get(request.body, 'id')}`, request);
    }
    return [...posts.values()];
  }

  /** The model a conversation is set on in the store it lives in, as `provider/model`. */
  getModel(sessionId: string): string {
    const model = this.fake.findStoreOf(sessionId).sessions.find((session) => session.id === sessionId)?.model;
    return model ? `${model.providerID}/${model.id}` : '';
  }

  /** The turn that took `texts` in answers and ends; the answer is `Answer to <first text>.` */
  async answer(topic: MoveTopic, sessionId: string, texts: readonly string[]): Promise<void> {
    for (const text of texts) this.deliver(sessionId, text);
    await this.finishTurn(topic, sessionId, `Answer to ${texts[0]}.`);
  }

  /** A running turn says `words` and ends. */
  async finishTurn(topic: MoveTopic, sessionId: string, words: string): Promise<void> {
    this.turnCount += 1;
    const messageId = `msg_move_${this.turnCount}`;
    this.say(sessionId, messageId, words);
    this.endText(sessionId, messageId, words, 'stop');
    await this.createDriver(topic.threadId).waitForMessage(`«${words}»`, (message) => message.text.includes(words));
    await this.endTurn(sessionId);
  }

  /** The operator writes `text`; it reaches the conversation on `store`, there alone, and is answered. */
  async ask(topic: MoveTopic, text: string, store: StoreName): Promise<string> {
    const sessionId = await this.sendPrompt(topic.threadId, text);
    assert.deepEqual(this.listArrivals(text), [{ store, sessionId }]);
    await this.answer(topic, sessionId, [text]);
    return sessionId;
  }

  /** Bind the topic and start OpenCode in it; it has no conversation of its own yet that ran a turn. */
  async openTopic(topic: MoveTopic): Promise<TopicDriver> {
    const driver = this.createDriver(topic.threadId);
    await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
    await driver.sendAndAwaitReply('/opencode', 'ready in');
    return driver;
  }

  /** The running turn's quota turns out to be used up for `resetMs`, and the bot stops the server's own retry. */
  async useUpQuota(sessionId: string, resetMs = quotaResetMs): Promise<void> {
    const interruptsBefore = this.countInterrupts(sessionId);
    this.scheduleRetry(sessionId, usedUpQuota, resetMs);
    await this.waitFor('the server\'s retry to be stopped', () => this.countInterrupts(sessionId) > interruptsBefore);
    this.announceTurnEnd(sessionId, 'interrupted');
  }

  /**
   * `/login` of the topic with an API key; resolves the menu's labels once the bot said that the account is signed in. `menu`: one that is up.
   */
  async signInByKey(topic: MoveTopic, menu?: FakeTelegramMessage): Promise<string[]> {
    const driver = this.createDriver(topic.threadId);
    const ways = menu ?? await this.openSignInWays(topic, () => this.fakeTelegram.pushOperatorMessage(topic.threadId, '/login'));
    await driver.tapAndAwaitAnswer(ways, driver.getButtonData(ways, enDict['connect.method_apiKey']));
    await driver.waitForMessage('the key prompt', (message) => message.message_id > ways.message_id && message.text.includes('API key'));
    await driver.sendAndAwaitReply(fakeKey, '· API key');
    return driver.getKeyboardLabels(ways).flat();
  }

  /** The menu of the ways to sign in that `act` opens in the topic. */
  async openSignInWays(topic: MoveTopic, act: () => unknown): Promise<FakeTelegramMessage> {
    const driver = this.createDriver(topic.threadId);
    const newest = this.getNewestMessageId(topic);
    await act();
    return driver.waitForMessage('the ways to sign in', (message) => message.message_id > newest && driver.getKeyboardLabels(message).flat().includes(enDict['connect.method_apiKey']));
  }

  getNewestMessageId(topic: MoveTopic): number {
    return Math.max(0, ...this.createDriver(topic.threadId).listMessages().map((message) => message.message_id));
  }

  /** The sign-in notice that `act` brings into the topic. */
  async awaitSignInNotice(topic: MoveTopic, act: () => unknown): Promise<FakeTelegramMessage> {
    const newest = this.getNewestMessageId(topic);
    await act();
    return this.createDriver(topic.threadId).waitForMessage('the sign-in notice', (message) => message.message_id > newest && message.text.includes(signInWords));
  }

  readState(): PersistedState {
    return readPersistedState(this.getLayout());
  }

  async restart(edit: (state: PersistedState) => void = () => undefined): Promise<void> {
    this.setCharness(await restartCharnessWithState(this.getLayout(), this.fakeTelegram, this.getCharness(), edit));
  }

  /**
   * From here no save of the bot's state succeeds, as on a full disk (a folder is in the file's place). Resolves the crash: the bot is killed
   * and started again on the state saved last.
   */
  failStateSaves(): () => Promise<void> {
    const statePath = getStatePath(this.getLayout());
    const savedLastPath = `${statePath}.saved-last`;
    fs.renameSync(statePath, savedLastPath);
    fs.mkdirSync(statePath);
    return async () => {
      await this.getCharness().kill();
      fs.rmdirSync(statePath);
      fs.renameSync(savedLastPath, statePath);
      this.setCharness(await startCharnessOnInstance(this.getLayout(), this.fakeTelegram));
    };
  }

  /** On `/limits` of a topic or of General: the account of row `row`, then `modelLabel`. Resolves the board. */
  async pickOnBoard(driver: TopicDriver, threadId: number, row: string, modelLabel: string): Promise<FakeTelegramMessage> {
    const board = await openLimitsBoard(this.fakeTelegram, driver, threadId);
    await driver.tapAndAwaitAnswer(board.message, board.rowData(row));
    const getPage = () => this.fakeTelegram.getMessage(board.message.message_id) ?? board.message;
    // A used-up model carries the end of its limit: `gpt-5.4 ⛔ 12:07`.
    const findLabel = () => driver.getKeyboardLabels(getPage()).flat().find((label) => label.replace('✓ ', '').split(' ⛔')[0] === modelLabel);
    await this.waitFor(`the models of ${row}`, () => findLabel() !== undefined);
    const label = findLabel();
    assert.ok(label);
    await driver.tapAndAwaitAnswer(board.message, driver.getButtonData(getPage(), label));
    return board.message;
  }
}
