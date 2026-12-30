/**
 * @description Prompts held during an armed usage-limit wait (Jira plan R23):
 * the queue's bound and dedup, what the resume forwards, and that a held prompt
 * is NEVER dropped — it rides the prompt the operator sends to end the wait, or
 * survives a session end (and a restart) to reach the next session. Plus the
 * bot's wiring, shared by the scheduler and Jira. When it leaves the hold, by
 * what became of the message it rode: `limitHeldPromptsWiring.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StateStore } from '../state';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import {
  getHeldPromptsText,
  getHeldPromptsWith,
  getLimitResumeMessage,
  getTextWithHeldPrompts,
  heldPromptsHeader,
  limitHeldPromptsMax,
  pauseHeldPromptsHeader,
  type LimitHeldPrompt,
} from '../utils/limitHeldPrompts';
import { LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import { getPromptWithMessageContext } from '../utils/messageContext';
import { removeStoreFolder } from './stateStoreTestKit';

const topicKey = makeTelegramKey(-1001234567890, 42);
const otherTopicKey = makeTelegramKey(-1001234567890, 43);
const scheduledRun = '[Scheduled run "digest"]\nCollect the news.';
const otherScheduledRun = '[Scheduled run "backup"]\nCheck the backups.';
/** The same run, as it reads once it arrives late (R27). */
const scheduledRunDueAt = (clock: string): string => `[Scheduled run "digest" · was due at 2026-10-03 ${clock}]\nCollect the news.`;
const prompts = (...texts: string[]): LimitHeldPrompt[] => texts.map((text) => ({ text }));

/** What the agent reads of `text` and what is held, taken by it. */
function forwardWithHeld(queue: LimitHeldPromptQueue, text: string): string {
  const held = queue.listForForward(topicKey);
  queue.claim(topicKey, held).commit();
  return getTextWithHeldPrompts(text, held);
}

/** What a new session reads on its own, taken by it. */
function startWithHeld(queue: LimitHeldPromptQueue, key = topicKey): string | null {
  const held = queue.listForStart(key);
  queue.claim(key, held).commit();
  return getHeldPromptsText(held);
}

describe('getHeldPromptsWith', () => {
  it('appends in order and drops the oldest past the bound', () => {
    assert.deepEqual(getHeldPromptsWith(prompts('a'), { text: 'b' }), { held: prompts('a', 'b'), droppedCount: 0 });
    const full = prompts(...Array.from({ length: limitHeldPromptsMax }, (_, index) => `p${index}`));
    assert.deepEqual(getHeldPromptsWith(full, { text: 'newest' }), { held: [...full.slice(1), { text: 'newest' }], droppedCount: 1 });
  });

  it('a recurring job firing all through a long wait is held once, like one catch-up', () => {
    assert.deepEqual(getHeldPromptsWith(prompts(scheduledRun, 'b'), { text: scheduledRun }), { held: prompts(scheduledRun, 'b'), droppedCount: 0 });
  });

  it('…even though each fire says another due time (R27): the first is kept, nothing else is pushed out', () => {
    const others = prompts(...Array.from({ length: limitHeldPromptsMax - 1 }, (_, index) => `p${index}`));
    let held: LimitHeldPrompt[] = [...others, { text: scheduledRun, heldText: scheduledRunDueAt('09:00') }];
    for (const clock of ['09:15', '09:30', '09:45']) {
      const next = getHeldPromptsWith(held, { text: scheduledRun, heldText: scheduledRunDueAt(clock) });
      assert.equal(next.droppedCount, 0);
      held = next.held;
    }
    assert.deepEqual(held, [...others, { text: scheduledRun, heldText: scheduledRunDueAt('09:00') }]);
  });
});

