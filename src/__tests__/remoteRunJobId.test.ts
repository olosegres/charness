/**
 * @description `remoteRun/jobId.ts`: the job id codec (`<runner short name>-<number>`, numbered by the runner; the older `<runner>-<6 base32>` still
 * read; stored as the Pueue label `rr-<id>`) and the project
 * slug (a name for the runner-side copy that two users, two hosts or two checkouts of one project never share).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getJobIdPrefix, getJobLabel, getProjectKey, getProjectSlug, parseJobId } from '../remoteRun/jobId';

describe('job ids', () => {
  it('the prefix `prepare` is given to number a job is the short name and a dash', () => {
    assert.equal(getJobIdPrefix('mac'), 'mac-');
  });

  it('parse back to the prefix — a short name and a number, or (made before short names) a runner name and six base32 characters', () => {
    assert.deepEqual(parseJobId('mac-223'), { runnerName: 'mac' });
    assert.deepEqual(parseJobId('mac-1'), { runnerName: 'mac' });
    assert.deepEqual(parseJobId('studio-mac-5'), { runnerName: 'studio-mac' });
    assert.deepEqual(parseJobId('box1-abc234'), { runnerName: 'box1' });
    assert.deepEqual(parseJobId('my-big-box-abc234'), { runnerName: 'my-big-box' });
  });

  it('refuse what is not an id: no suffix, a number from 0 or with a leading 0, an old suffix of the wrong length or alphabet, uppercase, empty', () => {
    for (const text of ['', 'box1', 'mac-0', 'mac-012', 'mac-1234567890', 'mac-', 'box1-abc23', 'box1-abc2345', 'box1-abc!34', 'Box1-abc234', 'box1_abc234', '-abc234', '-12', 'box1-ABC234', 'box1-abc231']) {
      assert.equal(parseJobId(text), null, text);
    }
  });

  it('the Pueue label is rr- plus the id', () => {
    assert.equal(getJobLabel('box1-abc234'), 'rr-box1-abc234');
  });
});

describe('getProjectSlug', () => {
  const owner = { hostname: 'main-box', uid: 1001 };

  it('is the folder name and ten hex characters of the hash of host, user and root', () => {
    assert.match(getProjectSlug('/home/user/src/app', owner), /^app-[0-9a-f]{10}$/);
  });

  it('differs for another user, another host, another root with the same folder name — and is stable', () => {
    const slug = getProjectSlug('/home/user/src/app', owner);
    assert.equal(getProjectSlug('/home/user/src/app', owner), slug);
    assert.notEqual(getProjectSlug('/home/user/src/app', { ...owner, uid: 1002 }), slug);
    assert.notEqual(getProjectSlug('/home/user/src/app', { ...owner, hostname: 'other' }), slug);
    assert.notEqual(getProjectSlug('/home/other/src/app', owner), slug);
  });

  it('is always one safe path component, whatever the folder is called', () => {
    for (const root of ['/p/my project (copy)', '/p/.hidden', '/p/ünï', '/p/a'.padEnd(120, 'x'), '/']) {
      const slug = getProjectSlug(root, owner);
      assert.match(slug, /^[A-Za-z0-9_][A-Za-z0-9._-]*-[0-9a-f]{10}$/, root);
      assert.ok(slug.length <= 52, root);
    }
  });
});

describe('getProjectKey', () => {
  const owner = 'main-box:1001';
  const rootCommit = '0123456789abcdef0123456789abcdef01234567';

  it('is 32 hex characters, stable, and does not depend on any folder name — the repository\'s first commit is all there is to it', () => {
    const key = getProjectKey(owner, rootCommit);
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.equal(getProjectKey(owner, rootCommit), key);
  });

  it('differs for another repository and for another user or host: a copy of one user is never a source for another\'s', () => {
    const key = getProjectKey(owner, rootCommit);
    assert.notEqual(getProjectKey(owner, 'fedcba9876543210fedcba9876543210fedcba98'), key);
    assert.notEqual(getProjectKey('main-box:1002', rootCommit), key);
    assert.notEqual(getProjectKey('other-box:1001', rootCommit), key);
  });

  it('its two parts cannot run into each other: an owner that ends where a commit begins is another key', () => {
    assert.notEqual(getProjectKey('a:1', '2bc'), getProjectKey('a:12', 'bc'));
  });
});
