/**
 * @description What the json-stream adapter tells the bot about Claude models: what a start of Claude Code said the short names stand for,
 * a model the account was refused, and one Claude Code silently started another model for. The bot shows the first on the model screens and
 * takes a pick back on the other two.
 *
 * The frames are those of Claude Code 2.1.358 (measured: a loopback API answering 404 for the model; `--model` with a retired version).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { ClaudeModelRejection } from '../adapters/claudeConfigDir';
import { ClaudeJsonStreamAdapter, type StreamSession } from '../adapters/claudeJsonStreamAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import type { TurnEndedEvent } from '../types';
import type { ClaudeHandshakeModels } from '../utils/claudeModelVersions';
import { createStreamSessionFixture } from './claudeJsonStreamSessionFixture';

const key: SessionKey = makeTelegramKey(-100999666, 184);
const configDir = '/data/dir/claude-profiles/work';
const refusalText = 'There\'s an issue with the selected model (claude-opus-9-9). It may not exist or you may not have access to it.';

const buildLine = (frame: Record<string, unknown>): string => `${JSON.stringify(frame)}\n`;
const buildInit = (model: string): string => buildLine({ type: 'system', subtype: 'init', session_id: 'sess-fixture', model, claude_code_version: '2.1.358' });
const refusalFrame = buildLine({ type: 'assistant', error: 'model_not_found', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: refusalText }] } });
const refusedResult = buildLine({ type: 'result', subtype: 'success', is_error: true, result: refusalText, usage: { input_tokens: 0, output_tokens: 0 } });
const answerResult = buildLine({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 5, output_tokens: 7 } });

const created: Array<{ adapter: ClaudeJsonStreamAdapter; session: StreamSession }> = [];

afterEach(() => {
  for (const { adapter, session } of created.splice(0)) adapter['clearTimers'](session);
});

function createAdapter(overrides: Partial<StreamSession>) {
  const adapter = new ClaudeJsonStreamAdapter({ lifecycle: 'idle', writeFifo: async () => {} });
  const session = createStreamSessionFixture({ key, configDir, pid: process.pid, ...overrides });
  adapter['sessions'].set(keyToString(key), session);
  created.push({ adapter, session });
  const rejections: ClaudeModelRejection[] = [];
  const outputs: string[] = [];
  const events: string[] = [];
  const turnEnds: TurnEndedEvent[] = [];
  adapter.on('claudeModelRejected', (_key: SessionKey, rejection: ClaudeModelRejection) => { rejections.push(rejection); events.push('claudeModelRejected'); });
  adapter.on('output', (_key: SessionKey, text: string) => { outputs.push(text); });
  adapter.on('apiError', () => { events.push('apiError'); });
  adapter.on('turnEnded', (_key: SessionKey, event: TurnEndedEvent) => { turnEnds.push(event); events.push('turnEnded'); });
  return { adapter, session, rejections, outputs, events, turnEnds };
}

describe('json-stream adapter — what a start says of the models', () => {
  const models = [{ value: 'opus', resolvedModel: 'claude-opus-5-6' }, { value: 'haiku', resolvedModel: 'claude-haiku-5-5' }];
  const answer = buildLine({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'init-1', response: { models, account: { apiProvider: 'firstParty' }, claude_code_version: '2.1.358' } },
  });

  function readReported(isAtOtherAddress: boolean): Array<{ configDir: string | null; started: ClaudeHandshakeModels }> {
    const { adapter, session } = createAdapter({ isAtOtherAddress });
    const reported: Array<{ configDir: string | null; started: ClaudeHandshakeModels }> = [];
    adapter.setClaudeModelsSink((startedConfigDir, started) => { reported.push({ configDir: startedConfigDir, started }); });
    session.initRequestId = 'init-1';
    session.pendingInitResolve = () => {};
    adapter['onStdout'](session, answer);
    return reported;
  }

  it('reports, for the account it runs on, what each short name stands for', () => {
    assert.deepEqual(readReported(false), [{
      configDir,
      started: { claudeCodeVersion: '2.1.358', isOtherProvider: false, versions: { opus: 'claude-opus-5-6', haiku: 'claude-haiku-5-5' } },
    }]);
  });

  it('a process that talks to another address names no version: Claude Code says the usual ones there too', () => {
    assert.deepEqual(readReported(true)[0]?.started, { claudeCodeVersion: '2.1.358', isOtherProvider: true, versions: {} });
  });
});

describe('json-stream adapter — a model the account was refused', () => {
  it('is told as that, ahead of the turn\'s end, and the raw English error stays out of the topic', () => {
    const { adapter, session, rejections, outputs, events } = createAdapter({ model: 'claude-opus-9-9' });
    adapter['onStdout'](session, buildInit('claude-opus-9-9') + refusalFrame + refusedResult);
    assert.deepEqual(rejections, [{ configDir, model: 'claude-opus-9-9', actualModel: null }]);
    assert.deepEqual(events, ['claudeModelRejected', 'turnEnded']);
    assert.deepEqual(outputs, []);
  });

  it('without a model of the topic\'s own the error is shown as it is: there is no pick to take back', () => {
    const { adapter, session, rejections, outputs } = createAdapter({ model: null });
    adapter['onStdout'](session, buildInit('claude-opus-5-6') + refusalFrame + refusedResult);
    assert.deepEqual(rejections, []);
    assert.deepEqual(outputs, [`Claude error: ${refusalText}`]);
  });
});

describe('json-stream adapter — a version Claude Code started another model for', () => {
  it('is told once, at the end of the process\' first turn', () => {
    const { adapter, session, rejections, events } = createAdapter({ model: 'claude-opus-4-1' });
    adapter['onStdout'](session, buildInit('claude-opus-5-6'));
    assert.deepEqual(rejections, [], 'the turn still runs');
    adapter['onStdout'](session, answerResult);
    assert.deepEqual(rejections, [{ configDir, model: 'claude-opus-4-1', actualModel: 'claude-opus-5-6' }]);
    assert.deepEqual(events, ['claudeModelRejected', 'turnEnded']);
    adapter['onStdout'](session, buildInit('claude-opus-5-6') + answerResult);
    assert.equal(rejections.length, 1);
  });

  it('a version that runs under its dated id, a short name and a gateway\'s own name are what was asked for', () => {
    for (const [model, reported] of [['claude-haiku-4-5', 'claude-haiku-4-5-20251001'], ['opus', 'claude-opus-5-6'], ['my-gateway-model', 'claude-opus-5-6']]) {
      const { adapter, session, rejections } = createAdapter({ model });
      adapter['onStdout'](session, buildInit(reported) + answerResult);
      assert.deepEqual(rejections, [], model);
    }
  });
});

describe('json-stream adapter — a turn\'s model answer names the models', () => {
  it('the one the process was started with and the one that answered', () => {
    const { adapter, session, turnEnds } = createAdapter({ model: 'opus' });
    adapter['onStdout'](session, buildInit('claude-opus-5-6') + answerResult);
    assert.deepEqual(turnEnds[0]?.modelAnswer, { configDir, processLaunchedAtMs: null, launchedModel: 'opus', reportedModel: 'claude-opus-5-6' });
  });
});

describe('json-stream adapter — back to the model kept for the conversation', () => {
  const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** Longer than several looks at the process: a restart made too early shows within it. */
  const watchMs = 350;
  const noPicks = { isWorkAwaited: true, waitForPicks: async (): Promise<void> => {} };

  function createWithRespawns(overrides: Partial<StreamSession>, keptModel: string | null) {
    const { adapter, session, rejections } = createAdapter({ effort: 'high', ...overrides });
    const kept = { model: keptModel };
    adapter.setClaudeModelReader(() => kept.model);
    adapter.setClaudeConfigDirReader(() => configDir);
    const respawns: Array<{ model: string | null; effort: string | null }> = [];
    adapter['respawnWithChange'] = async (respawned, change) => {
      respawns.push({ model: change.model, effort: change.effort });
      respawned.model = change.model;
    };
    return { adapter, session, rejections, respawns, kept };
  }

  it('restarts a live process on it, «Claude decides» included', async () => {
    for (const keptModel of ['opus', null]) {
      const { adapter, respawns } = createWithRespawns({ model: 'claude-opus-9-9' }, keptModel);
      assert.equal(await adapter.applyKeptModel(key, noPicks), true);
      assert.deepEqual(respawns, [{ model: keptModel, effort: 'high' }]);
    }
  });

  it('restarts it on the account picked meanwhile as well, on the same model too', async () => {
    for (const model of ['opus', 'claude-opus-9-9']) {
      const { adapter, session } = createWithRespawns({ model }, 'opus');
      const respawns: Array<[string | null, string | null | undefined]> = [];
      adapter.setClaudeConfigDirReader(() => '/data/dir/claude-profiles/home');
      adapter['respawnWithChange'] = async (respawned, change) => {
        respawns.push([change.model, change.configDir]);
        respawned.model = change.model;
        if (change.configDir !== undefined) respawned.configDir = change.configDir;
      };
      assert.notEqual(session.configDir, '/data/dir/claude-profiles/home');
      assert.equal(await adapter.applyKeptModel(key, noPicks), true);
      assert.deepEqual(respawns, [['opus', '/data/dir/claude-profiles/home']]);
    }
  });

  it('leaves a process that already runs it, and a stopped one, alone', async () => {
    const same = createWithRespawns({ model: 'opus' }, 'opus');
    assert.equal(await same.adapter.applyKeptModel(key, noPicks), true);
    const stopped = createWithRespawns({ model: 'claude-opus-9-9', isActive: false }, 'opus');
    assert.equal(await stopped.adapter.applyKeptModel(key, noPicks), true);
    assert.deepEqual([...same.respawns, ...stopped.respawns], []);
  });

  it('a message sent behind the refused turn is not lost: the restart waits until Claude Code ran it too', async () => {
    const { adapter, session, rejections, respawns } = createWithRespawns({
      model: 'claude-opus-9-9',
      isBusy: true,
      unconsumedInputs: [{ text: 'and the second thing', since: Date.now(), hasUnmatchedEcho: false }],
    }, 'opus');
    adapter['onStdout'](session, refusalFrame + refusedResult);
    const applied = adapter.applyKeptModel(key, noPicks);
    await pause(watchMs);
    assert.deepEqual(respawns, [], 'the second message is still on its way to Claude Code');
    // The CLI runs what was queued as a turn of its own, echoes it at that turn's end and is refused again.
    adapter['onStdout'](session, buildInit('claude-opus-9-9'));
    await pause(watchMs);
    assert.deepEqual(respawns, [], 'its turn runs');
    const echo = buildLine({ type: 'user', isReplay: true, message: { role: 'user', content: 'and the second thing' }, session_id: 'sess-fixture' });
    adapter['onStdout'](session, refusalFrame + echo + refusedResult);
    assert.equal(await applied, true);
    assert.deepEqual(session.unconsumedInputs, [], 'it stands in the conversation');
    assert.deepEqual(respawns, [{ model: 'opus', effort: 'high' }]);
    assert.equal(rejections.length, 2);
  });

  it('a model a person picks meanwhile is the one it restarts on, once', async () => {
    const { adapter, respawns, kept } = createWithRespawns({ model: 'claude-opus-9-9' }, 'opus');
    await adapter.applyKeptModel(key, { isWorkAwaited: true, waitForPicks: async () => { kept.model = 'sonnet'; } });
    assert.deepEqual(respawns.map(({ model }) => model), ['sonnet']);
  });

  it('a model picked for all topics during the restart is taken after it', async () => {
    const { adapter, respawns, kept } = createWithRespawns({ model: 'claude-opus-9-9' }, 'opus');
    const respawn = adapter['respawnWithChange'].bind(adapter);
    adapter['respawnWithChange'] = async (session, change) => {
      await respawn(session, change);
      kept.model = 'sonnet';
    };
    await adapter.applyKeptModel(key, noPicks);
    assert.deepEqual(respawns.map(({ model }) => model), ['opus', 'sonnet']);
  });

  it('an agent whose work is not to be waited for is left at it, and said to run the other model', async () => {
    const { adapter, respawns } = createWithRespawns({ model: 'claude-opus-4-1', isBusy: true }, 'opus');
    assert.equal(await adapter.applyKeptModel(key, { ...noPicks, isWorkAwaited: false }), false);
    assert.deepEqual(respawns, []);
  });

  it('an account switch brings the model kept for the conversation there, not the one the process ran', async () => {
    const { adapter, respawns } = createWithRespawns({ model: 'opus' }, 'claude-opus-5-5');
    adapter.setClaudeConfigDirReader(() => '/data/dir/claude-profiles/home');
    await adapter.applyClaudeConfigDir(key);
    assert.equal(respawns[0]?.model, 'claude-opus-5-5');
  });
});
