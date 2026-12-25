/**
 * @description A turn of a topic of an instance moved to OpenCode 2 that something cuts short, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`). One flow, in order:
 *
 *   boot → two topics, each with a conversation; one has answered and is idle
 *   → the bot restarts in the middle of an answer: nothing is run again, every word reaches the topic once; killed, with the answer
 *     ending and one more written while it is away: both are there once (TGC-126)
 *   → the server restarts in the middle of a turn: the busy topic is told the reply is lost, the idle one nothing; a message
 *     typed meanwhile goes to the same conversation
 *   → the provider refuses a history that ends on the model's turn: one line and the bot's "continue"; the same refusal again
 *     ends in the give-up line, with no third prompt
 *   → a session that takes a message and answers nothing: the message is sent again, then into a fork, then into a new
 *     conversation, then the topic is told
 *   → the same with a fork that fails, and a message sent while it is tried, in a topic of each view: the new conversation gets the
 *     stuck message, the person is told once that the other one is lost, and its request is closed; stuck in its turn, the new one
 *     gives way too, and what is sent on is still the stuck message, never the one told as lost
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { enDict } from '../i18n/en';
import { OpenCodeV2PromptStore } from '../openCodeV2/promptStore';
import { assertOnceSaved, openLimitsBoard, readPersistedState, restartCharnessWithState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import type { IsolatedCharness } from './e2e/isolatedCharness';
import { waitForShownAnswerNoted } from './e2e/shownAnswerFile';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { flowGroup, OpenCodeV2Flow, type FakeTurnError } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const busyThreadId = 191;
const idleThreadId = 192;
const busyFolder = 'ocv2-recovery';
const idleFolder = 'ocv2-idle';
const stuckTopics = [
  { threadId: 193, folder: 'ocv2-stuck-stream', view: 'stream', label: 'STREAM' },
  { threadId: 194, folder: 'ocv2-stuck-answers', view: 'answers', label: 'ANSWERS' },
] as const;
const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2rec-', folders: [busyFolder, idleFolder, ...stuckTopics.map((topic) => topic.folder)] });
const notReadLine = enDict['agent.queued_prompt_dropped_by_command'];
const lostReplyNotice = enDict['openCodeServer.restartedSessionRestoredNotice'];
const tailNotice = enDict['apiRetry.conversationTailNotice'];
const giveUpLine = enDict['apiRetry.giveUp'].replace('{attempts}', '1');
const continueNudge = enDict['apiRetry.continueNudge'];
const modelTurnRefusal: FakeTurnError = { type: 'provider.invalid-request', message: 'Requests ending with a model turn are not supported.', status: 400 };
/** Shorter than the time the bot gathers words before it sends them. */
const unsentWordsMs = 200;
let busy: TopicDriver;
let idle: TopicDriver;
let busySessionId = '';
let idleSessionId = '';

function countPrompts(fragment: string): number {
  return flow.listPrompts().filter((prompt) => prompt.text.includes(fragment)).length;
}

function countInboxReads(sessionId: string): number {
  return flow.fake.requests.filter((request) => request.method === 'GET' && request.path === `/api/session/${sessionId}/inbox`).length;
}

/** The bot's messages in the busy topic that say `fragment`. */
function listAnswers(fragment: string): string[] {
  return busy.listMessages().map((message) => message.text).filter((text) => text.includes(fragment));
}

