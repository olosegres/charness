/**
 * @description `getTopicNameOrFolder`: how a topic is named when the bot knows no better — its forum name, else its folder.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { formatFolderLabel } from '../utils/folderLabel';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { DM_GENERAL_THREAD_ID, GENERAL_THREAD_ID } from '../threadRouting';
import { getGeneralTopicName, getTopicNameOrFolder } from '../utils/topicLabel';

const asBound = (subdir: string): string => subdir;

test('a topic with a name is named by it; one the bot never learned the name of, by its folder', () => {
  assert.equal(getTopicNameOrFolder({ topicName: 'Design', subdir: 'api-proj' }, asBound), 'Design');
  assert.equal(getTopicNameOrFolder({ subdir: 'api-proj' }, asBound), 'api-proj');
  assert.equal(getTopicNameOrFolder({ topicName: '', subdir: 'api-proj' }, asBound), 'api-proj', 'an empty name is no name');
});

test('a folder is named the way the caller writes one, so the work root never reads as a dot', () => {
  assert.equal(getTopicNameOrFolder({ subdir: '.' }, (subdir) => formatFolderLabel(subdir, '/home/user/src')), 'src (root)');
});

test('a topic with no binding is named by nothing: the caller picks its own last resort', () => {
  assert.equal(getTopicNameOrFolder(undefined, asBound), null);
  assert.equal(getTopicNameOrFolder(null, asBound), null, 'the state store answers `null` for an unbound topic');
});

test('only the group\'s General is called General: the main thread of a private chat has no such name', () => {
  const groupId = -1001111111111;
  const ownerId = 424242;
  assert.equal(getGeneralTopicName(makeTelegramKey(groupId, GENERAL_THREAD_ID)), 'General');
  assert.equal(getGeneralTopicName(makeTelegramKey(ownerId, DM_GENERAL_THREAD_ID)), null, 'the private chat\'s main thread');
  assert.equal(getGeneralTopicName(makeTelegramKey(groupId, 42)), null, 'a topic of the group');
  assert.equal(getGeneralTopicName(makeTelegramKey(ownerId, 42)), null, 'a topic of the private chat');
  assert.equal(getGeneralTopicName({ platform: 'jira', space: 'PROJ', thread: 'PROJ-1' }), null, 'a conversation of another platform answers, never throws');
});
