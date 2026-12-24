/**
 * @description A status frame that is dropped before it is on screen (`utils/statusFrameSend.ts`), over the real send queue: one still
 * waiting for its turn is never posted, one already on its way is deleted before the next message. The bot's own wiring:
 * `sendOutcomeWiring.test.ts`; end to end: `telegramViewsE2e.test.ts`, the batch step.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { __setGlobalPacerForTest, enqueueSend, GlobalSendPacer } from '../rateLimiter';
import { runStatusFrameSend, takeBackStatusFrameSend, type StatusFrameSendSlot } from '../utils/statusFrameSend';

const key = makeTelegramKey(-1001111111111, 7);

describe('a status frame dropped before it is on screen', () => {
  let slot: StatusFrameSendSlot;
  let calls: string[];

  beforeEach(() => {
    slot = { statusFrameSend: null };
    calls = [];
    __setGlobalPacerForTest(new GlobalSendPacer(30));
  });

  /** The bot's frame send in small: create it, and delete it at once when it was dropped meanwhile. */
  function sendFrame(roundTrip: Promise<void> = Promise.resolve()): Promise<boolean> {
    return runStatusFrameSend(slot, async (signal) => {
      try {
        await enqueueSend(key, async () => { calls.push('frame'); await roundTrip; }, signal);
      } catch {
        return false;
      }
      if (!signal.aborted) return true;
      await enqueueSend(key, async () => { calls.push('delete frame'); });
      return false;
    });
  }

  it('still waiting for its turn: never posted, and the message goes out in its place', async () => {
    await enqueueSend(key, async () => { calls.push('text'); });
    const frame = sendFrame();
    await takeBackStatusFrameSend(slot);
    await enqueueSend(key, async () => { calls.push('answer'); });
    assert.equal(await frame, false);
    assert.deepEqual(calls, ['text', 'answer']);
    assert.equal(slot.statusFrameSend, null);
  });

  it('an edit of a frame on screen that still waits: never made, so the frame\'s delete and the message each go out one send earlier', async () => {
    assert.equal(await sendFrame(), true);
    const edit = runStatusFrameSend(slot, (signal) => enqueueSend(key, async () => { calls.push('edit frame'); }, signal));
    const isEditTakenBack = assert.rejects(edit, { name: 'AbortError' });
    const dropped = takeBackStatusFrameSend(slot);
    await Promise.all([dropped, enqueueSend(key, async () => { calls.push('delete frame'); }), enqueueSend(key, async () => { calls.push('answer'); })]);
    await isEditTakenBack;
    assert.deepEqual(calls, ['frame', 'delete frame', 'answer']);
  });

  it('already on its way: it is deleted before the message goes out', async () => {
    let answer: () => void = () => {};
    const frame = sendFrame(new Promise<void>((resolve) => { answer = resolve; }));
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.deepEqual(calls, ['frame'], 'precondition: the frame\'s call has started');
    const dropped = takeBackStatusFrameSend(slot);
    answer();
    await dropped;
    await enqueueSend(key, async () => { calls.push('answer'); });
    assert.equal(await frame, false);
    assert.deepEqual(calls, ['frame', 'delete frame', 'answer']);
  });

  it('with no frame being sent there is nothing to wait for, and a frame that is on screen is left to its delete', async () => {
    await takeBackStatusFrameSend(slot);
    assert.equal(await sendFrame(), true);
    assert.equal(slot.statusFrameSend, null);
    await takeBackStatusFrameSend(slot);
    assert.deepEqual(calls, ['frame']);
  });

  it('one sent while the frame taken back is still on its way: the late end of the first neither deletes it nor lets go of its send', async () => {
    let answer: () => void = () => {};
    const first = sendFrame(new Promise<void>((resolve) => { answer = resolve; }));
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    void takeBackStatusFrameSend(slot);
    const second = sendFrame();
    const secondSend = slot.statusFrameSend;
    answer();
    assert.equal(await first, false);
    assert.notEqual(secondSend, null);
    assert.equal(secondSend?.controller.signal.aborted, false);
    assert.equal(await second, true, 'only the first was taken back');
    assert.equal(slot.statusFrameSend, null);
  });

  it('a send that throws ends the wait and leaves no send behind', async () => {
    const frame = runStatusFrameSend(slot, () => Promise.reject(new Error('refused')));
    const dropped = takeBackStatusFrameSend(slot);
    await assert.rejects(frame, /refused/);
    await dropped;
    assert.equal(slot.statusFrameSend, null);
  });
});