describe('getTextWithHeldPrompts / getHeldPromptsText', () => {
  it('the forwarded text first, then the held prompts in arrival order — a held copy of the text itself is not repeated', () => {
    assert.equal(getTextWithHeldPrompts('mine', prompts('a', 'b')), `mine\n\n${heldPromptsHeader}\n\na\n\nb`);
    assert.equal(getTextWithHeldPrompts(scheduledRun, prompts(scheduledRun, 'b')), `${scheduledRun}\n\n${heldPromptsHeader}\n\nb`);
  });

  it('no header when nothing is left to hold after the text: only the text\'s own copy was held', () => {
    assert.equal(getTextWithHeldPrompts(scheduledRun, prompts(scheduledRun)), scheduledRun);
    assert.equal(getTextWithHeldPrompts('mine', []), 'mine');
  });

  it('a held run under a FORWARDED message sits below a line of its own, so it never reads as the rest of the forwarded words', () => {
    const forwardedMark = '[Forwarded message · from: channel "Ops Alerts" · originally sent: 2026-11-06T14:20:00+04:00]';
    const forwardedWords = 'ALERT: disk 91% on web-1';
    const ownBody = getPromptWithMessageContext(forwardedWords, { block: forwardedMark, isForwarded: true });
    const delivered = getTextWithHeldPrompts(ownBody, prompts(scheduledRun));
    assert.equal(delivered, `${forwardedMark}\n\n${forwardedWords}\n\n${heldPromptsHeader}\n\n${scheduledRun}`);
    const [forwardedPart, heldPart] = delivered.split(`\n\n${heldPromptsHeader}\n\n`);
    assert.ok(forwardedPart.endsWith(forwardedWords) && !forwardedPart.includes(scheduledRun), 'the forwarded part ends with the forwarded words');
    assert.equal(heldPart, scheduledRun, 'the held run is a part of its own');
  });

  it('a held run says when it was due; the same run forwarded at once is not repeated by its late copy (R27)', () => {
    const held: LimitHeldPrompt[] = [{ text: scheduledRun, heldText: scheduledRunDueAt('09:00') }, { text: 'b' }];
    assert.equal(getTextWithHeldPrompts('mine', held), `mine\n\n${heldPromptsHeader}\n\n${scheduledRunDueAt('09:00')}\n\nb`);
    assert.equal(getTextWithHeldPrompts(scheduledRun, held), `${scheduledRun}\n\n${heldPromptsHeader}\n\nb`);
  });

  it('on their own: one message, or nothing', () => {
    assert.equal(getHeldPromptsText(prompts('a', 'b')), 'a\n\nb');
    assert.equal(getHeldPromptsText([{ text: scheduledRun, heldText: scheduledRunDueAt('09:00') }]), scheduledRunDueAt('09:00'));
    assert.equal(getHeldPromptsText([]), null);
  });
});

describe('pause items (S4b)', () => {
  const pauseItem = (text: string): LimitHeldPrompt => ({ text, heldFor: 'pause', kind: 'update', requestId: 'req_a' });

  it('the cap counts and drops only the limit wait\'s items: a pause item is never dropped', () => {
    const pauseItems = Array.from({ length: 12 }, (_, index) => pauseItem(`c${index}`));
    const limitItems = prompts(...Array.from({ length: limitHeldPromptsMax }, (_, index) => `p${index}`));
    const { held, droppedCount } = getHeldPromptsWith([...pauseItems, ...limitItems], { text: 'newest' });
    assert.equal(droppedCount, 1);
    assert.deepEqual(held.filter((prompt) => prompt.heldFor === 'pause'), pauseItems, 'all 12 comments kept');
    assert.deepEqual(held.filter((prompt) => prompt.heldFor !== 'pause').map((prompt) => prompt.text), [...limitItems.slice(1).map((prompt) => prompt.text), 'newest']);
  });

  it('pause items arrive under the pause\'s own header, after a limit wait\'s', () => {
    const text = getTextWithHeldPrompts('continue', [{ text: 'run' }, pauseItem('comment')]);
    assert.equal(text, ['continue', heldPromptsHeader, 'run', pauseHeldPromptsHeader, 'comment'].join('\n\n'));
  });
});

describe('getLimitResumeMessage', () => {
  it('the "continue" nudge resumes the interrupted turn — held prompts ride it, they never replace it', () => {
    assert.deepEqual(getLimitResumeMessage({ continueNudge: 'continue', untakenRequestPrompts: undefined }), { text: 'continue', carriedRequestIds: [] });
  });

  it('a request whose prompt never reached the agent gets that prompt instead (R21), naming the requests it carries', () => {
    assert.deepEqual(getLimitResumeMessage({ continueNudge: 'continue', untakenRequestPrompts: { text: 'req', requestIds: ['req_1'] } }), { text: 'req', carriedRequestIds: ['req_1'] });
  });
});

