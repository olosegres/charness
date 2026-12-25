/**
 * @description The OpenCode 2 backend of a topic (`openCodeV2/openCodeV2Adapter.ts`): the server is brought up and checked (a
 * wrong one is told in its own line), the model list of the topic's folder is the server's, and what is not built is absent.
 * Against the fake server, reached as an operator's own (`externalUrl`); the server's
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
import { OpenCodeV2Adapter } from '../openCodeV2/openCodeV2Adapter';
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

  test('the text of `/opencode <text>` is claimed when it is sent, and is not sent once the bot has told its sender to send it again', async () => {
    for (const isClaimed of [true, false]) {
      const adapter = createAdapterFor(fake.url);
      const steps: string[] = [];
      adapter.on('started', () => steps.push('started'));
      adapter.sendInput = () => { steps.push('sent'); return undefined; };
      try {
        await adapter.startSession(key, folder, 'fix the failing test', undefined, () => { steps.push('claimed'); return isClaimed; });
      } finally {
        await adapter.stopSessionAndWait(key);
      }
      assert.deepEqual(steps, isClaimed ? ['started', 'claimed', 'sent'] : ['started', 'claimed']);
    }
  });

  test('the optional member that is not built is absent', () => {
    const asContract: AgentAdapter = createAdapterFor(fake.url);
    assert.equal(asContract.connectProvider, undefined);
  });

  test('a named account runs a server on its own store, which its removal stops and no longer watches', async () => {
    const calls: string[] = [];
    const adapter = new OpenCodeV2Adapter({
      profile: { id: 'work', provider: 'openai', label: 'Work', dataHome: path.join(folder, 'work') },
      createServer: (options) => {
        calls.push(`store ${options.storeName}`);
        return {
          ensure: () => assert.fail('nothing asked for the server'),
          replaceMislaunched: async () => {},
          stop: async () => { calls.push('stop'); },
          close: () => { calls.push('close'); },
          setRestartRetryBudgetMs: () => {},
        };
      },
    });
    await adapter.stopProfileServer();
    assert.deepEqual(calls, ['store work', 'stop', 'close']);
  });

  test('a named account on an external server is refused: that server has one store, and one login in it', async () => {
    const adapter = new OpenCodeV2Adapter({
      profile: { id: 'work', provider: 'openai', label: 'Work', dataHome: path.join(folder, 'work') },
      externalUrl: fake.url,
      env: { OPENCODE_PASSWORD: password },
    });
    const failure = await readFailure(adapter.startSession(key, folder));
    assert.ok(failure instanceof AgentBackendNoticeError);
    assert.match(failure.message, /«Work» needs the bot's own OpenCode 2 server/);
    assert.equal(adapter.checkIsActive(key), false);
  });

  test('a wrong server is told in its own line, on a start and on a resume', async () => {
    const wrongVersion = await readFailure(createAdapterFor(other.url).startSession(key, folder));
    assert.ok(wrongVersion instanceof AgentBackendNoticeError);
    assert.equal(wrongVersion.notice, t('openCodeServer.wrongVersionNotice', { version: pinnedOpenCodeV2Version, found: '9.9.9' }));
    assert.equal(getAgentBackendUnavailableText('OpenCode', wrongVersion), wrongVersion.notice);

    const refused = await readFailure(createAdapterFor(fake.url, 'not-it').resumeSession(key, folder, 'ses_1'));
    assert.ok(refused instanceof AgentBackendNoticeError);
    assert.equal(refused.notice, t('openCodeServer.passwordRefusedNotice'));
    // `/sessions` says the same, not an empty list.
    assert.ok(await readFailure(createAdapterFor(other.url).getSessions(key, folder)) instanceof AgentBackendNoticeError);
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
