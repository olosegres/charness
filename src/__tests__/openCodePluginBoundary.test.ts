/**
 * @description The OpenCode 2 plugin runs inside OpenCode from a copy of its folder alone, so every module it loads at run
 * time is a file of that folder or a Node built-in.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getModuleImports } from './importGraphKit';

const pluginDirectory = path.resolve(__dirname, '..', 'opencodePlugin');

test('the plugin imports only its own files and Node built-ins', () => {
  const files = fs.readdirSync(pluginDirectory).filter((name) => name.endsWith('.ts'));
  assert.ok(files.includes('index.ts') && files.includes('plugin.ts'), files.join(', '));
  const outside = files.flatMap((name) => getModuleImports(fs.readFileSync(path.join(pluginDirectory, name), 'utf8'), name)
    .map((found) => found.specifier)
    .filter((specifier) => !specifier.startsWith('node:') && !(specifier.startsWith('./') && fs.existsSync(path.join(pluginDirectory, `${specifier}.ts`))))
    .map((specifier) => `${name}: ${specifier}`));
  assert.deepEqual(outside, []);
});
