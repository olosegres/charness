/**
 * @description Scheduled runs held over a usage-limit wait ride the next message to the agent, and stay held until the agent's backend
 * took that message. The functions of `bot.ts` that write a prompt run here as they stand there, over the real queue and, for OpenCode 1,
 * its real adapter. What is held, for how long and in which words: `limitHeldPrompts.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { claudeJsonStreamAdapterName, terminalAdapterName } from '../adapters/adapterNames';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { keyToString, type SessionKey } from '../sessionKey';
import { LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import { getHeldPromptsText, getTextWithHeldPrompts, heldPromptsHeader, type LimitHeldPrompt, type PostedKeptPrompt } from '../utils/limitHeldPrompts';
import { checkIsSlashCommandPrompt, getPromptWithMessageContext } from '../utils/messageContext';
import { checkIsReplayablePrompt } from '../utils/wedgeRecovery';
import { createBotFunctions } from './botSource';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const run = 'Run the nightly report.';
const withRun = (words: string): string => [words, heldPromptsHeader, run].join('\n\n');

type ForwardArgs = [SessionKey, object, string, undefined, object?];

function createWorld() {
  /** `startEnd`: how a start's own forward of the held runs ends ahead of its write; `null`: it goes on to the write. */
  const world = { held: [{ text: run }] as LimitHeldPrompt[], startEnd: null as 'noSession' | 'held' | Error | null, reported: [] as string[] };
  const limitHeldPrompts = new LimitHeldPromptQueue({
    store: { getLimitHeldPrompts: () => world.held, setLimitHeldPrompts: (_key, prompts) => { world.held = [...prompts]; } },
    checkIsLimitWaitArmed: () => false,
  });
  const lastForwardedPrompt = new Map<string, string>();
  const scope = {
    keyToString,
    terminalAdapterName,
    checkIsReplayablePrompt,
    checkIsSlashCommandPrompt,
    getPromptWithMessageContext,
    getHeldPromptsText,
    getTextWithHeldPrompts,
    limitHeldPrompts,
    lastForwardedPrompt,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    openCodeHold: { checkIsHeld: () => null },
    openCodeHandovers: { take: () => null },
    state: { getLostWork: () => undefined, getSleepNote: () => undefined, checkIsTimestampsEnabled: () => false },
    requestWakeUpEngine: null,
    taskPause: null,
    getThreadMessageState: () => ({}),
    refuseIfTopicSwitched: () => false,
    getPromptWithThreadContext: (_key: SessionKey, body: string) => body,
    takeTodoPromptBoard: () => null,
    takeTodoPromptReminder: () => null,
    checkIsAccountsNoteCarried: () => false,
    reportUndeliveredTopicPrompt: (_key: SessionKey, error: Error) => { world.reported.push(error.message); },
    conversationEndings: { checkIsEnding: () => false, checkIsRefusingMessages: () => false },
  };
  const { forwardPromptToLiveAgent: forward } = createBotFunctions<'forwardPromptToLiveAgent', ForwardArgs>(['forwardPromptToLiveAgent'], scope);
  const startSession = async (adapter: object): Promise<void> => {
    const { replayBufferedPrompts } = createBotFunctions<'replayBufferedPrompts', [SessionKey]>(['replayBufferedPrompts'], {
      ...scope,
      getThreadAdapter: () => adapter,
      startupPromptBuffer: { checkIsReplaying: () => true, replayPrompts: async (_key: string, { afterReplay }: { afterReplay: () => Promise<void> }) => afterReplay() },
      forwardPromptToAgent: async (...args: ForwardArgs) => {
        if (world.startEnd instanceof Error) throw world.startEnd;
        return world.startEnd ?? forward(...args);
      },
    });
    await replayBufferedPrompts(key);
    await waitForImmediate();
  };
  const listHeld = (): string[] => world.held.map(({ text }) => text);
  return { world, forward, startSession, listHeld, lastForwardedPrompt, limitHeldPrompts };
}

