/**
 * @description The per-thread identical-output backstop (S2, flood 2026-06-16):
 * a Claude topic emitted one box-drawing table ~500 byte-identical times. This
 * guard caps a runaway of byte-identical LARGE permanent outputs regardless of
 * which emit path produced them — defense-in-depth behind the table-emit
 * root-cause fix.
 *
 * Load-bearing assertions (in tradeoff order):
 *  - a byte-identical LARGE output within the window is SUPPRESSED;
 *  - DIFFERENT text passes (never a fuzzy match — a genuine change always emits);
 *  - text < identicalOutputMinChars passes (short answers repeat legitimately);
 *  - an identical output OUTSIDE the time window passes (a deliberate re-print
 *    minutes apart is not a flood);
 *  - per-thread isolation: an identical output in another thread does not
 *    suppress this thread's first send;
 *  - reset clears a thread's history (session boundary, a new message);
 *  - a text at another place of the conversation's history is another text, also with the same words (TGC-159).
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  createIdenticalOutputGuard,
  checkIsIdenticalOutputRepeat,
  recordRecentOutput,
  identicalOutputMinChars,
  identicalOutputWindowMs,
  identicalOutputWindowSize,
} from '../utils/identicalOutputGuard';
import { botSource, getFunctionBody, getSourceSlice } from './botSource';

/** A LARGE block (≥ min chars) — the only kind the guard acts on. */
const largeBlock = 'X'.repeat(identicalOutputMinChars + 50);
const otherLargeBlock = 'Y'.repeat(identicalOutputMinChars + 50);
const threadA = '-100:4242';
const threadB = '-100:2345';

// ─── stateful guard (the wiring contract) ────────────────────────────────────

test('guard: a byte-identical large output within the window is suppressed', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now), false, 'first send passes + is recorded');
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 12_000), true, 'identical repeat suppressed');
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 24_000), true, 'still suppressed within window');
});

test('guard: different text always passes', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now), false);
  assert.equal(guard.checkAndRecord(threadA, otherLargeBlock, now + 1_000), false, 'different block emits');
});

test('guard: a short output is never guarded (passes even when repeated)', () => {
  const guard = createIdenticalOutputGuard();
  const shortBlock = 'done';
  assert.ok(shortBlock.length < identicalOutputMinChars);
  const now = 1_000_000;
  assert.equal(guard.checkAndRecord(threadA, shortBlock, now), false);
  assert.equal(guard.checkAndRecord(threadA, shortBlock, now + 1_000), false, 'repeated short answer still passes');
  assert.equal(guard.checkAndRecord(threadA, shortBlock, now + 2_000), false);
});

test('guard: an identical output outside the time window passes', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now), false);
  assert.equal(
    guard.checkAndRecord(threadA, largeBlock, now + identicalOutputWindowMs + 1),
    false,
    'an identical re-print after the window aged out is not a flood',
  );
});

test('guard: per-thread isolation — another thread does not suppress this one', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now), false);
  assert.equal(
    guard.checkAndRecord(threadB, largeBlock, now + 1_000),
    false,
    'the same text in another thread is a first send there',
  );
});

test('guard: reset clears a thread history (session boundary)', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now), false);
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 1_000), true);
  guard.reset(threadA);
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 2_000), false, 'after reset the repeat is a fresh send');
});

test('guard: only the last N outputs are remembered (window size eviction)', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  // Send the target, then push identicalOutputWindowSize distinct large blocks
  // so the target evicts; a later identical target is then a fresh send.
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now), false);
  for (let n = 0; n < identicalOutputWindowSize; n += 1) {
    guard.checkAndRecord(threadA, `${'Z'.repeat(identicalOutputMinChars)}-${n}`, now + n + 1);
  }
  assert.equal(
    guard.checkAndRecord(threadA, largeBlock, now + 100),
    false,
    'the target evicted past the window size → a fresh send',
  );
});

