/**
 * @description The `ps` reading behind `/sleep`'s worker stop (`scheduler/workerStop.ts`): the elapsed time `ps` gives on Linux and
 * macOS alike, and a `pgid etime args` line. The decision on what may be stopped: `sleepPlan.test.ts`; a real worker stopped:
 * `sleepCommandE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseElapsedSeconds, parseWorkerPsLine } from '../scheduler/workerStop';

test('etime: mm:ss, hh:mm:ss and dd-hh:mm:ss; anything else is unreadable', () => {
  assert.equal(parseElapsedSeconds('05:07'), 307);
  assert.equal(parseElapsedSeconds(' 01:00:00'), 3600);
  assert.equal(parseElapsedSeconds('2-03:04:05'), 2 * 86_400 + 3 * 3600 + 4 * 60 + 5);
  for (const value of ['', '7', 'abc', '1-2', '01:02:03:04']) assert.equal(parseElapsedSeconds(value), null, value);
});

test('a ps line: the process group, the start time counted back from now, and the whole command line', () => {
  const nowMs = 1_000_000_000;
  assert.deepEqual(parseWorkerPsLine('  4242   01:30 /usr/bin/claude -p --resume abc  ', nowMs), {
    processGroupId: 4242,
    startedAtMs: nowMs - 90_000,
    commandLine: '/usr/bin/claude -p --resume abc',
  });
  assert.equal(parseWorkerPsLine('', nowMs), null, 'a gone process prints nothing');
  assert.equal(parseWorkerPsLine('4242 soon claude', nowMs), null);
});
