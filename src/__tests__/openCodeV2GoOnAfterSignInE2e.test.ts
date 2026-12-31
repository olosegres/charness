/**
 * @description A topic an OpenCode 2 account stopped by losing its sign-in goes on after it, and what a person does with the topic
 * outranks that, at PROCESS level (`openCodeE2e/openCodeV2MoveKit.ts`). Every case has topics of its own on «Idle», which is signed out
 * under them and signed in again from another topic:
 *
 *   `/new`, `/sleep`, `/quit`, leaving the folder, another conversation of `/sessions`, another provider's model, a move to Claude Code and
 *     a new message, each right after the sign-in, while the topic is being told «↻ Resuming…»: nothing of the bot's is sent once
 *     the act has taken effect, whether a turn had been refused or a message held back; and nothing is told to resume that did not
 *   → the same acts before the sign-in: the notice loses its button and its promise, and the sign-in sends nothing
 *   → several topics wait and one is put away: the others go on, each once
 *   → a command left running in the background: the topic goes on, and the command runs on
 *   → a turn that runs as the account is signed in, on a message written while the sign-in is being confirmed or into a usage limit: nothing
 *     is added to it
 *   → a refused `/compact` promises nothing and nothing goes on; a message held back later gets the promise, and goes
 *
 * What a topic does while it cannot go on yet is `openCodeSignInWaits.test.ts`. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bindLeaveCurrentCallback } from '../connectors/telegram/bindPicker';
import { enDict } from '../i18n/en';
import { getTopicKey, keylessModel, OpenCodeV2MoveFlow, type MoveTopic } from './openCodeE2e/openCodeV2MoveKit';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';

const continueNudge = enDict['apiRetry.continueNudge'];
const resumingLine = enDict['apiRetry.resuming'];
const promiseLine = enDict['apiRetry.goesOnAfterSignIn'];
const signInButton = enDict['accounts.signInAgainButton'];
/** An act that waits for the line being sent shows no effect before that line is through. */
const actTimeoutMs = 3000;
const pollMs = 50;
const usedUpQuota = { type: 'provider.quota', message: 'You exceeded your current quota.', status: 429, retryAfterMs: 2 * 60 * 60_000 };

/** What stopped a topic: a turn that was refused, or a message that could not be sent. */
type Stop = 'refused' | 'held';

interface WaitingTopic {
  topic: MoveTopic;
  stop: Stop;
  label: string;
  sessionId: string;
  notice: FakeTelegramMessage;
}

interface Act {
  name: string;
  /** Ahead of the stop. */
  prepare?: (topic: MoveTopic, label: string) => Promise<void>;
  /** What the act needs on the screen; resolves the act itself. */
  open: (waiting: WaitingTopic) => Promise<() => void>;
  checkIsDone: (waiting: WaitingTopic) => boolean;
  /** The act asks first while the agent works: the button that confirms. */
  confirmLabel?: string;
  /** A message leaves the wait as it is. */
  isWaitKept?: boolean;
}

const readSessionId = (topic: MoveTopic) => flow.readState().agents?.[getTopicKey(topic)]?.opencodeSessionId;
const checkIsConversationLeft = ({ topic, sessionId }: WaitingTopic) => readSessionId(topic) !== sessionId;
const getText = (text: string) => async ({ topic }: WaitingTopic) => () => { flow.fakeTelegram.pushOperatorMessage(topic.threadId, text); };
const getTap = (message: FakeTelegramMessage, data: string) => () => { flow.fakeTelegram.pushCallback(message.message_id, data); };

