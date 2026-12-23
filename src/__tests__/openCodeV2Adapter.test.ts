/**
 * @description The OpenCode 2 backend of a topic (`openCodeV2/openCodeV2Adapter.ts`) as far as it is built: the server is brought
 * up and checked (a wrong one is told in its own line), the model list of the topic's folder is the server's, and everything
 * that needs a turn says it is not built yet. Against the fake server, reached as an operator's own (`externalUrl`); the server's
 * own life is `openCodeV2Server.test.ts` and, with the real binary, `openCodeV2Harness/openCodeV2ServerLive.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentBackendNoticeError, AgentBackendUnavailableError, getAgentBackendUnavailableText } from '../adapters/backendUnavailableError';
import { t } from '../i18n';
import { OpenCodeV2Adapter, OpenCodeV2NotBuiltError } from '../openCodeV2/openCodeV2Adapter';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';
import { keyToString } from '../sessionKey';
import type { AgentAdapter } from '../types';
import { startFakeOpenCodeV2Server, type FakeOpenCodeV2Server } from './openCodeE2e/fakeOpenCodeV2Server';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-adapter-'));
const key = { platform: 'telegram', space: '-1001111111111', thread: '7' } as const;
const password = 'pw';

function createAdapterFor(url: string, serverPassword = password): OpenCodeV2Adapter {
  return new OpenCodeV2Adapter({ externalUrl: url, env: { OPENCODE_PASSWORD: serverPassword } });
}

async function readFailure(started: Promise<unknown>): Promise<unknown> {
  return started.then(() => assert.fail('it did not fail'), (error: unknown) => error);
}

function assertIsNotBuilt(error: unknown): boolean {
  assert.ok(error instanceof OpenCodeV2NotBuiltError, String(error));
  assert.equal(error.notice, 'OpenCode: not built yet, part 2');
  return true;
}

describe('the OpenCode 2 backend of a topic', () => {
  let fake: FakeOpenCodeV2Server;
  let other: FakeOpenCodeV2Server;

  before(async () => {
    fake = await startFakeOpenCodeV2Server({
      password,
      models: [
        { providerID: 'openai', id: 'gpt-5.4', variants: ['low', 'high'] },
        { providerID: 'local', id: 'qwen', type: 'chat' },
        { providerID: 'openai', id: 'off', enabled: false },
        { providerID: 'openai', id: 'embed', type: 'embedding' },
      ],
    });
    other = await startFakeOpenCodeV2Server({ password, version: '9.9.9' });
  });

  after(async () => {
    await fake?.close();
    await other?.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test('has the name of the OpenCode backend and no session', () => {
    const adapter = createAdapterFor(fake.url);
    assert.equal(adapter.name, 'opencode');
    assert.equal(adapter.label, 'OpenCode');
    assert.equal(adapter.checkIsActive(key), false);
    adapter.stopSession(key);
    assert.equal(keyToString(key), '-1001111111111:7');
  });

  test('a start and a resume check the server, then say they are not built', async () => {
    const adapter = createAdapterFor(fake.url);
    const checksBefore = fake.requests.filter((request) => request.path === '/api/info').length;
    assertIsNotBuilt(await readFailure(adapter.startSession(key, folder)));
    assertIsNotBuilt(await readFailure(adapter.resumeSession(key, folder, 'ses_1')));
    assert.equal(fake.requests.filter((request) => request.path === '/api/info').length, checksBefore + 2);
  });

  test('every other required member of a later part throws its error; the optional ones are absent', async () => {
    const adapter = createAdapterFor(fake.url);
    assert.throws(() => adapter.sendInput(key, 'hi'), assertIsNotBuilt);
    assert.throws(() => adapter.sendSignal(key, 'SIGINT'), assertIsNotBuilt);
    assertIsNotBuilt(await readFailure(adapter.getSessions(key, folder)));
    const asContract: AgentAdapter = adapter;
    for (const member of ['setModel', 'getEffort', 'answerQuestion', 'compactContext', 'connectProvider', 'getRecentTurns'] as const) {
      assert.equal(asContract[member], undefined, member);
    }
  });

  test('a wrong server is told in its own line, on a start and on a resume', async () => {
    const wrongVersion = await readFailure(createAdapterFor(other.url).startSession(key, folder));
    assert.ok(wrongVersion instanceof AgentBackendNoticeError);
    assert.equal(wrongVersion.notice, t('openCodeServer.wrongVersionNotice', { version: pinnedOpenCodeV2Version, found: '9.9.9' }));
    assert.equal(getAgentBackendUnavailableText('OpenCode', wrongVersion), wrongVersion.notice);

    const refused = await readFailure(createAdapterFor(fake.url, 'not-it').resumeSession(key, folder, 'ses_1'));
    assert.ok(refused instanceof AgentBackendNoticeError);
    assert.equal(refused.notice, t('openCodeServer.passwordRefusedNotice'));
  });

  test('a server that does not answer is the «server unavailable» line', async () => {
    const gone = await startFakeOpenCodeV2Server({ password });
    await gone.close();
    const adapter = createAdapterFor(gone.url);
    adapter.setServerRestartRetryBudgetMs(0);
    const error = await readFailure(adapter.startSession(key, folder));
    assert.ok(error instanceof AgentBackendUnavailableError);
    assert.ok(!(error instanceof AgentBackendNoticeError));
    assert.equal(getAgentBackendUnavailableText('OpenCode', error), t('agent.serverUnavailableNotice', { label: 'OpenCode' }));
  });

  test('the model list is the enabled chat models of the folder asked for; variants are the model\'s own', async () => {
    const adapter = createAdapterFor(fake.url);
    assert.deepEqual(await adapter.getAvailableModels(folder), ['openai/gpt-5.4', 'local/qwen']);
    const listed = fake.requests.filter((request) => request.path === '/api/model').at(-1);
    assert.equal(listed?.query['location[directory]'], folder);
    assert.deepEqual(await adapter.getCatalogModelVariants('openai/gpt-5.4'), ['low', 'high']);
    assert.deepEqual(await adapter.getCatalogModelVariants('local/qwen'), []);
    assert.deepEqual(await adapter.getCatalogModelVariants('openai/unknown'), []);
  });
});
