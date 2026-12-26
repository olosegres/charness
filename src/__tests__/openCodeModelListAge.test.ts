/**
 * @description How old an OpenCode login's model list may be (`OpenCodeAdapter.getAvailableModels`): a screen takes the list the bot
 * remembers for five minutes, a move onto the login asks it anew (`maxAgeMs`), and a login that gives no answer then offers nothing —
 * a remembered list let topics move onto an account that had lost its sign-in (TGC-71). The `opencode` CLI is a script here.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpenCodeAdapter, resetOpenCodeProviderCaches } from '../adapters/openCodeAdapter';

const isWindows = process.platform === 'win32';

describe('the age of an OpenCode login\'s model list', { skip: isWindows ? 'the fake CLI is a shell script' : false }, () => {
  const originalPath = process.env.PATH;
  let folder = '';
  const setCli = (body: string): void => fs.writeFileSync(path.join(folder, 'opencode'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  before(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-model-list-'));
    process.env.PATH = `${folder}${path.delimiter}${originalPath ?? ''}`;
  });

  beforeEach(resetOpenCodeProviderCaches);

  after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(folder, { recursive: true, force: true });
    resetOpenCodeProviderCaches();
  });

  const loginOf = {
    'the store login': () => new OpenCodeAdapter(),
    'a named login': () => new OpenCodeAdapter({ id: 'second', provider: 'openai', label: 'Second', dataHome: path.join(folder, 'second') }),
  };

  for (const [name, createAdapter] of Object.entries(loginOf)) {
    it(`${name}: a screen reads the remembered list, a move reads the login's own answer`, async () => {
      const adapter = createAdapter();
      setCli('echo openai/gpt-a');
      assert.deepEqual(await adapter.getAvailableModels(), ['openai/gpt-a']);
      setCli('echo openai/gpt-b');
      assert.deepEqual(await adapter.getAvailableModels(), ['openai/gpt-a']);
      assert.deepEqual(await adapter.getAvailableModels(undefined, { maxAgeMs: 0 }), ['openai/gpt-b']);
      assert.deepEqual(await adapter.getAvailableModels(), ['openai/gpt-b'], 'and the screens follow it');
    });

    it(`${name}: everyone who asks at once waits for the same look-up; one begun before a sign-in changed answers nobody after it`, async () => {
      const adapter = createAdapter();
      const startsFile = path.join(folder, 'starts');
      fs.writeFileSync(startsFile, '');
      setCli(`echo started >> '${startsFile}'\nsleep 0.3\necho openai/gpt-a`);
      const answers = await Promise.all([adapter, createAdapter(), adapter].map((asked) => asked.getAvailableModels(undefined, { maxAgeMs: 0 })));
      assert.deepEqual(answers, [['openai/gpt-a'], ['openai/gpt-a'], ['openai/gpt-a']]);
      assert.equal(fs.readFileSync(startsFile, 'utf8'), 'started\n');

      // The sign-in is on disk; the server restart it asks for is not this test's.
      adapter['restartServer'] = async () => true;
      const before = adapter.getAvailableModels(undefined, { maxAgeMs: 0 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      setCli('echo openai/gpt-b');
      assert.equal(await adapter.reloadProviderAuth(), true);
      assert.deepEqual(await adapter.getAvailableModels(undefined, { maxAgeMs: 0 }), ['openai/gpt-b']);
      await before;
      assert.deepEqual(await adapter.getAvailableModels(), ['openai/gpt-b'], 'nor is it remembered');
    });

    it(`${name}: no answer, or an empty one, offers nothing to a move`, async () => {
      const adapter = createAdapter();
      for (const body of ['exit 1', 'true']) {
        setCli('echo openai/gpt-a');
        assert.deepEqual(await adapter.getAvailableModels(undefined, { maxAgeMs: 0 }), ['openai/gpt-a']);
        setCli(body);
        assert.deepEqual(await adapter.getAvailableModels(undefined, { maxAgeMs: 0 }), [], body);
      }
    });
  }
});
