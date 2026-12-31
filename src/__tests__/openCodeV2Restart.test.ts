/**
 * @description An answer of OpenCode 2 the bot's restart cuts in two (TGC-126): the adapter goes on where the topic was shown it last
 * (`utils/shownAnswers.ts`), from the history and from the end of the text still being written, and says none of it twice.
 *
 * A bot that starts listens to the server before it knows whose the events are: what is said in between is told all the same.
 *
 * The whole way, with a real bot: `openCodeV2RecoveryE2e.test.ts`; the real server: `openCodeV2Harness/openCodeV2RestartLive.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missedTextsMax, type AgentTextPosition, type ShownAnswersOfTopic } from '../utils/shownAnswers';
import type { SessionKey } from '../sessionKey';
import {
  adapter, assistant, createAdapter, endTurn, fake, folder, getPosts, getTexts, idle, key, quietMs, reconnectAndSettle, say, seen, sleep, start, startWork, step, store,
  textPart, useOpenCodeV2TurnKit, userMessage, waitUntil,
} from './openCodeE2e/openCodeV2TurnKit';

/** What the bot keeps over its restart; `getPosition` answers `position`. */
function createShown(position: AgentTextPosition | null) {
  const passedOver: AgentTextPosition[] = [];
  const shown: ShownAnswersOfTopic<SessionKey> & { isReleased: boolean } = {
    isReleased: false,
    getPosition: () => position,
    passOver: (_topic, passed) => passedOver.push(passed),
    release: () => {
      shown.isReleased = true;
    },
  };
  return { shown, passedOver };
}

/** The read of the saved session, which a bot that starts makes after it opened the event stream and before it knows the conversation. */
const savedSessionRead = /^GET \/api\/session\/ses_[^/]+$/;

/**
 * A conversation whose turn runs, and a new bot that knows the topic was shown `length` characters of `msg_a1`'s text `ordinal`;
 * `whileTakenUp` happens after it listens to the server and before it knows the conversation.
 */
async function restart(length: number, options: { ordinal?: number; prepare?: (sessionId: string) => void; whileTakenUp?: (sessionId: string) => void } = {}) {
  createAdapter();
  const sessionId = await start();
  await adapter.stopSessionAndWait(key);
  store(sessionId, userMessage('msg_u1', 'work'));
  options.prepare?.(sessionId);
  createAdapter();
  const { shown, passedOver } = createShown({ sessionId, messageId: 'msg_a1', partId: (options.ordinal ?? 0).toString(), length });
  adapter.setShownAnswers(shown);
  const release = options.whileTakenUp ? fake.holdCalls(savedSessionRead) : null;
  const resumed = adapter.resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true });
  if (release) {
    await waitUntil(() => fake.countStreams() === 1, 'the new bot to listen');
    options.whileTakenUp?.(sessionId);
    await sleep(quietMs);
    assert.deepEqual(getTexts(), [], 'precondition: the new bot does not know the conversation yet');
    release();
  }
  await resumed;
  return { sessionId, passedOver };
}

const readRecap = (sessionId: string) => adapter.getReattachRecap(key, folder, sessionId, { sessionId, opencodeMessageId: 'msg_u1' });
const runningTool = { type: 'tool', id: 'call_1', name: 'read', state: { status: 'completed' } };

useOpenCodeV2TurnKit();

test('what ended while the bot was away: the rest of the text the topic has the beginning of, then the others, each in its place', async () => {
  const { sessionId } = await restart(10, {
    ordinal: 1,
    prepare: (id) => store(id, assistant('msg_a0', [textPart('long ago')], 'tool-calls'), assistant('msg_a1', [textPart('shown whole'), runningTool, textPart('the first half'), textPart('and more')], 'tool-calls'), assistant('msg_a2', [textPart('all done')]), idle('msg_end', 'succeeded')),
  });
  await waitUntil(() => seen.outputs.length === 3, 'all of it');
  assert.deepEqual(seen.outputs.map(({ text, meta }) => [text, meta.textShownBefore, meta.isContinuation, meta.position]), [
    ['half', 'the first ', true, { sessionId, messageId: 'msg_a1', partId: '1', length: 14 }],
    ['and more', undefined, true, { sessionId, messageId: 'msg_a1', partId: '2', length: 8 }],
    ['all done', undefined, false, { sessionId, messageId: 'msg_a2', partId: '0', length: 8 }],
  ]);
  const recap = await readRecap(sessionId);
  assert.deepEqual([recap.missedCount, recap.turns, recap.headWatermark?.opencodeMessageId], [0, [], 'msg_a2'], 'no recap of what was just told');
  await reconnectAndSettle(sessionId);
  assert.equal(getTexts().length, 3);
});

test('a text still being written: its next words wait for its end, which brings the rest once; the text after it streams', async () => {
  const { sessionId } = await restart(10, { prepare: (id) => { store(id, assistant('msg_a1', [textPart('the first half a')], null)); fake.activeSessionIds.add(id); } });
  step(sessionId, 'msg_a1', 'session.text.delta', { ordinal: 0, delta: 'nd the rest' });
  await sleep(quietMs);
  assert.deepEqual(getTexts(), []);
  step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'the first half and the rest' });
  await waitUntil(() => seen.outputs.length === 1, 'the rest');
  assert.deepEqual([seen.outputs[0].text, seen.outputs[0].meta.textShownBefore], ['half and the rest', 'the first ']);
  say(sessionId, 'msg_a2', 'next');
  endTurn(sessionId);
  await waitUntil(() => seen.outputs.length === 2, 'the next text');
  assert.deepEqual(getTexts(), ['half and the rest', 'next']);
});