test('guard: the same long answer to the next question is another text: it has a place of its own in the history (TGC-159)', () => {
  const guard = createIdenticalOutputGuard();
  const now = 1_000_000;
  const first = { sessionId: 'ses_1', messageId: 'msg_2', partId: 'prt_1', length: largeBlock.length };
  const second = { ...first, messageId: 'msg_4', partId: 'prt_2' };
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now, first), false);
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 5_000, second), false, 'the second answer is shown');
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 6_000, { ...second }), true, 'the same answer delivered twice is not');
  assert.equal(guard.checkAndRecord(threadA, largeBlock, now + 7_000), false, 'a line outside the history is not that answer');
});

// ─── what `bot.ts` asks it (it cannot be imported) ───────────────────────────

test('wiring: what a person hands the agent forgets what was shown before it, by every way there: a message, and past the forward a shell command, a digit, a code, a key', () => {
  assert.match(getFunctionBody('forwardPromptToLiveAgent'), /\n  markNeedsNewMessage\(key\);\n  noteInputReachesAgent\(key\);/);
  assert.match(getFunctionBody('noteInputReachesAgent'), /\{\n  identicalOutputGuard\.reset\(keyToString\(key\)\);\n\}/);
  const lines = botSource.split('\n').map((line) => line.trim());
  const pastTheForward = lines.flatMap((line, index) => (/^adapter\.(?:sendInput|sendEnter|sendArrow|sendTab|sendEscape|answerQuestion)\(/.test(line) ? [{ line, before: lines[index - 1] }] : []));
  assert.deepEqual(pastTheForward.filter(({ before }) => before !== 'noteInputReachesAgent(key);'), []);
  assert.ok(pastTheForward.length >= 12, `y, n, enter, up, down, tab, esc, a menu's option typed and tapped, a sign-in code, a shell command, an answer: ${pastTheForward.length}`);
  // The interrupt is a key too; the bot's own ones, before a prompt or a stop, are no person's input.
  assert.match(getSourceSlice("command('c', ", "command('y', "), /noteInputReachesAgent\(key\);\n    adapter\.sendSignal\(key, 'SIGINT'\);/);
});

test('wiring: a text is asked about with its place, and one read from Claude\'s log, which tells each text once, is not asked about', () => {
  const body = getFunctionBody('deliverAgentOutput');
  assert.match(body, /const isToldOnce = meta\?\.isContinuation \|\| checkIsJsonStreamBackend\(getThreadAdapter\(key\)\.name\);/);
  assert.match(body, /if \(!isToldOnce && identicalOutputGuard\.checkAndRecord\(keyToString\(key\), output, Date\.now\(\), meta\?\.position\)\) \{/);
});

// ─── pure helpers (used by the guard) ────────────────────────────────────────

test('checkIsIdenticalOutputRepeat: matches an in-window identical record', () => {
  const now = 5_000;
  const history = [{ text: largeBlock, sentAtMs: now - 10_000 }];
  assert.equal(checkIsIdenticalOutputRepeat(largeBlock, history, now), true);
});

test('checkIsIdenticalOutputRepeat: a short candidate is never a repeat', () => {
  const now = 5_000;
  const short = 'hi';
  const history = [{ text: short, sentAtMs: now - 1_000 }];
  assert.equal(checkIsIdenticalOutputRepeat(short, history, now), false);
});

test('checkIsIdenticalOutputRepeat: an aged-out record does not match', () => {
  const now = 1_000_000;
  const history = [{ text: largeBlock, sentAtMs: now - identicalOutputWindowMs - 1 }];
  assert.equal(checkIsIdenticalOutputRepeat(largeBlock, history, now), false);
});

test('recordRecentOutput: a short output is not recorded (would only waste a slot)', () => {
  const next = recordRecentOutput([], 'tiny', 1_000);
  assert.deepEqual(next, []);
});

test('recordRecentOutput: keeps only the last identicalOutputWindowSize records, newest last', () => {
  let history: ReturnType<typeof recordRecentOutput> = [];
  for (let n = 0; n < identicalOutputWindowSize + 3; n += 1) {
    history = recordRecentOutput(history, `${largeBlock}-${n}`, n);
  }
  assert.equal(history.length, identicalOutputWindowSize);
  assert.equal(history[history.length - 1].text, `${largeBlock}-${identicalOutputWindowSize + 2}`, 'newest last');
  assert.equal(history[0].text, `${largeBlock}-3`, 'oldest kept is the (size+3 - size)=3rd');
});
