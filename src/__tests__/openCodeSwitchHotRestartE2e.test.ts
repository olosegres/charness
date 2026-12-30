/**
 * @description The restart onto the other OpenCode version in HOT mode, at PROCESS level: the real `charness hot` from a checkout copy,
 * against the fake Bot API, the fake OpenCode 1 server and a fake OpenCode 2 the bot starts and owns. One flow, in order:
 *
 *   boot on OpenCode 1 (the supervisor starts its server) → a prompt reaches it
 *   → `ACTIVE.json` of format 2 written and the worker asked to reload → a new worker on OpenCode 2 under the SAME supervisor
 *   → `ACTIVE.json` renamed away and the worker asked to reload → a new worker on OpenCode 1
 *
 * Which servers are stopped afterwards is not asked here: `openCodeProvisionServers.test.ts`.
 *
 * Nothing leaves the machine; everything the test starts is stopped in `after`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FakeOpenCodeServer, writeFakeOpenCodeBinary } from './openCodeE2e/fakeOpenCodeServer';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import { createCheckoutFixture, type CheckoutFixture } from './e2e/checkoutFixture';
import { getFreeFixedPort } from './e2e/isolatedCharness';
import { launchLine } from './e2e/updateFlowDriver';
import { reloadHotWorker } from '../selfUpdate/reloadHotWorker';
import { pinnedOpenCodeV2Version } from '../openCodeV2/pin';

const hotBootTimeoutMs = 3 * 60 * 1000;
const reloadTimeoutMs = 2 * 60 * 1000;
const tscTimeoutMs = 5 * 60 * 1000;
const openCodeV1Version = '1.17.11';
const openCodeV1Model = 'openai/gpt-5.4';
const topics = { first: { threadId: 301, folder: 'switch-first' }, second: { threadId: 302, folder: 'switch-second' } };

describe('A hot worker reload of the real supervisor onto the other OpenCode version', () => {
  const openCode = new OpenCodeV2Flow({ prefix: 'charness-hot-switch-', folders: [topics.first.folder, topics.second.folder], isServerOwned: true });
  let checkout: CheckoutFixture;
  let fakeOpenCodeV1: FakeOpenCodeServer;
  let openCodeV1Port = 0;
  let servePidFile = '';
  let supervisorPid = 0;

  const listServePids = () => (fs.existsSync(servePidFile) ? fs.readFileSync(servePidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  const getActivationFile = () => path.join(openCode.getLayout().dataDir, 'opencode2', 'ACTIVE.json');
  const getReachedV1 = (label: string) => fakeOpenCodeV1.prompts.some((prompt) => prompt.text.includes(label));

  async function reloadOntoNewWorker(): Promise<void> {
    const bootsBefore = openCode.countLogLines(launchLine);
    await reloadHotWorker(checkout.checkoutDir);
    await openCode.getCharness().waitFor('a new worker', reloadTimeoutMs, () => openCode.countLogLines(launchLine) > bootsBefore);
  }

  before(async () => {
    await openCode.setUp();
    const layout = openCode.getLayout();
    checkout = createCheckoutFixture(layout.testRoot, layout.instanceHome);
    const compiled = spawnSync(process.execPath, [path.join('node_modules', 'typescript', 'bin', 'tsc')], { cwd: checkout.checkoutDir, encoding: 'utf8', timeout: tscTimeoutMs });
    assert.equal(compiled.status, 0, `the checkout compiles: ${compiled.stdout}${compiled.stderr}`);
    // The instance starts on OpenCode 1.
    fs.rmSync(getActivationFile());
    servePidFile = path.join(layout.fakeLogDir, 'opencode-serve.pids');
    openCodeV1Port = await getFreeFixedPort();
    fakeOpenCodeV1 = new FakeOpenCodeServer({ version: openCodeV1Version, models: [openCodeV1Model], defaultModel: openCodeV1Model });
    writeFakeOpenCodeBinary(layout.binDir, { version: openCodeV1Version, models: [openCodeV1Model], servePidFile });
    fs.appendFileSync(layout.envFile, `OPENCODE_URL=http://127.0.0.1:${openCodeV1Port}\n`);
  });

  after(async () => {
    await openCode.tearDown();
    for (const pid of listServePids()) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    await fakeOpenCodeV1?.stop();
    assert.deepEqual(fakeOpenCodeV1.unhandled, [], 'the bot asked the fake OpenCode 1 for nothing it does not model');
  });

  it('boots on OpenCode 1: the supervisor starts its server, a prompt reaches it', async () => {
    const starting = openCode.boot({ options: { cliPath: checkout.cliPath, cliArgs: ['hot'] }, bootTimeoutMs: hotBootTimeoutMs });
    for (let waited = 0; listServePids().length === 0 && waited < hotBootTimeoutMs; waited += 200) await new Promise((resolve) => setTimeout(resolve, 200));
    await fakeOpenCodeV1.start(openCodeV1Port);
    await starting;
    const { pid } = openCode.getCharness();
    assert.ok(pid);
    supervisorPid = pid;
    const topic = openCode.createDriver(topics.first.threadId);
    await topic.sendAndAwaitReply(`/bind ${topics.first.folder}`, `Bound to \`${topics.first.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    openCode.fakeTelegram.pushOperatorMessage(topics.first.threadId, 'SWITCH-1 first words');
    await openCode.waitFor('the prompt to reach OpenCode 1', () => getReachedV1('SWITCH-1'));
    assert.equal(openCode.fake.requests.length, 0, 'OpenCode 2 is not asked for anything');
  });

  it('with ACTIVE.json written, the reloaded worker runs OpenCode 2 under the same supervisor', async () => {
    fs.writeFileSync(getActivationFile(), JSON.stringify({ format: 2, openCode: pinnedOpenCodeV2Version, switchId: 'flow', signInFirst: [] }));
    const requestsBefore = fakeOpenCodeV1.requests.length;
    await reloadOntoNewWorker();
    const topic = openCode.createDriver(topics.second.threadId);
    await topic.sendAndAwaitReply(`/bind ${topics.second.folder}`, `Bound to \`${topics.second.folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    await openCode.sendPrompt(topics.second.threadId, 'SWITCH-2 on the new version');
    assert.equal(openCode.listServerPids().length, 1, 'the new worker started its own OpenCode 2 server');
    assert.equal(fakeOpenCodeV1.requests.length, requestsBefore, 'the new worker asks OpenCode 1 for nothing');
    assert.equal(openCode.getCharness().pid, supervisorPid, 'the same supervisor');
    assert.ok(!openCode.getCharness().output.includes('re-executing the supervisor'), 'no dist file changed: the supervisor stays');
  });

  it('with ACTIVE.json renamed away, the reloaded worker runs OpenCode 1 again', async () => {
    fs.renameSync(getActivationFile(), `${getActivationFile()}.off`);
    const requestsBefore = openCode.fake.requests.length;
    await reloadOntoNewWorker();
    openCode.fakeTelegram.pushOperatorMessage(topics.first.threadId, 'SWITCH-3 back again');
    await openCode.waitFor('the prompt to reach OpenCode 1', () => getReachedV1('SWITCH-3'));
    assert.equal(openCode.fake.requests.length, requestsBefore, 'the new worker asks OpenCode 2 for nothing');
    assert.equal(openCode.getCharness().pid, supervisorPid, 'the same supervisor');
    assert.equal(listServePids().length, 1, 'the OpenCode 1 server of the start is adopted, not a second one');
  });
});
