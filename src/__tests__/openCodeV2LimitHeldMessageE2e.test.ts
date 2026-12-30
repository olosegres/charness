/**
 * @description A message sent into a running OpenCode 2 turn that then hits the usage limit, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`): the message was not read yet, and it must be read once, where the topic goes on. What
 * the limit does to the turn itself is `openCodeV2ProviderLimitE2e.test.ts`. One flow, a topic of its own per scenario:
 *
 *   boot
 *   → the list's next rung is another OpenCode model: nothing starts on the used-up one, the waiting message runs with the
 *     "continue" on the next model, and only the used-up model is marked
 *   → the same in a topic whose messages are requests (`/view` answers): the request's prompt is not sent a second time
 *   → the next rung is a Claude account: the hand-over carries the message, and OpenCode no longer holds it
 *   → the person moves the topic to Claude themselves, over a running turn, with the message a request: the hand-over carries it,
 *     and the topic is not asked to send it again
 *   → the same two moves, to a Claude that does not start: the hand-over that carried the message is gone, and the person is told once;
 *     the person's own move ends in the line that it failed, never in «Switched» (TGC-118)
 *   → the person's pick of a Claude account that does not start — with nothing to hand over, during the limit wait, and by the button of
 *     the limit notice: each says that the move failed (TGC-118)
 *   → `/claude <text>` over an idle conversation, to a Claude that does not start, and `/claude <text>` again with nothing left to hand
 *     over: each time the person is told once that the text did not reach an agent (TGC-99)
 *   → an ordinary text to a sleeping Claude conversation that does not come up: the same line, once, under the reason (TGC-99)
 *   → `/schedule <text>` to it: the line too; a bare `/schedule`, which carries no words, gets the reason alone (TGC-99)
 *   → an album of three photos to one that fails to start once and would start for the second photo: the line once, and no photo reaches
 *     the agent, since the person is told to send the album again (TGC-99)
 *   → a text, `/schedule <text>` and an album to a sleeping conversation, Claude's and OpenCode's, whose next wake breaks off with an internal
 *     error (its record cannot be saved) and whose wake after it would work: each is told once, with the reason, as a failed start is, and
 *     none of it reaches the agent; the next text does (TGC-114)
 *   → a text sent while a per-turn Claude is being stopped after its turn, held for the wake that follows, which breaks off with the same
 *     error: told once too, and it does not come with the next text (TGC-114)
 *   → a move to Claude that breaks off with that error after OpenCode was stopped — the person's own, and the limit's: the message it was
 *     carrying is told once; a pick with nothing to hand over is answered with the reason (TGC-114, TGC-118)
 *   → an album whose photos download slower than the pause that ends an album: OpenCode gets it as one message, with its caption (TGC-113)
 *   → an album whose first file, the one with the caption, is too big for the bot to download: the topic says so, and OpenCode gets one
 *     message with the other files and the caption (TGC-113)
 *   → the bot stops while an album is still downloading: the person is told once to send it again, and no part of it reaches the agent,
 *     then or after the restart (TGC-113)
 *   → the bot stops while an album is still waking a sleeping Claude, none of its files asked for yet: told once too (TGC-113)
 *   → the bot stops while it is telling the person that Claude did not start for an album, and then that no agent runs for a photo: that
 *     line is the only one, the stop does not ask for either again (TGC-145)
 *   → `/quit` during the limit wait, with the message a request: nothing reads it any more, and the person is told
 *   → no other account: nothing is sent while the topic waits for the reset, nor by a restart; the resume takes the message along
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { enDict } from '../i18n/en';
import { assertOnceSaved, listBridgePrompts, openLimitsBoard, readPersistedState, restartCharnessWithState, type InstanceLaunch, type PersistedState } from './e2e/fallbackFlowKit';
import { createFailingStateSave, stateSaveError, type FailingStateSave } from './e2e/failingStateSaveKit';
import { installFakeProgram } from './e2e/installFakeProgram';
import { breakFakeClaude, readJsonLines, writeFakeClaudeLauncher } from './e2e/isolatedCharness';
import { fakeClaudeExitFlushDelayFileName, fakeClaudeLogFileNames, type FakeClaudePrompt } from './jiraE2e/fakeClaudeContract';
import { flowGroup, OpenCodeV2Flow, type FakeTurnError } from './openCodeE2e/openCodeV2FlowKit';
import type { FallbackChainEntry } from '../utils/fallbackChain';

const nextModelTopic = { threadId: 211, folder: 'ocv2-held-model' };
const requestTopic = { threadId: 213, folder: 'ocv2-held-request' };
const claudeTopic = { threadId: 217, folder: 'ocv2-held-claude' };
const ownMoveTopic = { threadId: 221, folder: 'ocv2-held-own-move' };
const ownBrokenTopic = { threadId: 225, folder: 'ocv2-held-own-broken' };
const typedBrokenTopic = { threadId: 229, folder: 'ocv2-held-typed-broken' };
const sleepBrokenTopic = { threadId: 231, folder: 'ocv2-held-sleep-broken' };
const albumTopic = { threadId: 233, folder: 'ocv2-held-album' };
const claudeWakeErrorTopic = { threadId: 237, folder: 'ocv2-held-wake-error' };
const openCodeWakeErrorTopic = { threadId: 239, folder: 'ocv2-held-wake-error-oc' };
const claudeStopErrorTopic = { threadId: 241, folder: 'ocv2-held-stop-error' };
const slowAlbumTopic = { threadId: 235, folder: 'ocv2-held-slow-album' };
const wakingAlbumTopic = { threadId: 243, folder: 'ocv2-held-waking-album' };
const untakenFileTopic = { threadId: 257, folder: 'ocv2-held-untaken-file' };
const limitBrokenTopic = { threadId: 227, folder: 'ocv2-held-limit-broken' };
const pickBrokenTopic = { threadId: 245, folder: 'ocv2-held-pick-broken' };
const waitPickBrokenTopic = { threadId: 247, folder: 'ocv2-held-wait-pick-broken' };
const offerBrokenTopic = { threadId: 249, folder: 'ocv2-held-offer-broken' };
const ownErrorTopic = { threadId: 251, folder: 'ocv2-held-own-error' };
const pickErrorTopic = { threadId: 253, folder: 'ocv2-held-pick-error' };
const limitErrorTopic = { threadId: 255, folder: 'ocv2-held-limit-error' };
const quitTopic = { threadId: 223, folder: 'ocv2-held-quit' };
const waitTopic = { threadId: 219, folder: 'ocv2-held-wait' };
const usedUpModel = { providerID: 'openai', id: 'gpt-5.4', name: 'GPT-5.4' };
const nextModel = { providerID: 'google', id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' };
const usedUpRung: FallbackChainEntry = { backend: 'opencode', providerId: usedUpModel.providerID, modelId: usedUpModel.id };
const nextRung: FallbackChainEntry = { backend: 'opencode', providerId: nextModel.providerID, modelId: nextModel.id };
const usedUpQuota: FakeTurnError = { type: 'provider.quota', message: 'You exceeded your current quota.', status: 429 };
const quotaResetMs = 2 * 60 * 60 * 1000;
const claudeStartTimeoutMs = 60 * 1000;
/** Longer than the 2 s without a new photo that end an album. */
const slowDownloadMs = 3 * 1000;
/** How long the fake Claude takes to exit when it is stopped: a message sent then lands in the stop. */
const claudeStopHoldMs = 3 * 1000;
/** Above the 20 MB the Bot API lets a bot download. */
const tooBigFileBytes = 21 * 1024 * 1024;
const continueNudge = enDict['apiRetry.continueNudge'];
const claudeNotStartedText = enDict['agent.start_failed'].replace('{label}', 'Claude Code (stream)').replace('{error}', '').trim();
const notReadLine = enDict['agent.queued_prompt_dropped_by_command'];
const notTakenByStartLine = enDict['agent.queued_prompt_dropped'].replace('{label}', 'Claude Code (stream)');
const moveFailedLine = enDict['backendSwitch.failed'].replace('{to}', 'Claude «Main»').replace('{error}', enDict['backendSwitch.agentNotStarted']);
/** With a wait for the reset armed: the topic is back where its work stopped. */
const moveFailedInWaitLine = enDict['fallback.switchFailed'].replace('{to}', 'Claude «Main»').replace('{error}', enDict['backendSwitch.agentNotStarted']);
const moveBrokenOffLine = enDict['backendSwitch.failed'].replace('{to}', 'Claude «Main»').replace('{error}', stateSaveError);
const flow = new OpenCodeV2Flow({
  prefix: 'charness-ocv2held-',
  folders: [nextModelTopic, requestTopic, claudeTopic, ownMoveTopic, ownBrokenTopic, typedBrokenTopic, sleepBrokenTopic, albumTopic, claudeWakeErrorTopic, openCodeWakeErrorTopic, claudeStopErrorTopic, slowAlbumTopic, wakingAlbumTopic, untakenFileTopic, limitBrokenTopic, pickBrokenTopic, waitPickBrokenTopic, offerBrokenTopic, ownErrorTopic, pickErrorTopic, limitErrorTopic, quitTopic, waitTopic].map((topic) => topic.folder),
  models: [usedUpModel, nextModel],
});

