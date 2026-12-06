/**
 * `utils/openCodeNewLogins.ts` — a named OpenCode login a «➕ Add» created is removed again when its first sign-in ends without
 * signing in (cancelled, refused, never started), so its name is free; one that signed in, one the operator removed and one whose
 * sign-in is still under way are left alone.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNewOpenCodeLogins } from '../utils/openCodeNewLogins';
import type { OpenCodeProfile } from '../utils/openCodeProfiles';

const profileOf = (id: string): OpenCodeProfile => ({ id, provider: 'openai', label: id, dataHome: `/nowhere/${id}` });

function createHarness() {
  const onDisk = new Map<string, OpenCodeProfile>();
  const signedIn = new Set<string>();
  const underWay = new Set<string>();
  const removed: string[] = [];
  let isRemovalFailing = false;
  const logins = createNewOpenCodeLogins({
    readProfile: (id) => onDisk.get(id),
    checkIsSignedIn: (profile) => signedIn.has(profile.id),
    checkIsSignInUnderWay: (profile) => underWay.has(profile.id),
    remove: async (profile) => {
      if (isRemovalFailing) throw new Error('disk full');
      removed.push(profile.id);
      onDisk.delete(profile.id);
    },
  }, 3_600_000);
  /** A login «➕ Add» created whose method menu is up (its sign-in started); `isMenuShown: false` keeps it at the menu-reading stage. */
  const add = (id: string, isMenuShown = true) => {
    onDisk.set(id, profileOf(id));
    const markStarted = logins.note(profileOf(id));
    if (isMenuShown) markStarted();
    return markStarted;
  };
  return { logins, onDisk, signedIn, underWay, removed, add, setRemovalFailing: (value: boolean) => { isRemovalFailing = value; } };
}

test('a login whose first sign-in is cancelled or never starts is removed; one still signing in waits, one that signed in is kept and forgotten', async () => {
  const harness = createHarness();
  harness.add('third');
  harness.add('fourth');
  harness.add('fifth');
  harness.underWay.add('fourth');
  harness.signedIn.add('fifth');
  assert.deepEqual(await harness.logins.releaseAbandoned(), ['third']);
  assert.deepEqual(harness.removed, ['third']);
  assert.ok(harness.onDisk.has('fourth') && harness.onDisk.has('fifth'));
  // The sign-in under way ends without a sign-in: the next look removes it. The one that signed in is never looked at again.
  harness.underWay.delete('fourth');
  harness.signedIn.delete('fifth');
  assert.deepEqual(await harness.logins.releaseAbandoned(), ['fourth'], 'a signed-in login is forgotten: a later sign-out never removes it');
});

test('a login the operator removed meanwhile is forgotten; a removal that fails is tried again at the next look', async () => {
  const harness = createHarness();
  harness.add('gone');
  harness.onDisk.delete('gone');
  harness.add('stuck');
  harness.setRemovalFailing(true);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await harness.logins.releaseAbandoned(), []);
  } finally {
    console.warn = originalWarn;
  }
  harness.setRemovalFailing(false);
  assert.deepEqual(await harness.logins.releaseAbandoned(), ['stuck']);
  assert.deepEqual(await harness.logins.releaseAbandoned(), [], 'nothing left to look at');
});

test('from the note until its menu is posted a login counts as under way by itself: a sweep then (another topic\'s name check, the minute) never removes a login whose menu is about to appear', async () => {
  const harness = createHarness();
  const markStarted = harness.add('reading', false);
  assert.equal(harness.logins.checkIsNew('reading'), true);
  assert.deepEqual(await harness.logins.releaseAbandoned(), [], 'nothing under way by the ports, yet its menu is still being read');
  markStarted();
  assert.deepEqual(await harness.logins.releaseAbandoned(), ['reading'], 'its menu came and went (tapped, the sign-in ended): it goes');
  assert.equal(harness.logins.checkIsNew('reading'), false);
});