describe('LimitHeldPromptQueue — a held prompt is never dropped', () => {
  let fakeHome: string;
  let originalHome: string | undefined;
  let dataDir: string;
  let createdStores: StateStore[];
  let isLimitWaitArmed: boolean;

  async function createStore(): Promise<StateStore> {
    const store = new StateStore(dataDir, { saveDebounceMs: 5 });
    await store.init();
    createdStores.push(store);
    return store;
  }

  function createQueue(store: StateStore): LimitHeldPromptQueue {
    return new LimitHeldPromptQueue({ store, checkIsLimitWaitArmed: () => isLimitWaitArmed });
  }

  beforeEach(() => {
    originalHome = process.env.HOME;
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-held-'));
    process.env.HOME = fakeHome;
    dataDir = path.join(fakeHome, 'data');
    createdStores = [];
    isLimitWaitArmed = true;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeStoreFolder(fakeHome, createdStores);
  });

  it('a pause holds as a pause item (a limit wait beside it too); the gate stays shut while either holds', async () => {
    isLimitWaitArmed = false;
    let isPauseHolding = true;
    const store = await createStore();
    const queue = new LimitHeldPromptQueue({ store, checkIsLimitWaitArmed: () => isLimitWaitArmed, checkIsPauseHolding: () => isPauseHolding });
    assert.equal(queue.holdPrompt(topicKey, 'comment', undefined, { kind: 'update', requestId: 'req_a' }), true);
    assert.equal(queue.holdPrompt(topicKey, scheduledRun), true);
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), [
      { text: 'comment', heldFor: 'pause', kind: 'update', requestId: 'req_a' },
      { text: scheduledRun, heldFor: 'pause', kind: 'prompt' },
    ]);
    assert.equal(forwardWithHeld(queue, 'x'), 'x', 'nothing leaves while the pause holds');
    isPauseHolding = false;
    assert.equal(startWithHeld(queue), null, 'a session start releases no pause item');
    assert.equal(forwardWithHeld(queue, 'newer request'), ['newer request', pauseHeldPromptsHeader, 'comment', scheduledRun].join('\n\n'), 'a newer request\'s prompt carries them');
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), []);
  });

  it('a claim: other takers skip the claimed items; a landed write removes them, a failed one leaves them in order', async () => {
    const store = await createStore();
    const queue = new LimitHeldPromptQueue({ store, checkIsLimitWaitArmed: () => false, checkIsPauseHolding: () => false });
    queue.addPauseItem(topicKey, 'first', { kind: 'update' });
    queue.addPauseItem(topicKey, 'second', { kind: 'scheduler' });
    const claim = queue.claimPauseItems(topicKey);
    assert.deepEqual(claim.items.map((item) => item.text), ['first', 'second']);
    assert.deepEqual(queue.takePauseItems(topicKey), [], 'claimed: nobody else takes them');
    assert.equal(forwardWithHeld(queue, 'x'), 'x');
    claim.release();
    assert.deepEqual(queue.listPauseItems(topicKey).map((item) => item.text), ['first', 'second'], 'a failed write leaves them held, in order');
    const second = queue.claimPauseItems(topicKey);
    queue.addPauseItem(topicKey, 'during the write', { kind: 'update' });
    second.commit();
    assert.deepEqual(queue.takePauseItems(topicKey).map((item) => item.text), ['during the write'], 'what came during the write stays for its own path');
  });

  it('no wait armed: nothing is held, the post goes on', async () => {
    isLimitWaitArmed = false;
    const store = await createStore();
    assert.equal(createQueue(store).holdPrompt(topicKey, scheduledRun), false);
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), []);
  });

  it('while the wait is armed nothing is released', async () => {
    const store = await createStore();
    const queue = createQueue(store);
    assert.equal(queue.holdPrompt(topicKey, scheduledRun), true);
    assert.equal(forwardWithHeld(queue, 'continue'), 'continue');
    assert.equal(startWithHeld(queue), null);
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), prompts(scheduledRun));
  });

  it('a late copy is stored only where it differs; a recurring run is held once across fires (R27)', async () => {
    const store = await createStore();
    const queue = createQueue(store);
    assert.equal(queue.holdPrompt(topicKey, scheduledRun, scheduledRunDueAt('09:00')), true);
    assert.equal(queue.holdPrompt(topicKey, scheduledRun, scheduledRunDueAt('09:15')), true);
    assert.equal(queue.holdPrompt(topicKey, otherScheduledRun, otherScheduledRun), true);
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), [
      { text: scheduledRun, heldText: scheduledRunDueAt('09:00') },
      { text: otherScheduledRun },
    ]);
    isLimitWaitArmed = false;
    assert.equal(startWithHeld(queue), `${scheduledRunDueAt('09:00')}\n\n${otherScheduledRun}`);
  });

  it('the operator\'s message ends the wait: the held prompts go right after it, in arrival order, once', async () => {
    const store = await createStore();
    const queue = createQueue(store);
    queue.holdPrompt(topicKey, scheduledRun);
    queue.holdPrompt(topicKey, otherScheduledRun);

    isLimitWaitArmed = false; // the operator wrote: the wait is cancelled
    assert.equal(forwardWithHeld(queue, 'my question'), `my question\n\n${heldPromptsHeader}\n\n${scheduledRun}\n\n${otherScheduledRun}`);
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), []);
    assert.equal(forwardWithHeld(queue, 'next'), 'next', 'delivered once');
  });

  it('the session ends with the wait: the held prompts outlive it, and a restart, and go to the next session', async () => {
    const store = await createStore();
    createQueue(store).holdPrompt(topicKey, scheduledRun);
    isLimitWaitArmed = false; // the session ended: the wait is cancelled, nothing is forwarded

    await store.flush();
    const restartedStore = await createStore();
    const restartedQueue = createQueue(restartedStore);
    assert.deepEqual(restartedStore.getLimitHeldPrompts(topicKey), prompts(scheduledRun));

    // The next session starts with nothing typed during its boot: they go on their own.
    assert.equal(startWithHeld(restartedQueue), scheduledRun);
    assert.equal(startWithHeld(restartedQueue), null);
    await restartedStore.flush();
    assert.deepEqual((await createStore()).getLimitHeldPrompts(topicKey), [], 'the release is saved too');
  });

  it('a run due again while a message carries it is the same run; a restart meanwhile finds it held', async () => {
    const store = await createStore();
    const queue = createQueue(store);
    queue.holdPrompt(topicKey, scheduledRun);
    isLimitWaitArmed = false;
    const claim = queue.claim(topicKey, queue.listForForward(topicKey));
    await store.flush();
    assert.deepEqual((await createStore()).getLimitHeldPrompts(topicKey), prompts(scheduledRun));
    isLimitWaitArmed = true;
    queue.holdPrompt(topicKey, scheduledRun);
    queue.addOpenCodePrompt(topicKey, { kind: 'scheduler', text: scheduledRun });
    claim.commit();
    claim.release();
    assert.deepEqual(store.getLimitHeldPrompts(topicKey).map(({ heldFor }) => heldFor), ['openCode'], 'what is kept for OpenCode is another’s to take');
  });

  it('a claim that held nothing, settled late, leaves a newer message the only one that carries its run', async () => {
    const store = await createStore();
    const queue = createQueue(store);
    queue.holdPrompt(topicKey, scheduledRun);
    isLimitWaitArmed = false;
    const firstClaim = queue.claim(topicKey, queue.listForForward(topicKey));
    const emptyClaim = queue.claimPauseItems(topicKey);
    assert.deepEqual(emptyClaim.items, []);
    firstClaim.commit();
    isLimitWaitArmed = true;
    queue.holdPrompt(topicKey, otherScheduledRun);
    isLimitWaitArmed = false;
    const newerClaim = queue.claim(topicKey, queue.listForForward(topicKey));
    emptyClaim.commit();
    assert.equal(forwardWithHeld(queue, 'x'), 'x', 'the run is on its way with the newer message');
    newerClaim.release();
    assert.deepEqual(queue.listForForward(topicKey), prompts(otherScheduledRun), 'the newer message failed: the next one may take the run');
  });

  it('each conversation keeps its own', async () => {
    const store = await createStore();
    const queue = createQueue(store);
    queue.holdPrompt(topicKey, scheduledRun);
    isLimitWaitArmed = false;
    assert.equal(startWithHeld(queue, otherTopicKey), null);
    assert.deepEqual(store.getLimitHeldPrompts(topicKey), prompts(scheduledRun));
  });
});

