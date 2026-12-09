/**
 * @description The errno code of a caught value: what every fs caller branches on or reports instead of a message that may quote a path.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getCaughtErrnoCode, getErrnoCode } from '../utils/errnoCode';

function getReadFailure(): unknown {
  try {
    fs.readFileSync(path.join(os.tmpdir(), `errno-code-absent-${process.pid}.json`));
  } catch (caught) {
    return caught;
  }
  throw new Error('the absent file was read');
}

test('an Error carries its errno code; anything else carries none', () => {
  assert.equal(getErrnoCode(getReadFailure()), 'ENOENT');
  assert.equal(getErrnoCode(new Error('no code')), undefined);
  assert.equal(getErrnoCode(Object.assign(new Error('a numeric code'), { code: 403 })), undefined);
  assert.equal(getErrnoCode('a string'), undefined);
  assert.equal(getErrnoCode(undefined), undefined);
});

test('a message that always names a code says "unknown" for a value that carries none', () => {
  assert.equal(getCaughtErrnoCode(getReadFailure()), 'ENOENT');
  assert.equal(getCaughtErrnoCode(new Error('no code')), 'unknown');
  assert.equal(getCaughtErrnoCode('a string'), 'unknown');
});