const acts: Act[] = [
  { name: '/new', open: getText('/new'), checkIsDone: checkIsConversationLeft },
  { name: '/sleep', open: getText('/sleep'), checkIsDone: ({ topic }) => flow.countLogLines(`[sleep] ${getTopicKey(topic)}: asleep`) > 0, confirmLabel: enDict['sleep.sleepButtonLabel'] },
  { name: '/quit', open: getText('/quit'), checkIsDone: checkIsConversationLeft },
  {
    name: 'leaving the folder',
    open: async ({ topic }) => {
      const driver = flow.createDriver(topic.threadId);
      const newest = flow.getNewestMessageId(topic);
      flow.fakeTelegram.pushOperatorMessage(topic.threadId, '/bind');
      return getTap(await driver.waitForMessage('the folders', (message) => message.message_id > newest && driver.getKeyboardData(message).flat().includes(bindLeaveCurrentCallback)), bindLeaveCurrentCallback);
    },
    checkIsDone: checkIsConversationLeft,
  },
  {
    name: 'a pick in /sessions',
    prepare: async (topic, label) => {
      await flow.ask(topic, `${label}-EARLIER hello`, 'idle');
      const earlierId = readSessionId(topic);
      flow.fakeTelegram.pushOperatorMessage(topic.threadId, '/new');
      await flow.waitFor('another conversation', () => ![undefined, null, earlierId].includes(readSessionId(topic)));
    },
    open: async ({ topic, label }) => {
      const driver = flow.createDriver(topic.threadId);
      const newest = flow.getNewestMessageId(topic);
      flow.fakeTelegram.pushOperatorMessage(topic.threadId, '/sessions');
      const list = await driver.waitForMessage('the conversations', (message) => message.message_id > newest && driver.getKeyboardData(message).flat().includes('resume_1'));
      const [{ sessionId: earlierId }] = flow.listArrivals(`${label}-EARLIER`);
      const listed = flow.getStore('idle').sessions.filter((session) => session.directory.endsWith(`/${topic.folder}`) && session.archived === undefined);
      assert.equal(listed.length, 2);
      // The newest conversation is listed first.
      assert.equal(listed[0].id, earlierId);
      return getTap(list, 'resume_1');
    },
    checkIsDone: checkIsConversationLeft,
  },
  {
    name: 'a move to Claude Code',
    open: async ({ topic }) => {
      const driver = flow.createDriver(topic.threadId);
      const question = await driver.sendAndAwaitReply('/claude', 'Switch this topic from OpenCode to');
      return getTap(question, driver.getButtonData(question, enDict['handover.continueButton']));
    },
    checkIsDone: ({ topic }) => (flow.readState().agents?.[getTopicKey(topic)]?.name ?? '').startsWith('claude'),
  },
  {
    name: 'a new message',
    open: async ({ topic, label }) => () => { flow.fakeTelegram.pushOperatorMessage(topic.threadId, `${label}-OTHER stop that, do this instead`); },
    checkIsDone: ({ label }) => flow.listArrivals(`${label}-OTHER`).length > 0,
    isWaitKept: true,
  },
];

let topicCount = 0;
const topics: MoveTopic[] = [];
function addTopic(): MoveTopic {
  topicCount += 1;
  const topic = { threadId: 400 + topicCount, folder: `ocv2-go-on-${topicCount}` };
  topics.push(topic);
  return topic;
}

// Each act's topics: the first two for right after the sign-in, the third for before it.
const actTopics = new Map(acts.map((act) => [act, [addTopic(), addTopic(), addTopic()]]));
const signInTopic = addTopic();
const modelTopic = addTopic();
const severalTopics = [addTopic(), addTopic(), addTopic(), addTopic()];
const backgroundTopic = addTopic();
const compactTopic = addTopic();
const personTopic = addTopic();
const limitTopic = addTopic();
const flow = new OpenCodeV2MoveFlow('charness-ocv2goon-', topics);

const signOut = () => flow.fake.signIns.removeLogins(flow.getDataHome('idle'), 'openai');
const checkIsWaiting = (topic: MoveTopic) => (flow.readState().openCodeSignInWaits ?? []).some((wait) => wait.key === getTopicKey(topic));
const getButtons = (message: FakeTelegramMessage) => flow.fakeTelegram.getMessage(message.message_id)?.reply_markup?.inline_keyboard ?? [];
const getMessageText = (message: FakeTelegramMessage) => flow.fakeTelegram.getMessage(message.message_id)?.text ?? '';
const countResumingLines = ({ topic, notice }: Pick<WaitingTopic, 'topic' | 'notice'>) => flow.createDriver(topic.threadId).listMessages().filter((message) => message.message_id > notice.message_id && message.text === resumingLine).length;
/** What the bot sent by itself to go on: «continue», or the message it held back. */
const countGoneOn = ({ topic, stop, label }: WaitingTopic) => (stop === 'held' ? flow.listArrivals(`${label}-STOPPED`).length : countNudges(topic));
/** In any conversation of the topic: a command may have begun another. */
function countNudges(topic: MoveTopic): number {
  const sessionIds = flow.getStore('idle').sessions.filter((session) => session.directory.endsWith(`/${topic.folder}`)).map((session) => session.id);
  return flow.listArrivals(continueNudge).filter((arrival) => sessionIds.includes(arrival.sessionId)).length;
}

