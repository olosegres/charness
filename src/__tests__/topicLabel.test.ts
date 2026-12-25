/**
 * @description `getTopicNameOrFolder`: how a topic is named when the bot knows no better — its forum name, else its folder.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { formatFolderLabel } from '../utils/folderLabel';
import { getTopicNameOrFolder } from '../utils/topicLabel';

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
