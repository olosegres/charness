/**
 * @description The line of a send result that names the message ids of what landed (`utils/sentIdsSummary.ts`): what an agent quotes
 * back as `reply_to`, so a reminder of its own question opens it in one tap. Plain ids when every item of the call landed, ids with
 * item numbers when some did not (a bare list would pair them wrong), a range past ten so a long digest stays one short line.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSentMessageLines, formatSentIdsLine, type SentItem } from '../utils/sentIdsSummary';

/** `count` landed items numbered from 1, their ids from 166901. */
function getSentItems(count: number): SentItem[] {
  return Array.from({ length: count }, (_value, index) => ({ itemNumber: index + 1, messageId: 166_901 + index }));
}

test('every item of the call landed: the bare ids, singular for one', () => {
  assert.equal(formatSentIdsLine(getSentItems(1), 1), 'Message id: 166901.');
  assert.equal(formatSentIdsLine(getSentItems(2), 2), 'Message ids: 166901, 166902.');
  assert.equal(formatSentIdsLine(getSentItems(10), 10), 'Message ids: 166901, 166902, 166903, 166904, 166905, 166906, 166907, 166908, 166909, 166910.');
});

test('some item of the call did not land: each id with its item number', () => {
  assert.equal(formatSentIdsLine([{ itemNumber: 1, messageId: 166_901 }, { itemNumber: 3, messageId: 166_904 }], 3), 'Message ids: item 1: 166901, item 3: 166904.');
  assert.equal(formatSentIdsLine([{ itemNumber: 2, messageId: 166_902 }], 2), 'Message ids: item 2: 166902.');
});

test('more than ten items landed: the first and the last, with the count, whether or not all landed', () => {
  assert.equal(formatSentIdsLine(getSentItems(50), 50), 'Message ids: 166901 … 166950 (50 items).');
  assert.equal(formatSentIdsLine(getSentItems(49), 50), 'Message ids: 166901 … 166949 (49 items).');
  assert.equal(formatSentIdsLine(getSentItems(11), 11), 'Message ids: 166901 … 166911 (11 items).');
});

test('nothing landed: no line', () => {
  assert.equal(formatSentIdsLine([], 3), null);
});

test('the line joins a one-line result with a space and a longer one on a line of its own; no line leaves the result as it is', () => {
  assert.equal(addSentMessageLines('Delivered 1 message: 1 text.', 'Message id: 5.', null), 'Delivered 1 message: 1 text. Message id: 5.');
  assert.equal(addSentMessageLines('Delivered 1 of 2 messages.\nItem 2 failed.', 'Message id: 5.', null), 'Delivered 1 of 2 messages.\nItem 2 failed.\nMessage id: 5.');
  assert.equal(addSentMessageLines('Delivered 1 message: 1 text.', null, null), 'Delivered 1 message: 1 text.');
  assert.equal(addSentMessageLines('Delivered 1 message: 1 text.', 'Message id: 5.', 'No reply.'), 'Delivered 1 message: 1 text. Message id: 5.\nNo reply.');
  assert.equal(addSentMessageLines('Delivery unknown.', null, 'No reply.'), 'Delivery unknown.\nNo reply.');
});
