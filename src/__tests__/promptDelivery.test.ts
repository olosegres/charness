/**
 * @description The "buffer-or-forward" unit (`utils/promptDelivery.ts`) every prompt that may meet a session another caller is
 * starting or stopping goes through — a person's prompts (their buffer step), a scheduled run, the Jira connector's posts, the lost-work
 * post, an API-error retry's "continue" nudge, a move's first prompt. Load-bearing: the prompt is routed at the moment of its write —
 * BUFFERED behind an open window (a direct forward would hit an adapter that is not there yet and be lost), replayed in order, and NEVER
 * left in a window that closed while its caller awaited (it is forwarded, or the sleeping conversation woken for it); the "queued"
 * notice is a topic message — it must not be sent for a Jira issue (R6).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { keyToString, type SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { makeJiraKey } from '../connectors/jira/sessionKeyCodec';
import { StartupPromptBuffer, type BufferedPromptOutcome, type BufferedPromptSettled } from '../startupPromptBuffer';
import { createArrivingInputs } from '../utils/arrivingInputs';
import { getFunctionBody } from './botSource';
import { bufferedPromptDroppedError, deliverLatePrompt, deliverPromptOrBuffer, deliverPromptToSession, getLatePromptRoute, noSessionForPostError, waitForPromptInSession, type LatePromptDeliveryPorts, type LatePromptOutcome, type PromptDeliveryDeps, type PromptDeliveryOptions } from '../utils/promptDelivery';

const topicKey: SessionKey = makeTelegramKey(-1001234567890, 42);
const issueKey: SessionKey = makeJiraKey('PROJ-7');

/** Close the startup window the way a successful start does; what reached the session, in order. */
async function replayTexts(buffer: StartupPromptBuffer, key: SessionKey): Promise<string[]> {
  const texts: string[] = [];
  await buffer.replayPrompts(keyToString(key), { isSessionActive: true, forward: async (text) => { texts.push(text); } });
  return texts;
}

let startupBuffer: StartupPromptBuffer;
let forwarded: Array<{ key: SessionKey; text: string }>;
let announced: SessionKey[];
/** What the delivery did besides forwarding, in order: `wake`, `reportNoSession(<alreadyTold>)`. */
let steps: string[];
/** Where the bot's forward puts a prompt (`forwardPromptToAgent`); only a prompt that waited for an adopt replay can come out as anything but `forwarded`. */
let forwardOutcome: LatePromptOutcome;
/** Whether the conversation's session is live at the moment of the write. */
let isSessionActive: boolean;
/** Whether a wake brings a session up (`wakeSleepingSessionForPrompt`). */
let isWakeOk: boolean;
/** Whether the wake found the conversation ended by a release while it waited in the queue. */
let isWakeEnded: boolean;
/** Whether a command ends or replaces the conversation now (`ConversationEndings.checkIsRefusingMessages`). */
let isRefusingMessages: boolean;
let deps: PromptDeliveryDeps;

beforeEach(() => {
  startupBuffer = new StartupPromptBuffer();
  forwarded = [];
  announced = [];
  steps = [];
  forwardOutcome = 'forwarded';
  isSessionActive = true;
  isWakeOk = true;
  isWakeEnded = false;
  isRefusingMessages = false;
  deps = {
    startupBuffer,
    forwardPrompt: async (key, text) => {
      forwarded.push({ key, text });
      return forwardOutcome;
    },
    checkIsSessionActive: () => isSessionActive,
    wakeSession: async (_key, options) => {
      steps.push(options.isPersonInput === true ? 'wake' : 'wake(bot)');
      // A wake that works brings the session up.
      if (isWakeOk) isSessionActive = true;
      return { isAwake: isWakeOk, isFailureTold: false, ...(isWakeEnded ? { isEnded: true } : {}) };
    },
    checkIsRefusingMessages: () => isRefusingMessages,
    reportNoSession: async (_key, isAlreadyTold) => { steps.push(`reportNoSession(${isAlreadyTold})`); },
    reportRefused: async (_key, options) => { steps.push(`reportRefused(${options.isPersonInput === true ? 'person' : 'bot'})`); },
    announceQueued: async (key) => { announced.push(key); },
  };
});

/** Where `text` stands in a function's source; missing, it fails the test. */
function indexIn(body: string, text: string): number {
  const index = body.indexOf(text);
  assert.ok(index >= 0, `missing: ${text}`);
  return index;
}

describe('deliverPromptOrBuffer: what a buffered prompt keeps', () => {
  it('the options travel with a buffered prompt to its replay — the accounts note\'s carrier flag, and the lost-work note\'s optional wording (review 14 #3) — and a prompt without them replays without them', async () => {
    startupBuffer.markStarting(keyToString(topicKey));
    await deliverPromptOrBuffer(deps, topicKey, 'a person\'s message', undefined, { isPersonInput: true, isAccountsNoteCarrier: true });
    await deliverPromptOrBuffer(deps, topicKey, 'a tracker fire', undefined, { isAccountsNoteCarrier: true, lostWorkTelling: 'runHeader' });
    await deliverPromptOrBuffer(deps, topicKey, 'a retry nudge');
    const replayed: Array<[string, PromptDeliveryOptions]> = [];
    await startupBuffer.replayPrompts(keyToString(topicKey), { isSessionActive: true, forward: async (text, options) => { replayed.push([text, options]); } });
    assert.deepEqual(replayed, [
      ['a person\'s message', { isPersonInput: true, isAccountsNoteCarrier: true }],
      ['a tracker fire', { isAccountsNoteCarrier: true, lostWorkTelling: 'runHeader' }],
      ['a retry nudge', {}],
    ]);
  });

  it('a bot post\'s wait for a command stays with the post\'s own routing and never travels into the buffer: its replay writes it at once, with the rest of the window, instead of holding the replay for a command (mini-review of round 28, #1)', async () => {
    startupBuffer.markStarting(keyToString(topicKey));
    const waits: string[] = [];
    const waitBeforeRoute = async (): Promise<void> => { waits.push('waited'); };
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'a scheduled run', undefined, { isAccountsNoteCarrier: true, waitBeforeRoute }), 'buffered');
    assert.deepEqual(waits, ['waited'], 'its own routing waited');
    const replayed: Array<[string, PromptDeliveryOptions]> = [];
    await startupBuffer.replayPrompts(keyToString(topicKey), { isSessionActive: true, forward: async (text, options) => { replayed.push([text, options]); } });
    assert.deepEqual(replayed, [['a scheduled run', { isAccountsNoteCarrier: true }]], 'the buffer kept no wait');
  });

  it('forwarded at once, the options reach the forward as they are', async () => {
    const seen: Array<{ isAccountsNoteCarrier?: boolean }> = [];
    await deliverPromptOrBuffer({ ...deps, forwardPrompt: async (_key, _text, options) => { seen.push(options); return 'forwarded'; } }, topicKey, 'hi', undefined, { isAccountsNoteCarrier: true });
    assert.deepEqual(seen, [{ isAccountsNoteCarrier: true }]);
  });
});

describe('deliverPromptOrBuffer', () => {
  it('forwards at once to a live session with no window open — nothing buffered, nothing announced, nothing woken', async () => {
    const delivery = await deliverPromptOrBuffer(deps, topicKey, 'hello');

    assert.equal(delivery, 'forwarded');
    assert.deepEqual(forwarded, [{ key: topicKey, text: 'hello' }]);
    assert.deepEqual(announced, []);
    assert.deepEqual(steps, []);
    assert.deepEqual(await replayTexts(startupBuffer, topicKey), []);
  });

  it('a forward that finds no session (the prompt waited for a bot restart\'s replay) reads as noSession, so the caller opens no turn for it', async () => {
    forwardOutcome = 'noSession';

    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'hello'), 'noSession');
    assert.equal(await deliverPromptOrBuffer(deps, issueKey, 'the nudge'), 'noSession', 'whatever the platform');
  });

  it('a forward that routed the prompt behind a stop window itself still reads as forwarded: no settle callback was registered for that buffer', async () => {
    forwardOutcome = 'buffered';

    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'hello'), 'forwarded');
  });

  it('a prompt buffered for a starting session never reads as noSession — the forward is not reached', async () => {
    forwardOutcome = 'noSession';
    startupBuffer.markStarting(keyToString(topicKey));

    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'hello'), 'buffered');
    assert.deepEqual(forwarded, []);
  });

  it('buffers for a starting session instead of forwarding — it replays in arrival order once the session is up', async () => {
    startupBuffer.markStarting(keyToString(topicKey));

    const first = await deliverPromptOrBuffer(deps, topicKey, 'first');
    await deliverPromptOrBuffer(deps, topicKey, 'second');

    assert.equal(first, 'buffered');
    assert.deepEqual(forwarded, [], 'a direct forward would reach an adapter that is not there yet');
    assert.deepEqual(await replayTexts(startupBuffer, topicKey), ['first', 'second']);
  });

  it('a stop\'s window that closed after the caller read it open never keeps the prompt: the sleeping conversation is woken and the prompt forwarded — nothing is left in the buffer (review 18 #1)', async () => {
    const outcomes: BufferedPromptOutcome[] = [];
    const threadId = keyToString(topicKey);
    startupBuffer.markStarting(threadId);
    assert.equal(startupBuffer.checkIsStarting(threadId), true, 'the caller read the window open when the prompt arrived');
    // During the caller's awaits (its request opened, a file downloaded) the stop ends: the process is gone.
    startupBuffer.closeWindow(threadId);
    isSessionActive = false;

    const delivery = await deliverPromptOrBuffer(deps, topicKey, 'a file sent while the process stopped', (outcome) => outcomes.push(outcome));

    assert.equal(delivery, 'forwarded');
    assert.deepEqual(steps, ['wake(bot)']);
    assert.deepEqual(forwarded, [{ key: topicKey, text: 'a file sent while the process stopped' }]);
    assert.equal(startupBuffer.checkHasPrompts(threadId), false, 'not orphaned in a buffer nobody replays');
    assert.equal(startupBuffer.checkIsAnyPending(), false);
    assert.deepEqual(outcomes, [], 'forwarded: no buffered wait to settle');
    assert.deepEqual(announced, [], 'no «queued» notice for a window that is gone');
  });

  it('the wake is told whose prompt it is: a bot-made prompt that finds the conversation asleep never wakes it as a person\'s start (S3)', async () => {
    isSessionActive = false;
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'a scheduled run'), 'forwarded');
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'typed by a person', undefined, { isPersonInput: true }), 'forwarded');
    assert.deepEqual(steps, ['wake(bot)']);
    isSessionActive = false;
    steps.length = 0;
    await deliverPromptOrBuffer(deps, topicKey, 'typed by a person', undefined, { isPersonInput: true });
    assert.deepEqual(steps, ['wake'], 'a person\'s prompt: the person\'s wake');
  });

  it('a start\'s window whose replay already ran when the prompt is written: forwarded to the session it brought up, not added behind the replay (review 18 #1)', async () => {
    const threadId = keyToString(topicKey);
    startupBuffer.markStarting(threadId);
    await replayTexts(startupBuffer, topicKey);

    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'typed during the boot, written after it'), 'forwarded');
    assert.deepEqual(forwarded, [{ key: topicKey, text: 'typed during the boot, written after it' }]);
    assert.deepEqual(steps, [], 'the session is up: nothing to wake');
    assert.equal(startupBuffer.checkHasPrompts(threadId), false);
  });

  it('no window and nothing to wake: noSession, and the miss is reported with the prompt\'s own options', async () => {
    isSessionActive = false;
    isWakeOk = false;
    const reported: Array<[boolean, PromptDeliveryOptions]> = [];

    const delivery = await deliverPromptOrBuffer({ ...deps, reportNoSession: async (_key, isAlreadyTold, options) => { reported.push([isAlreadyTold, options]); } }, topicKey, 'hello', undefined, { isPersonInput: true });

    assert.equal(delivery, 'noSession');
    assert.deepEqual(forwarded, [], 'a forward would show the topic working over a dropped text');
    assert.deepEqual(reported, [[false, { isPersonInput: true }]]);
  });

  it('a buffer that refuses a prompt in the tick its window read open is a bug: the delivery throws instead of losing the prompt without a word (review 20 nit 5)', async () => {
    const refusingBuffer: PromptDeliveryDeps['startupBuffer'] = { checkIsStarting: () => true, addPrompt: () => 'refused' };

    await assert.rejects(deliverPromptOrBuffer({ ...deps, startupBuffer: refusingBuffer }, topicKey, 'hello'), /refused a prompt in the tick its window read open/);
    assert.deepEqual(forwarded, []);
    assert.deepEqual(announced, []);
  });

  it('a first buffered prompt resolves `buffered` without waiting for its «queued» notice: its caller watches the turn before any replay can write the prompt (review 20 #2)', async () => {
    const threadId = keyToString(topicKey);
    const order: string[] = [];
    let finishNotice: () => void = () => {};
    const notice = new Promise<void>((resolve) => { finishNotice = resolve; });
    startupBuffer.markStarting(threadId);

    const delivery = deliverPromptOrBuffer({ ...deps, announceQueued: () => notice }, topicKey, 'the first message of the window').then((result) => {
      // The caller's next step: `settleTopicRequestAfterDelivery` watches the request's turn.
      order.push(`tracked (${result})`);
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The paced notice is still on its way when the start ends and its replay writes the prompt.
    await startupBuffer.replayPrompts(threadId, { isSessionActive: true, forward: async (text) => { order.push(`replayed: ${text}`); } });
    finishNotice();
    assert.equal(await delivery, 'buffered');
    assert.deepEqual(order, ['tracked (buffered)', 'replayed: the first message of the window'], 'watched before its replay, whatever the notice takes');
  });

  it('tells a buffered prompt\'s caller how the wait ended: replayed once the session is up, dropped when the start fails', async () => {
    const outcomes: BufferedPromptOutcome[] = [];
    startupBuffer.markStarting(keyToString(topicKey));
    await deliverPromptOrBuffer(deps, topicKey, 'replayed one', (outcome) => outcomes.push(outcome));
    assert.equal(outcomes.length, 0, 'not before the window ends');
    await replayTexts(startupBuffer, topicKey);
    assert.deepEqual(outcomes, ['replayed']);

    startupBuffer.markStarting(keyToString(topicKey));
    await deliverPromptOrBuffer(deps, topicKey, 'dropped one', (outcome) => outcomes.push(outcome));
    startupBuffer.discardPrompts(keyToString(topicKey));
    assert.deepEqual(outcomes, ['replayed', 'dropped']);
  });

  it('a "queued" notice that fails is logged; the prompt is still buffered and its caller still hears how the wait ends', async () => {
    const outcomes: BufferedPromptOutcome[] = [];
    startupBuffer.markStarting(keyToString(topicKey));
    const logged = mock.method(console, 'error', () => {});
    let delivery: Awaited<ReturnType<typeof deliverPromptOrBuffer>>;
    try {
      delivery = await deliverPromptOrBuffer(
        { ...deps, announceQueued: async () => { throw new Error('notice failed'); } },
        topicKey,
        'the nudge',
        (outcome) => outcomes.push(outcome),
      );
      // Not awaited by the delivery: its failure is logged once it lands.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(logged.mock.calls.length, 1);
    } finally {
      logged.mock.restore();
    }
    assert.equal(delivery, 'buffered', 'the notice is not the delivery');
    assert.deepEqual(await replayTexts(startupBuffer, topicKey), ['the nudge']);
    assert.deepEqual(outcomes, ['replayed']);
  });

  it('a prompt forwarded at once has no wait to tell about: the callback is not called', async () => {
    const outcomes: BufferedPromptOutcome[] = [];
    await deliverPromptOrBuffer(deps, topicKey, 'now', (outcome) => outcomes.push(outcome));
    assert.equal(outcomes.length, 0);
  });

  it('tells a Telegram topic once per startup window that the prompt is queued', async () => {
    startupBuffer.markStarting(keyToString(topicKey));

    await deliverPromptOrBuffer(deps, topicKey, 'first');
    await deliverPromptOrBuffer(deps, topicKey, 'second');
    assert.deepEqual(announced, [topicKey]);

    await replayTexts(startupBuffer, topicKey);
    startupBuffer.markStarting(keyToString(topicKey));
    await deliverPromptOrBuffer(deps, topicKey, 'next window');
    assert.deepEqual(announced, [topicKey, topicKey], 'a new startup window announces again');
  });

  it('buffers a Jira issue\'s prompt without the topic notice — an issue has no topic to say it in (R6)', async () => {
    startupBuffer.markStarting(keyToString(issueKey));

    await deliverPromptOrBuffer(deps, issueKey, 'the nudge');

    assert.deepEqual(announced, []);
    assert.deepEqual(forwarded, []);
    assert.deepEqual(await replayTexts(startupBuffer, issueKey), ['the nudge'], 'it is still buffered, not dropped');
  });

  it('forwards a Jira issue\'s prompt to a session that is up', async () => {
    await deliverPromptOrBuffer(deps, issueKey, 'the nudge');

    assert.deepEqual(forwarded, [{ key: issueKey, text: 'the nudge' }]);
  });
});

