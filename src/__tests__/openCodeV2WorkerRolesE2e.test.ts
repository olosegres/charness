/**
 * @description `/workers` with an OpenCode model on an instance moved to OpenCode 2, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`): the providers, models and efforts of the screen are the OpenCode 2 server's
 * catalog. The OpenCode 1 run, which holds what does not depend on the backend, is `workerRolesE2e.test.ts`. One flow, in
 * order:
 *
 *   boot → a topic bound, a signed-in account seeded, its agent started
 *   → Reviewer → OpenCode → openai → gpt-6-astra → medium: `settings.json` holds it, the agent's answer names
 *     `opencode run … --variant medium`
 *   → the provider leaves the catalog: the overview warns, the row carries ⚠️, the agent is told to use its own model
 *
 * Named OpenCode logins come with the accounts of OpenCode 2. Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import type { TopicDriver } from './telegramE2e/topicDriver';
import { fakeClaudeLogFileNames, type FakeClaudeToolCall } from './jiraE2e/fakeClaudeContract';
import { readJsonLines } from './e2e/isolatedCharness';
import { restartCharnessWithState } from './e2e/fallbackFlowKit';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { flowGroup, OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';

const threadId = 187;
const topicKey = `${flowGroup.id}:${threadId}`;
const folder = 'ocv2-workers';
const accountName = 'work';
const variants = ['low', 'medium', 'high'];
const models = [
  { providerID: 'openai', id: 'gpt-5.6-sol', variants },
  { providerID: 'openai', id: 'gpt-6-astra', variants },
  { providerID: 'anthropic', id: 'claude-x', variants },
];

const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2work-', folders: [folder], models, replyTimeoutMs: 30 * 1000 });
let general: TopicDriver;
let topic: TopicDriver;
let turnCounter = 0;

/** `settings.json` sits beside the instance's env file. */
function readSettingsFile(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(path.dirname(flow.getLayout().envFile), 'settings.json'), 'utf8'));
}

/** Tap `data` on the screen and wait until it, as it is NOW, has the text `check` wants. */
async function tapScreen(screen: FakeTelegramMessage, data: string, check: (text: string) => boolean): Promise<FakeTelegramMessage> {
  await general.tapAndAwaitAnswer(screen, data);
  const getCurrent = (): FakeTelegramMessage => {
    const current = general.listMessages().find((message) => message.message_id === screen.message_id);
    assert.ok(current, 'the screen message is still in the topic');
    return current;
  };
  await flow.waitFor(`the screen after ${data}`, () => check(getCurrent().text));
  return getCurrent();
}

/** A turn in which the topic's agent asks `claude_profiles` for `role`; resolves the verdict line and the report. */
async function askProfilesAsAgent(role: string): Promise<{ verdict: string; report: { worker?: Record<string, unknown> } }> {
  turnCounter += 1;
  const label = `WR-${turnCounter}`;
  flow.fakeTelegram.pushOperatorMessage(threadId, `${label} [fake:claude-profiles] [profiles-args:${JSON.stringify({ role, verbose: true })}] launch a worker`);
  await topic.waitForMessage(`the answer to ${label}`, (message) => message.text.includes(`Fake final answer for ${label}`));
  const call = readJsonLines<FakeClaudeToolCall>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls))
    .find((candidate) => candidate.tool === 'claude_profiles' && candidate.issueKey === label);
  assert.ok(call, `the agent called claude_profiles in ${label}`);
  const [verdict, ...rest] = call.outcome.split('\n');
  return { verdict, report: JSON.parse(rest.join('\n')) };
}

describe('/workers on OpenCode 2: built charness, fake Bot API, fake agent, fake OpenCode 2', () => {
  before(async () => {
    await flow.setUp();
    fs.mkdirSync(flow.getLayout().fakeStateDir, { recursive: true });
    general = flow.createDriver(generalTopicThreadId);
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots, binds a topic, seeds a signed-in account and starts the topic\'s agent', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/verbosity stream_answers', 'This topic shows: Stream + answers');
    const { dataDir, instanceHome } = flow.getLayout();
    writeIntoRunningInstance(flow.getLayout(), () => createClaudeProfileLayout({ dataDir, name: accountName, homeClaudeDir: path.join(instanceHome, '.claude') }));
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (persisted) => {
      persisted.claudeProfiles = { ...persisted.claudeProfiles, [accountName]: { createdAt: new Date().toISOString(), loggedIn: true, email: 'work@example.com', subscriptionType: 'max' } };
      persisted.claudeProfileOverrides = { ...persisted.claudeProfileOverrides, [topicKey]: accountName };
    }));
    await topic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('Reviewer → OpenCode → openai → gpt-6-astra → medium, from the server\'s catalog; the agent is told to run it', async () => {
    const opened = await general.sendAndAwaitReply('/workers', 'Worker models — for the whole bot');
    await tapScreen(opened, 'wkr_r3', (text) => text.startsWith('🛠 Reviewer\n'));
    let screen = await tapScreen(opened, 'wkr_oc3', (text) => text.startsWith('🛠 Reviewer · OpenCode'));
    assert.deepEqual(general.getKeyboardLabels(screen), [['openai'], ['anthropic'], ['← Back']]);
    screen = await tapScreen(opened, 'wkr_p3_0', (text) => text === '🛠 Reviewer · openai');
    assert.deepEqual(general.getKeyboardLabels(screen), [['gpt-5.6-sol'], ['gpt-6-astra'], ['← Back']]);
    screen = await tapScreen(opened, general.getButtonData(screen, 'gpt-6-astra'), (text) => text.includes('Now: OpenCode · gpt-6-astra'));
    assert.deepEqual(general.getKeyboardLabels(screen).slice(1, 4), [['🔌 OpenCode · gpt-6-astra ✓'], ['model\'s default ✓'], variants]);
    await tapScreen(opened, general.getButtonData(screen, 'medium'), (text) => text.includes('Now: OpenCode · gpt-6-astra · medium\n'));
    assert.deepEqual(readSettingsFile().workerRoles, { reviewer: { cli: 'opencode', model: 'openai/gpt-6-astra', effort: 'medium' } });

    const { verdict, report } = await askProfilesAsAgent('reviewer');
    assert.equal(verdict, 'reviewer: opencode run --model openai/gpt-6-astra --variant medium — the bot\'s default for this role; a model the user or your general delegate skill names wins; no Claude account needed');
    assert.deepEqual(report.worker, { role: 'reviewer', cli: 'opencode', model: 'openai/gpt-6-astra', effort: 'medium', isBuiltIn: false, unavailable: null });
  });

  it('the provider leaves the catalog: the overview warns and marks the row, and the agent is told to use its own model', async () => {
    flow.fake.setModels(models.filter((model) => model.providerID !== 'openai'));
    const screen = await general.sendAndAwaitReply('/workers', 'Worker models — for the whole bot');
    assert.ok(screen.text.endsWith('\n\n⚠️ Reviewer: OpenCode «openai» is not connected — agents launch it on their own model until it is.'), screen.text);
    assert.equal(general.getKeyboardLabels(screen)[3][0], '⚠️ Reviewer: OpenCode · gpt-6-astra · medium');
    const { report } = await askProfilesAsAgent('reviewer');
    assert.equal(report.worker?.unavailable, 'openCodeModelMissing');
  });
});