/** A backend that says of each write whether it landed: Claude's process. */
function createClaude() {
  const written: string[] = [];
  const claude = {
    name: claudeJsonStreamAdapterName,
    written,
    failure: null as Error | null,
    isActive: true,
    isGoneAfterWrite: false,
    checkIsActive: () => claude.isActive,
    sendInputAndWait: async (_key: SessionKey, text: string) => {
      if (claude.failure !== null) throw claude.failure;
      written.push(text);
      if (claude.isGoneAfterWrite) claude.isActive = false;
    },
  };
  return claude;
}

describe('a run held over a usage limit, with a message to Claude', () => {
  let topic: ReturnType<typeof createWorld>;
  let claude: ReturnType<typeof createClaude>;
  const sendByPerson = async (words: string): Promise<void> => {
    await topic.forward(key, claude, words, undefined, { isPersonInput: true });
    await waitForImmediate();
  };
  beforeEach(() => {
    topic = createWorld();
    claude = createClaude();
  });

  it('is gone from the hold once the message was written, and goes with one message only', async () => {
    await sendByPerson('one');
    assert.deepEqual([claude.written, topic.listHeld()], [[withRun('one')], []]);
    await sendByPerson('two');
    assert.deepEqual(claude.written, [withRun('one'), 'two']);
  });

  it('stays held when the write fails, and goes with the next message', async () => {
    claude.failure = new Error('the process is gone');
    await sendByPerson('one');
    assert.deepEqual([topic.listHeld(), topic.world.reported], [[run], ['the process is gone']]);
    assert.equal(topic.lastForwardedPrompt.has(keyToString(key)), false, 'nothing sends it again beside the hold');
    claude.failure = null;
    await sendByPerson('two');
    assert.deepEqual([claude.written, topic.listHeld()], [[withRun('two')], []]);
  });

  it('stays held when a «continue» of the bot’s own fails, and goes with its retry', async () => {
    claude.failure = new Error('the process is gone');
    await assert.rejects(async () => topic.forward(key, claude, 'continue', undefined), /the process is gone/);
    assert.deepEqual(topic.listHeld(), [run]);
    claude.failure = null;
    await topic.forward(key, claude, 'continue', undefined);
    assert.deepEqual([claude.written, topic.listHeld()], [[withRun('continue')], []]);
  });

  it('is not taken by a second message while the first is on its way', async () => {
    await Promise.all([sendByPerson('one'), sendByPerson('two')]);
    assert.deepEqual([claude.written, topic.listHeld()], [[withRun('one'), 'two'], []]);
  });

  it('that a new session gets on its own stays held when that write fails, or no session takes it', async () => {
    claude.failure = new Error('the process is gone');
    await topic.startSession(claude);
    assert.deepEqual(topic.listHeld(), [run]);
    claude.failure = null;
    topic.world.startEnd = 'noSession';
    await topic.startSession(claude);
    assert.deepEqual([claude.written, topic.listHeld()], [[], [run]]);
    topic.world.startEnd = null;
    await topic.startSession(claude);
    assert.deepEqual([claude.written, topic.listHeld()], [[run], []]);
  });

  it('stays held when the session was gone after the write, and goes with the next message', async () => {
    claude.isGoneAfterWrite = true;
    await sendByPerson('one');
    assert.deepEqual([claude.written, topic.listHeld()], [[withRun('one')], [run]]);
    Object.assign(claude, { isActive: true, isGoneAfterWrite: false });
    await sendByPerson('two');
    assert.deepEqual([claude.written[1], topic.listHeld()], [withRun('two'), []]);
  });

  it('that a new session was to get leaves this hold when it is kept until OpenCode is ready: no message brings it a second time', async () => {
    topic.world.startEnd = 'held';
    await topic.startSession(claude);
    assert.deepEqual(topic.listHeld(), []);
    await sendByPerson('one');
    assert.deepEqual(claude.written, ['one']);
  });

  it('that a new session was to get goes with the next message when the start threw', async () => {
    topic.world.startEnd = new Error('the start broke');
    await topic.startSession(claude);
    assert.deepEqual([claude.written, topic.listHeld()], [[], [run]]);
    await sendByPerson('one');
    assert.deepEqual([claude.written, topic.listHeld()], [[withRun('one')], []]);
  });
});

