/**
 * @description The `Answered via MCP.` filter (TGC-69, `utils/answeredPhraseFilter.ts`): the final text an agent writes when its
 * answer already went out through `send_messages_to_user` never reaches the topic, while every other text does, untouched.
 *
 * - the match: the exact phrase and its variants (white space, backticks, quotes, case, a missing final dot) are the phrase; the
 *   phrase inside a longer text, or with more after it, is not; a text that more text could turn into the phrase is a prefix;
 * - the posting path, per backend shape: OpenCode / terminal tails with continuation hints and Claude's delta streams (json-stream,
 *   tmux) with none; the phrase whole or streamed in parts; a part that turns a held text into something else posts it whole with the
 *   first part's hints; a boundary (status, a send's landing, question, turn end), a final frame, a one-shot block, a graceful shutdown
 *   (`settleAll`) and the hold's timeout each settle a held text; text in the middle of a message is never held; a tmux delta that
 *   starts a new paragraph is a new start, never glued to a held text.
 *
 * Real timers driven by node:test's mock clock; the ports are recorded fakes.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  answeredPhraseHoldMs,
  checkIsAnsweredPhraseText,
  classifyAnsweredPhraseText,
  createAnsweredPhraseFilter,
  type AnsweredPhraseFilter,
  type AnsweredPhraseOutputContext,
} from '../utils/answeredPhraseFilter';
import { answeredViaMcpFinalText } from '../scheduler/sentReplyRule';
import type { OutboundHints } from '../platform/outbound';

describe('classifyAnsweredPhraseText: the phrase and its variants', () => {
  const phraseVariants = [
    answeredViaMcpFinalText,
    'Answered via MCP.',
    'Answered via MCP',
    '  Answered via MCP.\n',
    '`Answered via MCP.`',
    '```\nAnswered via MCP.\n```',
    '"Answered via MCP."',
    '«Answered via MCP.»',
    '“Answered via MCP”',
    "'answered via mcp'",
    'ANSWERED VIA MCP.',
    'answered  via\nMCP.',
    '`Answered via MCP.',
    'Answered via MCP.`',
  ];
  for (const variant of phraseVariants) {
    it(`${JSON.stringify(variant)} is the phrase`, () => {
      assert.equal(classifyAnsweredPhraseText(variant), 'phrase');
      assert.equal(checkIsAnsweredPhraseText(variant), true);
    });
  }

  const otherTexts = [
    'Answered via MCP. The build is green.',
    'The answer went out. Answered via MCP.',
    'Answered via MCP.\n\nOne more thing: the tests are red.',
    'Answered via MCPs.',
    'Answered via MCP..',
    'Answered via MCP!',
    'Answered via the tool.',
    'Answer: 42',
    'Done.',
    '**Answered via MCP.**',
  ];
  for (const text of otherTexts) {
    it(`${JSON.stringify(text)} is not the phrase`, () => {
      assert.equal(classifyAnsweredPhraseText(text), 'other');
      assert.equal(checkIsAnsweredPhraseText(text), false);
    });
  }

  for (const text of ['Answered via', 'answered', 'A', '`', '"Answered via M', 'Answered  via\n']) {
    it(`${JSON.stringify(text)} may still become the phrase`, () => {
      assert.equal(classifyAnsweredPhraseText(text), 'prefix');
      assert.equal(checkIsAnsweredPhraseText(text), false);
    });
  }
});

interface Delivered { key: string; text: string; meta: OutboundHints | undefined }

const topic = 'topic-1';
const otherTopic = 'topic-2';
/** OpenCode / terminal: tails with continuation hints. */
const tailsContext: AnsweredPhraseOutputContext = { isDeltaStream: false, isNewMessageMarked: false };
/** Claude json-stream / tmux: deltas with no hints. */
const deltasContext: AnsweredPhraseOutputContext = { isDeltaStream: true, isNewMessageMarked: false };
const markedDeltasContext: AnsweredPhraseOutputContext = { isDeltaStream: true, isNewMessageMarked: true };