describe('deliverPromptOrBuffer while a command ends or replaces the conversation (review 25 #1, #2)', () => {
  it('a message its sender was told to send again when the bot stopped is not told as refused too (TGC-145)', async () => {
    isRefusingMessages = true;
    const inputs = createArrivingInputs<string>({ waitLimitMs: 1000 });
    await inputs.track({ key: 'topic', kind: 'text', messageId: 7 }, async (arrival) => {
      inputs.close();
      assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'hello', undefined, { isPersonInput: true, arrival }), 'noSession');
    });
    assert.deepEqual(steps, []);
  });

  it('a person\'s prompt is refused ahead of everything — even an open window: nothing buffered, forwarded or woken, and the person told the ending command\'s line', async () => {
    isRefusingMessages = true;
    startupBuffer.markStarting(keyToString(topicKey));
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'hello', undefined, { isPersonInput: true }), 'noSession');
    assert.deepEqual(steps, ['reportRefused(person)']);
    assert.deepEqual(forwarded, []);
    assert.equal(startupBuffer.checkHasPrompts(keyToString(topicKey)), false, 'never waits in the window of what the command starts');
  });

  it('a bot-made prompt is not refused: the move\'s own first prompt, a fire, a «continue» go their usual way and are settled by their callers', async () => {
    isRefusingMessages = true;
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'the bridge'), 'forwarded');
    assert.deepEqual(forwarded.map((entry) => entry.text), ['the bridge']);
    startupBuffer.markStarting(keyToString(topicKey));
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'a fire'), 'buffered');
    assert.deepEqual(steps, []);
  });

  it('a wake that found the conversation released while it waited in the queue: nothing is forwarded; a person told the ending command\'s line, a bot prompt\'s miss reported as no session', async () => {
    isSessionActive = false;
    isWakeOk = false;
    isWakeEnded = true;
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'hello', undefined, { isPersonInput: true }), 'noSession');
    assert.deepEqual(steps, ['wake', 'reportRefused(person)']);
    steps = [];
    assert.equal(await deliverPromptOrBuffer(deps, topicKey, 'a fire'), 'noSession');
    assert.deepEqual(steps, ['wake(bot)', 'reportRefused(bot)']);
    assert.deepEqual(forwarded, []);
  });
});