describe('a run held over a usage limit, with a message to OpenCode 1', () => {
  let topic: ReturnType<typeof createWorld>;
  let adapter: OpenCodeAdapter;
  let posts: Array<{ text: string; resolve: () => void; reject: (error: Error) => void }>;
  let errors: string[];
  const send = async (words: string, options: object = { isPersonInput: true }): Promise<void> => {
    await topic.forward(key, adapter, words, undefined, options);
    await waitForImmediate();
  };
  const openSession = (): void => {
    adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId: 'ses_own', isModelInfoShown: true }));
  };
  beforeEach(() => {
    topic = createWorld();
    posts = [];
    errors = [];
    adapter = new OpenCodeAdapter();
    adapter.on('error', (_key: SessionKey, error: Error) => errors.push(error.message));
    adapter['apiRequest'] = ((_method: string, path: string, body?: { parts?: Array<{ text: string }> }) => (path.endsWith('/prompt_async')
      ? new Promise<void>((resolve, reject) => { posts.push({ text: body?.parts?.[0]?.text ?? '', resolve, reject }); })
      : Promise.resolve())) as OpenCodeAdapter['apiRequest'];
    openSession();
  });

  it('is held until the server took the message, not only until it was sent, and no other message takes it meanwhile', async () => {
    await send('one');
    assert.deepEqual(topic.listHeld(), [run]);
    await send('two');
    assert.deepEqual(posts.map(({ text }) => text), [withRun('one'), 'two']);
    posts[0]?.resolve();
    await waitForImmediate();
    assert.deepEqual([topic.listHeld(), errors], [[], []]);
  });

  it('stays held when the server did not take it, which is told as for any message; the next one carries it', async () => {
    await send('one');
    posts[0]?.reject(new Error('fetch failed'));
    await waitForImmediate();
    assert.deepEqual([topic.listHeld(), errors], [[run], ['fetch failed']]);
    await send('two');
    posts[1]?.resolve();
    await waitForImmediate();
    assert.deepEqual([posts[1]?.text, topic.listHeld()], [withRun('two'), []]);
  });

  it('stays held when the person stopped the message ahead of its post', async () => {
    adapter['serverRestart'] = new Promise<boolean>(() => {});
    await send('one');
    adapter.sendEscape(key);
    await waitForImmediate();
    assert.deepEqual([posts.length, topic.listHeld()], [0, [run]]);
    adapter['serverRestart'] = null;
    await send('two');
    assert.equal(posts[0]?.text, withRun('two'));
  });

  it('stays held when the server restart its message waited for left no conversation, and goes with the next message to a new one', async () => {
    let endRestart = (): void => {};
    adapter['serverRestart'] = new Promise<boolean>((resolve) => { endRestart = () => resolve(false); });
    await send('one');
    adapter['sessions'].clear();
    adapter['serverRestart'] = null;
    endRestart();
    await waitForImmediate();
    assert.deepEqual([posts.length, topic.listHeld()], [0, [run]]);
    openSession();
    await send('two');
    assert.equal(posts[0]?.text, withRun('two'));
  });

  it('stays held with a kept message that the server did not take, and leaves with it', async () => {
    let isMessageKept = true;
    const carried: Array<readonly LimitHeldPrompt[]> = [];
    const keptPrompt = {
      onBeforePost: async (posted: PostedKeptPrompt) => { carried.push(posted.carried); },
      onDelivered: () => { isMessageKept = false; },
    };
    const failed = assert.rejects(async () => topic.forward(key, adapter, 'one', undefined, { isPersonInput: true, keptPrompt }), /fetch failed/);
    await waitForImmediate();
    posts[0]?.reject(new Error('fetch failed'));
    await failed;
    assert.deepEqual([isMessageKept, topic.listHeld()], [true, [run]]);
    const sent = topic.forward(key, adapter, 'one', undefined, { isPersonInput: true, keptPrompt });
    await waitForImmediate();
    posts[1]?.resolve();
    await sent;
    assert.deepEqual([posts[1]?.text, isMessageKept, topic.listHeld()], [withRun('one'), false, []]);
    assert.deepEqual(carried, [[{ text: run }], [{ text: run }]], 'what goes with it is noted ahead of the post: a bot stopped then has it told once');
  });
});
