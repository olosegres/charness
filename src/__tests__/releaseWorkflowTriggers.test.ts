/**
 * @description The release workflow (`.github/workflows/publish.yml`) starts only from `main`: its daily schedule or a manual
 * dispatch. A pushed tag must start nothing — whoever can push a `v*` tag could otherwise publish a commit that is not on `main` to
 * npm through the trusted publisher. Read from the file's top-level `on:` block (no YAML parser in the dependencies).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const workflowPath = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'publish.yml');
const triggerKeyPattern = /^ {2}([A-Za-z_]+):/;

/** The event names under the workflow's top-level `on:` key: its two-space-indented keys, up to the next top-level key. */
function readWorkflowTriggers(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf('on:');
  assert.notEqual(start, -1, 'publish.yml has no top-level `on:` block');
  const triggers: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const match = triggerKeyPattern.exec(line);
    if (match) triggers.push(match[1]);
  }
  return triggers;
}

test('the release workflow starts only from its daily schedule or a manual dispatch — no push, no tag trigger', () => {
  assert.deepEqual(readWorkflowTriggers(fs.readFileSync(workflowPath, 'utf8')), ['schedule', 'workflow_dispatch']);
});

test('the trigger reader sees a push trigger when one is there (the check above is not vacuous)', () => {
  const withTagPush = "on:\n  schedule:\n    - cron: '17 9 * * *'\n  push:\n    tags:\n      - 'v*'\n\nconcurrency:\n  group: release\n";
  assert.deepEqual(readWorkflowTriggers(withTagPush), ['schedule', 'push']);
});