interface FlowTopic {
  threadId: number;
  folder: string;
}

function getTopicKey(topic: FlowTopic): string {
  return `${flowGroup.id}:${topic.threadId}`;
}

/** Start the instance again with `chain` as its `/limits_autoswitch` list and no model marked yet. */
async function restartWithChain(chain: FallbackChainEntry[], edit: (state: PersistedState) => void = () => undefined, launch?: InstanceLaunch): Promise<void> {
  flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), (state) => {
    state.fallbackChain = chain;
    delete state.openCodeModelLimits;
    edit(state);
  }, launch));
}

/** A turn on `<label>-1` runs, and `<label>-2` waits for its next step; `ending`: more words of the waiting one. */
async function startWithWaitingMessage(topic: FlowTopic, label: string, ending = ''): Promise<string> {
  const driver = flow.createDriver(topic.threadId);
  await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
  await driver.sendAndAwaitReply('/opencode', 'ready in');
  const sessionId = await flow.beginTurn(topic.threadId, `${label}-1 write the parser`);
  await flow.sendPrompt(topic.threadId, `${label}-2 and its tests${ending}`);
  return sessionId;
}

/** The running turn's quota turns out to be used up, and the bot stops the server's own retry. */
async function useUpQuota(sessionId: string): Promise<void> {
  flow.scheduleRetry(sessionId, usedUpQuota, quotaResetMs);
  await flow.waitFor('the server\'s retry to be stopped', () => flow.countInterrupts(sessionId) >= 1);
}

/** {@link useUpQuota} where the bot moves the topic to another backend. */
async function useUpQuotaAndLeave(sessionId: string): Promise<void> {
  await useUpQuota(sessionId);
  // The bot stops a conversation it leaves too, with an interrupt of its own, and may not hear the end of the turn.
  flow.announceTurnEnd(sessionId, 'interrupted');
}

/** {@link startWithWaitingMessage}, and the turn's quota turns out to be used up. `isLeaving`: the bot moves the topic to another backend. */
async function hitLimitWithWaitingMessage(topic: FlowTopic, label: string, isLeaving = false): Promise<string> {
  const sessionId = await startWithWaitingMessage(topic, label);
  if (isLeaving) {
    await useUpQuotaAndLeave(sessionId);
    return sessionId;
  }
  await useUpQuota(sessionId);
  await flow.endTurn(sessionId, 'interrupted');
  assert.equal(flow.countInterrupts(sessionId), 1, 'the turn is stopped once');
  return sessionId;
}

/**
 * What the conversation was asked to run and on which model it was set, in order: `prompt <text>`, `model <id>`, and `again <text>`
 * for a message posted again under its own id: that is how the bot STARTS one a stopped turn has left waiting.
 */
function listSessionCalls(sessionId: string): string[] {
  const promptIds = new Set<unknown>();
  return flow.fake.requests.flatMap(({ method, path, body }) => {
    const field = path === `/api/session/${sessionId}/prompt` ? 'text' : path === `/api/session/${sessionId}/model` ? 'model' : null;
    if (method !== 'POST' || field === null || typeof body !== 'object' || body === null) return [];
    const value: unknown = Reflect.get(body, field);
    if (field === 'model') return [`model ${typeof value === 'object' && value !== null ? Reflect.get(value, 'id') : ''}`];
    const promptId: unknown = Reflect.get(body, 'id');
    const isRepeated = promptIds.has(promptId);
    promptIds.add(promptId);
    return [`${isRepeated ? 'again' : 'prompt'} ${value}`];
  });
}

function countPrompts(sessionId: string, fragment: string): number {
  return listSessionCalls(sessionId).filter((call) => call.startsWith('prompt ') && call.includes(fragment)).length;
}

/** The two messages of {@link startWithWaitingMessage} went out once each, and nothing has started the waiting one since. */
function assertNothingStarted(sessionId: string, description: string): void {
  const sent = listSessionCalls(sessionId).filter((call) => !call.startsWith('model '));
  assert.deepEqual(sent.map((call) => call.split(' ')[0]), ['prompt', 'prompt'], `${description}: ${sent.join(' | ')}`);
}

function listInboxTexts(sessionId: string): string[] {
  return flow.fake.inbox.filter((item) => item.sessionID === sessionId).map((item) => item.text);
}

/**
 * The "continue" came after the model was changed, with nothing sent or started before; the waiting message is read in its turn, once.
 * After the "continue" the bot may start the waiting message too: by then it runs on the next model.
 */
