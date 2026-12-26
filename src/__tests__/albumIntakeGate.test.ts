/**
 * @description One intake check per album (`utils/albumIntakeGate.ts`), and its wiring in `bot.ts`: when the agent does not wake for the
 * first item, the whole album is refused with one notice, although the next item's wake would have worked (TGC-99).
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAlbumIntakeGate } from '../utils/albumIntakeGate';
import { getFunctionBody } from './botSource';

const keepMs = 1000;

/** A check whose runs answer `results` in order, as wakes of which the first fails and the next works do. */
function createChecks(results: boolean[]): { run: () => Promise<boolean>; countRuns: () => number } {
  let runs = 0;
  return { run: async () => results[runs++], countRuns: () => runs };
}

describe('createAlbumIntakeGate', () => {
  it('three items, the first check fails and the next would pass: checked once, and none is let in', async () => {
    const gate = createAlbumIntakeGate({ keepMs });
    const checks = createChecks([false, true, true]);
    const letIn = [await gate.check('album', checks.run), await gate.check('album', checks.run), await gate.check('album', checks.run)];
    assert.deepEqual([letIn, checks.countRuns()], [[false, false, false], 1]);
  });

  it('the first check passes and the next would fail: the whole album is let in', async () => {
    const gate = createAlbumIntakeGate({ keepMs });
    const checks = createChecks([true, false]);
    assert.deepEqual([await gate.check('album', checks.run), await gate.check('album', checks.run), checks.countRuns()], [true, true, 1]);
  });

  it('an item that comes while the first one is still checked waits for that answer, however long the check takes', async () => {
    let nowMs = 0;
    const gate = createAlbumIntakeGate({ keepMs, now: () => nowMs });
    let answer: (isLetIn: boolean) => void = () => {};
    const first = gate.check('album', () => new Promise((resolve) => { answer = resolve; }));
    nowMs = keepMs * 10;
    const second = gate.check('album', async () => true);
    answer(false);
    assert.deepEqual(await Promise.all([first, second]), [false, false]);
    assert.equal(await gate.check('album', async () => true), false, 'the answer is kept from its end on, not from its start');
  });

  it('each album is checked for itself, and an answer nobody used for the time it is kept is forgotten', async () => {
    let nowMs = 0;
    const gate = createAlbumIntakeGate({ keepMs, now: () => nowMs });
    assert.equal(await gate.check('first', async () => false), false);
    assert.equal(await gate.check('second', async () => true), true);
    nowMs = keepMs;
    assert.equal(await gate.check('first', async () => true), false, 'kept, and its time starts again');
    nowMs = keepMs * 2;
    assert.equal(await gate.check('first', async () => true), false);
    nowMs = keepMs * 3 + 1;
    assert.equal(await gate.check('first', async () => true), true);
  });

  it('an album is known as refused from the moment its check says so, before the line about it is out, and no other album is', async () => {
    const gate = createAlbumIntakeGate({ keepMs });
    let endLine: () => void = () => {};
    const check = gate.check('refused', async (noteRefused) => {
      noteRefused();
      await new Promise<void>((resolve) => { endLine = resolve; });
      return false;
    });
    await gate.check('taken', async () => true);
    assert.deepEqual(['refused', 'taken', 'neverSeen'].map((groupKey) => gate.checkIsRefused(groupKey)), [true, false, false]);
    endLine();
    assert.equal(await check, false);
    assert.equal(gate.checkIsRefused('refused'), true);
  });

  it('a check that throws decides nothing: the next item runs its own', async () => {
    const gate = createAlbumIntakeGate({ keepMs });
    await assert.rejects(gate.check('album', async () => { throw new Error('no reply was sent'); }), /no reply was sent/);
    assert.equal(await gate.check('album', async () => true), true);
  });
});

describe('an album in bot.ts', () => {
  it('its items go through the one check of their album, whose first notice that it is not taken is its only one', () => {
    const album = getFunctionBody('handleAlbumFile');
    assert.match(album, /const isLetIn = await albumIntakeGate\.check\(groupKey, \(noteRefused\) => \{\n\s*let isHintSent = false;\n[^]*?\n\s*return checkFileIntakeGatePassed\(key, arrival, async \(text, extra\) => \{\n\s*if \(isHintSent\) return;\n[^]*?\n\s*isHintSent = albumIntakeGate\.checkIsRefused\(groupKey\);\n\s*await replyToThread\(key, text, extra\);\n\s*\}, isFromTalker\);\n\s*\}\);\n\s*if \(!isLetIn\) return;/);
    assert.equal(album.match(/checkFileIntakeGatePassed\(/g)?.length, 1, 'no item is checked past it');
  });
});
