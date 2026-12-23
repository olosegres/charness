/**
 * @description What the bot does about an OpenCode 2 server after it wrote a new build of its plugin: every row of the rule.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { getPluginUpdateAction, pluginPickUpWindowMs, type PluginUpdateObservation } from '../utils/getPluginUpdateAction';

const late: PluginUpdateObservation = { expectedBuild: 'new', ping: { build: 'old' }, isSetupFailed: false, waitedMs: pluginPickUpWindowMs, isRestartedForBuild: false };

describe('what to do after a new plugin build was written', () => {
  test('our build answers: ready, however soon', () => {
    assert.deepEqual(getPluginUpdateAction({ ...late, ping: { build: 'new' }, waitedMs: 0 }), { action: 'ready' });
  });

  test('within the pick-up window nothing is concluded, whatever the server says', () => {
    const early = { ...late, waitedMs: pluginPickUpWindowMs - 1 };
    for (const observation of [early, { ...early, ping: { build: 'old', loadError: 'broken' } }, { ...early, ping: null, isSetupFailed: true }, { ...early, ping: null }]) {
      assert.deepEqual(getPluginUpdateAction(observation), { action: 'wait' });
    }
  });

  test('the old build says the new one did not load: the server stays', () => {
    assert.deepEqual(getPluginUpdateAction({ ...late, ping: { build: 'old', loadError: 'broken' } }), { action: 'keepServer', reason: 'loadError' });
  });

  test('no answer and the setup failed: a restart would load the same build', () => {
    assert.deepEqual(getPluginUpdateAction({ ...late, ping: null, isSetupFailed: true }), { action: 'keepServer', reason: 'setupFailed' });
  });

  test('the server missed the build: restart when idle', () => {
    assert.deepEqual(getPluginUpdateAction(late), { action: 'restartWhenIdle' });
    assert.deepEqual(getPluginUpdateAction({ ...late, ping: null }), { action: 'restartWhenIdle' });
  });

  test('a server is restarted once per build', () => {
    assert.deepEqual(getPluginUpdateAction({ ...late, isRestartedForBuild: true }), { action: 'keepServer', reason: 'restartedAlready' });
  });
});