async function assertGoesOnOnNextModel(sessionId: string, label: string): Promise<void> {
  await flow.waitFor('the "continue" to reach the conversation', () => countPrompts(sessionId, continueNudge) === 1);
  const calls = listSessionCalls(sessionId);
  const changeIndex = calls.indexOf(`model ${nextModel.id}`);
  assert.ok(changeIndex > 0, `the model is changed: ${calls.join(' | ')}`);
  const sentBefore = calls.slice(0, changeIndex).filter((call) => !call.startsWith('model '));
  assert.deepEqual(sentBefore.map((call) => call.split(' ')[0]), ['prompt', 'prompt'], `the limit starts nothing on the used-up model: ${calls.join(' | ')}`);
  const [continueCall, ...later] = calls.slice(changeIndex + 1);
  assert.ok(continueCall.startsWith('prompt ') && continueCall.includes(continueNudge), `the "continue" is the first thing on the next model: ${calls.join(' | ')}`);
  assert.deepEqual(later.filter((call) => !call.startsWith('again ')), [], `nothing new follows it: ${calls.join(' | ')}`);
  assert.equal(countPrompts(sessionId, `${label}-2`), 1, 'the message is sent once');
  assert.equal(listInboxTexts(sessionId).filter((text) => text.includes(`${label}-2`)).length, 1, 'and is read in the "continue"\'s turn');
  await assertOnceSaved(() => assert.deepEqual(Object.keys(readPersistedState(flow.getLayout()).openCodeModelLimits ?? {}).map((key) => key.includes(usedUpModel.id)), [true], 'only the used-up model is marked'));
  // The limit's own reset is hours away (`quotaResetMs`): only the move ends the wait meanwhile.
  await assertOnceSaved(() => assert.ok(!readPersistedState(flow.getLayout()).apiRetries, 'no wait is left'));
}

/** The turn the "continue" starts reads the waiting message too, and answers. */
async function answerBoth(sessionId: string, label: string, answer: string): Promise<void> {
  flow.deliver(sessionId, `${label}-2`);
  flow.deliver(sessionId, continueNudge);
  flow.say(sessionId, `msg_${label}`, answer);
  await flow.endTurn(sessionId);
  assert.deepEqual(listInboxTexts(sessionId), [], 'nothing waits any more');
}

function countNotReadLines(topic: FlowTopic): number {
  return flow.createDriver(topic.threadId).listMessages().filter((message) => message.text === notReadLine).length;
}

/** `run` with a `claude` that does not start: the topic hears the reason, then that the move failed (`line`), and nothing in it says it switched. */
async function assertMoveToldFailed(topic: FlowTopic, line: string, run: () => void): Promise<void> {
  const driver = flow.createDriver(topic.threadId);
  const listTexts = () => driver.listMessages().map((message) => message.text);
  const repairClaude = breakClaude();
  try {
    run();
    await flow.getCharness().waitFor('the failed start to be told', claudeStartTimeoutMs, () => listTexts().some((text) => text.includes(claudeNotStartedText)));
    // A command's reply is behind whatever the move had to say.
    await driver.sendAndAwaitReply('/version', 'Charness');
    await flow.waitFor('the line that the move failed', () => listTexts().includes(line));
  } finally {
    repairClaude();
  }
  assert.deepEqual(listTexts().filter((text) => text.includes('Switched this topic') || text.includes('Claude account for this topic')), []);
}

/** The instance's `claude` exits at once, until the returned function brings the working one back. */
function breakClaude(): () => void {
  breakFakeClaude(flow.getLayout());
  return () => writeFakeClaudeLauncher(flow.getLayout(), null);
}

/** The next wake of a conversation fails — both its launches: the old session, then a fresh one —, and every later start works; the returned function ends that. */
function breakNextClaudeWake(): () => void {
  const { binDir } = flow.getLayout();
  const claudeBin = writeFakeClaudeLauncher(flow.getLayout(), null);
  const workingBin = path.join(binDir, 'claude-working');
  const failedLaunchMarks = [1, 2].map((launch) => path.join(binDir, `claude-failed-launch-${launch}`));
  // A copy, not a move: the bot may start `claude` at any moment, and the path must never be empty.
  fs.copyFileSync(claudeBin, workingBin);
  installFakeProgram(claudeBin, [
    '#!/bin/sh',
    'case " $* " in *" --input-format "*)',
    ...failedLaunchMarks.map((mark) => `  if [ ! -e '${mark}' ]; then : > '${mark}'; exit 1; fi`),
    '  ;; esac',
    `exec '${workingBin}' "$@"`,
  ]);
  return () => {
    writeFakeClaudeLauncher(flow.getLayout(), null);
  };
}

/** The next start of a conversation hangs: `checkIsWaking` says that it began, `endWake` ends it unstarted and brings the working `claude` back. */
function holdNextClaudeWake(): { checkIsWaking: () => boolean; endWake: () => void } {
  const { binDir } = flow.getLayout();
  const claudeBin = writeFakeClaudeLauncher(flow.getLayout(), null);
  const workingBin = path.join(binDir, 'claude-working');
  const wakingMark = path.join(binDir, 'claude-waking');
  const endMark = path.join(binDir, 'claude-wake-ended');
  // A copy, not a move: the bot may start `claude` at any moment, and the path must never be empty.
  fs.copyFileSync(claudeBin, workingBin);
  installFakeProgram(claudeBin, [
    '#!/bin/sh',
    'case " $* " in *" --input-format "*)',
    `  : > '${wakingMark}'; while [ -d '${binDir}' ] && [ ! -e '${endMark}' ]; do sleep 0.1; done; exit 1 ;;`,
    'esac',
    `exec '${workingBin}' "$@"`,
  ]);
  return {
    checkIsWaking: () => fs.existsSync(wakingMark),
    endWake: () => {
      fs.writeFileSync(endMark, '');
      writeFakeClaudeLauncher(flow.getLayout(), null);
    },
  };
}

/** The save of a topic's record a wake makes first, and a move once the old agent is stopped. */
function getRecordSave(): FailingStateSave {
  return createFailingStateSave(flow.getLayout(), 'removeAgent');
}

function readClaudePrompts(): string[] {
  return readJsonLines<FakeClaudePrompt>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).map((prompt) => prompt.text);
}