const wholeAnswer = 'the answer';
const listOnce = (sessionId: string) => [['half', { sessionId, messageId: 'msg_a1', partId: '0', length: 14 }], [wholeAnswer, { sessionId, messageId: 'msg_a2', partId: '0', length: wholeAnswer.length }]];
const showFirstHalf = (sessionId: string): void => {
  store(sessionId, assistant('msg_a1', [textPart('the first half')], 'tool-calls'));
  fake.activeSessionIds.add(sessionId);
};
const endAnswer = (sessionId: string): void => {
  store(sessionId, assistant('msg_a2', [textPart(wholeAnswer)]));
  step(sessionId, 'msg_a2', 'session.text.ended', { ordinal: 0, text: wholeAnswer });
};

for (const { name, whileTakenUp, after } of [
  { name: 'the first words of a text, which ends after', whileTakenUp: (id: string) => say(id, 'msg_a2', 'the ans'), after: endAnswer },
  { name: 'a text to its end', whileTakenUp: (id: string) => { say(id, 'msg_a2', wholeAnswer); endAnswer(id); }, after: () => undefined },
]) {
  test(`said while the bot takes the conversation up: ${name} — told whole and once`, async () => {
    const { sessionId } = await restart(10, { prepare: showFirstHalf, whileTakenUp });
    after(sessionId);
    endTurn(sessionId);
    await waitUntil(() => !adapter.checkIsBusy(key), 'the end of the turn');
    await sleep(quietMs);
    assert.deepEqual(seen.outputs.map(({ text, meta }) => [text, meta.position]), listOnce(sessionId));
  });
}

test('the end of that text is missed too, the stream having dropped: the history brings the rest, its late event nothing', async () => {
  const { sessionId } = await restart(10, { prepare: (id) => fake.activeSessionIds.add(id) });
  store(sessionId, assistant('msg_a1', [textPart('the first half')], 'tool-calls'));
  await reconnectAndSettle(sessionId);
  step(sessionId, 'msg_a1', 'session.text.ended', { ordinal: 0, text: 'the first half' });
  await sleep(quietMs);
  assert.deepEqual(getTexts(), ['half']);
});

test('the topic was shown all of it: nothing is said again', async () => {
  const { sessionId } = await restart(14, { prepare: (id) => store(id, assistant('msg_a1', [textPart('the first half')]), idle('msg_end', 'succeeded')) });
  await reconnectAndSettle(sessionId);
  assert.deepEqual(getTexts(), []);
});

test('after a long absence the text the topic has the beginning of is told to its end, and the recap tells of the others', async () => {
  const later = Array.from({ length: missedTextsMax + 1 }, (_unused, index) => assistant(`msg_b${index}`, [textPart(`text ${index}`)], 'tool-calls'));
  const { sessionId, passedOver } = await restart(10, { prepare: (id) => store(id, assistant('msg_a1', [textPart('the first half')], 'tool-calls'), ...later) });
  await sleep(quietMs);
  assert.deepEqual(getTexts(), ['half']);
  assert.deepEqual(passedOver.at(-1), { sessionId, messageId: `msg_b${missedTextsMax}`, partId: '0', length: `text ${missedTextsMax}`.length }, 'the next start does not tell them either');
  const recap = await readRecap(sessionId);
  assert.equal(recap.missedCount, missedTextsMax + 2);
});

test('a prompt makes the topic follow its conversation; a stop sends what was gathering, with its place in the history', async () => {
  createAdapter();
  const { shown, passedOver } = createShown(null);
  adapter.setShownAnswers(shown);
  const sessionId = await startWork();
  assert.deepEqual(passedOver, [{ sessionId, messageId: getPosts(sessionId)[0].id, partId: null, length: 0 }]);
  say(sessionId, 'msg_a1', 'the first ');
  say(sessionId, 'msg_a1', 'words');
  await waitUntil(() => { adapter.flushAllPendingOutput(); return getTexts().join('') === 'the first words'; }, 'the words');
  assert.deepEqual(seen.outputs.at(-1)?.meta.position, { sessionId, messageId: 'msg_a1', partId: '0', length: 15 });
});

test('a conversation a person picks is not gone on in: its last turns are shown instead', async () => {
  createAdapter();
  const sessionId = await start();
  await adapter.stopSessionAndWait(key);
  store(sessionId, userMessage('msg_u1', 'work'), assistant('msg_a1', [textPart('the first half')]), idle('msg_end', 'succeeded'));
  createAdapter();
  const { shown } = createShown({ sessionId, messageId: 'msg_a1', partId: '0', length: 10 });
  adapter.setShownAnswers(shown);
  await adapter.resumeSession(key, folder, sessionId, { isWithRecentContext: true });
  assert.equal(shown.isReleased, true);
  assert.equal(getTexts().length, 1);
  assert.match(getTexts()[0], /the first half/);
});
