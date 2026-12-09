/**
 * @description The plain-words reason of a file a `--local` Bot API server keeps where the bot cannot read it. The «cannot
 * see the disk» reason is shown end to end in `telegramLocalBotApiE2e.test.ts` › "a voice note whose file the bot cannot
 * see"; a file the bot may not read cannot be made there (a test run as root reads any file), so its words are checked
 * here, with the other failures that get no such reason.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { getLocalBotApiFileFailureReason } from '../connectors/telegram/localBotApiFile';
import { DownloadError } from '../utils/download';
import { runWithLocale } from '../i18n';
import { enDict } from '../i18n/en';
import { ruDict } from '../i18n/ru';

it('a file the bot may not read gets its own plain words, in the conversation\'s language', () => {
  const error = new DownloadError('Could not read the file the local Bot API server keeps on its disk (EACCES)', { retryable: false, localFileFailure: 'noAccess' });
  assert.equal(runWithLocale('en', () => getLocalBotApiFileFailureReason(error)), enDict['file.localBotApiFileNoAccessReason']);
  assert.equal(runWithLocale('ru', () => getLocalBotApiFileFailureReason(error)), ruDict['file.localBotApiFileNoAccessReason']);
});

it('any other failure gets no such reason: its own message says enough', () => {
  const unreadable = new DownloadError('Could not read the file the local Bot API server keeps on its disk (EIO)', { retryable: false, localFileFailure: 'unreadable' });
  const httpFailure = new DownloadError('Download failed: HTTP 404 Not Found', { retryable: false, statusCode: 404 });
  for (const error of [unreadable, httpFailure, new Error('socket hang up'), 'not an error']) {
    assert.equal(getLocalBotApiFileFailureReason(error), null);
  }
});