describe('the bot buffers a prompt for a starting session through it, in one place', () => {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const getBody = (start: string, end: string): string => botSource.slice(botSource.indexOf(start), botSource.indexOf(end));

  it('there is no second copy of the buffer-and-announce logic', () => {
    assert.doesNotMatch(botSource, /startupPromptBuffer\.addPrompt\(/);
    assert.equal(botSource.match(/agent\.queued_starting/g)?.length, 1, 'the notice is built in one place');
  });

  it('every person prompt — text, voice, a file, an album, `/schedule` — is routed at its write, through one helper: nothing hands the delivery a window read before an await (review 18 #1)', () => {
    // A prompt that arrived in a window only takes the route that does not look at a pending question; its write is routed later.
    assert.match(botSource, /await deliverPromptDuringStartup\(key, text, \{ source: 'text'/);
    assert.match(botSource, /await deliverPromptDuringStartup\(key, transcript, \{ source: 'voice'/);
    assert.match(getBody('async function deliverPromptDuringStartup(', 'async function deliverActivePrompt('), /notePersonActivity\(key\);\n\s*await deliverPromptByState\(key, text, intake, sentAtMs, messageContext, false, arrival\);\n\}/);
    for (const call of [
      "await deliverPromptByState(key, wrappedPrompt, { source: 'schedule', requesterId: getTopicRequesterId(ctx.from) }, undefined, undefined, false, arrival);",
      "deliverPromptByState(key, promptText, { source: 'album', requesterId, files }, undefined, messageContext, false, arrival));",
      "await deliverPromptByState(key, promptText, { source: 'file', requesterId: getTopicRequesterId(ctx.from), files }, undefined, messageContext, false, arrival);",
    ]) assert.ok(botSource.includes(call), call);
    // The helper opens the request first and routes the write after it, by what the session is then.
    assert.match(
      getBody('async function deliverPromptByState(', 'function deliverPersonPromptAtWrite('),
      /return deliverPersonPromptInRequest\(key, text, intake, messageContext, \(opening\) => deliverPersonPromptAtWrite\(key, text, \{ opening, sentAtMs, messageContext, isAccountsNoteCarrier: intake !== null, shellInput: getShellInput\(text, intake, messageContext\), isTapped, arrival \}\), arrival\);/,
    );
    assert.match(
      getBody('async function deliverPersonPromptInRequest(', 'function deliverPersonPromptAtWrite('),
      /const opening = await openTopicRequest\(key, text, intake, messageContext, \(requestId\) => \{[^]*?\}\);\n\s*const outcome = await deliver\(opening\);\n\s*await settleTopicRequestAfterDelivery\(key, opening, outcome\);\n\s*return outcome;/,
      'opened first, the write routed after it, by what the session is then',
    );
    // No delivery is given a window state at all; the one stale read the file path had is gone (its gate reads the window itself).
    assert.doesNotMatch(botSource, /deliverPromptOrBuffer\([^;]*checkIsStarting/);
    assert.doesNotMatch(botSource, /deliverPromptOrBuffer\([^;]*`,\s*(?:true|false|isStarting),/);
    assert.doesNotMatch(botSource, /const isStarting = /);
    assert.ok(getBody('function deliverPromptOrBuffer(', 'const albumCollector = ').includes('return deliverPromptWithDeps(promptDeliveryDeps, key, promptText, onBufferedSettled, options);'));
  });

  it('a person\'s prompt is written by what the session is at the write: buffered behind a window, forwarded to a live session, a sleeping one woken', () => {
    // The race the re-ask flow hit: a tap read a live process, the idle stop ran during the tap's awaits, and the label
    // was forwarded to a session that was gone — dropped. The behaviour is `deliverLatePrompt`'s (below) and the e2e's.
    const atWrite = getBody('function deliverPersonPromptAtWrite(', 'function createPersonBufferedSettle(');
    assert.ok(atWrite.includes('return deliverLatePrompt({'));
    assert.ok(atWrite.includes('checkIsWindowOpen: () => startupPromptBuffer.checkIsStarting(keyToString(key)) && !openCodeForAllTopics.checkIsMoving(key),'));
    assert.ok(atWrite.includes('checkIsSessionActive: () => checkIsTakingPrompts(key),'), 'the adapter the topic runs NOW (`checkIsAcceptingInput` reads it at the call)');
    assert.ok(atWrite.includes('const bufferedText = `${requestHeader}${getPromptWithMessageContext(text, messageContext)}`;'), 'buffered with its header and context folded in');
    assert.ok(atWrite.includes('await deliverPromptOrBuffer(key, bufferedText, createPersonBufferedSettle(key, requestId, arrival), { isPersonInput: true, isMidTurnAnswerWatched, isAccountsNoteCarrier, shellInput, arrival });'), 'a dropped one is told about and closes its request');
    assert.ok(atWrite.includes('forward: () => forwardPromptToAgent(key, getThreadAdapter(key), text, sentAtMs, { messageContext, requestHeader, requestId, isPersonInput: true, isMidTurnAnswerWatched, isAccountsNoteCarrier, shellInput, isTapped, arrival }),'), 'the forward\'s own outcome is the answer');
    // The mid-turn answer watch is decided here, where the request is known, and both paths carry the one decision.
    assert.ok(atWrite.includes('const isMidTurnAnswerWatched = checkIsMidTurnAnswerWatched({ isPersonInput: true, requestId }, state.getDisplayPrefs(key).view);'));
    assert.match(atWrite, /if \(!isAlreadyTold\) await replyToThread\(key, t\('agent\.no_session'\)\);\n\s*\},/, 'the topic is told once');
    assert.ok(atWrite.includes("wake: () => wakeSleepingSessionForPrompt(key, undefined, 'person', !isTapped, { arrival, requestId }),"), 'the wake says whether its start already posted why it failed');
    // Settled by the caller for every outcome; ahead of a line that no agent took it, here as well (`arrivingInputs.test.ts`).
    assert.doesNotMatch(atWrite, /closeRequest|trackTopicRequestTurn/, 'the request is closed or tracked in one place');
    assert.equal(atWrite.match(/settleTopicRequestAfterDelivery/g)?.length, 1);
    // The free text that cancels a pending question is written the same way: the SIGINT ended the turn, and a per-turn stop may follow.
    const cancel = getBody('async function cancelPendingQuestionAndForward(', 'async function applyQuestionAnswer(');
    assert.ok(cancel.includes('return deliverPersonPromptAtWrite(key, text, { opening, sentAtMs, messageContext, isAccountsNoteCarrier, arrival });'));
    assert.doesNotMatch(cancel, /forwardPromptToAgent\(/);
  });

  it('the delivery ports read the session at the write and return where the prompt went, with no wrapper that throws the answer away', () => {
    assert.ok(botSource.includes('forwardPrompt: (key, text, options) => forwardPromptToAgent(key, getThreadAdapter(key), text, undefined, { isPersonInput: options.isPersonInput, isMidTurnAnswerWatched: options.isMidTurnAnswerWatched, isAccountsNoteCarrier: options.isAccountsNoteCarrier, lostWorkTelling: options.lostWorkTelling, waitBeforeRoute: options.waitBeforeRoute, shellInput: options.shellInput, arrival: options.arrival, keptPrompt: options.keptPrompt }),'), 'a buffered person\'s prompt keeps its mid-turn watch decision');
    assert.ok(botSource.includes('checkIsSessionActive: (key) => checkIsTakingPrompts(key),'));
    assert.match(botSource, /wakeSession: \(key, options\) => \(checkIsTelegramKey\(key\)\n\s*\? wakeSleepingSessionForPrompt\(key, undefined, options\.isPersonInput === true \? 'person' : 'bot', options\.isPersonInput === true, \{ arrival: options\.arrival \}\)\n\s*: wakeSleepingSessionForPrompt\(key, async \(notice\) => \{ console\.log\(`\[promptDelivery\] \$\{keyToString\(key\)\}: \$\{notice\}`\); \}, options\.isPersonInput === true \? 'person' : 'bot'\)\),/, 'a tracker conversation\'s resume notice is logged, never sent to Telegram; only a person\'s prompt wakes as a person\'s start (S3)');
    assert.match(getBody('async function wakeSleepingSessionForPrompt(', 'async function replayBufferedPrompts('), /return origin === 'person' \? ensureAgentSessionForWordsNow\(key\) : ensureAgentSessionNow\(key, \{\}\);/, 'a bot prompt\'s wake is the plain ensure');
    // A session post whose prompt found no session and nothing to wake is a failed post (its caller retries it), never one that reads as written.
    // Both go through `deliverPromptToSession`, whose rule (`noSession` fails the post) is unit-tested in its own block below.
    for (const name of ['createSessionPostDeps', 'createLostWorkPostDeps']) {
      assert.match(getBody(`function ${name}(`, name === 'createSessionPostDeps' ? 'async function forwardScheduledRun(' : 'function handleAgentError('), /deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(/, name);
    }
    assert.match(botSource, /if \(options\.isPersonInput === true && options\.keptPrompt === undefined && !isAlreadyTold\) await replyToThread\(key, t\('agent\.no_session'\)\);/, 'only a person\'s own prompt is told about in the topic');
    assert.ok(botSource.includes('const outcome = await forwardPromptToAgent(key, adapter, prompt, undefined, options);'), 'a buffered prompt is replayed with the options it was buffered with');
    assert.doesNotMatch(botSource, /forwardPrompt: async \(key, text\) => \{ await forwardPromptToAgent/);
    assert.match(getBody('async function cancelPendingQuestionAndForward(', 'async function applyQuestionAnswer('), /\): Promise<LatePromptOutcome> \{/);
  });

  it('a scheduled run\'s two forwards fail when their prompt found no session, like every session post: the run records the error, and a check\'s lost failure wake clears its flag (review 21 #2)', () => {
    const ridingFire = getBody('async function forwardScheduledRun(', 'async function forwardTopicSchedulerRequestRun(');
    // Through `deliverPromptToSession`, whose rule (`noSession` fails the post) is unit-tested in its own block below.
    assert.match(ridingFire, /const written = await deliverHeldOrWrittenPost\(\(\) => deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(key, text, onBufferedSettled, \{ isAccountsNoteCarrier: true, lostWorkTelling, keptPrompt \}, headerRequest, \{ kind: 'scheduler' \}\)\)\);\n\s*if \(written === 'held'\) return 'held';/, 'a fire riding a request (held at its last check by a task pause: no watch, S4b)');
    assert.ok(ridingFire.indexOf('deliverPromptToSession(') < ridingFire.indexOf('trackForwardedTurn'), 'it fails before any watch is made');
    const openingFire = getBody('async function forwardTopicSchedulerRequestRun(', 'function wireScheduler(');
    assert.match(openingFire, /if \(delivery === 'noSession'\) throw new Error\(noSessionForPostError\);/, 'a fire that opens the scheduler\'s request');
    assert.ok(
      openingFire.indexOf('await settleTopicRequestAfterDelivery(key, { ...opening, isScheduledRun: true }, delivery);') < openingFire.indexOf('throw new Error(noSessionForPostError)'),
      'the scheduler\'s request nobody was told about is closed first, then the fire fails',
    );
    // A post that rejects — its write failed, or an adopt replay's re-route buffered the prompt and its window dropped it — closes the
    // request it opened too (review 2 of t80, #1); one a command closed (the header's own) is closed already.
    assert.match(
      openingFire,
      /\} catch \(error\) \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(error instanceof PromptHeldError\) \{\n\s*if \(keptPrompt !== undefined\) await settleTopicRequestAfterDelivery\(key, opening, 'noSession'\);\n\s*return 'held';\n\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*if \(!\(error instanceof ScheduledRunTargetClosedError\)\) await settleTopicRequestAfterDelivery\(key, opening, 'noSession'\);\n\s*throw error;\n\s*\}/,
      'a rejected post closes the scheduler\'s request, then fails',
    );
  });

  it('the engine\'s wake, the answer-tail reminder and the replay\'s write fail when their prompt found no session: no watch for a turn that never started, no «replayed» for a prompt no agent got (review 21, own pass)', () => {
    const wake = getBody('async function forwardRequestWakeUp(', 'async function remindAnswerTail(');
    assert.match(wake, /const outcome = await forwardPromptToAgent\(key, getThreadAdapter\(key\), message\.text, undefined, \{/);
    assert.match(wake, /if \(outcome === 'noSession'\) throw new Error\(noSessionForPostError\);/, 'a wake that reached no session is a failed wake (R28 retry, the backstop, or `wakeFailed`), never tracked');
    const tail = getBody('async function remindAnswerTail(', 'const probeThreadTurn =');
    assert.match(tail, /return \(await forwardPromptToAgent\(key, getThreadAdapter\(key\), text, undefined, \{ isRequestReminder: true \}\)\) !== 'noSession';/, 'the answer tail reads as not reached');
    const replay = getBody('async function replayBufferedPrompts(', 'async function forwardPromptToLiveAgent(');
    // A prompt a task pause holds at the replay is kept for the resume (S4b) and settles `replayed`: it is not lost with the window.
    assert.match(replay, /forward: async \(prompt, options\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(options\.isPauseResume !== true && taskPause\?\.checkIsHolding\(key\) === true && limitHeldPrompts\.holdPrompt\(key, prompt, undefined, \{ kind: 'prompt' \}\)\) \{\n\s*console\.log\([^\n]*\n\s*return;\n\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*if \(checkHasTopicSwitched\(key, options\.arrival\)\) throw new Error\(noSessionForPostError\);\n\s*const outcome = await forwardPromptToAgent\(key, adapter, prompt, undefined, options\);\n(?:\s*\/\/[^\n]*\n)*\s*if \(outcome === 'noSession'\) throw new Error\(noSessionForPostError\);\n\s*\},/, 'the buffer settles it `dropped`');
  });

  it('a request is settled by where its prompt went: tracked, or closed when no session was left to take it', () => {
    // The behaviour is `requests/topicRequestSettle.ts`'s (`topicRequestSettle.test.ts`): a prompt that found no session (it waited for
    // a bot restart's replay; the person was told) must not leave a request open, or the wake-up engine prods the agent later for a
    // turn that never started. Here: the bot wires the engine and the ledger into it, and every site settles through it.
    assert.match(botSource, /const \{ settleAfterDelivery: settleTopicRequestAfterDelivery \} = createTopicRequestSettler\(\{/);
    assert.ok(botSource.includes("await requestWakeUpEngine?.trackForwardedTurn(key, requestId, { isRequestPrompt: true, isScheduledRun });"), 'the engine watches the turn as a request prompt — a scheduled run\'s when the opening says so');
    assert.ok(botSource.includes("await topicRequestLedger?.closeRequest(requestId, 'cancelled');"), 'the ledger closes the request as cancelled');
    // Every site that opens a request and hands its prompt on settles it through the helper — the turn is never tracked directly.
    assert.doesNotMatch(botSource, /trackTopicRequestTurn/);
    assert.ok(botSource.includes('await deliverPersonPromptInRequest(key, text, intake, messageContext, (opening) => cancelPendingQuestionAndForward(key, adapter, text, sentAtMs, messageContext, opening, intake !== null, arrival), arrival);'), 'free text that cancels a pending question');
    assert.equal(botSource.match(/await settleTopicRequestAfterDelivery\(key, opening, /g)?.length, 4, 'the person\'s one helper (the question-cancelling text goes through it too), and the scheduler\'s request whose prompt a window dropped whose post rejected, or whose run, kept already, is held once more');
    // The scheduler's request a fire opened settles the same way, as that fire's scheduled run (`src/requests/README.md` § Scheduled
    // runs); a session post waits for the buffered prompt's replay as well (it must not count a prompt that never arrived): `buffered.settle`.
    assert.match(
      getBody('async function forwardTopicSchedulerRequestRun(', 'function wireScheduler('),
      /delivery = await deliverPostPrompt\(key, `\$\{opening\.header\}\$\{text\}`, buffered\.settle, \{ isAccountsNoteCarrier: true, keptPrompt \}, headerRequest, \{ kind: 'scheduler' \}\);\n\s*\} catch \(error\) \{\n(?:[^\n]*\n)*?\s*throw error;\n\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*if \(delivery === 'buffered' && \(await buffered\.getOutcome\(\)\) === 'dropped'\) \{\n\s*await settleTopicRequestAfterDelivery\(key, opening, 'noSession'\);\n\s*throw new Error\(bufferedPromptDroppedError\);\n\s*\}\n\s*await settleTopicRequestAfterDelivery\(key, \{ \.\.\.opening, isScheduledRun: true \}, delivery\);/,
      'watched only once its prompt reached the session; a dropped one closes the scheduler\'s request (review 20 #1)',
    );
    assert.equal(botSource.match(/await settleTopicRequestAfterDelivery\(key, \{ \.\.\.opening, isScheduledRun: true \}, /g)?.length, 1, 'only the scheduler\'s request');
  });
});

describe('a startup window\'s prompts on every way out of it (review 19 #1)', () => {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const getBody = (start: string, end: string): string => botSource.slice(botSource.indexOf(start), botSource.indexOf(end));

  it('a failed resume keeps its window and what it holds: a fresh start that follows takes it over, a way that starts nothing discards it', () => {
    const resume = getBody('async function resumeSleepingSession(', 'function wakeSleepingSession(');
    assert.doesNotMatch(resume, /discardPrompts/, 'the resume drops nothing itself');
    assert.ok(resume.indexOf('if (!adapter.checkIsActive(key)) return refusedResume;') > 0 && resume.indexOf('if (!adapter.checkIsActive(key)) return refusedResume;') < resume.indexOf('void replayBufferedPrompts(key);'), 'a resume that did not come up replays nothing (a replay into a dead session drops every prompt)');
    const ensure = getBody('async function bringAgentSessionUp(', 'function getResumableSessionId(');
    const resumeCase = ensure.slice(ensure.indexOf("case 'resume': {"), ensure.indexOf("case 'start': {"));
    assert.match(resumeCase, /if \(failureAction === 'reportUnavailable'\) \{\n\s*startupPromptBuffer\.discardPrompts\(keyToString\(key\)\);/);
    assert.match(resumeCase, /if \(failureAction === 'fail'\) \{\n\s*startupPromptBuffer\.discardPrompts\(keyToString\(key\)\);/);
    assert.equal(resumeCase.match(/discardPrompts\(/g)?.length, 2, 'the fresh start is not preceded by a discard: its replay writes the people\'s prompts the resume held');
    assert.match(resumeCase, /startupPromptBuffer\.discardBotPrompts\(keyToString\(key\)\);\n[^\n]*\n\s*const lost = takeBackReplacedConversationMessages\(key, getThreadAdapter\(key\), listOpenRequestIds\(key\)\);\n\s*if \(lost\.isMessageLost\) await closeLostMessages\(key, lost\.lostRequestIds\);\n\s*const startMessage = await startAgentSession\(key, options\.args, options\.claimArgs\);/, 'what the bot made for the lost conversation is dropped first, for its caller to post again, and a person\'s message that waited in it is told');
    const start = getBody('async function startAgentSession(', 'function getAgentStartFailureText(');
    assert.match(start, /if \(!workDirDecision\.ok\) \{\n(?:\s*\/\/[^\n]*\n)*\s*startupPromptBuffer\.discardPrompts\(kStr\);\n\s*return workDirDecision\.message;/, 'a start that cannot run discards the window it was to take over');
    assert.equal(start.match(/startupPromptBuffer\.discardPrompts\(kStr\);/g)?.length, 2, 'that, and the start that threw');
  });

  it('an idle stop\'s held prompts go to the resume whatever the stop\'s end — also when it threw — and a conversation released during the stop starts nothing for them (review 19 nit 3)', () => {
    const suspend = getBody('async function suspendThreadSession(', 'const autoStopUnsupportedLoggedKeys');
    assert.match(suspend, /\} finally \{\n\s*if \(!isPromptWindowHeld\) \{\n\s*startupPromptBuffer\.closeWindow\(kStr\);\n(?:\s*\/\/[^\n]*\n)*\s*await resumeForHeldPrompts\(key\);\n\s*\}\n\s*\}\n\s*\}\);/, 'inside the stop\'s own transition, in the finally of the stop (review 20 nit 3) — unless `/sleep` holds the window itself');
    // `/sleep` holds the prompts for ALL of it and replays them once its second sweep is in the note, as the conversation's next transition.
    const sleep = getBody('async function putTopicToSleep(', 'async function runTopicSleep(');
    assert.ok(sleep.indexOf('startupPromptBuffer.markStarting(kStr);') >= 0 && sleep.indexOf('startupPromptBuffer.markStarting(kStr);') < sleep.indexOf('await runTopicSleep(key, isWindowOwned);'), '/sleep opens the window before its first step');
    assert.match(sleep, /\} finally \{[^]*startupPromptBuffer\.closeWindow\(kStr\);[^]*void sessionTransitions\.run\(kStr, \(\) => resumeForHeldPrompts\(key\)\)/, 'and replays after its last, in a transition of its own (not nested: `/sleep` runs in none)');
    assert.match(getBody('async function runTopicSleep(', '/** @description What the sweeps of one `/sleep` did'), /await suspendThreadSession\(key, \{ isForced: true, isPromptWindowHeld \}\);/, 'its stop leaves the window to it');
    // A start or resume under way is over before `/sleep` reads the topic and again before it opens its window, so the window is its own and a
    // turn the start's replay began reads as running (mini-review 2, warning 1).
    assert.ok(sleep.indexOf('await waitForQueuedSessionTransitions(key);') >= 0 && sleep.indexOf('await waitForQueuedSessionTransitions(key);') < sleep.indexOf('startupPromptBuffer.markStarting(kStr);'), '/sleep waits out the queued transitions before its window');
    const read = getBody('async function readSleepTopic(', 'async function removeScheduleForSleep(');
    assert.ok(read.indexOf('await waitForQueuedSessionTransitions(key);') >= 0 && read.indexOf('await waitForQueuedSessionTransitions(key);') < read.indexOf('const schedules = await readSleepSchedulePlan(key);'), 'and before it reads the topic');
    // ONE reading of «a turn runs» for the question and for the sleep's last look before its window (mini-review 3 minor 1, mini-review 4
    // warning 1): a busy process, or a start's replay still writing.
    assert.match(getBody('function checkIsSleepTurnRunning(', '/** @description What `/sleep` reads of a topic'), /\{\n\s*const adapter = getThreadAdapter\(key\);\n\s*return \(adapter\.checkIsActive\(key\) && adapter\.checkIsBusy\?\.\(key\) === true\) \|\| startupPromptBuffer\.checkIsReplaying\(keyToString\(key\)\);\n\}/);
    assert.match(read, /isTurnRunning: checkIsSleepTurnRunning\(key\),/, 'the question reads it');
    assert.equal(botSource.match(/checkIsSleepTurnRunning\(key\)/g)?.length, 2, 'the question and the sleep, nowhere written out again');
    assert.ok(sleep.indexOf('if (checkIsSleepTurnRunning(key) && !options.isTurnAccepted) {') >= 0 && sleep.indexOf('if (checkIsSleepTurnRunning(key) && !options.isTurnAccepted) {') < sleep.indexOf('startupPromptBuffer.markStarting(kStr);'), 'the sleep reads it before its window, in the same tick');
    assert.match(getBody('function waitForQueuedSessionTransitions(', '/** Topics a `/sleep` runs in'), /return sessionTransitions\.run\(keyToString\(key\), async \(\) => \{\}\);/);
    assert.match(suspend, /\} finally \{\n(?:\s*\/\/[^\n]*\n)*\s*rearmThreadIdleTimer\(key\);\n\s*\}\n\}/);
    const resume = getBody('async function resumeForHeldPrompts(', 'const autoStopUnsupportedLoggedKeys');
    assert.match(resume, /if \(!startupPromptBuffer\.checkHasPrompts\(kStr\)\) return;\n\s*if \(conversationEndings\.checkIsEnding\(kStr\) \|\| !checkHasConversationToGoOnWith\(key\)\) \{\n[^]*?startupPromptBuffer\.discardPrompts\(kStr\);\n\s*return;\n\s*\}\n\s*const ensured = await ensureAgentSessionNow\(key, \{\}\)\.catch\(/, 'the transition\'s own ensure: the queued one would wait for itself');
  });

  it('every start or resume a command makes runs as the conversation\'s one transition, so none shares a startup window with an ensure or a stop (review 20 nit 3)', () => {
    assert.match(getBody('function runCommandSessionTransition<TResult>(', 'async function waitForPendingRespawn('), /return runAheadOfKeptPrompts\(key, \(\) => sessionTransitions\.run\(keyToString\(key\), async \(\) => \{\n\s*await waitForPendingRespawn\(key\);\n\s*return transition\(\);\n\s*\}\)\);/);
    const fresh = getBody("command('new', async", '//  /whoami /version /help /status');
    assert.match(fresh, /conversationEndings\.hold\(key\)\.run\(async \(\) => \{\n\s*await releaseThreadSession\(key\);\n\s*await applyPersonStartAccountChoice\(key\);\n\s*return startAgentSession\(key\);\n\s*\}\)/, '/new (queued by its hold, below); a person\'s start chooses its account with places after the release (S3)');
    assert.match(getBody('async function handleAgentStart(', 'function handleStartCommand('), /started = await runCommandSessionTransition\(key, async \(\) => \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(getThreadAdapter\(key\)\.checkIsActive\(key\)\) return getRunningAgentStartOutcome\(key, text\);\n\s*await applyPersonStartAccountChoice\(key\);\n\s*const message = await startAgentSession\(key, freshStartText, claimText\);\n[^]*?\n\s*\}\);/, 'a first /claude or /opencode, finding a session another trigger started meanwhile; a person\'s start chooses its account with places (S3)');
    const wedge = getBody('async function handleNoResponseWithLocale(', '/**\n * @description Surface a logged-out');
    assert.equal(wedge.match(/await runCommandSessionTransition\(key, (?:async \(\) => \{|\(\) => restartStuckConversation\(key, replayPrompt!, tier\)\);)/g)?.length, 2, 'the wedge recovery\'s fork and restart');
    assert.equal(wedge.match(/(?:return|=>) restartStuckConversation\(key, replayPrompt!, tier\)/g)?.length, 2, 'a fork that failed and the last tier start the blank conversation inside it');
    assert.equal(wedge.match(/startAgentSession\(/g)?.length, 1);
    assert.ok(wedge.indexOf('takeBackReplacedConversationMessages(') < wedge.indexOf('await releaseThreadSession(key);'), 'what goes with the old conversation is read before the release drops it');
    assert.match(getBody('async function applyClaudeBackendSwitch(', 'async function switchClaudeBackendNow('), /return runCommandSessionTransition\(key, \(\) => switchClaudeBackendNow\(key, target, label\)\);/, '/claude_mode');
    const switchNow = getBody('async function switchClaudeBackendNow(', 'const claudeMode = createClaudeMode(');
    assert.ok(switchNow.includes('if ((await resumeSleepingSession(key, sessionId, { isWithRecentContext: true })) === null) {'), 'its resume opens a window, as a wake\'s does');
    assert.match(switchNow, /startupPromptBuffer\.discardBotPrompts\(keyToString\(key\)\);\n\s*\}\n\s*const msg = await startAgentSession\(key\);/, 'the fresh start takes the failed resume\'s window over');
    assert.doesNotMatch(switchNow, /\.resumeSession\(/, 'no resume without a window');
    assert.match(getBody('async function resumeSessionByIndex(', 'async function resumePickedSession('), /\(ending \?\? conversationEndings\.hold\(key\)\)\.run\(\(\) => resumePickedSession\(key, sessionId\)\)/, '/resume\'s pick');
    assert.match(botSource, /const conversationEndings = new ConversationEndings<SessionKey>\(\{ toConversationKey: keyToString, runTransition: runCommandSessionTransition \}\);/, 'which queues them as the one transition');
    // Every start outside the ensure is one of those.
    assert.equal(botSource.match(/startAgentSession\(key(?:, (?:options\.args, options\.claimArgs|freshStartText, claimText))?\)/g)?.length, 6, 'the ensure\'s two, /new, the first /claude, the wedge recovery\'s blank restart, /claude_mode\'s fallback');
  });

  it('every ensure and every command transition waits for a json-stream re-spawn first: none resumes a second process beside the one a model, effort or account change has down (review 21 nit 6)', () => {
    assert.match(getBody('async function waitForPendingRespawn(', 'async function bringAgentSessionUp('), /await getThreadAdapter\(key\)\.waitForRespawn\?\.\(key\);/);
    const ensure = getBody('async function bringAgentSessionUp(', 'function getResumableSessionId(');
    assert.ok(ensure.indexOf('await waitForPendingRespawn(key);') >= 0 && ensure.indexOf('await waitForPendingRespawn(key);') < ensure.indexOf('getEnsureSessionPlan({'), 'before the plan reads whether the session is live');
    assert.match(getBody('function runCommandSessionTransition<TResult>(', 'async function waitForPendingRespawn('), /await waitForPendingRespawn\(key\);\n\s*return transition\(\);/, 'the command\'s start or resume too');
  });

  it('the wake a /model, /effort or /compact makes goes through the queue and decides INSIDE it whether there is a conversation to wake: a stop under way is waited for and the conversation resumed after it, so a model pick is never refused as «no agent» in the seconds after a per-turn answer, and a release queued ahead leaves nothing to wake — no fresh agent for the pick (review 23 nit 3, review 24 nit 2)', () => {
    const wake = getBody('function wakeSleepingSession(', 'async function suspendThreadSession(');
    assert.match(wake, /return sessionTransitions\.run\(keyToString\(key\), async \(\) => \{\n\s*if \(!checkHasConversationToGoOnWith\(key\)\) return null;\n\s*return \(await ensureAgentSessionNow\(key, \{\}\)\)\.message;\n\s*\}\);/, 'the id is read once the transitions ahead are over; the ensure inside is the queue\'s own (the queued one would wait for itself)');
    assert.doesNotMatch(wake.slice(0, wake.indexOf('return sessionTransitions.run(')), /checkHasConversationToGoOnWith|await /, 'nothing is decided ahead of the queue');
    assert.doesNotMatch(wake.slice(wake.indexOf('function wakeSleepingSession(')), /\.checkIsActive\(key\)|isResumeOnly/, 'a process that still looks live while it is stopped is no reason to skip the queue, and a failed resume still starts fresh');
  });

  it('the stop\'s transition waits for a json-stream re-spawn first, and no way out of a stop leaves its held prompts in a closed buffer: a conversation already live gets them replayed (review 22 #1 b, c)', () => {
    const stop = getBody('async function suspendThreadSession(', 'async function resumeForHeldPrompts(');
    const transition = stop.slice(stop.indexOf('await sessionTransitions.run(kStr, async () => {'));
    assert.ok(transition.indexOf('await waitForPendingRespawn(key);') > 0, 'the stop waits for a re-spawn');
    assert.ok(transition.indexOf('await waitForPendingRespawn(key);') < transition.indexOf('adapter.checkIsActive(key)'), 'before it reads whether a process is there to stop');
    const held = getBody('async function resumeForHeldPrompts(', 'const autoStopUnsupportedLoggedKeys');
    assert.match(held, /const ensured = await ensureAgentSessionNow\(key, \{\}\)\.catch\(\(e\) => \{\n[^\n]*\n\s*return null;\n\s*\}\);\n\s*if \(ensured === null\) return;\n(?:\s*\/\/[^\n]*\n)*\s*if \(!startupPromptBuffer\.checkHasPrompts\(kStr\) \|\| startupPromptBuffer\.checkIsStarting\(kStr\)\) return;\n(?:\s*\/\/[^\n]*\n)*\s*if \(ensured\.ok\) void replayBufferedPrompts\(key\);\n(?:\s*\/\/[^\n]*\n)*\s*else startupPromptBuffer\.discardPrompts\(kStr\);/, 'a live conversation the ensure only found ready still gets them — not awaited inside the transition, as a resume\'s replay — and an ensure that failed without a start drops them (review 23 nit 6)');
  });

  it('a release — /quit, leaving the folder, /quitall — a move across backends and a start onto another agent run as the conversation\'s one transition, after a re-spawn, MARKED as ending it: a stop queued ahead drops what it held and starts nothing (review 22 own pass, review 23 #1, nits 2 and 4)', () => {
    const quit = getBody("command(['quit', 'q']", '// ── /sleep');
    assert.ok(quit.indexOf('await conversationEndings.hold(key).run(async () => {') > 0 && quit.indexOf('await conversationEndings.hold(key).run(async () => {') < quit.indexOf('const primaryActive = adapter.checkIsActive(key);'), '/quit reads what runs inside its marked transition');
    assert.ok(quit.indexOf('await state.clearAgentSessionIds(key);') > quit.indexOf('await conversationEndings.hold(key).run('), 'and releases inside it');
    assert.doesNotMatch(quit, /sessionTransitions\.run\(|runCommandSessionTransition\(/, 'no nested queue: it would wait for itself');
    const unbind = getBody('async function unbindThread(', "command('ls', async");
    assert.ok(unbind.indexOf('await ending.run(async () => {') > 0 && unbind.indexOf('await ending.run(async () => {') < unbind.indexOf('if (adapter.checkIsActive(key)) {'), 'leaving the folder, under the tap\'s hold');
    assert.ok(unbind.indexOf('await releaseConversationIds(key);') > unbind.indexOf('await ending.run('));
    assert.match(unbind, /if \(adapter\.stopSessionAndWait\) await adapter\.stopSessionAndWait\(key\);\n\s*else adapter\.stopSession\(key\);/, 'it waits for the exit (review 23 nit 4)');
    const quitAll = getBody("command('quitall'", "command(['quit', 'q']");
    assert.match(quitAll, /await Promise\.all\(conversations\.map\(async \(\{ key: bKey \}\) => \{\n(?:\s*(?!await)[^\n]*;\n)*?\s*cancelEndingConversationRequests\(bKey\);\n\s*const result = await conversationEndings\.hold\(bKey\)\.run\(async \(\) => \{/, '/quitall: each topic marked and queued, side by side (review 23 nit 4)');
    assert.match(quitAll, /const swept = await stopAndWaitAllAdaptersFor\(bKey\);/, 'each waits for its exits');
    assert.match(getBody('async function moveTopicToOtherBackend(', 'async function resumeTopicOnNewSession('), /await ending\.run\(\(\) => switchThreadAdapter\(/, 'a move across backends, under the hold its caller took ahead of the bridge');
    const start = getBody('async function handleAgentStart(', 'function handleStartCommand(');
    assert.match(getBody('function checkIsStartLeavingConversation(', 'function handleStartCommand('), /return previousName !== undefined && !checkIsSameConversationSwitch\(previousName, startAdapterName\);/, 'a start onto another agent or a shell ends the conversation (review 23 nit 2)');
    assert.match(start, /const isLeavingConversation = checkIsStartLeavingConversation\(key, adapterName\);/);
    assert.match(start, /if \(isLeavingConversation\) \{\n\s*const lastPickEnding = await holdForLastPick\(move, ending \?\? conversationEndings\.hold\(key\), \(\) => conversationEndings\.hold\(key\)\);\n[^]*?\n\s*await move\.runSwitch\(async \(\) => \{\n\s*await lastPickEnding\.run\(switchAdapter\);[^}]*\}\);\n\s*\} else \{\n\s*ending\?\.release\(\);\n\s*await runCommandSessionTransition\(key, switchAdapter\);\n\s*\}/, 'its switch queued, held as ending when it leaves the conversation — under the caller\'s hold when it took one');
    const held = getBody('async function resumeForHeldPrompts(', 'const autoStopUnsupportedLoggedKeys');
    assert.match(held, /if \(conversationEndings\.checkIsEnding\(kStr\) \|\| !checkHasConversationToGoOnWith\(key\)\) \{[^]*?startupPromptBuffer\.discardPrompts\(kStr\);\n\s*return;/, 'a stop\'s held prompts: a conversation being ended drops them; no id left is the same drop, as a guard');
    assert.doesNotMatch(held, /released during the stop/, 'no release can happen during a stop any more: it waits behind it');
  });

  it('a topic on a named OpenCode login stays on it: `/opencode` on the running agent answers «already active» before anything rebuilds the record, and every rebuild takes the login from the switch helper (final review, Critical 1)', () => {
    const start = getBody('async function handleAgentStart(', 'function handleStartCommand(');
    const alreadyActive = start.indexOf('const isAgentRunning = getThreadAdapterNameRaw(key) === adapterName && getThreadAdapter(key).checkIsActive(key);');
    assert.match(start, /if \(isAgentRunning\) \{\n\s*ending\?\.release\(\);\n\s*await finishAgentStart\(key, getRunningAgentStartOutcome\(key, text\), startText\);\n\s*return;\n\s*\}[^]*const switchAdapter = /, 'answered there, ahead of the switch');
    assert.ok(alreadyActive > 0 && alreadyActive < start.indexOf('const switchAdapter = ') && alreadyActive < start.indexOf('askBeforeCrossBackendSwitch('), 'checked on the topic\'s current adapter, ahead of the switch');
    const switchBody = getBody('async function switchThreadAdapter(', 'function getStartReadyInfoBlock(');
    assert.match(switchBody, /const openCodeAccount = namedOpenCodeAccount === undefined \? switched\.ids\.openCodeProfileId : namedOpenCodeAccount \?\? undefined;/, 'a caller\'s target wins; else the login the topic keeps or gets back with its parked session');
    assert.doesNotMatch(switchBody, /next\.openCodeProfileId = options\./, 'no path writes the login from the options alone');
    // A login removed since is dropped, whichever way it came (kept, restored from the parked slot, named): checked right before the write.
    const existence = switchBody.indexOf('getOpenCodeProfile(resolveDataDir(), openCodeAccount) !== undefined');
    assert.ok(existence > switchBody.indexOf('const openCodeAccount = ') && existence < switchBody.indexOf('next.openCodeProfileId = openCodeAccount;'), 'a gone login is never written');
    const removal = getBody('async function removeNamedOpenCodeLogin(', 'async function moveTopicOffRemovedOpenCodeLogin(');
    assert.ok(removal.indexOf('if (parked?.openCodeProfileId !== profile.id) continue;') > 0 && removal.indexOf('delete kept.openCodeProfileId;') < removal.indexOf('await removeOpenCodeAccount(profile);'), 'the removal clears the login from parked slots first');
    // `/opencode` back to a parked named login names it in the question and reads the model from its own server.
    assert.match(getBody('async function resolveBackendSwitchTarget(', 'async function askBeforeCrossBackendSwitch('), /const parkedLogin = state\.getParkedSession\(key\)\?\.openCodeProfileId;[^]*getOpenCodeProfileAdapter\(profile\)[^]*account: profile\.id/);
    // A hand-over names a login only when one was picked: a store rung as `null`; `/opencode` names none and gets the parked login back.
    assert.match(getBody('function buildBackendSwitchTargetOfRung(', 'async function announceOpenCodeMoveCancelled('), /return \{ \.\.\.target, account: to\.account \?\? null \};/);
    assert.match(getBody('async function executeBackendSwitch(', 'async function checkIsPickBeyondLimit('), /openCodeAccount: target\.backend === 'opencode' \? target\.account : undefined,/);
  });

  it('an account move — and /sleep — stops the old login\'s process without ending the conversation: its `stopped` keeps the armed retry and the compaction state (flows review: removal kept no retry)', () => {
    const move = getBody('async function applyOpenCodeAccountMove(', 'async function switchTopicByOperator(');
    assert.match(move, /openCodeAccountMoveStops\.add\(keyToString\(key\)\);\n\s*try \{\n\s*if \(adapter\.stopSessionForResume\) await adapter\.stopSessionForResume\(key\);\n\s*else await adapter\.stopSessionAndWait\?\.\(key\);\n\s*\} finally \{\n\s*openCodeAccountMoveStops\.delete\(keyToString\(key\)\);/, 'marked for exactly the stop');
    assert.match(move, /if \(current !== target && sessionId\) \{[^}]*await stopForOpenCodeAccountMove\(key, current\);/, 'and the move stops the session that way');
    // What it does to the window and the prompts in it: `startupPromptBuffer.test.ts`.
    assert.match(move, /return runCommandSessionTransition\(key, \(\) => startupPromptBuffer\.runStart\(keyToString\(key\), \(\) => moveOpenCodeAccountInTransition\(key, to, options\)\)\);/, 'a move that breaks off leaves no window open: every later message would stay queued');
    assert.match(getBody('const openCodeForAllTopics = createOpenCodeForAllTopics({', 'tellNotMoved:'), /startupPromptBuffer\.runStart\(keyToString\(key\), \(\) => moveOpenCodeAccountInTransition\(key, to, \{ isGeneralFollowed: true \}\)\)/, 'so does the move General\'s change brings, made outside that one');
    const stopped = getBody('function handleAgentStopped(', 'function handleConversationLost(');
    const early = stopped.indexOf('if (openCodeAccountMoveStops.has(keyToString(key)) || topicsBeingPutToSleep.has(keyToString(key))) {');
    assert.ok(early > 0 && early < stopped.indexOf('cancelApiRetry(key);') && early < stopped.indexOf('clearThreadCompaction(key);'), 'checked before anything a real end drops');
    assert.match(stopped.slice(early, stopped.indexOf('return;', early) + 'return;'.length), /clearGoneProcessFrames\(key, \{ isAsleep: true \}\);\n\s*updatePinnedStatus\(key\)\.catch\(\(\) => \{\}\);\n\s*return;/);
  });

  it('every command that ends or replaces the conversation — /new and a /resume pick among them — marks it from the command until its OWN transition begins: a stop queued ahead drops what it held, and a start or resume queued ahead drops its window instead of replaying it into the conversation they leave — a person told (review 21 nit 4, review 22 nit 3)', () => {
    const fresh = getBody("command('new', async", '//  /whoami /version /help /status');
    assert.match(fresh, /return conversationEndings\.hold\(key\)\.run\(async \(\) => \{\n\s*await releaseThreadSession\(key\);\n\s*await applyPersonStartAccountChoice\(key\);\n\s*return startAgentSession\(key\);\n\s*\}\);/, '/new');
    assert.match(getBody('async function resumeSessionByIndex(', 'async function resumePickedSession('), /return \(ending \?\? conversationEndings\.hold\(key\)\)\.run\(\(\) => resumePickedSession\(key, sessionId\)\);/, 'the /resume pick');
    // The hold itself — a count, taken before the queue, ended as the command's own transition begins and whatever the end — is
    // `conversationEnding.test.ts`'s.
    const held = getBody('async function resumeForHeldPrompts(', 'const autoStopUnsupportedLoggedKeys');
    assert.match(held, /if \(conversationEndings\.checkIsEnding\(kStr\) \|\| !checkHasConversationToGoOnWith\(key\)\) \{[^]*?startupPromptBuffer\.discardPrompts\(kStr\);/, 'a stop\'s held prompts: a conversation being ended drops them');
    const replay = getBody('async function replayBufferedPrompts(', 'async function forwardPromptToLiveAgent(');
    assert.ok(replay.indexOf('if (conversationEndings.checkIsEnding(keyToString(key))) {') >= 0 && replay.indexOf('if (conversationEndings.checkIsEnding(keyToString(key))) {') < replay.indexOf('await startupPromptBuffer.replayPrompts('), 'a start\'s or a resume\'s window: dropped before any write');
    assert.match(replay, /if \(conversationEndings\.checkIsEnding\(keyToString\(key\)\)\) \{[^]*?startupPromptBuffer\.discardPrompts\(keyToString\(key\)\);\n\s*return;/);
    const stopDoc = getBody(' * @description The idle stop (lifecycle plan L3)', 'async function suspendThreadSession(');
    assert.match(stopDoc.replace(/\n \* /g, ' '), /a command queued behind it ends or replaces \(every release, `\/new`, the `\/resume` pick, a move or a start onto another backend: held from the moment the bot knows the command ends it until its own transition begins\)/, 'the JSDoc says which commands end the conversation the stop resumes nothing for');
  });

  it('every command that ends or replaces the conversation holds it the moment the bot knows, ahead of anything it awaits after that — a toast, a paced send, a move\'s bridge — so a stop that ends meanwhile finds the mark (review 24 #1, own pass)', () => {
    const leave = getBody('bot.action(bindLeaveCurrentCallback, async (ctx) => {', '// `/topic`\'s buttons');
    const leaveWork = leave.slice(indexIn(leave, 'bindPickerClaims.runClaimed(key, pickerMessageId, async () => {'));
    assert.ok(indexIn(leaveWork, 'const ending = conversationEndings.hold(key);') < indexIn(leaveWork, 'await answerCallbackQuerySafely(ctx);'), '«Leave current dir»: held ahead of its toast');
    assert.doesNotMatch(leaveWork.slice(0, indexIn(leaveWork, 'const ending = conversationEndings.hold(key);')), /await /, 'nothing awaited in the claimed work before it');
    assert.ok(indexIn(leaveWork, 'await unbindThread(key, ending);') > 0, 'and handed to the leave, whose unpin and question retirement follow it');
    const unbind = getBody('async function unbindThread(', "command('ls', async");
    assert.ok(indexIn(unbind, 'await clearPinnedStatus(key);') < indexIn(unbind, 'await ending.run(async () => {'), 'the paced unpin runs under the tap\'s hold');
    const resumeButton = getBody('bot.action(/^resume_(\\d+)$/, async (ctx) => {', '// The agent\'s own question buttons');
    assert.ok(indexIn(resumeButton, 'const ending = getListedSessionId(key, idx) === null ? undefined : conversationEndings.hold(key);') < indexIn(resumeButton, 'await ctx.answerCbQuery();'), 'a /resume button: held ahead of its toast');
    assert.match(resumeButton, /const result = await resumeSessionByIndex\(key, idx, async \(\) => \{\n[^]*?\}, ending\);/);
    const byIndex = getBody('async function resumeSessionByIndex(', 'function getListedSessionId(');
    assert.match(byIndex, /if \(sessionId === null\) \{\n\s*ending\?\.release\(\);\n\s*await onExpired\(\);\n\s*return null;\n\s*\}/, 'a row the list no longer has lets go before it says so');
    const agentButton = getBody('bot.action(/^agent_(.+)$/, async (ctx) => {', 'bot.action(/^resume_(\\d+)$/');
    assert.ok(indexIn(agentButton, 'conversationEndings.hold(key)') < indexIn(agentButton, "await ctx.answerCbQuery(t('cb.agent_switched'"), 'an agent button onto a shell: held ahead of its toast');
    assert.match(agentButton, /const ending = getBackendFamily\(startAdapterName\) === null && checkIsStartLeavingConversation\(key, startAdapterName\) \? conversationEndings\.hold\(key\) : undefined;/, 'only where the tap alone decides: onto the other agent the hand-over read decides first');
    const execute = getBody('async function executeBackendSwitch(', 'async function checkIsPickBeyondLimit(');
    assert.ok(indexIn(execute, 'let ending = options.ending ?? conversationEndings.hold(key);') < indexIn(execute, 'await buildFallbackBridge('), 'the operator\'s move: held ahead of its bridge');
    assert.doesNotMatch(execute.slice(0, indexIn(execute, 'let ending = options.ending ?? conversationEndings.hold(key);')), /await /);
    assert.match(execute, /isBackgroundStopped = await moveTopicToOtherBackend\(key, lastPickEnding, /);
    const fallback = getBody('async function switchTopicToFallbackEntryNow(', 'async function moveTopicToOtherBackend(');
    const crossBackend = fallback.slice(indexIn(fallback, "} else {\n    // Onto the other backend"));
    assert.ok(indexIn(crossBackend, 'let ending = heldEnding ?? conversationEndings.hold(key);') < indexIn(crossBackend, 'const text = await buildFallbackBridge('), 'the limit move onto the other backend: held ahead of its bridge, unless its caller held it already');
    assert.match(fallback, /\} else if \(to\.backend === 'opencode' && !checkIsFallbackMoveAcrossBackends\(key, from, to\)\) \{/, 'the ways are told apart by the one predicate the callers read too');
    const balance = getBody('async function decideAfterUsedUpBalance(', 'function retargetLimitWait(');
    assert.match(balance, /moveInterruptedWork\(key, plan, move, \{ beforeMove: postNoticeOnce \}\)/);
    const interrupted = getBody('async function moveInterruptedWork(', 'async function switchTopicToFallbackEntry(');
    assert.ok(indexIn(interrupted, 'const ending = beforeMove !== undefined && checkIsFallbackMoveAcrossBackends(key, from, to) ? conversationEndings.hold(key) : undefined;') < indexIn(interrupted, 'await beforeMove?.(to);'), 'a used-up balance\'s move onto the other backend: held ahead of its paced notice (own pass)');
    assert.match(interrupted, /switchTopicToFallbackEntry\(key, from, to, \{ isAnnounced: true, isAutomatic: true, reason, ending, move, picked, isFailedPickLeftToCaller: true \}\)/);
    // Every `await` before the branches, at any depth: only the loop that waits for a pick under way, during which nothing is held.
    const opening = "options: FallbackMoveOptions & { move: TopicMove<SharedMoveState> },\n): Promise<FallbackMoveOutcome | { pickedMeanwhile: PickedPlace }> {";
    const beforeBranches = fallback.slice(indexIn(fallback, opening) + opening.length, indexIn(fallback, "if (from?.backend === 'claude' && to.backend === 'claude') {"));
    const waitForPick = /\n {2}while \(!checkIsFree\(\)\) \{\n {4}heldEnding\?\.release\(\);\n[^]*?\n {2}\}\n/;
    assert.match(beforeBranches, waitForPick, 'the hold is let go while a pick is waited for');
    // What a helper's body awaits runs where the helper is called; the helpers are named, so that a new one is looked at here.
    const helpers = /\n {2}const (\w+) = (?:async )?\([^\n]*\)(?:: [^\n]*)? => \{\n[^]*?\n {2}\};/g;
    assert.deepEqual([...beforeBranches.matchAll(helpers)].map((helper) => helper[1]), ['say', 'fail', 'giveWay', 'checkIsFree', 'yieldToPick']);
    const runAtOnce = beforeBranches.replace(helpers, '').replace(waitForPick, '\n');
    assert.doesNotMatch(runAtOnce, /\bawait\b/, 'nothing else is awaited in the move before its branches');
    assert.doesNotMatch(runAtOnce, /\b(?:say|fail|yieldToPick)\(/, 'nor a helper that awaits called');
    assert.doesNotMatch(crossBackend.slice(0, indexIn(crossBackend, 'let ending = heldEnding ??')).replace(/^\s*\/\/.*$/gm, ''), /\bawait\b/, 'nor in the branch ahead of its hold');
    assert.match(crossBackend, /isBackgroundStopped = await moveTopicToOtherBackend\(key, ending, /);
    const operatorSwitch = getBody('async function switchTopicByOperator(', 'const { askBackendSwitch, registerBackendSwitchCallbacks }');
    assert.match(operatorSwitch, /hasConversation: !isUsageLimitWaitArmed && currentFamily !== null && currentFamily !== to\.backend && await checkHasConversationToHandOver\(key\),/, 'a pick on the other backend during a limit wait reads nothing ahead of the move');
    const wiring = getBody('const { askBackendSwitch, registerBackendSwitchCallbacks } = createBackendSwitch({', 'async function takeFallbackSwitchOffer(');
    assert.match(wiring, /holdConversationEnding: \(key\) => conversationEndings\.hold\(key\),/, 'the hand-over question\'s tap holds it (`backendSwitch.test.ts` pins the order)');
    assert.match(wiring, /executeBackendSwitch\(key, target, \{ isBridged: true, userMessage: options\.userMessage, ending: options\.ending \}\)/);
    // The commands that marked in their own tick still do.
    const quit = getBody("command(['quit', 'q']", "command('c', async");
    assert.doesNotMatch(quit.slice(0, indexIn(quit, 'await conversationEndings.hold(key).run(')), /await /, '/quit');
    const fresh = getBody("command('new', async", '//  /whoami /version /help /status');
    assert.doesNotMatch(fresh.slice(indexIn(fresh, 'cancelEndingConversationRequests(key);'), indexIn(fresh, 'const msg = await startFreshSessionForNew(key);')), /await /, '/new');
    assert.match(getBody("command('quitall'", "command(['quit', 'q']"), /cancelEndingConversationRequests\(bKey\);\n\s*const result = await conversationEndings\.hold\(bKey\)\.run\(/, '/quitall');
    assert.doesNotMatch(byIndex.slice(0, indexIn(byIndex, 'if (sessionId === null) {')), /await /, 'the digit pick');
  });

  it('a process a release or a move is stopping is no live session for a prompt: a person\'s prompt and every buffer-or-forward prompt route on whether the process takes input, so they wake the conversation and wait behind that stop instead of being written into a process that abandons them (review 24 nit 3)', () => {
    assert.match(getBody('function checkIsAcceptingInput(', 'function deliverPromptOrBuffer('), /return adapter\.checkIsAcceptingInput\?\.\(key\) \?\? adapter\.checkIsActive\(key\);/, 'a backend with no such check: as live as it is active');
    assert.match(getBody('function checkIsTakingPrompts(', 'function deliverPromptOrBuffer('), /return checkIsAcceptingInput\(key\) && !openCodeForAllTopics\.checkIsMoveDue\(key\);/, 'a topic General\'s change has still to move takes nothing before it moved');
    assert.match(getBody('function deliverPersonPromptAtWrite(', 'function createPersonBufferedSettle('), /checkIsSessionActive: \(\) => checkIsTakingPrompts\(key\),/, 'a person\'s prompt, routed at its write');
    assert.match(getBody('const promptDeliveryDeps: PromptDeliveryDeps = {', 'function checkIsAcceptingInput('), /checkIsSessionActive: \(key\) => checkIsTakingPrompts\(key\),/, 'a scheduled run, a tracker post, a nudge, a move\'s first prompt');
  });

  it('a person whose message an ending command dropped is told the conversation was being ended or switched, not that the agent was starting — read at the drop, while the command holds the conversation (review 24 nit 5)', () => {
    const settle = getBody('function createPersonBufferedSettle(', 'async function reportDroppedPersonPrompt(');
    assert.match(settle, /if \(outcome !== 'dropped'\) return;\n\s*if \(arrival\?\.checkIsLost\(\) === true\) return;\n\s*arrival\?\.settle\(\);\n\s*const isDroppedForEndingCommand = conversationEndings\.checkIsEnding\(keyToString\(key\)\) \|\| checkHasTopicSwitched\(key, arrival\);\n\s*void withThreadLocale\(key, \(\) => reportDroppedPersonPrompt\(key, requestId, isDroppedForEndingCommand\)\)/, 'read in the drop\'s own tick: the report awaits before it posts, and the hold may be gone by then');
    const report = getBody('async function reportDroppedPersonPrompt(', '/**\n * @description Deliver a LATE ANSWER');
    assert.match(report, /isDroppedForEndingCommand\n\s*\? t\('agent\.queued_prompt_dropped_by_command'\)\n\s*: t\('agent\.queued_prompt_dropped', \{ label: getThreadAdapter\(key\)\.label \}\)/);
  });

  it('a move\'s first prompt that reached no session tracks no continuation: nothing is reset, lifted or watched for a turn that never starts (review 19 nit 4)', () => {
    const resume = getBody('async function resumeTopicOnNewSession(', 'function getTopicBackendFamily(');
    assert.match(resume, /delivery = await deliverPromptOrBuffer\(key, firstPrompt\.text, \(outcome\) => \{\n\s*if \(outcome === 'replayed'\) \{\n\s*trackContinuation\(firstPrompt\)\.catch\(/, 'a buffered first prompt is tracked at its replay, and only then (review 20 #1)');
    assert.equal(resume.match(/tellCarriedMessageLost\(\);/g)?.length, 5, 'a message only the first prompt carried is told lost on each way it reaches no session: a command that ended the conversation, no start, a dropped window, a failure on the way, no session');
    assert.match(resume, /\n  try \{\n\s*const ensured = await ensureAgentSession\(key\);[^]*?await getThreadAdapter\(key\)\.setModel\?\.\([^]*?delivery = await deliverPromptOrBuffer\([^]*?\n  \} catch \(e\) \{\n[^\n]*\n\s*tellCarriedMessageLost\(\);\n\s*throw e;\n  \}/, 'also when the model\'s re-spawn throws, between the start and the delivery');
    assert.match(resume, /if \(delivery === 'noSession'\) \{\n[^]*?return false;\n\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*if \(delivery !== 'buffered'\) await trackContinuation\(prompt\);\n\s*return true;\n\}/, 'one forwarded at once, or kept for OpenCode, is tracked at once; one that reached no session, never');
    assert.ok(resume.includes('requestWakeUpEngine?.trackContinuationTurn(key, { isCountersReset: true, carriedRequestIds })'), 'the requests it carries, named as it was built (review 21 nit 3)');
  });

  // The question, a pick with nothing to hand over and the automatic limit move run at process level: `openCodeV2LimitHeldMessageE2e.test.ts`
  // › "breaks off"; a move within the same agent: `openCodeAccountsE2e.test.ts` › "breaks off" and `fallbackSwitchE2e.test.ts` › "does not start".
  it('a pick of any kind and the limit notice\'s button are answered when the move breaks off, and a move whose model is refused tells the message it carried as lost', () => {
    const pick = getBody('async function switchTopicByOperator(', 'async function makeOperatorSwitch(');
    assert.match(pick, /Promise<OperatorSwitchOutcome> \{\n\s*try \{\n[^]*return await makeOperatorSwitch\([^]*return await openCodeForAllTopics\.runPersonPick\(key, async \(\) => \{\n\s*const outcome = await makeOperatorSwitch\(key, to\);\n[^\n]*keepOpenCodeChoice\(key\);\n\s*return outcome;\n\s*\}\);\n\s*\} catch \(e\) \{\n\s*return \{ kind: 'refused', text: getBrokenOffPickNotice\(key, buildBackendSwitchTargetOfRung\(to\), e\) \};/, 'one catch around every route');
    const button = getBody('async function takeFallbackSwitchOffer(', 'async function listClaudeProfilesForAgent(');
    assert.match(button, /await switchTopicToFallbackEntry\([^]*?\} catch \(e\) \{\n\s*return getBrokenOffPickNotice\(key, target, e\);/);
    const move = getBody('async function switchTopicToFallbackEntryNow(', 'async function moveTopicToOtherBackend(');
    assert.match(move, /if \(modelError\) \{\n(?:\s*\/\/[^\n]*\n)*\s*move\.takeOver\(\);\n\s*move\.shared\.handOver = undefined;\n\s*const failed = await fail\(modelError\);\n\s*if \(isMessageCarried\) tellMessageNotRead\(key\);\n\s*return failed;/);
  });

  it('a person\'s prompt that waited in a buffer and was dropped closes its request and the person is told — at the person\'s own buffer and at the adopt-replay re-route', () => {
    const settle = getBody('function createPersonBufferedSettle(', 'async function deliverLateAnswerPrompt(');
    assert.match(settle, /if \(outcome !== 'dropped'\) return;/);
    assert.ok(settle.includes("await settleTopicRequestAfterDelivery(key, { requestId }, 'noSession');"), 'closed `cancelled`, like a prompt that found no session');
    assert.match(settle, /await replyToThread\(key, isDroppedForEndingCommand\n\s*\? t\('agent\.queued_prompt_dropped_by_command'\)\n\s*: t\('agent\.queued_prompt_dropped', \{ label: getThreadAdapter\(key\)\.label \}\)\);/, 'the line says why (the ending command\'s own, review 24 nit 5)');
    const adopt = getBody('async function forwardPromptToAgent(', 'interface PromptForwardOptions');
    assert.ok(adopt.includes('await deliverPromptOrBuffer(key, bufferedText, createPersonBufferedSettle(key, options.requestId ?? null, options.arrival), bufferedOptions);'));
    assert.equal(botSource.match(/createPersonBufferedSettle\(key, /g)?.length, 2, 'every buffer a person\'s prompt can wait in');
  });

  it('a person\'s message is refused while a command ends or replaces the conversation — at its arrival (text, a voice note\'s transcript, a file: ahead of the no-agent hint) and at every write of a person\'s prompt, ahead of any window; a bot-made prompt is not (review 25 #1)', () => {
    const deps = getBody('const promptDeliveryDeps: PromptDeliveryDeps = {', 'function checkIsAcceptingInput(');
    assert.match(deps, /checkIsRefusingMessages: \(key\) => conversationEndings\.checkIsRefusingMessages\(keyToString\(key\)\),/);
    assert.match(deps, /reportRefused: async \(key, options\) => \{\n[^]*?if \(options\.isPersonInput === true && options\.keptPrompt === undefined\) await replyToThread\(key, t\('agent\.queued_prompt_dropped_by_command'\)\);/, 'only a person is told; `deliverPromptOrBuffer` asks only for a person\'s prompt (`utils/promptDelivery.ts`)');
    const write = getBody('function deliverPersonPromptAtWrite(', 'function createPersonBufferedSettle(');
    assert.match(write, /checkIsRefused: \(\) => checkIsPersonPromptRefused\(key, requestId\),/, 'a person\'s prompt at its write');
    assert.match(getBody('function checkIsPersonPromptRefused(', '/**\n * @description Write a person\'s prompt by the state of the session NOW'), /return conversationEndings\.checkIsRefusingMessages\(keyToString\(key\)\) \|\|/);
    assert.match(write, /reportRefused: \(\) => reportDroppedPersonPrompt\(key, requestId, true\),/, 'its request closed, the ending command\'s line');
    const adopt = getBody('async function forwardPromptToAgent(', 'interface PromptForwardOptions');
    assert.match(adopt, /\.\.\.\(isPersonInput \? \{\n\s*checkIsRefused: \(\) => checkIsPersonPromptRefused\(key, options\.requestId \?\? null\),\n\s*reportRefused: \(\) => reportDroppedPersonPrompt\(key, options\.requestId \?\? null, true\),\n\s*\} : \{\}\),/, 'and at the adopt-replay re-route');
    assert.match(getBody('function checkIsArrivalRoutedAtWrite(', 'async function deliverPromptDuringStartup('), /return startupPromptBuffer\.checkIsStarting\(conversationKey\) \|\| conversationEndings\.checkIsRefusingMessages\(conversationKey\) \|\| checkIsMessageKeptForOpenCode\(key\);/);
    assert.equal(botSource.match(/if \(checkIsArrivalRoutedAtWrite\(key\)\) \{\n\s*await deliverPromptDuringStartup\(/g)?.length, 4, 'an admin\'s text, a talker\'s text, a voice note\'s transcript, the text typed with a start command');
    assert.doesNotMatch(botSource, /if \(startupPromptBuffer\.checkIsStarting\([^)]*\)\) \{\n\s*await deliverPromptDuringStartup\(/, 'no arrival branch reads the window alone');
    const fileGate = getBody('async function checkFileIntakeGatePassed(', 'async function downloadIncomingFile(');
    assert.ok(fileGate.indexOf('if (conversationEndings.checkIsRefusingMessages(keyToString(key))) {') >= 0 && fileGate.indexOf('if (conversationEndings.checkIsRefusingMessages(keyToString(key))) {') < fileGate.indexOf('startupPromptBuffer.checkIsStarting('), 'a file: told before anything is downloaded');
    assert.match(fileGate, /await sendHint\(t\('agent\.queued_prompt_dropped_by_command'\)\);\n\s*return false;/);
  });

  it('a move onto the other backend, and a start onto another agent or a shell, refuse a person\'s message from their top until the new agent took its first prompt — the bridge, or the start (review 25 #1)', () => {
    const fallback = getBody('async function switchTopicToFallbackEntry(', 'async function switchTopicToFallbackEntryNow(');
    assert.match(fallback, /\): Promise<FallbackMoveOutcome> \{\n(?:\s*\/\/[^\n]*\n)*\s*let stopRefusingMessages = checkIsFallbackMoveAcrossBackends\(key, from, to\) \? conversationEndings\.refuseMessages\(key\) : null;\n/, 'the limit move: from its first statement');
    assert.match(fallback, /\n {2}\} finally \{\n {4}endLimitMove\(\);\n {4}acceptMessages\(\);\n[^\n]*move\.end\(\);\n {2}\}\n\}/, 'to its very end, the second half\'s first prompt included');
    assert.ok(fallback.indexOf('await switchTopicToFallbackEntryNow(') > fallback.indexOf('\n  try {'), 'which that `finally` closes');
    // Or until a person's pick took the work over: the text of a `/claude <text>` must not be refused by the move it replaced (TGC-143).
    // That it is not: `pickDuringLimitDecisionE2e.test.ts`.
    assert.match(fallback, /const acceptMessages = \(\): void => \{\n\s*stopRefusingMessages\?\.\(\);\n\s*stopRefusingMessages = null;\n\s*\};/);
    assert.match(fallback, /\n {2}move\.onOvertaken\(acceptMessages\);\n {2}const endLimitMove = limitMovesUnderWay\.begin\(keyToString\(key\)\);\n {2}try \{/);
    // Another move brought the topic elsewhere while this one waited: the refusal is decided again by where the topic is now (TGC-143).
    assert.match(fallback, /if \(await move\.waitForSwitch\(\)\) \{\n\s*position = getTopicFallbackPosition\(key\);\n\s*refuseMessagesIfNeeded\(position, to\);\n\s*\}/);
    const execute = getBody('async function executeBackendSwitch(', 'async function checkIsPickBeyondLimit(');
    assert.match(execute, /\): Promise<BackendSwitchOutcome> \{\n(?:\s*\/\/[^\n]*\n)*\s*const stopRefusingMessages = conversationEndings\.refuseMessages\(key\);\n(?:(?![^\n]*\bawait )[^\n]*\n)*?\s*try \{/, 'the operator\'s move: first, nothing awaited ahead of the `try` that ends it');
    assert.ok(execute.indexOf('await resumeTopicOnNewSession(') < execute.indexOf('stopRefusingMessages();'), 'until its second half is over');
    const start = getBody('async function startAgentByCommand(', 'function checkIsStartLeavingConversation(');
    assert.ok(start.indexOf('const stopRefusingMessages = isLeavingConversation ? conversationEndings.refuseMessages(key) : null;') < start.indexOf('await lastPickEnding.run(switchAdapter);'), 'a start that leaves the conversation: ahead of its switch');
    assert.ok(start.indexOf('startAgentSession(key, freshStartText, claimText)') < start.indexOf('stopRefusingMessages?.();'), 'until the new agent\'s start is over');
  });

  it('a person\'s wake decides inside the queue whether there is a conversation to wake: a release ahead leaves none, nothing is started, and the person is told the release ended it (review 25 #2)', () => {
    const wake = getBody('async function wakeSleepingSessionForPrompt(', 'async function replayBufferedPrompts(');
    assert.match(wake, /const ensured = await sessionTransitions\.run\(keyToString\(key\), async \(\) => \{\n\s*if \(!state\.getBinding\(key\) \|\| !checkHasConversationToGoOnWith\(key\)\) return null;\n(?:\s*\/\/[^\n]*\n)*\s*return origin === 'person' \? ensureAgentSessionForWordsNow\(key\) : ensureAgentSessionNow\(key, \{\}\);\n\s*\}\);\n\s*if \(ensured === null\) return \{ isAwake: false, isFailureTold: false, isEnded: true \};/, 'read again once the transitions ahead are over; the ensure inside is the queue\'s own; a failed resume still starts fresh');
    assert.doesNotMatch(wake, /ensureAgentSession\(key\)|isResumeOnly/, 'no ensure queued with its decision read before the wait');
  });

  it('a person\'s message whose sleeping conversation does not come up is told as lost under the reason; a bot\'s prompt, a topic that is not served and a tapped answer, whose buttons come back, are not (TGC-99)', () => {
    const wake = getBody('async function wakeSleepingSessionForPrompt(', 'async function replayBufferedPrompts(');
    assert.match(wake, /isMessage = origin === 'person',/, 'every person\'s way in, unless its caller says otherwise');
    // The notice itself, one message (an album sends only its first): covered in ensureNotice.test.ts.
    assert.match(wake, /tellEnsureOutcome\(ensured, \{\n\s*isMessageWaiting: isMessage,/);
    assert.match(botSource, /resumeSleepingSessionForPrompt: async \(key\) => \(await wakeSleepingSessionForPrompt\(key, undefined, 'person', false\)\)\.isAwake,/, 'the tap on a re-asked question');
    // A tap that reaches the wake later — on a set-aside question, or on a re-asked one whose session was stopped meanwhile — is none either:
    // the way down carries it, to the wake after an adopt replay too, since the buttons come back there as well.
    assert.match(botSource, /deliverLateAnswer: \(key, text, isTapped, arrival\) => withThreadLocale\(key, \(\) => deliverLateAnswerPrompt\(key, text, isTapped, arrival\)\),/);
    assert.match(getBody('function deliverPersonPromptAtWrite(', 'function createPersonBufferedSettle('), /forward: \(\) => forwardPromptToAgent\(.*\bisTapped, arrival \}\),/);
    assert.match(getBody('async function forwardPromptToAgent(', 'interface PromptForwardOptions'), /wake: \(\) => wakeSleepingSessionForPrompt\(key, undefined, isPersonInput \? 'person' : 'bot', isPersonInput && options\.isTapped !== true, /);
  });

  it('every command that ends or replaces the conversation closes its requests and tells a person whose words the agent never read — read off the live process before the command stops or replaces it; an interrupt closes silently; each person is told once (review 25 #3, review 26 #1, #2)', () => {
    const switchAdapter = getBody('async function switchThreadAdapter(', '/**\n * @description The post-start "ready" notice');
    assert.match(switchAdapter, /if \(prevName && !checkIsSameConversationSwitch\(prevName, newName\)\) \{\n(?:\s*\/\/[^\n]*\n)*\s*cancelEndingConversationRequests\(key, options\.endReading, \{ isKeptForNextAgent: newName !== terminalAdapterName \}\);/, 'a switch, ahead of its stop');
    assert.ok(switchAdapter.indexOf('cancelEndingConversationRequests(key, options.endReading, ') < switchAdapter.indexOf('prev.stopSession(key);'));
    const quit = getBody("command(['quit', 'q']", "command('c', async");
    assert.ok(quit.indexOf('cancelEndingConversationRequests(key);') >= 0 && quit.indexOf('cancelEndingConversationRequests(key);') < quit.indexOf('conversationEndings.hold(key)'), '/quit, in the handler\'s tick, ahead of its transition');
    const fresh = getBody("command('new', async", '//  /whoami /version /help /status');
    assert.ok(fresh.indexOf('cancelEndingConversationRequests(key);') >= 0 && fresh.indexOf('cancelEndingConversationRequests(key);') < fresh.indexOf('startFreshSessionForNew(key)'), '/new');
    const quitAll = getBody("command('quitall'", "command(['quit', 'q']");
    assert.match(quitAll, /cancelEndingConversationRequests\(bKey\);\n\s*const result = await conversationEndings\.hold\(bKey\)\.run\(/, 'each /quitall topic');
    const unbind = getBody('async function unbindThread(', "command('ls', async");
    assert.ok(unbind.indexOf('cancelEndingConversationRequests(key);') >= 0 && unbind.indexOf('cancelEndingConversationRequests(key);') < unbind.indexOf('await clearPinnedStatus(key);'), 'leaving the folder, at its top');
    const pick = getBody('async function resumePickedSession(', "command(['sessions', 'resume']");
    assert.ok(indexIn(pick, 'const picked = takeBackMessagesForPick(key, isSameConversation);') < pick.indexOf('adapter.resumeSession('), 'the /resume pick reads the old process before the resume replaces it');
    assert.ok(pick.indexOf('cancelEndingConversationRequests(key, picked?.reading);') > pick.indexOf('adapter.resumeSession('), 'and closes the requests only once the pick came up (decision 70)');
    const sleep = getBody('async function putTopicToSleep(', '/** @description What the sweeps of one `/sleep` did');
    assert.ok(indexIn(sleep, 'cancelEndingConversationRequests(key, takeBackRequestMessagesForSleep(key));') < sleep.indexOf('await suspendThreadSession(key, { isForced: true, isPromptWindowHeld });'), '/sleep, ahead of its stop (it keeps the conversation, but nothing may wake the agent to answer)');
    assert.equal(botSource.match(/cancelEndingConversationRequests\(/g)?.length, 8, 'those seven commands, and the definition');
    // The interrupts keep the silent close: the conversation goes on.
    assert.equal(botSource.match(/^\s*cancelConversationRequest\(key\);/gm)?.length, 2, '`/c` and `/esc`');
    const onEnding = getBody('function cancelEndingConversationRequests(', '/**\n * @name SchedulerWiringDeps');
    assert.match(onEnding, /reading: ConversationEndReading \| undefined = readEndedConversation\(key\),[^]*?\): void \{\n\s*const engine = requestWakeUpEngine;\n\s*const isKeptMessageLost = !isKeptForNextAgent && openCodeHold\.dropPersonPrompts\(key\);\n\s*if \(!engine \|\| !reading\) \{\n[^}]*\n\s*return;\n\s*\}\n\s*const keptOpen = new Set\(isKeptForNextAgent \? openCodeHold\.listKeptRequestIds\(key\) : \[\]\);\n(?:\s*\/\/[^\n]*\n)*\s*const promptsReachedOrHeld = new Set\(\[\.\.\.reading\.promptsReachedOrHeld, \.\.\.personPromptsInDelivery\.keys\(\)\]\);\n(?:\s*for \([^\n]*\n[^\n]*\n\s*\}\n)\s*void \(async \(\) => \{/, 'the live reading is taken synchronously, at the call');
    assert.match(onEnding, /const unreadRequestIds = \(await engine\.cancelConversation\(key, promptsReachedOrHeld, keptOpen\)\)\.filter\(\(requestId\) => !personDropsBeingTold\.has\(requestId\)\);\n(?:\s*\/\/[^\n]*\n)*\s*if \(\(unreadRequestIds\.length === 0 && !reading\.isMessageLost && !isKeptMessageLost\) \|\| !checkIsTelegramKey\(key\)\) return;/, 'the engine names them (`wakeUpEngine.test.ts`), the backend says so of a message no request stands for (`conversationEnd.test.ts`)');
    assert.match(getBody('function readRequestsOfEndingConversation(', 'function readEndedConversation('), /const promptsReachedOrHeld = requestWakeUpEngine\?\.readPromptsReachedOrHeld\(key\);/, 'every reading starts from the live process');
    assert.match(onEnding, /tellMessageNotRead\(key\);/);
    assert.match(getBody('function tellMessageNotRead(', '/**\n * @description A command that ends'), /replyToThread\(key, t\('agent\.queued_prompt_dropped_by_command'\)\)/);
    const report = getBody('async function reportDroppedPersonPrompt(', '/**\n * @description Deliver a LATE ANSWER');
    assert.match(report, /\): Promise<void> \{\n\s*if \(requestId !== null\) personDropsBeingTold\.add\(requestId\);\n\s*try \{/, 'marked in the drop\'s own tick, before its first await');
    assert.match(report, /\} finally \{\n\s*if \(requestId !== null\) personDropsBeingTold\.delete\(requestId\);\n\s*\}/, 'until the request is closed and the line out');
  });

  it('a bot-made post waits while a command ends or replaces the conversation, and a replay during one leaves the limit-held prompts for the command\'s first prompt — so nothing reaches the new agent ahead of a move\'s bridge (review 26 #5)', () => {
    const postDeps = getBody('function createSessionPostDeps(', '/**\n * @description Write a scheduled run\'s prompt');
    assert.match(postDeps, /waitForConversationChange: \(conversationKey\) => conversationEndings\.waitForMessagesAccepted\(conversationKey\),/, 'every session post — a fire, a check\'s wake, a tracker post, the lost-work post — builds on these deps (`postToSession.test.ts` pins where the post waits)');
    assert.match(getBody('function createLostWorkPostDeps(', 'function handleAgentError('), /\.\.\.createSessionPostDeps\('bot'\),/);
    const replay = getBody('async function replayBufferedPrompts(', 'async function forwardPromptToLiveAgent(');
    const afterReplay = replay.slice(replay.indexOf('afterReplay: async () => {'));
    assert.ok(afterReplay.indexOf('if (conversationEndings.checkIsRefusingMessages(keyToString(key))) return;') >= 0, 'the held prompts are left for the command\'s first prompt');
    assert.ok(afterReplay.indexOf('if (conversationEndings.checkIsRefusingMessages(keyToString(key))) return;') < afterReplay.indexOf('limitHeldPrompts.listForStart(key)'), 'before they are taken');
  });

  it('a person\'s prompt on its way to its write is not the ending command\'s to tell: its request is marked in delivery from its creation until its delivery is settled, and the cancel adds those to what it does not name — each person is told once (review 27 #1)', () => {
    const open = getBody('async function openTopicRequest(', 'const { settleAfterDelivery: settleTopicRequestAfterDelivery }');
    assert.match(open, /createPrompt: \(requestId, supersededRequestIds\) => \{\n\s*onCreated\?\.\(requestId\);/, 'marked inside the create, synchronously with the request appearing open — no reader sees it open and unmarked');
    const inRequest = getBody('async function deliverPersonPromptInRequest(', '/**\n * @description Write a person\'s prompt by the state of the session NOW');
    assert.match(inRequest, /personPromptsInDelivery\.set\(requestId, keyToString\(key\)\);/);
    assert.match(inRequest, /const outcome = await deliver\(opening\);\n\s*await settleTopicRequestAfterDelivery\(key, opening, outcome\);\n\s*return outcome;\n\s*\} finally \{\n\s*if \(marked\.requestId !== null\) \{\n\s*personPromptsInDelivery\.delete\(marked\.requestId\);/, 'until the settle is over, on every way out');
    assert.match(getBody('async function deliverPromptByState(', 'async function deliverPersonPromptInRequest('), /return deliverPersonPromptInRequest\(key, text, intake, messageContext, \(opening\) => deliverPersonPromptAtWrite\(/, 'every person\'s prompt');
    assert.match(getBody('async function deliverActivePrompt(', 'async function deliverPromptByState('), /await deliverPersonPromptInRequest\(key, text, intake, messageContext, \(opening\) => cancelPendingQuestionAndForward\(/, 'and the free text that cancels a question');
    assert.equal(botSource.match(/await openTopicRequest\(key, text, intake, messageContext/g)?.length, 1, 'no person\'s request opened outside it');
    const onEnding = getBody('function cancelEndingConversationRequests(', '/**\n * @name SchedulerWiringDeps');
    assert.match(onEnding, /const promptsReachedOrHeld = new Set\(\[\.\.\.reading\.promptsReachedOrHeld, \.\.\.personPromptsInDelivery\.keys\(\)\]\);/, 'read synchronously at the call, beside the live reading');
  });

  it('a bot-made post waits a last time as the last await before its write — after a topic fire\'s forward queue and the scheduler\'s request it opens — with only synchronous code between the wait and the write (review 27 nit 2)', () => {
    assert.match(getBody('function deliverPostPrompt(', '/**\n * @description Write a scheduled run\'s prompt'), /\): Promise<PromptDelivery> \{\n\s*const conversationKey = keyToString\(key\);\n\s*return deliverPromptOrBuffer\(key, text, onBufferedSettled, \{\n\s*\.\.\.options,\n\s*waitBeforeRoute: async \(\) => \{\n\s*await conversationEndings\.waitForMessagesAccepted\(conversationKey\);/, 'handed to the route, which awaits it before each routing (`deliverLatePrompt`, unit-tested above; review 28 nit 2)');
    assert.match(getBody('const promptDeliveryDeps: PromptDeliveryDeps = {', 'function checkIsAcceptingInput('), /forwardPrompt: \(key, text, options\) => forwardPromptToAgent\([^\n]*waitBeforeRoute: options\.waitBeforeRoute, shellInput: options\.shellInput, arrival: options\.arrival, keptPrompt: options\.keptPrompt \}\),/, 'and on to the forward');
    const adopt = getBody('async function forwardPromptToAgent(', 'interface PromptForwardOptions');
    assert.ok(adopt.indexOf('waitBeforeRoute: options.waitBeforeRoute,') > adopt.indexOf('await waitForAdoptedReplay(adapter, key);'), 'whose routing after an adopt replay waits again');
    assert.match(adopt, /const bufferedOptions: PromptDeliveryOptions = \{[^}]*waitBeforeRoute: options\.waitBeforeRoute, arrival: options\.arrival, keptPrompt: options\.keptPrompt \};/);
    const postDeps = getBody('function createSessionPostDeps(', 'function deliverPostPrompt(');
    assert.match(postDeps, /return deliverHeldOrWrittenPost\(\(\) => deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(keyFromString\(conversationKey\), text, onBufferedSettled, \{ isAccountsNoteCarrier: true, keptPrompt \}, null, pauseItem\)\)\);/, 'a session post: a tracker post, a stream-view topic fire');
    assert.match(getBody('function createLostWorkPostDeps(', 'function handleAgentError('), /return deliverHeldOrWrittenPost\(\(\) => deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(keyFromString\(conversationKey\), note, onBufferedSettled, \{\}, null, \{ kind: 'lostWork' \}\)\)\);/, 'the lost-work post');
    assert.match(getBody('async function forwardScheduledRun(', 'async function forwardTopicSchedulerRequestRun('), /await deliverHeldOrWrittenPost\(\(\) => deliverPromptToSession\(\(onBufferedSettled\) => deliverPostPrompt\(key, text, onBufferedSettled, \{ isAccountsNoteCarrier: true, lostWorkTelling, keptPrompt \}, headerRequest, \{ kind: 'scheduler' \}\)\)\);/, 'a fire riding a request');
    const ownRequestRun = getBody('async function forwardTopicSchedulerRequestRun(', 'function wireScheduler(');
    assert.ok(ownRequestRun.indexOf('await openTopicRequest(') < ownRequestRun.indexOf('await deliverPostPrompt('), 'a fire opening the scheduler\'s request: the wait after the request is open');
    for (const body of [postDeps, ownRequestRun]) assert.doesNotMatch(body, /deliverPromptOrBuffer\(/, 'no post writes without the last wait');
  });

  it('a scheduled run whose header names a request a command closed since its pick is refused before it routes — the fire picks again (`scheduleTopicRunDelivery.test.ts`) — and both fire writers name the request of their header (mini-review of round 28, #3; of round 29, #2)', () => {
    const post = getBody('function deliverPostPrompt(', '/**\n * @description Write a scheduled run\'s prompt');
    assert.match(post, /if \(headerRequest !== null && checkIsHeaderRequestClosedByCommand\(conversationKey, headerRequest\)\) \{\n\s*throw new ScheduledRunTargetClosedError\(headerRequest\.requestId\);/, 'at every routing, after its wait');
    // Compared with the pick, not with one wait: a command that began and ended between two routings is seen (mini-review of round 29, #2).
    assert.match(getBody('function checkIsHeaderRequestClosedByCommand(', '/**\n * @description Write a scheduled run\'s prompt'), /return conversationEndings\.readRefusalSerial\(conversationKey\) !== headerRequest\.refusalSerialAtPick\n\s*&& topicRequestLedger\?\.getOpenRequestById\(headerRequest\.requestId\) === undefined;/);
    assert.match(getBody('function getScheduledRunHeaderRequest(', 'function checkIsHeaderRequestClosedByCommand('), /if \(requestId === null \|\| !checkIsTelegramKey\(key\)\) return null;/, 'a tracker fire stays out: it never takes a refusal');
    const ridingRun = getBody('async function forwardScheduledRun(', 'async function forwardTopicSchedulerRequestRun(');
    assert.match(ridingRun, /\{\n\s*const key = keyFromString\(conversationKey\);\n(?:\s*\/\/[^\n]*\n)*\s*const headerRequest = getScheduledRunHeaderRequest\(key, ridden\?\.requestId \?\? null\);/, 'read in the tick of the pick');
    const ownRequestRun = getBody('async function forwardTopicSchedulerRequestRun(', 'function wireScheduler(');
    assert.ok(ownRequestRun.indexOf('const refusalSerialAtPick = conversationEndings.readRefusalSerial(conversationKey);') < ownRequestRun.indexOf('await openTopicRequest('), 'the scheduler\'s request: read ahead of its open');
    assert.match(ownRequestRun, /delivery = await deliverPostPrompt\(key, `\$\{opening\.header\}\$\{text\}`, buffered\.settle, \{ isAccountsNoteCarrier: true, keptPrompt \}, headerRequest, \{ kind: 'scheduler' \}\);/, 'the scheduler\'s request it opened');
  });

  it('leaving the folder refuses messages until the binding is gone, so a post that waited meets an unbound topic instead of starting a fresh agent in the folder being left (review 27 nit 4)', () => {
    const unbind = getBody('async function unbindThread(', "command('ls', async");
    assert.ok(unbind.indexOf('const stopRefusingMessages = conversationEndings.refuseMessages(key);') >= 0 && unbind.indexOf('const stopRefusingMessages = conversationEndings.refuseMessages(key);') < unbind.indexOf('await clearPinnedStatus(key);'), 'from its top, before its first await');
    assert.ok(unbind.indexOf('await state.removeBinding(key);') < unbind.indexOf('stopRefusingMessages();'), 'until the binding is gone');
    assert.match(unbind, /\} finally \{\n\s*stopRefusingMessages\(\);/, 'on every way out');
  });

  it('a bridged move reads what the agent took in at the moment its bridge reads the transcript, and hands it to the cancel (review 27 nit 5)', () => {
    for (const [name, body, reading] of [
      ['the limit move', getBody('async function switchTopicToFallbackEntryNow(', 'function checkIsFallbackMoveAcrossBackends('), 'const endReading = readHandedOverConversation(key);'],
      ['the operator\'s move', getBody('async function executeBackendSwitch(', 'async function checkIsPickBeyondLimit('), 'const endReading = options.isBridged ? readHandedOverConversation(key) : readEndedConversation(key);'],
    ] as const) {
      const readAt = indexIn(body, reading);
      assert.ok(readAt < body.indexOf('await buildFallbackBridge('), `${name}: read before the bridge`);
      assert.match(body, /await moveTopicToOtherBackend\([^;]*endReading(?: \}|,(?:\s*\/\/[^\n]*)*\s*openCodeAccount: [^;]*\})\);/, `${name}: handed to the move`);
    }
    assert.match(getBody('async function switchThreadAdapter(', '/**\n * @description The post-start "ready" notice'), /cancelEndingConversationRequests\(key, options\.endReading, \{ isKeptForNextAgent: newName !== terminalAdapterName \}\);/);
  });

  it('a message whose request an ending command closed while it was in delivery is refused at its write — also once the command is over — never written into the conversation that follows under the closed request (review 28 nit 4)', () => {
    const onEnding = getBody('function cancelEndingConversationRequests(', '/**\n * @name SchedulerWiringDeps');
    assert.match(onEnding, /for \(const \[requestId, conversationKey\] of personPromptsInDelivery\) \{\n\s*if \(conversationKey === keyToString\(key\)\) personPromptsEndedInDelivery\.add\(requestId\);\n\s*\}/, 'the command marks its own conversation\'s in-delivery prompts, synchronously at its call');
    const write = getBody('function deliverPersonPromptAtWrite(', 'function createPersonBufferedSettle(');
    assert.match(write, /checkIsRefused: \(\) => checkIsPersonPromptRefused\(key, requestId\),/);
    assert.match(getBody('function checkIsPersonPromptRefused(', '/**\n * @description Write a person\'s prompt by the state of the session NOW'), /return conversationEndings\.checkIsRefusingMessages\(keyToString\(key\)\) \|\| \(requestId !== null && personPromptsEndedInDelivery\.has\(requestId\)\);/);
    assert.match(getBody('async function forwardPromptToAgent(', 'interface PromptForwardOptions'), /checkIsRefused: \(\) => checkIsPersonPromptRefused\(key, options\.requestId \?\? null\),/, 'and at the adopt-replay re-route');
    const inRequest = getBody('async function deliverPersonPromptInRequest(', 'function checkIsPersonPromptRefused(');
    assert.match(inRequest, /personPromptsInDelivery\.set\(requestId, keyToString\(key\)\);/);
    assert.match(inRequest, /\} finally \{\n\s*if \(marked\.requestId !== null\) \{\n\s*personPromptsInDelivery\.delete\(marked\.requestId\);\n\s*personPromptsEndedInDelivery\.delete\(marked\.requestId\);/, 'both marks end with the delivery');
  });

  it('the reading of what the agent took in reads what its process already wrote first: a switch moments after a message does not tell its person the agent never read it while the bridge carries it (review 28, own pass)', () => {
    assert.match(botSource, /requestWakeUpEngine = new RequestWakeUpEngine\(\{\n\s*ledger: requestLedger,\n\s*probeTurn: probeThreadTurn,\n\s*refreshProcessState: \(key\) => getThreadAdapter\(key\)\.refreshWorkingState\?\.\(key\),/, 'the engine reads it first (`wakeUpEngine.test.ts`), the adapter drains its tail (`claudeJsonStreamRefreshWorkingState.test.ts`)');
  });

  it('every routing point reads whether the process takes input, and so does the ensure\'s plan: the adapter\'s own suspend after a torn frame is resumed for the prompt, not read `ready` while the prompt meets a dying process (review 25 nits 4 and 7)', () => {
    assert.match(getBody('async function bringAgentSessionUp(', 'function getResumableSessionId('), /const plan = getEnsureSessionPlan\(\{\n(?:\s*\/\/[^\n]*\n)*\s*isActive: checkIsAcceptingInput\(key\),/, 'the process alone: a topic still owed its move to General\'s OpenCode account is live, not to be resumed');
    assert.match(getBody('async function forwardPromptToAgent(', 'interface PromptForwardOptions'), /checkIsSessionActive: \(\) => checkIsTakingPrompts\(key\) && !\(isTechnicalPrompt && \(adapter\.checkIsBusy\?\.\(key\) \?\? false\)\),/, 'the adopt-replay re-route, the technical prompt\'s idle test kept');
  });
});

describe('deliverLatePrompt: a prompt decided on at arrival, delivered by what the session is NOW', () => {
  /** `afterWake`: what the session is when a wake that brought it up resolves (absent: live, no window). */
  function createPorts(state: { isWindowOpen: boolean; isSessionActive: boolean; isWakeOk?: boolean; isWakeFailureTold?: boolean; isWakeEnded?: boolean; isRefused?: boolean; isTechnical?: boolean; forwardOutcome?: LatePromptOutcome; afterWake?: Array<{ isWindowOpen: boolean; isSessionActive: boolean }> }): { ports: LatePromptDeliveryPorts; steps: string[] } {
    const steps: string[] = [];
    const afterWake = [...(state.afterWake ?? [])];
    return {
      steps,
      ports: {
        isTechnical: state.isTechnical,
        checkIsWindowOpen: () => state.isWindowOpen,
        checkIsSessionActive: () => state.isSessionActive,
        buffer: async () => { steps.push('buffer'); },
        wake: async () => {
          steps.push('wake');
          const isAwake = state.isWakeOk ?? true;
          if (isAwake) Object.assign(state, afterWake.shift() ?? { isWindowOpen: false, isSessionActive: true });
          return { isAwake, isFailureTold: state.isWakeFailureTold ?? false, ...(state.isWakeEnded === true ? { isEnded: true } : {}) };
        },
        ...(state.isRefused === undefined ? {} : { checkIsRefused: () => state.isRefused === true }),
        reportRefused: async () => { steps.push('reportRefused'); },
        forward: async () => {
          steps.push('forward');
          return state.forwardOutcome ?? 'forwarded';
        },
        reportNoSession: async (isAlreadyTold) => { steps.push(isAlreadyTold ? 'reportNoSession(alreadyTold)' : 'reportNoSession'); },
      },
    };
  }

  it('the idle stop under way (its window open, the process still reads active): buffered, never written to the process', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: true, isSessionActive: true });
    assert.equal(await deliverLatePrompt(ports), 'buffered');
    assert.deepEqual(steps, ['buffer']);
  });

  it('a prompt kept until OpenCode is ready: neither buffered, woken for nor forwarded; an ending command refuses it all the same', async () => {
    for (const state of [{ isWindowOpen: true, isSessionActive: true }, { isWindowOpen: false, isSessionActive: false }, { isWindowOpen: false, isSessionActive: true }]) {
      const { ports, steps } = createPorts(state);
      assert.equal(await deliverLatePrompt({ ...ports, hold: () => Promise.resolve('held') }), 'held');
      assert.deepEqual(steps, []);
    }
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: true, isRefused: true });
    assert.equal(await deliverLatePrompt({ ...ports, hold: () => Promise.resolve('held') }), 'noSession');
    assert.deepEqual(steps, ['reportRefused']);
  });

  it('the process gone meanwhile: the conversation is woken, then the prompt forwarded to it', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: false });
    assert.equal(await deliverLatePrompt(ports), 'forwarded');
    assert.deepEqual(steps, ['wake', 'forward']);
  });

  it('a wake that finds nothing to resume: the person is told, and nothing is forwarded (no "working" topic over a dropped text)', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: false, isWakeOk: false });
    assert.equal(await deliverLatePrompt(ports), 'noSession');
    assert.deepEqual(steps, ['wake', 'reportNoSession']);
  });

  it('a wake whose start failed and said why: reported without a second, generic line', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: false, isWakeOk: false, isWakeFailureTold: true });
    assert.equal(await deliverLatePrompt(ports), 'noSession');
    assert.deepEqual(steps, ['wake', 'reportNoSession(alreadyTold)']);
  });

  it('a forward that itself ends in no session (a prompt that waited for an adopt replay) is the answer — the wake report is not run for it', async () => {
    for (const state of [{ isWindowOpen: false, isSessionActive: true }, { isWindowOpen: false, isSessionActive: false }]) {
      const { ports, steps } = createPorts({ ...state, forwardOutcome: 'noSession' });
      assert.equal(await deliverLatePrompt(ports), 'noSession', JSON.stringify(state));
      assert.ok(!steps.includes('reportNoSession') && !steps.includes('reportNoSession(alreadyTold)'), `the forward told the person already: ${JSON.stringify(state)}`);
    }
  });

  it('a wake routes the prompt once more by what the session is when it resolves: a stop that began during the wake\'s awaits (its notice) takes it into its window, never the stopping process (review 19 nit 2)', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: false, afterWake: [{ isWindowOpen: true, isSessionActive: true }] });
    assert.equal(await deliverLatePrompt(ports), 'buffered');
    assert.deepEqual(steps, ['wake', 'buffer']);
  });

  it('a session gone again by the time its wake resolves is woken once more; gone after that too, the prompt reaches no session and that is said', async () => {
    const once = createPorts({ isWindowOpen: false, isSessionActive: false, afterWake: [{ isWindowOpen: false, isSessionActive: false }, { isWindowOpen: false, isSessionActive: true }] });
    assert.equal(await deliverLatePrompt(once.ports), 'forwarded');
    assert.deepEqual(once.steps, ['wake', 'wake', 'forward']);
    const never = createPorts({ isWindowOpen: false, isSessionActive: false, afterWake: [{ isWindowOpen: false, isSessionActive: false }, { isWindowOpen: false, isSessionActive: false }] });
    assert.equal(await deliverLatePrompt(never.ports), 'noSession');
    assert.deepEqual(never.steps, ['wake', 'wake', 'reportNoSession'], 'bounded: never a third wake, never a blind forward');
  });

  it('a live process: forwarded at once', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: true });
    assert.equal(await deliverLatePrompt(ports), 'forwarded');
    assert.deepEqual(steps, ['forward']);
  });

  it('a bot-made technical prompt (the todo reminder) that finds the stop window open or the session gone is dropped: no buffer, no wake, no report', async () => {
    for (const state of [{ isWindowOpen: true, isSessionActive: true }, { isWindowOpen: false, isSessionActive: false }, { isWindowOpen: true, isSessionActive: false }]) {
      const { ports, steps } = createPorts({ ...state, isTechnical: true });
      assert.equal(await deliverLatePrompt(ports), 'dropped', JSON.stringify(state));
      assert.deepEqual(steps, [], `nothing is done for it: ${JSON.stringify(state)}`);
    }
  });

  it('a technical prompt that finds a live session with no window is forwarded as any prompt is', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: true, isTechnical: true });
    assert.equal(await deliverLatePrompt(ports), 'forwarded');
    assert.deepEqual(steps, ['forward']);
  });

  it('a person\'s prompt while a command ends or replaces the conversation is refused, whatever the session reads as — a window, a live process, none: the ending command\'s line, nothing done for it (review 25 #1)', async () => {
    for (const state of [{ isWindowOpen: true, isSessionActive: true }, { isWindowOpen: false, isSessionActive: true }, { isWindowOpen: false, isSessionActive: false }]) {
      const { ports, steps } = createPorts({ ...state, isRefused: true });
      assert.equal(await deliverLatePrompt(ports), 'noSession', JSON.stringify(state));
      assert.deepEqual(steps, ['reportRefused'], JSON.stringify(state));
    }
  });

  it('a wake that brought the session up is routed again, and a command that began meanwhile refuses the prompt there', async () => {
    const state = { isWindowOpen: false, isSessionActive: false, isRefused: false };
    const { ports, steps } = createPorts(state);
    const wake = ports.wake;
    ports.wake = async () => {
      const result = await wake();
      state.isRefused = true;
      return result;
    };
    assert.equal(await deliverLatePrompt(ports), 'noSession');
    assert.deepEqual(steps, ['wake', 'reportRefused'], 'never written into the conversation a command now ends');
  });

  it('a bot-made post waits before EVERY routing of its write: a move that began while the post\'s wake brought the conversation back is waited out, and only then is the post forwarded (review 28 nit 2)', async () => {
    const steps: string[] = [];
    let isMoving = false;
    let endMove = (): void => {};
    const moveOver = new Promise<void>((resolve) => { endMove = resolve; });
    let isSessionActive = false;
    const delivering = deliverLatePrompt({
      checkIsWindowOpen: () => false,
      checkIsSessionActive: () => isSessionActive,
      waitBeforeRoute: async () => {
        steps.push('waitBeforeRoute');
        if (isMoving) await moveOver;
      },
      buffer: async () => { steps.push('buffer'); },
      wake: async () => {
        steps.push('wake');
        // The wake's resume brings the old backend back — and the operator's switch takes its hold meanwhile.
        isSessionActive = true;
        isMoving = true;
        return { isAwake: true, isFailureTold: false };
      },
      forward: async () => {
        steps.push('forward');
        return 'forwarded';
      },
      reportNoSession: async () => { steps.push('reportNoSession'); },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(steps, ['waitBeforeRoute', 'wake', 'waitBeforeRoute'], 'not written into the backend the move is leaving');
    isMoving = false;
    endMove();
    assert.equal(await delivering, 'forwarded');
    assert.deepEqual(steps, ['waitBeforeRoute', 'wake', 'waitBeforeRoute', 'forward']);
  });

  it('a prompt with no wait is routed in its caller\'s tick, as before: no await ahead of its first routing', () => {
    const steps: string[] = [];
    void deliverLatePrompt({
      checkIsWindowOpen: () => false,
      checkIsSessionActive: () => true,
      buffer: async () => { steps.push('buffer'); },
      wake: async () => ({ isAwake: false, isFailureTold: false }),
      forward: async () => {
        steps.push('forward');
        return 'forwarded';
      },
      reportNoSession: async () => {},
    });
    assert.deepEqual(steps, ['forward'], 'written synchronously');
  });

  it('a wake that found the conversation ended by a release while it waited: the ending command\'s line, not «no agent running» (review 25 #2)', async () => {
    const { ports, steps } = createPorts({ isWindowOpen: false, isSessionActive: false, isWakeOk: false, isWakeEnded: true });
    assert.equal(await deliverLatePrompt(ports), 'noSession');
    assert.deepEqual(steps, ['wake', 'reportRefused']);
  });

  /** The ways a person's message ends without an agent: refused at once, refused after its wake, no agent to wake, a wake that said why itself. */
  const untakenStates = [
    { isWindowOpen: false, isSessionActive: true, isRefused: true },
    { isWindowOpen: false, isSessionActive: false, isWakeOk: false, isWakeEnded: true },
    { isWindowOpen: false, isSessionActive: false, isWakeOk: false },
    { isWindowOpen: false, isSessionActive: false, isWakeOk: false, isWakeFailureTold: true },
  ];

  it('the bot stops while a person is being told that no agent takes their message: the stop does not tell them to send it again as well (TGC-145)', async () => {
    for (const state of untakenStates) {
      const inputs = createArrivingInputs<string>({ waitLimitMs: 1000 });
      const lostAtReport: number[] = [];
      await inputs.track({ key: 'topic', kind: 'text', messageId: 7 }, async (arrival) => {
        const { ports } = createPorts(state);
        const stopWhileTelling = async (): Promise<void> => { lostAtReport.push(inputs.close().length); };
        await deliverLatePrompt({ ...ports, arrival, reportRefused: stopWhileTelling, reportNoSession: stopWhileTelling });
      });
      assert.deepEqual(lostAtReport, [0], JSON.stringify(state));
    }
  });

  it('the stop has told a person to send their message again: they are not told once more that no agent takes it (TGC-145)', async () => {
    for (const state of untakenStates) {
      const inputs = createArrivingInputs<string>({ waitLimitMs: 1000 });
      const { ports, steps } = createPorts(state);
      await inputs.track({ key: 'topic', kind: 'text', messageId: 7 }, async (arrival) => {
        assert.equal(inputs.close().length, 1);
        assert.equal(await deliverLatePrompt({ ...ports, arrival }), 'noSession');
      });
      assert.ok(!steps.some((step) => step.startsWith('report')), `${JSON.stringify(state)}: ${steps.join(', ')}`);
    }
  });

  it('a prompt that is delivered keeps its ticket for the write itself, which claims it', async () => {
    const inputs = createArrivingInputs<string>({ waitLimitMs: 1000 });
    await inputs.track({ key: 'topic', kind: 'text', messageId: 7 }, async (arrival) => {
      const { ports } = createPorts({ isWindowOpen: false, isSessionActive: true });
      await deliverLatePrompt({ ...ports, arrival, forward: async () => { assert.equal(inputs.close().length, 1); return 'forwarded'; } });
    });
  });

  it('every way a person\'s prompt is written hands its ticket to the delivery', () => {
    for (const [name, line] of [['deliverPersonPromptAtWrite', '    arrival,\n'], ['forwardPromptToAgent', '    arrival: options.arrival,\n']]) {
      const body = getFunctionBody(name);
      assert.ok(body.slice(body.indexOf('deliverLatePrompt({')).includes(line), name);
    }
  });
});

describe('getLatePromptRoute: how a prompt decided on at arrival is delivered at forward time', () => {
  it('a start or a stop under way (its window open) → buffer, whatever the process reads as', () => {
    assert.equal(getLatePromptRoute({ isWindowOpen: true, isSessionActive: true }), 'buffer', 'a process being stopped still reads as active');
    assert.equal(getLatePromptRoute({ isWindowOpen: true, isSessionActive: false }), 'buffer');
  });

  it('no window, the process gone → wake the conversation; a live process → forward', () => {
    assert.equal(getLatePromptRoute({ isWindowOpen: false, isSessionActive: false }), 'wake');
    assert.equal(getLatePromptRoute({ isWindowOpen: false, isSessionActive: true }), 'forward');
  });

  it('a person\'s prompt while a command ends or replaces the conversation → refuse, ahead of any window (review 25 #1)', () => {
    for (const isWindowOpen of [true, false]) for (const isSessionActive of [true, false]) {
      assert.equal(getLatePromptRoute({ isWindowOpen, isSessionActive, isRefused: true }), 'refuse', JSON.stringify({ isWindowOpen, isSessionActive }));
    }
  });

  it('a technical prompt is never buffered or woken for: forward into a live session with no window, else drop', () => {
    assert.equal(getLatePromptRoute({ isWindowOpen: false, isSessionActive: true, isTechnical: true }), 'forward');
    assert.equal(getLatePromptRoute({ isWindowOpen: true, isSessionActive: true, isTechnical: true }), 'drop');
    assert.equal(getLatePromptRoute({ isWindowOpen: false, isSessionActive: false, isTechnical: true }), 'drop');
    assert.equal(getLatePromptRoute({ isWindowOpen: true, isSessionActive: false, isTechnical: true }), 'drop');
  });
});

describe('deliverPromptToSession: a bot-made prompt counts once it reached the session — never hangs on a window that closed meanwhile', () => {
  /** Long enough for every promise of a delivery to settle; a delivery still pending then is one nobody will ever settle. */
  const settleWindowMs = 1000;
  const hungMark = 'hung';
  /** Race `delivery` against {@link settleWindowMs}: what it resolved with (`delivered` for nothing), its failure, or {@link hungMark}. */
  async function readWithinWindow(delivery: Promise<string | void>): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(hungMark), settleWindowMs); });
    try {
      return await Promise.race([delivery.then((value) => value ?? 'delivered', (error: Error) => `failed: ${error.message}`), hung]);
    } finally {
      clearTimeout(timer);
    }
  }
  /** A bot post's wait for a command, during which the window it arrived in closes (the start ended, or the stop it waited behind). */
  function createWaitClosingWindow(): () => Promise<void> {
    return async () => { startupBuffer.closeWindow(keyToString(topicKey)); };
  }

  it('the window closed during the post\'s wait and the session is live: forwarded, and the post is done — the buffer\'s callback is never settled', async () => {
    startupBuffer.markStarting(keyToString(topicKey));
    const outcome = await readWithinWindow(deliverPromptToSession((onBufferedSettled) => deliverPromptOrBuffer(deps, topicKey, 'a wake-up', onBufferedSettled, { waitBeforeRoute: createWaitClosingWindow() })));
    assert.equal(outcome, 'delivered');
    assert.deepEqual(forwarded.map((entry) => entry.text), ['a wake-up']);
  });

  it('the window closed during the wait and no session is left to wake: the post fails as one that found no session', async () => {
    startupBuffer.markStarting(keyToString(topicKey));
    isSessionActive = false;
    isWakeOk = false;
    const outcome = await readWithinWindow(deliverPromptToSession((onBufferedSettled) => deliverPromptOrBuffer(deps, topicKey, 'a wake-up', onBufferedSettled, { waitBeforeRoute: createWaitClosingWindow() })));
    assert.equal(outcome, `failed: ${noSessionForPostError}`);
    assert.deepEqual(forwarded, []);
  });

  it('buffered behind a window that stays open: done only once the replay wrote it, and failed when the window dropped it', async () => {
    startupBuffer.markStarting(keyToString(topicKey));
    const replayed = deliverPromptToSession((onBufferedSettled) => deliverPromptOrBuffer(deps, topicKey, 'replayed later', onBufferedSettled));
    assert.equal(await readWithinWindow(replayed), hungMark, 'it waits for the replay');
    assert.deepEqual(await replayTexts(startupBuffer, topicKey), ['replayed later']);
    assert.equal(await readWithinWindow(replayed), 'delivered');

    startupBuffer.markStarting(keyToString(topicKey));
    const dropped = deliverPromptToSession((onBufferedSettled) => deliverPromptOrBuffer(deps, topicKey, 'dropped', onBufferedSettled));
    startupBuffer.discardPrompts(keyToString(topicKey));
    assert.equal(await readWithinWindow(dropped), `failed: ${bufferedPromptDroppedError}`);
  });

  it('waitForPromptInSession answers where the prompt went instead of failing on no session: the adopt replay\'s re-route hands that on, so a topic fire closes the request it opened (review 2 of t80, #1)', async () => {
    startupBuffer.markStarting(keyToString(topicKey));
    isSessionActive = false;
    isWakeOk = false;
    const deliverWithClosingWait = (onBufferedSettled: BufferedPromptSettled) => deliverPromptOrBuffer(deps, topicKey, 'a fire', onBufferedSettled, { waitBeforeRoute: createWaitClosingWindow() });
    assert.equal(await readWithinWindow(waitForPromptInSession(deliverWithClosingWait)), 'noSession', 'the window closed during the wait and nothing could be woken');
    assert.deepEqual(forwarded, []);

    isSessionActive = true;
    startupBuffer.markStarting(keyToString(topicKey));
    assert.equal(await readWithinWindow(waitForPromptInSession(deliverWithClosingWait)), 'forwarded', 'the window closed and the session is live');

    // Buffered: the wait for the replay and a drop are the block's tests above (`deliverPromptToSession` only wraps this); here, the answer.
    startupBuffer.markStarting(keyToString(topicKey));
    const replayed = waitForPromptInSession((onBufferedSettled) => deliverPromptOrBuffer(deps, topicKey, 'replayed later', onBufferedSettled));
    assert.deepEqual(await replayTexts(startupBuffer, topicKey), ['replayed later'], 'it waited in the buffer');
    assert.equal(await readWithinWindow(replayed), 'forwarded', 'a buffered prompt reads as forwarded once replayed');
  });
});
