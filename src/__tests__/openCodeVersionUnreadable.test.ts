/**
 * @description `opencode2/ACTIVE.json` that cannot be read (TGC-90 part 1, VERIFICATION 19): the instance may be one of OpenCode 2, so no
 * OpenCode 1 server starts, neither the bot's own nor that of an account. A file of its own: a process reads `ACTIVE.json` once. The
 * whole bot with such a file: `openCodeSwitchStartE2e.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createOpenCodeProfileServer } from '../adapters/openCodeProfileServer';
import { ensureOpenCodeServer } from '../installManager';
import { createOpenCodeProfile } from '../utils/openCodeProfiles';
import { getUnusedPort } from './openCodeOwnershipFixtures';
import { getTestDataDir } from './testOwnedDirectory';

const dataDirectory = getTestDataDir();
const startedMark = path.join(dataDirectory, 'started');
const saved = { binary: process.env.OPENCODE_BIN, url: process.env.OPENCODE_URL };

after(() => {
  if (saved.binary === undefined) delete process.env.OPENCODE_BIN;
  else process.env.OPENCODE_BIN = saved.binary;
  if (saved.url === undefined) delete process.env.OPENCODE_URL;
  else process.env.OPENCODE_URL = saved.url;
  fs.rmSync(path.join(dataDirectory, 'opencode2'), { recursive: true, force: true });
});

test('no OpenCode server is started while the file that names the version cannot be read', async () => {
  fs.mkdirSync(path.join(dataDirectory, 'opencode2'), { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'opencode2', 'ACTIVE.json'), '{"format": 2, "openC');
  const binary = path.join(dataDirectory, 'opencode');
  fs.writeFileSync(binary, `#!/bin/sh\n[ "$1" = serve ] && touch '${startedMark}'\necho 1.0.0\n`, { mode: 0o755 });
  process.env.OPENCODE_BIN = binary;
  process.env.OPENCODE_URL = `http://127.0.0.1:${await getUnusedPort()}`;

  await assert.rejects(ensureOpenCodeServer(), /ACTIVE\.json .* cannot be read/);
  const account = createOpenCodeProfileServer(createOpenCodeProfile(dataDirectory, 'second', 'Second', 'openai'), () => {});
  await assert.rejects(account.ensure(), /ACTIVE\.json .* cannot be read/);

  assert.equal(fs.existsSync(startedMark), false);
});
