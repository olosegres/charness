/**
 * @description What OpenCode 1 tells about an answer against what the topic was shown of it (`openCodeShownText.ts`, TGC-126), with the
 * shapes measured on 1.18.30: a part still being written is stored empty, with a `start` only, and comes whole in its end event.
 *
 * The whole way, with a real bot: `openCodeRestartE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getUnshownOpenCodeTexts, OpenCodeTextProgress } from '../openCodeShownText';

const ended = { start: 1, end: 2 };

function getText(id: string, text: string, time: { start: number; end?: number } | undefined = ended) {
  return { id, type: 'text', text, ...(time ? { time } : {}) };
}

function getAnswer(id: string, parts: object[], info: object = {}) {
  return { info: { id, role: 'assistant', ...info }, parts };
}

const prompt = { info: { id: 'msg_1', role: 'user' }, parts: [getText('prt_1', 'Do it')] };

function getPosition(messageId: string, partId: string | null, length: number) {
  return { sessionId: 'ses_1', messageId, partId, length };
}

describe('what the history holds behind the place the topic was shown', () => {
  it('the rest of the part, then every text after it; the prompts, tools, summaries and blank texts are not told', () => {
    const records = [
      prompt,
      getAnswer('msg_2', [getText('prt_2a', 'Shown.'), { id: 'prt_2b', type: 'tool' }, getText('prt_2c', 'Half shown'), getText('prt_2d', ' \n')]),
      { info: { id: 'msg_3', role: 'user' }, parts: [getText('prt_3', 'And that')] },
      getAnswer('msg_4', [getText('prt_4', 'A summary')], { summary: true }),
      getAnswer('msg_5', [getText('prt_5', 'Whole')]),
    ];
    assert.deepEqual(getUnshownOpenCodeTexts(records, getPosition('msg_2', 'prt_2c', 4)), [
      { messageId: 'msg_2', partId: 'prt_2c', text: 'Half shown', shownLength: 4, isEnded: true },
      { messageId: 'msg_5', partId: 'prt_5', text: 'Whole', shownLength: 0, isEnded: true },
    ]);
  });

  it('nothing when all was shown, also when OpenCode trimmed the end of the text', () => {
    assert.deepEqual(getUnshownOpenCodeTexts([getAnswer('msg_2', [getText('prt_2', 'Shown.')])], getPosition('msg_2', 'prt_2', 8)), []);
  });

  it('a part still being written is told of as such; one of a message that broke off is as whole as it gets', () => {
    const open = getText('prt_2', '', { start: 1 });
    assert.deepEqual(getUnshownOpenCodeTexts([getAnswer('msg_2', [open])], getPosition('msg_2', 'prt_2', 6)),
      [{ messageId: 'msg_2', partId: 'prt_2', text: '', shownLength: 6, isEnded: false }]);
    assert.deepEqual(getUnshownOpenCodeTexts([getAnswer('msg_2', [open], { error: { name: 'MessageAbortedError' } })], getPosition('msg_2', 'prt_2', 6)), []);
  });

  it('a server that stores no times: a text there is whole', () => {
    const [text] = getUnshownOpenCodeTexts([prompt, getAnswer('msg_2', [{ id: 'prt_2', type: 'text', text: 'Whole' }])], getPosition('msg_1', null, 0));
    assert.equal(text.isEnded, true);
  });

  it('a place that is gone from the history (compacted away) still tells what came later', () => {
    const records = [getAnswer('msg_2', [getText('prt_2', 'Old')]), getAnswer('msg_5', [getText('prt_5', 'New')])];
    assert.deepEqual(getUnshownOpenCodeTexts(records, getPosition('msg_3', 'prt_3', 4)).map(({ text }) => text), ['New']);
  });

  it('an answer that is not a list, or holds broken records', () => {
    assert.deepEqual(getUnshownOpenCodeTexts(null, getPosition('msg_1', null, 0)), []);
    assert.deepEqual(getUnshownOpenCodeTexts([null, {}, { info: { id: 'msg_2', role: 'assistant' } }], getPosition('msg_1', null, 0)), []);
  });
});

describe('the text parts a bot hears after it came back', () => {
  const event = (partId: string, delta: string, part?: ReturnType<typeof getText>) => ({ messageId: 'msg_2', partId, delta, part });

  it('a part heard from its announcement streams, and says how far it got', () => {
    const progress = new OpenCodeTextProgress();
    assert.deepEqual(progress.takePartEvent(event('prt_2', '', getText('prt_2', '', { start: 1 }))), { kind: 'stream' });
    progress.takePartEvent(event('prt_2', 'The '));
    progress.takePartEvent(event('prt_2', 'words'));
    assert.deepEqual(progress.getStreamedPosition('ses_1'), getPosition('msg_2', 'prt_2', 9));
  });

  it('a part whose beginning went past the bot has no known place', () => {
    const progress = new OpenCodeTextProgress();
    progress.takePartEvent(event('prt_2', 'words'));
    assert.equal(progress.getStreamedPosition('ses_1'), undefined);
  });

  it('a part still being written at the comeback is told once, when it ends: its deltas would leave a gap', () => {
    const progress = new OpenCodeTextProgress();
    assert.equal(progress.takeUnshown({ messageId: 'msg_2', partId: 'prt_2', text: '', shownLength: 4, isEnded: false }), null);
    assert.deepEqual(progress.takePartEvent(event('prt_2', 'words')), { kind: 'ignore' });
    // A stopped turn: the whole text comes behind the end of the turn.
    progress.noteTurnEnded();
    const whole = getText('prt_2', 'The right words');
    assert.deepEqual(progress.takePartEvent(event('prt_2', '', whole)),
      { kind: 'tellWhole', text: { messageId: 'msg_2', partId: 'prt_2', text: 'The right words', shownLength: 4, isEnded: true } });
    assert.deepEqual(progress.takePartEvent(event('prt_2', '', whole)), { kind: 'ignore' });
  });

  it('a part announced while the history was read streams, though the history shows it open', () => {
    const progress = new OpenCodeTextProgress();
    progress.takePartEvent(event('prt_2', '', getText('prt_2', '', { start: 1 })));
    progress.takeUnshown({ messageId: 'msg_2', partId: 'prt_2', text: '', shownLength: 0, isEnded: false });
    assert.deepEqual(progress.takePartEvent(event('prt_2', 'words')), { kind: 'stream' });
  });

  it('a part told from the history: what the stream still brings of it is old', () => {
    const progress = new OpenCodeTextProgress();
    const text = { messageId: 'msg_2', partId: 'prt_2', text: 'Whole', shownLength: 0, isEnded: true };
    assert.equal(progress.takeUnshown(text), text);
    assert.deepEqual(progress.takePartEvent(event('prt_2', 'le')), { kind: 'ignore' });
  });
});