describe('createAnsweredPhraseFilter: the posting path', () => {
  let delivered: Delivered[];
  let hidden: Array<{ key: string; text: string }>;
  let filter: AnsweredPhraseFilter<string>;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    delivered = [];
    hidden = [];
    filter = createAnsweredPhraseFilter<string>({
      getKeyId: (key) => key,
      deliver: (key, text, meta) => delivered.push({ key, text, meta }),
      onHidden: (key, text) => hidden.push({ key, text }),
    });
  });

  afterEach(() => {
    mock.timers.reset();
  });

  it('an ordinary text is posted at once, as it is, with its hints', () => {
    filter.accept(topic, 'Here is the answer.', { isFinal: true }, tailsContext);
    assert.deepEqual(delivered, [{ key: topic, text: 'Here is the answer.', meta: { isFinal: true } }]);
    assert.deepEqual(hidden, []);
  });

  it('OpenCode: the phrase as a final tail is hidden at once', () => {
    filter.accept(topic, 'Answered via MCP.', { isContinuation: false, isFinal: true }, tailsContext);
    assert.deepEqual(delivered, []);
    assert.deepEqual(hidden, [{ key: topic, text: 'Answered via MCP.' }]);
  });

  it('OpenCode: the phrase streamed in parts (continuation tails) is hidden once nothing more comes', () => {
    filter.accept(topic, '`Answered via', { isContinuation: false, isFinal: false }, tailsContext);
    filter.accept(topic, ' MCP.`', { isContinuation: true, isFinal: false }, tailsContext);
    assert.equal(hidden.length, 0, 'still held: more could follow');
    mock.timers.tick(answeredPhraseHoldMs);
    assert.deepEqual(delivered, []);
    assert.deepEqual(hidden, [{ key: topic, text: '`Answered via MCP.`' }]);
  });

  it('OpenCode: a held start that turns into another text is posted whole, once, with the first part\'s hints', () => {
    filter.accept(topic, 'Answered via', { isContinuation: false, isFinal: false }, tailsContext);
    assert.deepEqual(delivered, []);
    filter.accept(topic, ' MCP. And the tests are green.', { isContinuation: true, isFinal: false }, tailsContext);
    assert.deepEqual(delivered, [{ key: topic, text: 'Answered via MCP. And the tests are green.', meta: { isContinuation: false, isFinal: false } }]);
    mock.timers.tick(answeredPhraseHoldMs);
    assert.equal(delivered.length, 1, 'nothing is posted twice');
    assert.deepEqual(hidden, []);
  });

  it('OpenCode: the phrase held whole, then more text continuing it: the whole text is posted untouched', () => {
    filter.accept(topic, 'Answered via MCP.', { isContinuation: false }, tailsContext);
    filter.accept(topic, ' One more thing.', { isContinuation: true }, tailsContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Answered via MCP. One more thing.']);
    assert.deepEqual(hidden, []);
  });

  it('OpenCode: the phrase as a continuation of an answer already shown is part of that answer, never held or hidden', () => {
    filter.accept(topic, 'The build is green. ', { isContinuation: false }, tailsContext);
    filter.accept(topic, 'Answered via MCP.', { isContinuation: true }, tailsContext);
    assert.deepEqual(delivered.map((item) => item.text), ['The build is green. ', 'Answered via MCP.']);
    assert.equal(delivered[1].meta?.isContinuation, true);
    assert.deepEqual(hidden, []);
  });

  it('OpenCode: after a tool\'s status the phrase starts the text again, even as a continuation tail, and is hidden', () => {
    filter.accept(topic, 'Sending it now.', { isContinuation: false }, tailsContext);
    filter.settle(topic);
    filter.accept(topic, 'Answered via MCP.', { isContinuation: true, isFinal: true }, tailsContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Sending it now.']);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
  });

  it('OpenCode: a new message after a held phrase settles it — hidden — and the new message is posted', () => {
    filter.accept(topic, 'Answered via MCP.', { isContinuation: false }, tailsContext);
    filter.accept(topic, 'A new reply.', { isContinuation: false }, tailsContext);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
    assert.deepEqual(delivered.map((item) => item.text), ['A new reply.']);
  });

  it('Claude deltas: the phrase in parts at the start of the turn is hidden at the turn end', () => {
    filter.accept(topic, 'Answered', undefined, markedDeltasContext);
    filter.accept(topic, ' via MCP', undefined, deltasContext);
    filter.accept(topic, '.', undefined, deltasContext);
    assert.equal(hidden.length, 0, 'still held: more could follow');
    filter.settle(topic);
    assert.deepEqual(delivered, []);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
  });

  it('Claude deltas: the phrase after a tool call (a status boundary) is hidden; the text before it was posted', () => {
    filter.accept(topic, 'Working on it.', undefined, markedDeltasContext);
    filter.settle(topic);
    filter.accept(topic, 'Answered via MCP.', { isFinal: true }, deltasContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Working on it.']);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
  });

  it('Claude deltas: the phrase in the middle of a streamed answer (no boundary) is posted, never held', () => {
    filter.accept(topic, 'The question was ', undefined, markedDeltasContext);
    filter.accept(topic, 'answered via MCP.', undefined, deltasContext);
    assert.deepEqual(delivered.map((item) => item.text), ['The question was ', 'answered via MCP.']);
    assert.deepEqual(hidden, []);
  });

  it('Claude deltas: a forwarded prompt\'s new-message mark makes the next text a start, so a phrase there is hidden', () => {
    filter.accept(topic, 'Earlier answer.', undefined, markedDeltasContext);
    filter.accept(topic, 'Answered via MCP.', { isFinal: true }, markedDeltasContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Earlier answer.']);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
  });

  it('Claude deltas: an output that says it starts a new message is not glued to a held phrase: the phrase is hidden, the output posted', () => {
    filter.accept(topic, 'Answered via MCP.', {}, markedDeltasContext);
    filter.accept(topic, 'Claude error: something broke', { isFinal: true, startsNewMessage: true }, deltasContext);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
    assert.deepEqual(delivered.map((item) => item.text), ['Claude error: something broke']);
  });

  it('a held start that stays a start (a one-word reply «Answered») is posted when the hold runs out, as it is', () => {
    filter.accept(topic, 'Answered', { isContinuation: false }, tailsContext);
    mock.timers.tick(answeredPhraseHoldMs - 1);
    assert.deepEqual(delivered, []);
    mock.timers.tick(1);
    assert.deepEqual(delivered, [{ key: topic, text: 'Answered', meta: { isContinuation: false } }]);
    assert.deepEqual(hidden, []);
  });

  it('a held start settled by a boundary is posted before what follows it', () => {
    filter.accept(topic, 'Answered', undefined, markedDeltasContext);
    filter.settle(topic);
    filter.accept(topic, 'Next part.', undefined, deltasContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Answered', 'Next part.']);
  });

  it('a final frame settles a held start at once: the phrase hidden, anything else posted', () => {
    filter.accept(topic, 'Answered via', { isContinuation: false }, tailsContext);
    filter.accept(topic, ' MCP.', { isContinuation: true, isFinal: true }, tailsContext);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
    filter.accept(otherTopic, 'Answer', { isContinuation: false }, tailsContext);
    filter.accept(otherTopic, 'ed', { isContinuation: true, isFinal: true }, tailsContext);
    assert.deepEqual(delivered, [{ key: otherTopic, text: 'Answered', meta: { isContinuation: false, isFinal: true } }]);
  });

  it('a one-shot block that is the phrase is hidden; any other one-shot block is posted at once, after a held text it settles', () => {
    filter.accept(topic, '`Answered via MCP.`', { isComplete: true }, tailsContext);
    assert.deepEqual(hidden.map((item) => item.text), ['`Answered via MCP.`']);
    filter.accept(topic, 'Answ', { isContinuation: false }, tailsContext);
    filter.accept(topic, '↩️ Resumed — last 2 messages', { isComplete: true }, tailsContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Answ', '↩️ Resumed — last 2 messages']);
  });

  it('json-stream: a line the bot reads only at the send\'s landing (after the tool\'s status) is posted, and the closing phrase after the send is hidden', () => {
    // The poll read the line and the send's tool_use at once: the status settled first, the landing flushed the line, then settled.
    filter.accept(topic, 'Working on it.', undefined, markedDeltasContext);
    filter.settle(topic);
    filter.accept(topic, 'Sending it.', undefined, deltasContext);
    filter.settle(topic);
    filter.accept(topic, 'Answered via', undefined, deltasContext);
    filter.accept(topic, ' MCP.', { isFinal: true }, deltasContext);
    assert.deepEqual(delivered.map((item) => item.text), ['Working on it.', 'Sending it.']);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
  });

  it('settleAll (a graceful shutdown) posts every held start at once and leaves no hold timer behind', () => {
    filter.accept(topic, 'Answ', { isContinuation: false }, tailsContext);
    filter.accept(otherTopic, '`Answered via MCP.`', undefined, markedDeltasContext);
    filter.settleAll();
    assert.deepEqual(delivered, [{ key: topic, text: 'Answ', meta: { isContinuation: false } }]);
    assert.deepEqual(hidden, [{ key: otherTopic, text: '`Answered via MCP.`' }]);
    mock.timers.tick(answeredPhraseHoldMs);
    assert.equal(delivered.length + hidden.length, 2, 'no timer is left to settle them a second time');
    // Every conversation starts afresh: the next text is a start again.
    filter.accept(topic, 'Answered via MCP.', { isFinal: true }, deltasContext);
    assert.equal(hidden.length, 2);
  });

  it('tmux deltas: a part that starts a new paragraph is not glued to a held start — the held text is posted alone, the paragraph after it', () => {
    filter.accept(topic, 'Answered', undefined, markedDeltasContext);
    filter.accept(topic, 'Next step: run the tests.', { startsNewParagraph: true }, deltasContext);
    assert.deepEqual(delivered.map((item) => [item.text, item.meta?.startsNewParagraph === true]), [['Answered', false], ['Next step: run the tests.', true]]);
    assert.deepEqual(hidden, []);
  });

  it('tmux deltas: the phrase as a paragraph of its own after text already shown is a new start, and is hidden', () => {
    filter.accept(topic, 'The build is green.', undefined, markedDeltasContext);
    filter.accept(topic, 'Answered via MCP.', { startsNewParagraph: true }, deltasContext);
    assert.deepEqual(delivered.map((item) => item.text), ['The build is green.']);
    mock.timers.tick(answeredPhraseHoldMs);
    assert.deepEqual(hidden.map((item) => item.text), ['Answered via MCP.']);
  });

  it('conversations are apart: a part in one topic never joins a text held in another', () => {
    filter.accept(topic, 'Answered via', undefined, markedDeltasContext);
    filter.accept(otherTopic, ' MCP.', undefined, markedDeltasContext);
    assert.deepEqual(delivered, [{ key: otherTopic, text: ' MCP.', meta: undefined }]);
    filter.settle(topic);
    assert.deepEqual(delivered.map((item) => item.text), [' MCP.', 'Answered via']);
    assert.deepEqual(hidden, []);
  });
});
