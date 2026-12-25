/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { localeCodes, runWithLocale, t } from '../i18n';
import { formatFolderLabel, formatRootLabel, getRootFolderName } from '../utils/folderLabel';
import { rootSubdir } from '../validation';

const workRoot = '/home/user/src';

test('a folder under the work root reads as it is bound, the work root by its own name with the word for «root»', () => {
  assert.equal(formatFolderLabel('api-proj', workRoot), 'api-proj');
  assert.equal(formatFolderLabel('group/api-proj', workRoot), 'group/api-proj');
  assert.equal(formatFolderLabel(rootSubdir, workRoot), 'src (root)');
});

test('the word for «root» is the reader\'s, and every language keeps the folder\'s name beside it', () => {
  assert.equal(runWithLocale('ru', () => formatFolderLabel(rootSubdir, workRoot)), 'src (корневая)');
  for (const locale of localeCodes) {
    const label = runWithLocale(locale, () => formatRootLabel('src'));
    assert.ok(label.includes('src') && label !== 'src' && !label.includes('{folder}'), `${locale}: ${label}`);
    assert.equal(label, runWithLocale(locale, () => t('folder.rootLabel', { folder: 'src' })));
  }
});

test('a work root with no folder name of its own is named by its path', () => {
  assert.equal(getRootFolderName('/'), '/');
  assert.equal(getRootFolderName('/home/user/src/'), 'src');
});