describe('A cut-short turn on OpenCode 2 end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    busy = flow.createDriver(busyThreadId);
    idle = flow.createDriver(idleThreadId);
  });

  after(() => flow.tearDown());

  it('boots with two conversations, one of which has answered and is idle', async () => {
    await flow.boot();
    for (const [topic, folder] of [[busy, busyFolder], [idle, idleFolder]] as const) {
      await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
      await topic.sendAndAwaitReply('/opencode', 'ready in');
    }
    idleSessionId = await flow.beginTurn(idleThreadId, 'IDLE-1 count the files');
    flow.say(idleSessionId, 'msg_i1', 'Twelve files.');
    await idle.waitForMessage('the idle topic\'s answer', (message) => message.text.includes('Twelve files.'));
    await flow.endTurn(idleSessionId);
  });

  /** The new bot is back at the busy conversation: it has read what ran there. */
  async function comeBack(start: () => Promise<IsolatedCharness>): Promise<void> {
    const inboxReadsBefore = countInboxReads(busySessionId);
    flow.setCharness(await start());
    await flow.waitFor('the new bot to read the conversation', () => countInboxReads(busySessionId) > inboxReadsBefore && flow.fake.countStreams() > 0);
  }

  it('the bot restarts in the middle of an answer: nothing is run again, every word reaches the topic once, in one message (TGC-126)', async () => {
    busySessionId = await flow.beginTurn(busyThreadId, 'WORK-1 write the parser');
    flow.say(busySessionId, 'msg_b1', 'The parser ');
    await busy.waitForMessage('the first words', (message) => message.text.includes('The parser'));
    flow.say(busySessionId, 'msg_b1', 'is written ');
    // Heard, and not sent yet.
    await sleep(unsentWordsMs);
    await comeBack(() => restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));

    flow.say(busySessionId, 'msg_b1', 'and tested.');
    flow.endText(busySessionId, 'msg_b1', 'The parser is written and tested.', 'stop');
    await busy.waitForMessage('the answer after the restart', (message) => message.text.includes('and tested.'));
    await flow.endTurn(busySessionId);

    assert.equal(countPrompts('WORK-1'), 1, 'the prompt was not run again');
    assert.deepEqual(flow.listSessionIds(busyFolder), [busySessionId]);
    assert.deepEqual(listAnswers('parser'), ['The parser is written and tested.']);
    assert.ok(!busy.listMessages().some((message) => message.text.includes(lostReplyNotice)), 'a turn that runs on is not told as lost');
  });

  it('the bot is killed, and the answer ends with one more behind it while it is away: both are there once, also after one more start (TGC-126)', async () => {
    await flow.beginTurn(busyThreadId, 'WORK-1b check the parser');
    const shown = 'Checking the brackets ';
    flow.say(busySessionId, 'msg_b1b', shown);
    await busy.waitForMessage('the first words', (message) => message.text.includes(shown));
    await waitForShownAnswerNoted(flow.getCharness(), flow.getLayout(), makeTelegramKey(flowGroup.id, busyThreadId), 'msg_b1b', shown);
    await flow.getCharness().kill();
    const prompt = flow.listPrompts().find((posted) => posted.text.includes('WORK-1b'));
    flow.store(busySessionId, { id: prompt?.id ?? '', type: 'user', text: prompt?.text });
    flow.endText(busySessionId, 'msg_b1b', 'Checking the brackets and the quotes.', 'tool-calls');
    flow.endText(busySessionId, 'msg_b1c', 'The brackets are fine.', 'stop');
    flow.store(busySessionId, { id: 'msg_b1_end', type: 'idle', outcome: 'succeeded' });
    flow.announceTurnEnd(busySessionId, 'succeeded');

    await comeBack(() => startCharnessOnInstance(flow.getLayout(), flow.fakeTelegram));
    await busy.waitForMessage('the answer that came whole', (message) => message.text.includes('The brackets are fine.'));
    await comeBack(() => restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await openLimitsBoard(flow.fakeTelegram, busy, busyThreadId);
    // Texts that come together share a message.
    assert.equal(listAnswers('brackets').join('\n'), 'Checking the brackets and the quotes.\nThe brackets are fine.');
  });

  it('the server restarts in the middle of a turn: the busy topic is told the reply is lost, the idle one nothing', async () => {
    await flow.beginTurn(busyThreadId, 'WORK-2 write the lexer');
    const callsBefore = flow.fakeTelegram.calls.length;
    const inboxReadsBefore = countInboxReads(idleSessionId);
    // A restarted server runs nothing, and the stream to the old one ends.
    flow.fake.activeSessionIds.clear();
    flow.fake.dropStreams();
    // Typed while the server is away: it waits for the reconnect and goes to the same conversation.
    assert.equal(await flow.sendPrompt(busyThreadId, 'WORK-3 and then the tests'), busySessionId);
    await busy.waitForMessage('the lost-reply notice', (message) => message.text.includes(lostReplyNotice));
    flow.deliver(busySessionId, 'WORK-3');
    flow.say(busySessionId, 'msg_b3', 'Writing the tests.');
    await busy.waitForMessage('the answer of the waiting message', (message) => message.text.includes('Writing the tests.'));
    await flow.endTurn(busySessionId);
    await flow.waitFor('the idle conversation to be read again', () => countInboxReads(idleSessionId) > inboxReadsBefore);
    await openLimitsBoard(flow.fakeTelegram, idle, idleThreadId);

    // Counted in what the topic shows: a repeated line is added to the message of the first.
    assert.equal(busy.listMessages().map((message) => message.text).join('\n').split(lostReplyNotice).length - 1, 1, 'told once');
    assert.deepEqual(flow.listSentLines(idleThreadId, callsBefore), [], 'the idle topic is told nothing');
    assert.equal(countPrompts('WORK-2'), 1, 'the cut turn is not run again by itself');
  });

  it('a refusal of a history that ends on the model\'s turn: one line and the bot\'s "continue"', async () => {
    await flow.beginTurn(busyThreadId, 'WORK-4 summarise the module');
    const callsBefore = flow.fakeTelegram.calls.length;
    await flow.endTurn(busySessionId, 'failed', modelTurnRefusal);
    await flow.waitFor('the "continue" to reach the conversation', () => countPrompts(continueNudge) === 1);

    const nudge = flow.listPrompts().find((prompt) => prompt.text.includes(continueNudge));
    assert.equal(nudge?.sessionId, busySessionId);
    await busy.waitForMessage('the line', (message) => message.text === tailNotice);
    assert.deepEqual(flow.listSentLines(busyThreadId, callsBefore), [tailNotice], 'no raw provider text beside it');
  });

  it('the same refusal again ends in the give-up line, with no third prompt', async () => {
    flow.deliver(busySessionId, continueNudge);
    const callsBefore = flow.fakeTelegram.calls.length;
    await flow.endTurn(busySessionId, 'failed', modelTurnRefusal);
    await busy.waitForMessage('the give-up line', (message) => message.text === giveUpLine);
    await openLimitsBoard(flow.fakeTelegram, busy, busyThreadId);

    assert.deepEqual(flow.listSentLines(busyThreadId, callsBefore), [giveUpLine]);
    assert.equal(countPrompts(continueNudge), 1);
  });

  it('a session that answers nothing: the message goes again, then into a fork, then into a new conversation, then the topic is told', async () => {
    const sessionIds = [await flow.beginTurn(idleThreadId, 'SILENT-1 are you there')];
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      // Taken in, and the turn ends with no step of the model's.
      await flow.endTurn(sessionIds[sessionIds.length - 1]);
      await flow.waitFor(`attempt ${attempt} to reach a conversation`, () => countPrompts('SILENT-1') === attempt);
      const prompt = flow.listPrompts().filter((candidate) => candidate.text.includes('SILENT-1'))[attempt - 1];
      sessionIds.push(prompt.sessionId);
      flow.deliver(prompt.sessionId, 'SILENT-1');
    }
    await flow.endTurn(sessionIds[3]);
    await idle.waitForMessage('the line that nothing answers', (message) => message.text.includes(enDict['agent.no_response']));

    const [first, again, forked, restarted] = sessionIds;
    assert.equal(first, idleSessionId);
    assert.equal(again, first, 'the first try is in the same conversation');
    assert.ok(flow.fake.requests.some((request) => request.method === 'POST' && request.path === `/api/session/${first}/fork`));
    assert.equal(new Set([first, forked, restarted]).size, 3, 'then a fork, then a new conversation');
    assert.equal(countPrompts('SILENT-1'), 4, 'and no fifth try');
    const shown = idle.listMessages().map((message) => message.text).join('\n');
    for (const line of [enDict['agent.session_recovering'], enDict['agent.session_restarting']]) assert.ok(shown.includes(line), line);
  });

  for (const { threadId, folder, view, label } of stuckTopics) {
    it(`a stuck conversation whose fork fails, the topic showing ${view}: a message sent meanwhile is told as lost, once`, async () => {
      const topicKey = `${flowGroup.id}:${threadId}`;
      flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
        state.topicChoices = { ...state.topicChoices, [topicKey]: { view } };
      }));
      const topic = flow.createDriver(threadId);
      await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
      await topic.sendAndAwaitReply('/opencode', 'ready in');
      const stuckId = await flow.beginTurn(threadId, `${label}-1 are you there`);
      await flow.endTurn(stuckId);
      await flow.waitFor('the message to be sent again', () => countPrompts(`${label}-1`) === 2);
      flow.deliver(stuckId, `${label}-1`);

      const goOnWithFork = flow.fake.holdForks();
      const repairFork = flow.fake.failCalls(/\/fork$/, 500);
      try {
        await flow.endTurn(stuckId);
        await flow.waitFor('the fork to be tried', () => flow.fake.requests.some((request) => request.path === `/api/session/${stuckId}/fork`));
        flow.fakeTelegram.pushOperatorMessage(threadId, `${label}-2 and this`);
        const promptStore = new OpenCodeV2PromptStore(flow.getLayout().dataDir);
        const key = { platform: 'telegram', space: flowGroup.id.toString(), thread: threadId.toString() } as const;
        await flow.waitFor('the message to be taken in by the bot', () => promptStore.load(key).records.some((record) => record.text.includes(`${label}-2`)));
        const countToldLost = () => topic.listMessages().filter((message) => message.text === notReadLine).length;
        assert.equal(countToldLost(), 0);
        goOnWithFork();
        await flow.waitFor('the stuck message to reach a new conversation', () => flow.listPrompts().some((prompt) => prompt.sessionId !== stuckId && prompt.text.includes(`${label}-1`)));
        await flow.waitFor('the line about the lost message', () => countToldLost() === 1);
        await topic.sendAndAwaitReply('/version', 'Charness');
        assert.equal(countToldLost(), 1);
      } finally {
        goOnWithFork();
        repairFork();
      }
      const [freshId] = flow.listSessionIds(folder).filter((sessionId) => sessionId !== stuckId);
      assert.deepEqual(flow.listPrompts().filter((prompt) => prompt.sessionId === freshId).map((prompt) => prompt.text.includes(`${label}-1`)), [true], 'the lost message is not in it');
      await assertOnceSaved(() => assert.deepEqual(
        Object.values(readPersistedState(flow.getLayout()).openRequests ?? {}).filter((request) => request.prompt?.includes(`${label}-2`)),
        [],
        'no request waits for an answer to it',
      ));

      flow.deliver(freshId, `${label}-1`);
      await flow.endTurn(freshId);
      await flow.waitFor('the stuck message to go to one more conversation', () => flow.listPrompts().some((prompt) => ![stuckId, freshId].includes(prompt.sessionId) && prompt.text.includes(`${label}-1`)));
      assert.equal(countPrompts(`${label}-2`), 0, 'told as lost, it is not sent after all');
    });
  }
});