/** The topic's agent sleeps; a text, a `/schedule` text and an album each meet a wake that breaks off, and the wake after it works. */
async function assertBrokenWakeTold(
  topic: FlowTopic,
  agent: { command: string; label: string; readPrompts: () => string[] },
): Promise<void> {
  const driver = flow.createDriver(topic.threadId);
  await driver.sendAndAwaitReply(`/bind ${topic.folder}`, `Bound to \`${topic.folder}\``);
  await driver.sendAndAwaitReply(agent.command, 'ready in');
  await driver.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
  const toldText = [enDict['agent.start_failed'].replace('{error}', stateSaveError), enDict['agent.queued_prompt_dropped']].join('\n').replaceAll('{label}', agent.label);
  // The hint of a topic with nothing to wake would contradict the reason above it.
  const idleHint = enDict['thread.no_agent_with_binding'].split('{subdir}')[0];
  const listTold = () => driver.listMessages().map((message) => message.text).filter((text) => [stateSaveError, enDict['file.download_failed'], idleHint].some((line) => text.includes(line)));
  const { threadId } = topic;
  const words = (name: string) => `${agent.command.slice(1)}-${name}`;
  const sends: Array<[string, () => void]> = [
    ['a text', () => flow.fakeTelegram.pushOperatorMessage(threadId, `${words('WAKE')} write the docs`)],
    ['a /schedule text', () => flow.fakeTelegram.pushOperatorMessage(threadId, `/schedule ${words('WAKE')} every morning`)],
    ['an album', () => {
      for (const index of [1, 2, 3]) {
        const fileId = `${words('wake')}-${index}`;
        flow.fakeTelegram.registerFile(fileId, Buffer.alloc(64, index));
        flow.fakeTelegram.pushOperatorFile(threadId, 'photo', fileId, { mediaGroupId: words('album'), ...(index === 3 ? { caption: `${words('WAKE')} the screens` } : {}) });
      }
    }],
  ];
  const told: string[] = [];
  for (const [name, send] of sends) {
    getRecordSave().failNext();
    send();
    // A command's reply is behind whatever the broken wake had to say.
    await driver.sendAndAwaitReply('/version', 'Charness');
    told.push(toldText);
    assert.deepEqual(listTold(), told, `${agent.command}: ${name} is told about once`);
  }
  // This one wakes the agent: whatever the broken wakes left behind would come with it.
  flow.fakeTelegram.pushOperatorMessage(threadId, `${words('AWAKE')} go on`);
  await flow.getCharness().waitFor('the next text to reach the agent', claudeStartTimeoutMs, () => agent.readPrompts().some((text) => text.includes(words('AWAKE'))));
  assert.deepEqual(agent.readPrompts().filter((text) => text.includes(words('WAKE')) || text.includes(words('wake'))), [], `${agent.command}: nothing told as lost reaches the agent`);
}

/** Claude did not start: the topic hears that, and once that the message the hand-over carried is lost. */
async function assertMessageToldLost(topic: FlowTopic, sessionId: string): Promise<void> {
  const driver = flow.createDriver(topic.threadId);
  await flow.getCharness().waitFor('the failed start to be told', claudeStartTimeoutMs, () => driver.listMessages().some((message) => message.text.includes(claudeNotStartedText)));
  await assertCarriedMessageToldLost(topic, sessionId);
}

/** The move is over and reached no agent: the topic hears once that the message the hand-over carried is lost. */
async function assertCarriedMessageToldLost(topic: FlowTopic, sessionId: string): Promise<void> {
  const driver = flow.createDriver(topic.threadId);
  await flow.waitFor('the line about the message', () => countNotReadLines(topic) === 1);
  await flow.waitFor('the message to leave OpenCode\'s inbox', () => listInboxTexts(sessionId).length === 0);
  await driver.sendAndAwaitReply('/version', 'Charness');
  assert.equal(countNotReadLines(topic), 1);
  assertNothingStarted(sessionId, 'the conversation the topic has left runs nothing');
}