/** The topic has a conversation on «Idle», which is signed in now. */
async function openTopicOnIdle(topic: MoveTopic, label: string, prepare?: Act['prepare']): Promise<string> {
  const driver = await flow.openTopic(topic);
  await driver.sendAndAwaitReply('/accounts use Idle', 'OpenCode account for this topic: Idle');
  await prepare?.(topic, label);
  return flow.ask(topic, `${label}-FIRST hello`, 'idle');
}

/** Topics that work on «Idle» lose its sign-in, each stopped its own way. */
async function stopTopics(stops: ReadonlyArray<{ topic: MoveTopic; stop: Stop }>, name: string, prepare?: Act['prepare']): Promise<WaitingTopic[]> {
  if (flow.fake.signIns.listLogins(flow.getDataHome('idle')).length === 0) flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
  const working: Array<Omit<WaitingTopic, 'notice'>> = [];
  for (const { topic, stop } of stops) {
    const label = `${name}-${topic.threadId}`;
    const sessionId = await openTopicOnIdle(topic, label, prepare);
    if (stop === 'refused') await flow.beginTurn(topic.threadId, `${label}-STOPPED work`);
    working.push({ topic, stop, label, sessionId });
  }
  signOut();
  const waiting: WaitingTopic[] = [];
  for (const work of working) {
    const notice = await flow.awaitSignInNotice(work.topic, () => (work.stop === 'refused'
      ? flow.endTurn(work.sessionId, 'failed', { type: 'provider.auth', message: 'Request failed: 401' })
      : flow.fakeTelegram.pushOperatorMessage(work.topic.threadId, `${work.label}-STOPPED work`)));
    await flow.waitFor('the wait', () => checkIsWaiting(work.topic));
    assert.ok(getMessageText(notice).includes(promiseLine), notice.text);
    waiting.push({ ...work, notice });
  }
  return waiting;
}

/** Holds the answer to the next «↻ Resuming…» of each topic; resolves the release. */
function holdResumingLines(waiting: readonly WaitingTopic[]): () => void {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  for (const { topic } of waiting) {
    flow.fakeTelegram.holdNextResponse('sendMessage', released, (payload) => payload.message_thread_id === topic.threadId && payload.text === resumingLine);
  }
  return release;
}

/** The topic may have gone on ahead of the act: an act that would cut the turn asks first. */
async function confirmWhenAsked(wait: WaitingTopic, { confirmLabel, checkIsDone }: Act): Promise<void> {
  if (confirmLabel === undefined) return;
  const driver = flow.createDriver(wait.topic.threadId);
  const findQuestion = () => driver.listMessages().find((message) => message.message_id > wait.notice.message_id && driver.getKeyboardLabels(message).flat().includes(confirmLabel));
  await flow.waitFor('the question or the act', () => checkIsDone(wait) || findQuestion() !== undefined);
  const question = findQuestion();
  if (question !== undefined) await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, confirmLabel));
}

async function checkIsReached(check: () => boolean): Promise<boolean> {
  const deadline = Date.now() + actTimeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, pollMs));
  return check();
}

/** What the bot had under way is out ahead of a later command's answer in the topic. */
async function awaitBarrier({ topic }: Pick<WaitingTopic, 'topic'>): Promise<void> {
  await flow.createDriver(topic.threadId).sendAndAwaitReply('/version', 'Charness');
  await flow.createDriver(signInTopic.threadId).sendAndAwaitReply('/version', 'Charness');
}

