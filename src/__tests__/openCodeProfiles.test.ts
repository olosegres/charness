/** Test case: N/A; Charness has no Jira tracker. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getOpenCodeAuthFilePath } from '../utils/openCodeAuthLogin';
import { checkIsOpenCodeProfileSignedIn, createOpenCodeProfile, getOpenCodeProfileEnv, listOpenCodeProfiles } from '../utils/openCodeProfiles';

test('named OpenCode profiles reject unsafe ids and never reuse a credential directory', (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-code-profiles-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(listOpenCodeProfiles(directory), []);
  assert.throws(() => createOpenCodeProfile(directory, '../work', 'Work'), /Invalid/);
  const work = createOpenCodeProfile(directory, 'work', 'Work');
  const personal = createOpenCodeProfile(directory, 'personal', 'Personal');
  assert.throws(() => createOpenCodeProfile(directory, 'work', 'New name'), { code: 'EEXIST' });
  assert.deepEqual(listOpenCodeProfiles(directory).sort((a, b) => a.id.localeCompare(b.id)), [personal, work]);

  const workAuth = getOpenCodeAuthFilePath({ XDG_DATA_HOME: work.dataHome });
  fs.mkdirSync(path.dirname(workAuth));
  fs.writeFileSync(workAuth, JSON.stringify({ openai: { type: 'api', key: 'fake' } }));
  assert.equal(checkIsOpenCodeProfileSignedIn(work), false);
  fs.writeFileSync(workAuth, JSON.stringify({ openai: { type: 'oauth' } }));
  assert.equal(checkIsOpenCodeProfileSignedIn(work), true);
  assert.equal(checkIsOpenCodeProfileSignedIn(personal), false);
});

test('OpenCode profile env isolates auth, drops the inherited database override and keeps the config path', () => {
  const profile = { id: 'work', label: 'Work', dataHome: '/isolated/work' };
  const base = { HOME: '/home/user', XDG_CONFIG_HOME: '/config', OPENCODE_DB: '/state/custom.db', OPENAI_API_KEY: 'fake', OPENCODE_AUTH_CONTENT: '{}' };
  const env = getOpenCodeProfileEnv(base, profile);
  assert.equal(env.OPENCODE_DB, undefined);
  assert.equal(env.XDG_CONFIG_HOME, '/config');
  assert.equal(env.XDG_DATA_HOME, profile.dataHome);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.OPENCODE_AUTH_CONTENT, undefined);
  assert.equal(base.OPENAI_API_KEY, 'fake');
});