describe('the bot holds and releases them (R23)', () => {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const getFunction = (header: string): string => {
    const start = botSource.indexOf(header);
    assert.ok(start >= 0, header);
    return botSource.slice(start, botSource.indexOf('\n}\n', start));
  };

  it('only an ARMED usage-limit wait (or a task pause, S4b) holds; the open request\'s own prompt stays with its request', () => {
    assert.match(getFunction('function holdPromptForLimitResume('), /\{\n\s*if \(holdPromptForLimitOrPause\(key, text, heldText, pauseItem\)\) return true;/, 'ahead of a hold for OpenCode');
    const hold = getFunction('function holdPromptForLimitOrPause(');
    assert.match(hold, /if \(!isPauseHolding && getArmedApiRetry\(key\)\?\.kind !== 'usageLimit'\) return false;/);
    assert.match(hold, /if \(checkIsPromptKeptByItsRequest\(key, text, pauseItem\)\) \{/);
    const kept = getFunction('function checkIsPromptKeptByItsRequest(');
    assert.match(kept, /if \(openRequests\.some\(\(request\) => request\.prompt === text\)\) return true;/);
    // A request post's text may be a delta of what its request keeps: known by its id while its prompt is not taken in (S4b).
    assert.match(kept, /request\.id === requestId && request\.prompt !== undefined && request\.isPromptTakenIn !== true/);
    // The last check before a routing (a pause that landed since the post's holds) leaves a request's own prompt with its request too.
    assert.match(getFunction('function deliverPostPrompt('), /taskPause\?\.checkIsHolding\(key\) === true && \(checkIsPromptKeptByItsRequest\(key, text, pauseItem\) \|\| limitHeldPrompts\.holdPrompt\(key, text, undefined, pauseItem\)\)/);
    assert.match(hold, /const isHeld = limitHeldPrompts\.holdPrompt\(key, text, heldText, pauseItem\);/);
    assert.match(botSource, /checkIsLimitWaitArmed: \(key\) => getArmedApiRetry\(key\)\?\.kind === 'usageLimit',/);
    assert.match(botSource, /checkIsPauseHolding: \(key\) => taskPause\?\.checkIsHolding\(key\) \?\? false,/);
  });

  it('the scheduler and the Jira connector post through the same hold', () => {
    assert.match(getFunction('function createSessionPostDeps('), /holdForLimitResume: \(conversationKey, text, heldText, pauseItem\) => \{\n\s*const key = keyFromString\(conversationKey\);\n\s*if \(keptPrompt === undefined\) return holdPromptForLimitResume\(key, text, heldText, pauseItem\);/);
    assert.match(getFunction('function createJiraSessionDeps('), /const sessionPostDeps = createSessionPostDeps\('person'\);/);
    assert.match(getFunction('function wireScheduler('), /\.\.\.createSessionPostDeps\('bot', keptPrompt\),/);
  });

  it('ending the wait never drops them: cancelling it leaves them alone', () => {
    assert.doesNotMatch(getFunction('function cancelApiRetry('), /limitHeldPrompts\./);
  });

  it('they ride the next prompt forwarded to a live session — the operator\'s message, the resume\'s nudge — and a recovery replays them', () => {
    const forward = getFunction('async function forwardPromptToLiveAgent(');
    assert.match(forward, /const ridingPrompts = isReplayable && adapter\.checkIsActive\(key\) \? limitHeldPrompts\.listForForward\(key\) : \[\];\n\s*const quotedBody = getTextWithHeldPrompts\(ownBody, ridingPrompts\);/);
    // The message's own words take the reply quote / forwarded mark; the held prompts follow the folded text, unmarked.
    assert.ok(forward.indexOf('const ownBody = getPromptWithMessageContext(text,') < forward.indexOf('limitHeldPrompts.listForForward'));
    const fold = forward.indexOf('limitHeldPrompts.listForForward');
    const cache = forward.indexOf('lastForwardedPrompt.set(keyToString(key), body);');
    assert.ok(fold > 0 && cache > fold, 'folded before the wedge-recovery cache');
  });

  it('a new session gets them after anything typed during its boot, or on their own', () => {
    const replay = getFunction('async function replayBufferedPrompts(');
    const loop = replay.indexOf('await startupPromptBuffer.replayPrompts(');
    const release = replay.indexOf('limitHeldPrompts.listForStart(key)');
    assert.ok(loop > 0 && release > loop);
    assert.match(getFunction('async function startAgentSession('), /void replayBufferedPrompts\(key\);/);
  });

  it('the messages that told of a wait are kept for /sleep only while that wait stands; ones landing after /sleep cancelled it are rewritten at once (mini-review 2, minor 1)', () => {
    const announce = getFunction('async function announceLimitWait(');
    assert.match(announce, /if \(limitWaitsCancelledBySleep\.has\(keyToString\(key\)\)\) \{\n\s*for \(const messageId of promisingMessageIds\) await editThreadMessage\(key, messageId, texts\.cancelledNotice\);\n\s*\} else if \(getArmedUsageLimit\(key\) !== null\) \{\n(?:\s*\/\/[^\n]*\n)*\s*await state\.addLimitWaitNotice\(key, promisingMessageIds, texts\.cancelledNotice\);/);
  });

  it('a tracker\'s limit texts name the instance\'s timezone; a topic\'s do not (R31)', () => {
    const texts = getFunction('function getLimitWaitTexts(');
    assert.match(texts, /const zoneSuffix = checkIsTelegramKey\(key\) \? '' : ` \$\{getCurrentTimezone\(\)\}`;/);
    assert.match(texts, /const time = `\$\{formatLocalClockWithDateIfNotToday\([^`]+\)\}\$\{zoneSuffix\}`;/);
  });

  it('a held Jira request is watched when its prompt is posted, not when it was held — through the tracker turn poster (trackerTurnPoster.test.ts runs it)', () => {
    const jiraSessionDeps = getFunction('function createJiraSessionDeps(');
    assert.match(jiraSessionDeps, /const trackerTurnPoster = createTrackerTurnPoster\(\{\n\s+post: \(key, prompt, options\) => postToSession\(sessionPostDeps, keyToString\(key\), prompt, adapterName, options\),/);
    // The connector's request and update posts are that poster's.
    assert.match(jiraSessionDeps, /postRequest: trackerTurnPoster\.postRequest,\n\s+postUpdate: trackerTurnPoster\.postUpdate,/);
  });
});

describe('what is kept while OpenCode is not ready, in the same list', () => {
  const createQueue = (gate: { isLimitArmed: boolean; isPaused: boolean }): { queue: LimitHeldPromptQueue; list: () => LimitHeldPrompt[] } => {
    let held: LimitHeldPrompt[] = [];
    const queue = new LimitHeldPromptQueue({
      store: { getLimitHeldPrompts: () => held, setLimitHeldPrompts: (_key, next) => { held = [...next]; } },
      checkIsLimitWaitArmed: () => gate.isLimitArmed,
      checkIsPauseHolding: () => gate.isPaused,
    });
    return { queue, list: () => held };
  };

  it('is taken by no limit, no pause and no new session, and counts against no cap', () => {
    const gate = { isLimitArmed: true, isPaused: false };
    const { queue, list } = createQueue(gate);
    for (let index = 0; index <= limitHeldPromptsMax; index += 1) queue.addOpenCodePrompt(topicKey, { kind: 'person', text: `m${index}`, messageId: index });
    queue.holdPrompt(topicKey, scheduledRun);
    gate.isPaused = true;
    queue.holdPrompt(topicKey, otherScheduledRun, undefined, { kind: 'scheduler' });
    assert.equal(list().length, limitHeldPromptsMax + 3);
    Object.assign(gate, { isLimitArmed: false, isPaused: false });
    assert.equal(startWithHeld(queue), scheduledRun);
    assert.deepEqual(queue.takePauseItems(topicKey).map(({ text }) => text), [otherScheduledRun]);
    assert.equal(forwardWithHeld(queue, 'now'), 'now');
    assert.equal(queue.listOpenCodePrompts(topicKey).length, limitHeldPromptsMax + 1);
  });

  it('a limit still holds the words that are kept there already', () => {
    const { queue, list } = createQueue({ isLimitArmed: true, isPaused: false });
    queue.addOpenCodePrompt(topicKey, { kind: 'scheduler', text: scheduledRun });
    queue.holdPrompt(topicKey, scheduledRun);
    assert.equal(list().length, 2);
  });

  it('a recurring job that fires again is kept once, two jobs of the same words twice', () => {
    const { queue } = createQueue({ isLimitArmed: false, isPaused: false });
    const createRun = (jobId: string) => ({
      kind: 'scheduler' as const,
      text: scheduledRun,
      run: {
        job: { id: jobId, threadKey: '-1001234567890:42', name: 'digest', spec: { kind: 'cron' as const, cronExpr: '0 9 * * *' }, prompt: 'Collect the news.', createdBy: 'user' as const, createdAt: '', updatedAt: '', nextRunAt: null },
        prompt: scheduledRun,
      },
    });
    assert.deepEqual([queue.addOpenCodePrompt(topicKey, createRun('a')), queue.addOpenCodePrompt(topicKey, createRun('a')), queue.addOpenCodePrompt(topicKey, createRun('b'))], [true, false, true]);
  });
});
