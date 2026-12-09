/**
 * @description The commit-message privacy rule (`release/commitMessagePrivacy.ts`): an absolute path into an account's folder is
 * found, a placeholder or a generic account is not, and the refusal never repeats the name. The hook and the CI check that run it:
 * `commitMessageCheck.test.ts`.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { findAccountPaths, formatAccountPathRefusal, getCheckedMessageText, getPrePushLogArgs } from '../release/commitMessagePrivacy';

test('an absolute path into an account folder is found under each root, wherever it stands in the line', () => {
  assert.deepEqual(findAccountPaths('ran with TMPDIR=/bulk/alice/tmp/x exactly'), [{ rootFolder: 'bulk', lineNumber: 1 }]);
  assert.deepEqual(findAccountPaths('title\n\nsee /data/alice/src/repo and `/home/bob.smith/x`'), [
    { rootFolder: 'data', lineNumber: 3 },
    { rootFolder: 'home', lineNumber: 3 },
  ]);
  assert.deepEqual(findAccountPaths("in '/Users/carol'."), [{ rootFolder: 'Users', lineNumber: 1 }], 'a macOS home, the path itself, a dot after it');
  assert.deepEqual(findAccountPaths('(/home/dave)'), [{ rootFolder: 'home', lineNumber: 1 }]);
});

test('a file link and WSL\'s Windows home are account paths too', () => {
  assert.deepEqual(findAccountPaths('page.goto(file:///home/alice/report.html) failed'), [{ rootFolder: 'home', lineNumber: 1 }]);
  assert.deepEqual(findAccountPaths('file:///Users/alice/Library/x'), [{ rootFolder: 'Users', lineNumber: 1 }]);
  assert.deepEqual(findAccountPaths('WORK_ROOT=/mnt/c/Users/alice/projects'), [{ rootFolder: 'mnt/c/Users', lineNumber: 1 }]);
  assert.deepEqual(findAccountPaths('cd /mnt/d/users/alice'), [{ rootFolder: 'mnt/d/users', lineNumber: 1 }], 'another drive, Windows case');
  assert.deepEqual(findAccountPaths('/mnt/c/Users/<user>/projects and /mnt/c/Program Files/x'), [], 'a placeholder, and no Users folder');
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
    'macOS keeps it in /Users/Shared/x; Homebrew in /home/linuxbrew/.linuxbrew',
    'file:///home/user/x and file:///Users/runner/work',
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

test('every line above the scissors line is checked, a `#` line too: a `-m` / `-F` message keeps it in the commit', () => {
  const file = [
    'fix: something',
    '',
    '#3 ran with TMPDIR=/bulk/alice/tmp/x',
    '# ------------------------ >8 ------------------------',
    'diff --git a/x b/x',
    '+ /home/alice/fixture',
  ].join('\n');
  assert.deepEqual(findAccountPaths(getCheckedMessageText(file)), [{ rootFolder: 'bulk', lineNumber: 3 }], 'the line number is the file\'s own');
  assert.ok(!getCheckedMessageText(file).includes('diff --git'), 'the diff below the scissors line is no part of the message');
  const otherCommentChar = 'fix\n; ------------------------ >8 ------------------------\n+ /home/alice/x';
  assert.deepEqual(findAccountPaths(getCheckedMessageText(otherCommentChar)), [], 'a scissors line of another comment character');
});

test('the pre-push range: since the remote\'s head; a new branch or an unknown remote head — what no remote has; a deletion — nothing', () => {
  const localSha = 'a'.repeat(40);
  const remoteSha = 'b'.repeat(40);
  const zero = '0'.repeat(40);
  const isKnown = (sha: string) => sha === remoteSha;
  assert.deepEqual(getPrePushLogArgs(`refs/heads/main ${localSha} refs/heads/main ${remoteSha}`, isKnown), [`${remoteSha}..${localSha}`]);
  assert.deepEqual(getPrePushLogArgs(`refs/heads/x ${localSha} refs/heads/x ${zero}`, isKnown), [localSha, '--not', '--remotes']);
  assert.deepEqual(getPrePushLogArgs(`refs/heads/x ${localSha} refs/heads/x ${'c'.repeat(40)}`, isKnown), [localSha, '--not', '--remotes'], 'never fetched');
  assert.equal(getPrePushLogArgs(`(delete) ${zero} refs/heads/x ${remoteSha}`, isKnown), null);
  assert.equal(getPrePushLogArgs('', isKnown), null);
  assert.equal(getPrePushLogArgs(`refs/heads/x --output=/tmp/x refs/heads/x ${remoteSha}`, isKnown), null, 'what is no hash never reaches git');
});