describe('A message waiting when OpenCode 2 hits its limit, end to end: built charness, fake Bot API, fake OpenCode 2', () => {
  before(() => flow.setUp());

  after(() => flow.tearDown());

  it('another OpenCode model: the message runs once, on that model, and only the used-up one is marked', async () => {
    await flow.boot();
    await restartWithChain([usedUpRung, nextRung]);
    const sessionId = await hitLimitWithWaitingMessage(nextModelTopic, 'MODEL');
    await assertGoesOnOnNextModel(sessionId, 'MODEL');
    await answerBoth(sessionId, 'MODEL', 'The parser and its tests are written.');
    await flow.createDriver(nextModelTopic.threadId).waitForMessage('the answer', (message) => message.text.includes('The parser and its tests are written.'));
  });

  it('another OpenCode model, the message being a request: its prompt is not sent again beside the waiting one', async () => {
    await restartWithChain([usedUpRung, nextRung], (state) => {
      state.topicChoices = { ...state.topicChoices, [getTopicKey(requestTopic)]: { view: 'answers' } };
    });
    const sessionId = await hitLimitWithWaitingMessage(requestTopic, 'REQUEST');
    await assertGoesOnOnNextModel(sessionId, 'REQUEST');
    await answerBoth(sessionId, 'REQUEST', 'Done.');
  });

  it('a Claude account: the hand-over carries the message once, and OpenCode no longer holds it', async () => {
    await restartWithChain([usedUpRung, { backend: 'claude', profile: 'default', model: null }]);
    const sessionId = await hitLimitWithWaitingMessage(claudeTopic, 'CLAUDE', true);
    await flow.getCharness().waitFor('the history to reach the Claude conversation', claudeStartTimeoutMs, () => listBridgePrompts(flow.getLayout()).length === 1);

    const [handOver] = listBridgePrompts(flow.getLayout());
    assert.equal(handOver.text.split('CLAUDE-2').length - 1, 1, handOver.text);
    assert.ok(handOver.text.indexOf('CLAUDE-1') < handOver.text.indexOf('CLAUDE-2'), 'as the last thing the person said');
    assertNothingStarted(sessionId, 'the limit starts nothing on OpenCode');
    await flow.waitFor('the message to leave OpenCode\'s inbox', () => listInboxTexts(sessionId).length === 0);
  });

  it('the person\'s own move to Claude over a running turn: the hand-over carries the message, a long one in whole, and nobody is asked to send it again', async () => {
    await restartWithChain([usedUpRung], (state) => {
      state.topicChoices = { ...state.topicChoices, [getTopicKey(ownMoveTopic)]: { view: 'answers' }, [getTopicKey(ownBrokenTopic)]: { view: 'answers' }, [getTopicKey(quitTopic)]: { view: 'answers' } };
    });
    const handOversBefore = listBridgePrompts(flow.getLayout()).length;
    // Longer than what a hand-over shows of a turn.
    const ending = `: ${'one more detail of them, '.repeat(120)}and that is all`;
    const sessionId = await startWithWaitingMessage(ownMoveTopic, 'OWN', ending);
    const driver = flow.createDriver(ownMoveTopic.threadId);
    const question = await driver.sendAndAwaitReply('/claude', 'Switch this topic from OpenCode to');
    await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['handover.continueButton']));
    await flow.getCharness().waitFor('the history to reach the Claude conversation', claudeStartTimeoutMs, () => listBridgePrompts(flow.getLayout()).length === handOversBefore + 1);

    const handOver = listBridgePrompts(flow.getLayout())[handOversBefore];
    assert.equal(handOver.text.split('OWN-2').length - 1, 1, handOver.text);
    assert.ok(handOver.text.includes(`OWN-2 and its tests${ending}`), handOver.text);
    await flow.waitFor('the message to leave OpenCode\'s inbox', () => listInboxTexts(sessionId).length === 0);
    await driver.waitForMessageText('the move to be over', question, (text) => text.startsWith('🔁 Switched this topic to'));
    // A command's reply is behind whatever the move had to say.
    await driver.sendAndAwaitReply('/version', 'Charness');
    assert.equal(countNotReadLines(ownMoveTopic), 0, 'the message was not lost');
    assertNothingStarted(sessionId, 'the conversation the topic has left runs nothing');
  });

  it('the person\'s own move to a Claude that does not start: they are told once that the message is lost', async () => {
    const handOversBefore = listBridgePrompts(flow.getLayout()).length;
    const sessionId = await startWithWaitingMessage(ownBrokenTopic, 'OWNBROKEN');
    const driver = flow.createDriver(ownBrokenTopic.threadId);
    const question = await driver.sendAndAwaitReply('/claude', 'Switch this topic from OpenCode to');
    const repairClaude = breakClaude();
    try {
      await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['handover.continueButton']));
      await assertMessageToldLost(ownBrokenTopic, sessionId);
      await driver.waitForMessageText('the move to be told as failed', question, (text) => text === moveFailedLine);
    } finally {
      repairClaude();
    }
    assert.equal(listBridgePrompts(flow.getLayout()).length, handOversBefore, 'no hand-over reached an agent');
  });

  it('`/claude <text>` to a Claude that does not start: the text is told as not delivered, once, over a hand-over and without one', async () => {
    const driver = flow.createDriver(typedBrokenTopic.threadId);
    await driver.sendAndAwaitReply(`/bind ${typedBrokenTopic.folder}`, `Bound to \`${typedBrokenTopic.folder}\``);
    await driver.sendAndAwaitReply('/opencode', 'ready in');
    const sessionId = await flow.beginTurn(typedBrokenTopic.threadId, 'TYPED-1 write the parser');
    flow.say(sessionId, 'msg_TYPED', 'The parser is written.');
    await flow.endTurn(sessionId);
    const question = await driver.sendAndAwaitReply('/claude TYPED-2 and its tests', 'Switch this topic from OpenCode to');
    const countLines = (text: string) => driver.listMessages().filter((message) => message.text.includes(text)).length;
    const repairClaude = breakClaude();
    try {
      await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['handover.continueButton']));
      await flow.getCharness().waitFor('the failed start to be told', claudeStartTimeoutMs, () => countLines(claudeNotStartedText) === 1);
      await flow.waitFor('the line about the text', () => countNotReadLines(typedBrokenTopic) === 1);
      await driver.waitForMessageText('the move to be told as failed', question, (text) => text === moveFailedLine);

      flow.fakeTelegram.pushOperatorMessage(typedBrokenTopic.threadId, '/claude TYPED-3 and the docs');
      await flow.getCharness().waitFor('the second failed start to be told', claudeStartTimeoutMs, () => countLines(claudeNotStartedText) === 2);
      await flow.waitFor('the line about the second text', () => countLines(notTakenByStartLine) === 1);
    } finally {
      repairClaude();
    }
    await driver.sendAndAwaitReply('/version', 'Charness');
    assert.deepEqual([countNotReadLines(typedBrokenTopic), countLines(notTakenByStartLine)], [1, 1]);
  });

  it('a text to a sleeping conversation whose Claude does not start: told once, with the reason, that it did not reach the agent', async () => {
    const driver = flow.createDriver(sleepBrokenTopic.threadId);
    await driver.sendAndAwaitReply(`/bind ${sleepBrokenTopic.folder}`, `Bound to \`${sleepBrokenTopic.folder}\``);
    await driver.sendAndAwaitReply('/claude', 'ready in');
    await driver.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
    const listTold = () => driver.listMessages().filter((message) => message.text.includes(notTakenByStartLine)).map((message) => message.text);
    const repairClaude = breakClaude();
    try {
      flow.fakeTelegram.pushOperatorMessage(sleepBrokenTopic.threadId, 'ASLEEP-1 write the docs');
      await flow.getCharness().waitFor('the failed start to be told', claudeStartTimeoutMs, () => driver.listMessages().some((message) => message.text.includes(claudeNotStartedText)));
      // A command's reply is behind whatever the failed wake had to say.
      await driver.sendAndAwaitReply('/version', 'Charness');
    } finally {
      repairClaude();
    }
    const told = listTold();
    assert.equal(told.length, 1, driver.listMessages().map((message) => message.text).join('\n---\n'));
    assert.ok(told[0].includes(claudeNotStartedText), `the reason and what became of the text come together: ${told[0]}`);
  });

  it('`/schedule <text>` to a sleeping conversation whose Claude does not start: told that the text is lost, a bare `/schedule` only why', async () => {
    const driver = flow.createDriver(sleepBrokenTopic.threadId);
    const repairClaude = breakClaude();
    try {
      const withText = await driver.sendAndAwaitReply('/schedule every morning at nine check the build', claudeNotStartedText);
      assert.ok(withText.text.includes(notTakenByStartLine), `the reason and what became of the text come together: ${withText.text}`);
      const bare = await driver.sendAndAwaitReply('/schedule', claudeNotStartedText);
      assert.ok(!bare.text.includes(notTakenByStartLine), `nothing was typed, so nothing is lost: ${bare.text}`);
    } finally {
      repairClaude();
    }
  });

  it('an album to a sleeping conversation whose Claude fails to start once: told once, and no photo reaches the agent the next photo could have started', async () => {
    const driver = flow.createDriver(albumTopic.threadId);
    await driver.sendAndAwaitReply(`/bind ${albumTopic.folder}`, `Bound to \`${albumTopic.folder}\``);
    await driver.sendAndAwaitReply('/claude', 'ready in');
    await driver.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
    const readAlbumPrompts = (caption: string): FakeClaudePrompt[] =>
      readJsonLines<FakeClaudePrompt>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.text.includes('[Telegram album]') && prompt.text.includes(caption));
    const sendAlbum = (mediaGroupId: string, caption: string): void => {
      for (const index of [1, 2, 3]) {
        const fileId = `${mediaGroupId}-${index}`;
        flow.fakeTelegram.registerFile(fileId, Buffer.alloc(64, index));
        // The caption rides the last photo: an album that lost its first one would still carry it.
        flow.fakeTelegram.pushOperatorFile(albumTopic.threadId, 'photo', fileId, { mediaGroupId, ...(index === 3 ? { caption } : {}) });
      }
    };
    const repairClaude = breakNextClaudeWake();
    try {
      sendAlbum('album-broken', 'ALBUM-1 the three screens');
      await flow.getCharness().waitFor('the failed start to be told', claudeStartTimeoutMs, () => driver.listMessages().some((message) => message.text.includes(claudeNotStartedText)));
      // Behind the three photos. The second album wakes an agent that starts: whatever the first one left would be read by then.
      await driver.sendAndAwaitReply('/version', 'Charness');
      sendAlbum('album-whole', 'ALBUM-2 the three screens again [fake:answer]');
      await flow.getCharness().waitFor('the second album to reach the agent', claudeStartTimeoutMs, () => readAlbumPrompts('ALBUM-2').length === 1);
    } finally {
      repairClaude();
    }
    assert.equal(driver.listMessages().filter((message) => message.text.includes(notTakenByStartLine)).length, 1, 'the person is told once');
    assert.deepEqual(readAlbumPrompts('ALBUM-1').map((prompt) => prompt.text), [], 'nothing of the refused album is handed over');
    assert.ok(readAlbumPrompts('ALBUM-2')[0].text.includes('3 files'), 'a whole album is');
  });

  it('a wake that breaks off with an internal error: a text, a `/schedule` text and an album are each told once, with the reason, and reach no agent', async () => {
    await flow.getCharness().stop();
    await flow.boot(getRecordSave().launch);
    await assertBrokenWakeTold(claudeWakeErrorTopic, { command: '/claude', label: 'Claude Code (stream)', readPrompts: readClaudePrompts });
    await assertBrokenWakeTold(openCodeWakeErrorTopic, { command: '/opencode', label: 'OpenCode', readPrompts: () => flow.listPrompts().map((prompt) => prompt.text) });
  });

  it('a text sent while Claude is being stopped after its turn, and the wake for it breaks off: told once, and it does not come with the next text', async () => {
    const driver = flow.createDriver(claudeStopErrorTopic.threadId);
    const { threadId } = claudeStopErrorTopic;
    await driver.sendAndAwaitReply(`/bind ${claudeStopErrorTopic.folder}`, `Bound to \`${claudeStopErrorTopic.folder}\``);
    await driver.sendAndAwaitReply('/claude', 'ready in');
    await driver.sendAndAwaitReply('/claude_mode per-turn', 'Switched to');
    const droppedLine = enDict['agent.queued_prompt_dropped'].split('{label}')[0];
    const countDropped = () => driver.listMessages().filter((message) => message.text.includes(droppedLine)).length;
    const exitDelayFile = path.join(flow.getLayout().fakeStateDir, fakeClaudeExitFlushDelayFileName);
    fs.writeFileSync(exitDelayFile, claudeStopHoldMs.toString());
    try {
      flow.fakeTelegram.pushOperatorMessage(threadId, 'STOP-1 [fake:answer] write the parser');
      await flow.getCharness().waitFor('the stop after the turn', claudeStartTimeoutMs, () => flow.getCharness().output.includes(`${getTopicKey(claudeStopErrorTopic)} stopping the idle process`));
      getRecordSave().failNext();
      flow.fakeTelegram.pushOperatorMessage(threadId, 'STOP-2 and its tests');
      await driver.waitForMessage('the message to be held', (message) => message.text.includes('your message is queued'));
      await flow.getCharness().waitFor('the wake to break off', claudeStartTimeoutMs, () => flow.getCharness().output.split(stateSaveError).length > 1 && getRecordSave().checkHasFailed());
    } finally {
      fs.rmSync(exitDelayFile, { force: true });
    }
    await driver.waitForMessage('the line about the message', (message) => message.text.includes(droppedLine));

    // This one wakes the agent: a message still held would come with it.
    flow.fakeTelegram.pushOperatorMessage(threadId, 'STOP-3 [fake:answer] go on');
    await flow.getCharness().waitFor('the next text to reach the agent', claudeStartTimeoutMs, () => readClaudePrompts().some((text) => text.includes('STOP-3')));
    await driver.sendAndAwaitReply('/version', 'Charness');
    assert.equal(countDropped(), 1, 'told once');
    assert.deepEqual(readClaudePrompts().filter((text) => text.includes('STOP-2')), [], 'what is told as lost never reaches the agent');
  });

  it('the person\'s own move breaks off with an internal error once OpenCode is stopped: the question says why, and the message is told as lost, once', async () => {
    const handOversBefore = listBridgePrompts(flow.getLayout()).length;
    const sessionId = await startWithWaitingMessage(ownErrorTopic, 'OWNERROR');
    const driver = flow.createDriver(ownErrorTopic.threadId);
    const question = await driver.sendAndAwaitReply('/claude', 'Switch this topic from OpenCode to');
    getRecordSave().failNext();
    await driver.tapAndAwaitAnswer(question, driver.getButtonData(question, enDict['handover.continueButton']));
    await driver.waitForMessageText('the move to be told as failed', question, (text) => text === moveBrokenOffLine);
    await assertCarriedMessageToldLost(ownErrorTopic, sessionId);
    assert.equal(listBridgePrompts(flow.getLayout()).length, handOversBefore, 'no hand-over reached an agent');
  });

  it('a pick of a Claude account whose move breaks off with an internal error: answered with the reason', async () => {
    const driver = flow.createDriver(pickErrorTopic.threadId);
    await driver.sendAndAwaitReply(`/bind ${pickErrorTopic.folder}`, `Bound to \`${pickErrorTopic.folder}\``);
    await driver.sendAndAwaitReply('/opencode', 'ready in');
    getRecordSave().failNext();
    await driver.sendAndAwaitReply('/accounts use default', moveBrokenOffLine);
    assert.equal(countNotReadLines(pickErrorTopic), 0, 'nothing waited, so nothing is told as lost');
  });

  it('the limit\'s move breaks off the same way: the message is told as lost, once', async () => {
    await restartWithChain([usedUpRung, { backend: 'claude', profile: 'default', model: null }], undefined, getRecordSave().launch);
    const sessionId = await startWithWaitingMessage(limitErrorTopic, 'LIMITERROR');
    getRecordSave().failNext();
    await useUpQuotaAndLeave(sessionId);
    await flow.waitFor('the move to break off', () => getRecordSave().checkHasFailed());
    await assertCarriedMessageToldLost(limitErrorTopic, sessionId);
  });

  it('an album whose photos download slower than the pause that ends an album: OpenCode gets it as one message, with its caption', async () => {
    const driver = flow.createDriver(slowAlbumTopic.threadId);
    await driver.sendAndAwaitReply(`/bind ${slowAlbumTopic.folder}`, `Bound to \`${slowAlbumTopic.folder}\``);
    await driver.sendAndAwaitReply('/opencode', 'ready in');
    const promptsBefore = flow.listPrompts().length;
    let release = flow.fakeTelegram.holdFileDownloads();
    try {
      for (const index of [1, 2, 3]) {
        const fileId = `album-slow-${index}`;
        flow.fakeTelegram.registerFile(fileId, Buffer.alloc(64, index));
        flow.fakeTelegram.pushOperatorFile(slowAlbumTopic.threadId, 'photo', fileId, { mediaGroupId: 'album-slow', ...(index === 1 ? { caption: 'ALBUM-3 the three screens' } : {}) });
      }
      // A topic's messages are handled one by one, so its photos are downloaded one by one.
      for (const index of [1, 2, 3]) {
        await flow.waitFor(`the download of photo ${index}`, () => flow.fakeTelegram.getHeldFileDownloadCount() === 1);
        await delay(slowDownloadMs);
        release();
        release = flow.fakeTelegram.holdFileDownloads();
      }
    } finally {
      release();
    }
    await flow.waitFor('the last photo to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('unique-album-slow-3')));
    const prompts = flow.listPrompts().slice(promptsBefore).map((prompt) => prompt.text);
    assert.equal(prompts.length, 1, `one message: ${prompts.join(' | ')}`);
    assert.ok(prompts[0].includes('3 files') && prompts[0].split('ALBUM-3').length === 2, `all of it, with the caption once: ${prompts[0]}`);
  });

  it('an album whose file with the caption cannot be downloaded: OpenCode gets the other files with the caption, once', async () => {
    const { threadId } = slowAlbumTopic;
    const driver = flow.createDriver(threadId);
    const promptsBefore = flow.listPrompts().length;
    for (const index of [1, 2, 3]) {
      const fileId = `album-big-${index}`;
      flow.fakeTelegram.registerFile(fileId, Buffer.alloc(index === 1 ? tooBigFileBytes : 64, index));
      flow.fakeTelegram.pushOperatorFile(threadId, 'document', fileId, { mediaGroupId: 'album-big', ...(index === 1 ? { caption: 'ALBUM-6 the recording and its notes' } : {}) });
    }
    await driver.waitForMessage('the file that is too big', (message) => message.text.includes(enDict['file.too_big'].split('{cap}')[0]));
    await flow.waitFor('the other files to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('unique-album-big-3')));
    const prompts = flow.listPrompts().slice(promptsBefore).map((prompt) => prompt.text);
    assert.equal(prompts.length, 1, prompts.join(' | '));
    assert.ok(prompts[0].includes('2 files') && prompts[0].split('ALBUM-6').length === 2, `the other files, with the caption once: ${prompts[0]}`);
  });

  it('the bot stops while an album is still downloading: told once, and no part of it reaches the agent, nor after the restart', async () => {
    const { threadId } = slowAlbumTopic;
    const driver = flow.createDriver(threadId);
    const releaseFirst = flow.fakeTelegram.holdFileDownloads();
    for (const index of [1, 2, 3]) {
      const fileId = `album-cut-${index}`;
      flow.fakeTelegram.registerFile(fileId, Buffer.alloc(64, index));
      flow.fakeTelegram.pushOperatorFile(threadId, 'photo', fileId, { mediaGroupId: 'album-cut', ...(index === 1 ? { caption: 'ALBUM-4 the three screens' } : {}) });
    }
    // The first photo is in, the second one on its way: the album is open on both counts.
    await flow.waitFor('the download of photo 1', () => flow.fakeTelegram.getHeldFileDownloadCount() === 1);
    const releaseRest = flow.fakeTelegram.holdFileDownloads();
    releaseFirst();
    await flow.waitFor('the download of photo 2', () => flow.fakeTelegram.getHeldFileDownloadCount() === 1);
    await flow.getCharness().stop();
    releaseRest();
    const countTold = () => driver.listMessages().filter((message) => message.text === enDict['file.albumLostByStop']).length;
    assert.equal(countTold(), 1, driver.listMessages().map((message) => message.text).join('\n---\n'));

    await flow.boot();
    flow.fakeTelegram.pushOperatorMessage(threadId, 'ALBUM-5 go on');
    await flow.waitFor('the next text to reach the agent', () => flow.listPrompts().some((prompt) => prompt.text.includes('ALBUM-5')));
    assert.deepEqual(flow.listPrompts().map((prompt) => prompt.text).filter((text) => text.includes('album-cut') || text.includes('ALBUM-4')), []);
    assert.equal(countTold(), 1);
  });

  it('the bot stops while an album is still waking a sleeping Claude: told once, and no part of it reaches the agent after the restart', async () => {
    const { threadId, folder } = wakingAlbumTopic;
    const driver = flow.createDriver(threadId);
    await driver.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await driver.sendAndAwaitReply('/claude', 'ready in');
    await driver.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
    const { checkIsWaking, endWake } = holdNextClaudeWake();
    try {
      for (const index of [1, 2, 3]) {
        const fileId = `album-waking-${index}`;
        flow.fakeTelegram.registerFile(fileId, Buffer.alloc(64, index));
        flow.fakeTelegram.pushOperatorFile(threadId, 'photo', fileId, { mediaGroupId: 'album-waking', ...(index === 1 ? { caption: 'ALBUM-7 the three screens' } : {}) });
      }
      await flow.getCharness().waitFor('the wake to begin', claudeStartTimeoutMs, checkIsWaking);
      await flow.getCharness().stop();
    } finally {
      endWake();
    }
    const countTold = () => driver.listMessages().filter((message) => message.text === enDict['file.albumLostByStop']).length;
    assert.equal(countTold(), 1, driver.listMessages().map((message) => message.text).join('\n---\n'));

    await flow.boot();
    flow.fakeTelegram.pushOperatorMessage(threadId, 'ALBUM-8 [fake:answer] go on');
    await flow.getCharness().waitFor('the next text to reach the agent', claudeStartTimeoutMs, () => readClaudePrompts().some((text) => text.includes('ALBUM-8')));
    assert.deepEqual(readClaudePrompts().filter((text) => text.includes('album-waking') || text.includes('ALBUM-7')), []);
    assert.equal(countTold(), 1);
  });

  it('the bot stops while it tells the person that no agent takes their album, or their photo: it does not ask for it again as well', async () => {
    const { threadId, folder } = untakenFileTopic;
    const driver = flow.createDriver(threadId);
    const listTexts = () => driver.listMessages().map((message) => message.text);
    const lostLines: readonly string[] = [enDict['file.albumLostByStop'], enDict['file.lostByStop']];
    await driver.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await driver.sendAndAwaitReply('/claude', 'ready in');
    await driver.sendAndAwaitReply('/sleep', enDict['sleep.resultTitleText']);
    const repairClaude = breakClaude();
    try {
      for (const { name, photoCount, line, isConversationEnded } of [
        { name: 'told-album', photoCount: 3, line: claudeNotStartedText, isConversationEnded: false },
        // With no conversation to wake nothing is started, and the topic gets the hint how to start one.
        { name: 'told-photo', photoCount: 1, isConversationEnded: true, line: enDict['thread.no_agent_with_binding'].split('{subdir}')[0] },
      ]) {
        if (isConversationEnded) await driver.sendAndAwaitReply('/quit', enDict['agent.sleeping_released']);
        let releaseLine = (): void => {};
        flow.fakeTelegram.holdNextResponse('sendMessage', new Promise<void>((resolve) => { releaseLine = resolve; }), (payload) => String(payload.text).includes(line));
        const sentIds = Array.from({ length: photoCount }, (_, index) => {
          const fileId = `${name}-${index + 1}`;
          flow.fakeTelegram.registerFile(fileId, Buffer.alloc(64, index + 1));
          return flow.fakeTelegram.pushOperatorFile(threadId, 'photo', fileId, photoCount > 1 ? { mediaGroupId: name } : {});
        });
        try {
          await flow.getCharness().waitFor(`the line about ${name}`, claudeStartTimeoutMs, () => driver.listMessages().some((message) => message.message_id > sentIds[0] && message.text.includes(line)));
          await flow.getCharness().stop();
        } finally {
          releaseLine();
        }
        assert.deepEqual(listTexts().filter((text) => lostLines.includes(text)), [], listTexts().join('\n---\n'));
        assert.deepEqual(readPersistedState(flow.getLayout()).lostInputs ?? [], [], `${name}: nothing is left for the next bot to tell`);
        await flow.boot();
      }
    } finally {
      repairClaude();
    }
  });

  it('the limit\'s move to a Claude that does not start: told once too', async () => {
    await restartWithChain([usedUpRung, { backend: 'claude', profile: 'default', model: null }]);
    const repairClaude = breakClaude();
    try {
      await assertMessageToldLost(limitBrokenTopic, await hitLimitWithWaitingMessage(limitBrokenTopic, 'LIMITBROKEN', true));
    } finally {
      repairClaude();
    }
  });

  it('the person picks a Claude account that does not start, with no conversation to hand over: the answer says that the move failed', async () => {
    const driver = flow.createDriver(pickBrokenTopic.threadId);
    await driver.sendAndAwaitReply(`/bind ${pickBrokenTopic.folder}`, `Bound to \`${pickBrokenTopic.folder}\``);
    await driver.sendAndAwaitReply('/opencode', 'ready in');
    await assertMoveToldFailed(pickBrokenTopic, moveFailedLine, () => { flow.fakeTelegram.pushOperatorMessage(pickBrokenTopic.threadId, '/accounts use default'); });
  });

  it('the same pick during the limit wait: the answer says that the move failed', async () => {
    await restartWithChain([usedUpRung]);
    await hitLimitWithWaitingMessage(waitPickBrokenTopic, 'WAITPICK');
    const driver = flow.createDriver(waitPickBrokenTopic.threadId);
    await driver.waitForMessage('the limit notice', (message) => message.text.startsWith('🚧'));
    await assertMoveToldFailed(waitPickBrokenTopic, moveFailedInWaitLine, () => { flow.fakeTelegram.pushOperatorMessage(waitPickBrokenTopic.threadId, '/accounts use default'); });
  });

  it('the limit notice\'s own button onto a Claude that does not start: the notice says that the move failed', async () => {
    await restartWithChain([usedUpRung, { backend: 'claude', profile: 'default', model: null }], (state) => {
      state.claudeAutoSwitchOnLimitEnabled = false;
    });
    await hitLimitWithWaitingMessage(offerBrokenTopic, 'OFFER');
    const driver = flow.createDriver(offerBrokenTopic.threadId);
    const notice = await driver.waitForMessage('the limit notice', (message) => message.text.startsWith('🚧'));
    const button = driver.getKeyboardData(notice).flat().find((data) => data.startsWith('fbsw_'));
    assert.ok(button, 'the notice offers the Claude account');
    // The tap is answered once the move is over: its failed start is waited for with the start's own time.
    await assertMoveToldFailed(offerBrokenTopic, moveFailedInWaitLine, () => { flow.fakeTelegram.pushCallback(notice.message_id, button); });
  });

  it('/quit during the limit wait: the waiting message goes with the conversation, and the person is told once', async () => {
    await restartWithChain([usedUpRung]);
    const sessionId = await hitLimitWithWaitingMessage(quitTopic, 'QUIT');
    const driver = flow.createDriver(quitTopic.threadId);
    await driver.waitForMessage('the limit notice', (message) => message.text.startsWith('🚧'));
    assert.equal(listInboxTexts(sessionId).length, 1, 'the message waits');
    await driver.sendAndAwaitReply('/quit', 'stopped');
    await flow.waitFor('the line about the message', () => countNotReadLines(quitTopic) === 1);
    await flow.waitFor('the message to leave OpenCode\'s inbox', () => listInboxTexts(sessionId).length === 0);
    await driver.sendAndAwaitReply('/version', 'Charness');
    assert.equal(countNotReadLines(quitTopic), 1);
    assertNothingStarted(sessionId, 'neither the limit nor the end of the wait starts anything');
  });

  it('no other account: nothing is sent during the wait, nor by a restart in it; the resume takes the message along, once', async () => {
    await restartWithChain([usedUpRung]);
    const sessionId = await hitLimitWithWaitingMessage(waitTopic, 'WAIT');
    const driver = flow.createDriver(waitTopic.threadId);
    await driver.waitForMessage('the limit notice', (message) => message.text.startsWith('🚧'));
    await openLimitsBoard(flow.fakeTelegram, driver, waitTopic.threadId);
    assertNothingStarted(sessionId, 'the limit starts nothing');

    await restartWithChain([usedUpRung]);
    await openLimitsBoard(flow.fakeTelegram, driver, waitTopic.threadId);
    assert.equal(readPersistedState(flow.getLayout()).apiRetries?.[getTopicKey(waitTopic)]?.kind, 'usageLimit', 'the wait stands');
    assertNothingStarted(sessionId, 'nor does the restart');

    await restartWithChain([usedUpRung], (state) => {
      const wait = state.apiRetries?.[getTopicKey(waitTopic)];
      assert.ok(wait);
      wait.fireAt = Date.now();
    });
    await flow.waitFor('the "continue" to reach the conversation', () => countPrompts(sessionId, continueNudge) === 1);
    assert.equal(countPrompts(sessionId, 'WAIT-2'), 1, 'the message is sent once');
    await answerBoth(sessionId, 'WAIT', 'All of it is written.');
    await driver.waitForMessage('the answer', (message) => message.text.includes('All of it is written.'));
    assert.equal(countPrompts(sessionId, ''), 3);
  });
});