describe('OpenCode 2 topics go on after a sign-in: built charness, fake Bot API, a stand-in server per store', () => {
  before(async () => {
    await flow.setUpAccounts();
    await flow.boot();
    flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
    await openTopicOnIdle(signInTopic, 'SIGNER');
  });

  after(() => flow.tearDown());

  for (const act of acts) {
    const [refusedTopic, heldTopic, earlyTopic] = actTopics.get(act) ?? [];

    it(`${act.name} right after the sign-in: the bot sends nothing of its own any more`, async () => {
      const waiting = await stopTopics([{ topic: refusedTopic, stop: 'refused' }, { topic: heldTopic, stop: 'held' }], 'AFTER', act.prepare);
      const performs = [];
      for (const wait of waiting) performs.push(await act.open(wait));
      const release = holdResumingLines(waiting);
      await flow.signInByKey(signInTopic);
      await flow.waitFor('both topics to be told', () => waiting.every((wait) => countResumingLines(wait) === 1));
      for (const perform of performs) perform();
      await Promise.all(waiting.map((wait) => checkIsReached(() => act.checkIsDone(wait))));
      const goneOnBefore = waiting.map(countGoneOn);
      release();
      for (const wait of waiting) {
        await confirmWhenAsked(wait, act);
        await flow.waitFor(`${act.name} to take effect`, () => act.checkIsDone(wait));
      }
      for (const wait of waiting) await awaitBarrier(wait);
      // A message brings the one held back ahead of it along.
      const goneOn = waiting.map(countGoneOn);
      assert.deepEqual(goneOn, goneOnBefore, 'gone on after the act: the refused turn, the held message');
      assert.deepEqual(waiting.map(countResumingLines), goneOn, 'told to resume, and resumed');
      for (const wait of waiting) await flow.waitFor('the button to go', () => getButtons(wait.notice).length === 0);
    });

    if (act.isWaitKept) continue;
    it(`${act.name} before the sign-in: the notice loses its button and its promise, and the sign-in sends nothing`, async () => {
      const [wait] = await stopTopics([{ topic: earlyTopic, stop: 'refused' }], 'BEFORE', act.prepare);
      const perform = await act.open(wait);
      perform();
      await flow.waitFor(`${act.name} to take effect`, () => act.checkIsDone(wait) && !checkIsWaiting(earlyTopic));
      await assertWaitIsOver(wait);
    });
  }

  it('another provider\'s model before the sign-in: the notice loses its button and its promise, and the sign-in sends nothing', async () => {
    const [wait] = await stopTopics([{ topic: modelTopic, stop: 'refused' }], 'MODEL');
    await flow.createDriver(modelTopic.threadId).sendAndAwaitReply(`/model ${keylessModel.providerID}/${keylessModel.id}`, keylessModel.id);
    await assertWaitIsOver(wait);
  });

  it('several topics wait and one is quit as they are told to resume: the others go on, each once', async () => {
    const waiting = await stopTopics(severalTopics.map((topic, index) => ({ topic, stop: index % 2 === 0 ? 'refused' : 'held' })), 'SEVERAL');
    const [quit, ...others] = waiting;
    const release = holdResumingLines(waiting);
    await flow.signInByKey(signInTopic);
    await flow.waitFor('all of them to be told', () => waiting.every((wait) => countResumingLines(wait) === 1));
    flow.fakeTelegram.pushOperatorMessage(quit.topic.threadId, '/quit');
    await flow.waitFor('the topic to be quit', () => checkIsConversationLeft(quit));
    const goneOnBefore = countGoneOn(quit);
    release();
    await flow.waitFor('the others to go on', () => others.every((wait) => countGoneOn(wait) > 0));
    for (const wait of waiting) await awaitBarrier(wait);
    assert.deepEqual(waiting.map(countGoneOn), [goneOnBefore, 1, 1, 1]);
    assert.deepEqual(waiting.map(countResumingLines), [goneOnBefore, 1, 1, 1]);
  });

  it('a command left running in the background does not keep the topic from going on, and runs on', async () => {
    const [wait] = await stopTopics([{ topic: backgroundTopic, stop: 'refused' }], 'BACKGROUND');
    const store = flow.getStore('idle');
    const job = { id: 'job_dev', sessionID: wait.sessionId, kind: 'shell', status: 'running', command: 'npm run dev' } as const;
    store.jobs.push({ ...job });
    store.emit('experimental.job.updated', { info: { ...job, time: { started: Date.now() } } });
    await flow.signInByKey(signInTopic);
    await flow.waitFor('the agent to be told to continue', () => countGoneOn(wait) === 1);
    await flow.answer(backgroundTopic, wait.sessionId, [continueNudge]);
    assert.equal(countResumingLines(wait), 1);
    assert.deepEqual(store.jobs.map(({ id, status }) => [id, status]), [[job.id, 'running']]);
    await flow.waitFor('the button to go', () => getButtons(wait.notice).length === 0);
    assert.equal(checkIsWaiting(backgroundTopic), false);
  });

  it('only a /compact is refused: nothing is promised and nothing goes on; a message held back later is, and it goes', async () => {
    flow.fake.signIns.addLogin(flow.getDataHome('idle'), 'openai');
    const sessionId = await openTopicOnIdle(compactTopic, 'COMPACT');
    signOut();
    const refuseCompaction = () => flow.awaitSignInNotice(compactTopic, () => flow.fakeTelegram.pushOperatorMessage(compactTopic.threadId, '/compact'));
    const notice = await refuseCompaction();
    await flow.waitFor('the wait', () => checkIsWaiting(compactTopic));
    assert.ok(!flow.createDriver(compactTopic.threadId).listMessages().some((message) => message.text === enDict['compact.started']), 'no start is told of a compaction that does not run');
    assert.ok(!getMessageText(notice).includes(promiseLine), notice.text);
    const wait: WaitingTopic = { topic: compactTopic, stop: 'held', label: 'COMPACT', sessionId, notice };
    await flow.signInByKey(signInTopic);
    await awaitBarrier(wait);
    assert.deepEqual([countResumingLines(wait), countNudges(compactTopic)], [0, 0]);
    await flow.waitFor('the button to go', () => getButtons(notice).length === 0);

    signOut();
    const second = await refuseCompaction();
    flow.fakeTelegram.pushOperatorMessage(compactTopic.threadId, 'COMPACT-STOPPED work');
    await flow.waitFor('the promise', () => getMessageText(second).includes(promiseLine));
    assert.equal(getButtons(second).flat()[0]?.text, signInButton, 'the button stays');
    await flow.signInByKey(signInTopic);
    await flow.waitFor('the message', () => countGoneOn(wait) === 1);
    // The line goes through the queue of the bot's posts, so it may come after the message.
    await flow.waitFor('the topic to be told', () => countResumingLines({ topic: compactTopic, notice: second }) === 1);
  });

  it('a message written while the sign-in is being confirmed is the topic at work: nothing is added to its turn', async () => {
    const [wait] = await stopTopics([{ topic: personTopic, stop: 'refused' }], 'PERSON');
    let release = (): void => undefined;
    flow.fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { release = resolve; }), (payload) => payload.message_thread_id === signInTopic.threadId && `${payload.text}`.includes('· API key'));
    await flow.signInByKey(signInTopic);
    const sessionId = await flow.beginTurn(personTopic.threadId, 'PERSON-OTHER stop that, do this instead');
    release();
    await flow.waitFor('the sign-in to be noted', () => !checkIsWaitingForSignIn(personTopic));
    // Answered through the bot's own tool: no text of the agent's.
    flow.callTool(sessionId, 'msg_person', 'charness_send_messages_to_user', { messages: ['Done.'] });
    await flow.endTurn(sessionId);
    await assertNothingAdded(wait);
  });

  it('a turn meets a usage limit after the sign-in: the topic waits for the limit\'s end, and nothing is sent into that wait', async () => {
    const [wait] = await stopTopics([{ topic: limitTopic, stop: 'refused' }], 'LIMIT');
    // Nobody wrote for it: a scheduled run, say.
    flow.startTurn(wait.sessionId);
    await flow.signInByKey(signInTopic);
    await flow.waitFor('the sign-in to be noted', () => !checkIsWaitingForSignIn(limitTopic));
    await flow.endTurn(wait.sessionId, 'failed', usedUpQuota);
    await flow.createDriver(limitTopic.threadId).waitForMessage('the limit', (message) => message.text.includes('Usage limit reached'));
    await assertNothingAdded(wait);
  });
});

/** Not signed in again yet, as far as the bot has noted. */
function checkIsWaitingForSignIn(topic: MoveTopic): boolean {
  return (flow.readState().openCodeSignInWaits ?? []).some((wait) => wait.key === getTopicKey(topic) && wait.isSignedIn !== true);
}

/** The turn that ran after the sign-in ended the wait. */
async function assertNothingAdded(wait: WaitingTopic): Promise<void> {
  await flow.waitFor('the wait to end', () => !checkIsWaiting(wait.topic));
  await awaitBarrier(wait);
  assert.deepEqual([countNudges(wait.topic), countResumingLines(wait)], [0, 0]);
}

/** The topic was taken elsewhere: its notice says no more than what happened, and a sign-in sends nothing. */
async function assertWaitIsOver(wait: WaitingTopic): Promise<void> {
  await flow.waitFor('the wait to end', () => !checkIsWaiting(wait.topic));
  await flow.waitFor('the button and the promise to go', () => getButtons(wait.notice).length === 0 && !getMessageText(wait.notice).includes(promiseLine));
  await flow.signInByKey(signInTopic);
  await awaitBarrier(wait);
  assert.deepEqual([countGoneOn(wait), countResumingLines(wait)], [0, 0]);
}
