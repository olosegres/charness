/**
 * @description The commit-message privacy rule (`release/commitMessagePrivacy.ts`): an absolute path into an account's folder is
 * found, a placeholder or a generic account is not, and the refusal never repeats the name. The hook and the CI check that run it:
 * `commitMessageCheck.test.ts`.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { findAccountPaths, formatAccountPathRefusal, getCommittedMessageText } from '../release/commitMessagePrivacy';

test('an absolute path into an account folder is found under each root, wherever it stands in the line', () => {
  assert.deepEqual(findAccountPaths('ran with TMPDIR=/bulk/alice/tmp/x exactly'), [{ rootFolder: 'bulk', lineNumber: 1 }]);
  assert.deepEqual(findAccountPaths('title\n\nsee /data/alice/src/repo and `/home/bob.smith/x`'), [
    { rootFolder: 'data', lineNumber: 3 },
    { rootFolder: 'home', lineNumber: 3 },
  ]);
  assert.deepEqual(findAccountPaths("in '/Users/carol'."), [{ rootFolder: 'Users', lineNumber: 1 }], 'a macOS home, the path itself, a dot after it');
  assert.deepEqual(findAccountPaths('(/home/dave)'), [{ rootFolder: 'home', lineNumber: 1 }]);
});

test('placeholders, generic accounts and relative paths are not findings', () => {
  for (const text of [
    'TMPDIR=/bulk/<user>/tmp/<project>',
    'examples use /home/user/projects and /home/username/x',
    'CI runs in /home/runner/work, the image in /home/node and /home/charness (formerly /home/telegramcode)',
    'a home of /home/user.',
    'src/data/alice/x and ./bulk/alice and ~/home/alice',
    '/home/ alone, /data and /bulk/',
    'see $HOME/projects',
  ]) {
    assert.deepEqual(findAccountPaths(text), [], text);
  }
});

test('the refusal says where and how to write it instead, never the account name', () => {
  const findings = findAccountPaths('a\nTMPDIR=/bulk/alice/tmp');
  const refusal = formatAccountPathRefusal(findings, 'This commit message');
  assert.ok(refusal.includes('line 2: /bulk/<account>/…'), refusal);
  assert.ok(refusal.includes('/home/user/…'), 'names a placeholder to use');
  assert.ok(!refusal.includes('alice'), 'the name is not repeated');
});

test('a message being written is checked as git will store it: no comment lines, nothing below the scissors line', () => {
  const file = [
    'fix: something',
    '',
    '# Please enter the commit message. Paths in this repo: /home/alice/repo',
    '# ------------------------ >8 ------------------------',
    'diff --git a/x b/x',
    '+ /bulk/alice/tmp',
  ].join('\n');
  assert.equal(getCommittedMessageText(file).trim(), 'fix: something');
  assert.deepEqual(findAccountPaths(getCommittedMessageText(file)), []);
});
