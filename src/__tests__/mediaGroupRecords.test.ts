/**
 * @description The bot's record of the albums of a conversation (`utils/mediaGroupRecords.ts`): items merged per album in the order
 * Telegram shows them, the album's caption, the place of one item, the cap, and a stored list that is not well formed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMediaGroupItems,
  getMediaGroupPosition,
  getValidMediaGroupRecords,
  mediaGroupRecordsPerConversationCap,
  type MediaGroupRecord,
} from '../utils/mediaGroupRecords';

test('addMediaGroupItems: items arriving out of order join one album in the order Telegram shows them, each once', () => {
  const records = addMediaGroupItems([], [
    { mediaGroupId: 'g1', messageId: 12 },
    { mediaGroupId: 'g1', messageId: 10, caption: 'Mock-ups' },
  ]);
  const again = addMediaGroupItems(records, [{ mediaGroupId: 'g1', messageId: 11 }, { mediaGroupId: 'g1', messageId: 12 }]);
  assert.deepEqual(again, [{ mediaGroupId: 'g1', messageIds: [10, 11, 12], caption: 'Mock-ups' }]);
  assert.deepEqual(records, [{ mediaGroupId: 'g1', messageIds: [10, 12], caption: 'Mock-ups' }], 'the list it was given is not changed');
});

test('addMediaGroupItems: the album keeps the first non-empty caption; a blank one is no caption', () => {
  const records = addMediaGroupItems([], [
    { mediaGroupId: 'g1', messageId: 1, caption: '   ' },
    { mediaGroupId: 'g1', messageId: 2, caption: '  The screens  ' },
    { mediaGroupId: 'g1', messageId: 3, caption: 'another' },
  ]);
  assert.equal(records[0].caption, 'The screens');
  assert.equal(addMediaGroupItems([], [{ mediaGroupId: 'g2', messageId: 1, caption: ' ' }])[0].caption, undefined);
});

test('addMediaGroupItems: past the cap the oldest albums drop, the newest stay', () => {
  let records: MediaGroupRecord[] = [];
  for (let index = 0; index < mediaGroupRecordsPerConversationCap + 2; index += 1) {
    records = addMediaGroupItems(records, [{ mediaGroupId: `g${index}`, messageId: index }]);
  }
  assert.equal(records.length, mediaGroupRecordsPerConversationCap);
  assert.equal(records[0].mediaGroupId, 'g2');
  assert.equal(records.at(-1)?.mediaGroupId, `g${mediaGroupRecordsPerConversationCap + 1}`);
});

test('getMediaGroupPosition: an item\'s place counts from 1; an item the record does not hold has none', () => {
  const record: MediaGroupRecord = { mediaGroupId: 'g1', messageIds: [10, 11, 12, 13, 14, 15, 16] };
  assert.deepEqual(getMediaGroupPosition(record, 11), { index: 2, count: 7 });
  assert.deepEqual(getMediaGroupPosition(record, 16), { index: 7, count: 7 });
  assert.equal(getMediaGroupPosition(record, 99), undefined);
});

test('getValidMediaGroupRecords: a stored list that is not one, and records that are not well formed, are dropped', () => {
  const valid: MediaGroupRecord = { mediaGroupId: 'g1', messageIds: [1, 2], caption: 'c' };
  assert.deepEqual(getValidMediaGroupRecords(undefined), []);
  assert.deepEqual(getValidMediaGroupRecords({ g1: valid }), []);
  assert.deepEqual(getValidMediaGroupRecords([
    valid,
    null,
    { mediaGroupId: 7, messageIds: [1] },
    { mediaGroupId: 'g2', messageIds: ['1'] },
    { mediaGroupId: 'g3', messageIds: [1], caption: 5 },
    { mediaGroupId: 'g4' },
  ]), [valid]);
});
