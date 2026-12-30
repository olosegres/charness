/**
 * @description What the bot does with a conversation that goes on in a new session because it runs another OpenCode version: its
 * functions of `bot.ts` run here as they stand there. The first prompt carries what was said ahead of every note and of the words;
 * the topic counts as one with a conversation; a sign-in that OpenCode 2 needs for the first time is worded so. And the write of a prompt
 * that was kept until OpenCode was ready, to a backend that can say whether it took it. What is told, and of which conversation:
 * `openCodeHandover.test.ts`; what the backend says: `openCodeAcceptedPrompt.test.ts`; with a real bot: `openCodeHandoverE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsClaudeBackend } from '../adapters/createAdapter';
import { claudeJsonStreamAdapterName, openCodeAdapterName, terminalAdapterName } from '../adapters/adapterNames';
import { t } from '../i18n';
import { keyToString, type SessionKey } from '../sessionKey';
import { getPersistedSessionIdForAdapter } from '../utils/ensureSessionPlan';
import { getTextWithHeldPrompts } from '../utils/limitHeldPrompts';
import { checkIsSlashCommandPrompt, getPromptWithMessageContext } from '../utils/messageContext';
import { checkIsReplayablePrompt } from '../utils/wedgeRecovery';
import { botSource, createBotFunctions, getFunctionBody } from './botSource';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const block = '[Earlier conversation]\nUser: Fix the login page\n[End]';

const names = [
  'checkHasConversationToGoOnWith', 'checkHasConversationToHandOver', 'forwardPromptToLiveAgent', 'getResumableSessionId', 'getWakeNoteStillKept', 'restoreWakeNote', 'settleTakenHandover',
  'surfaceOpenCodeAccountSignedOut',
] as const;

interface AgentRow { name: string; opencodeSessionId?: string; claudeSessionId?: string; seenWatermark?: { sessionId: string } }

function createWorld() {
  const events: string[] = [];
  const written: string[] = [];
  const record = { file: 'one.json' };
  const world = {
    events,
    written,
    record,
    pendingFor: openCodeAdapterName as string | null,
    isActive: true,
    writeError: null as Error | null,
    agent: { name: openCodeAdapterName } as AgentRow,
    sleepNote: undefined as object | undefined,
    isSwitched: true,
    notices: [] as Array<string | undefined>,
    lastForwardedPrompt: new Map<string, string>(),
    restored: [] as unknown[],
  };
  const adapter = {
    name: openCodeAdapterName as string,
    checkIsActive: () => world.isActive,
    checkIsInputKept: (_key: SessionKey, text: string) => written.some((prompt) => prompt.includes(text)),
    sendInputAndWait: async (_key: SessionKey, text: string) => {
      if (world.writeError !== null) throw world.writeError;
      written.push(text);
    },
  };
  const bot = createBotFunctions<(typeof names)[number], unknown[]>(names, {
    keyToString,
    terminalAdapterName,
    checkIsClaudeBackend,
    checkIsReplayablePrompt,
    checkIsSlashCommandPrompt,
    getPromptWithMessageContext,
    getPersistedSessionIdForAdapter,
    t,
    withThreadLocale: (_key: SessionKey, run: () => unknown) => run(),
    console: { log: () => {}, warn: () => {}, error: () => {} },
    getThreadAdapter: () => adapter,
    getThreadAdapterNameRaw: () => undefined,
    getTopicBackendFamily: () => 'opencode',
    readConversationTurns: async () => [],
    openCodeHandovers: {
      checkIsPending: (_key: SessionKey, name: string) => name === world.pendingFor,
      checkHasNews: (_key: SessionKey, name: string) => name === world.pendingFor,
      tellTopic: () => { events.push('line'); return true; },
      take: (_key: SessionKey, name: string) => (name !== world.pendingFor ? null : {
        block, record, markInFlight: () => { events.push('in flight'); }, markDelivered: () => { events.push('delivered'); }, release: () => { events.push('released'); },
      }),
    },
    state: {
      getAgent: () => world.agent,
      getLostWork: () => undefined,
      getSleepNote: () => world.sleepNote,
      endSleep: async () => {},
      setSleepNote: async () => {},
      restoreOpenCodeHandover: (_key: SessionKey, restored: unknown) => { world.restored.push(restored); },
      checkIsTimestampsEnabled: () => false,
      getOpenCodeSwitch: () => (world.isSwitched ? { id: 'switch-1' } : null),
    },
    buildSleepNote: () => '[Sleep note]',
    startupPromptBuffer: { checkIsReplaying: () => false },
    requestWakeUpEngine: null,
    getThreadMessageState: () => ({}),
    refuseIfTopicSwitched: () => false,
    getPromptWithThreadContext: (_key: SessionKey, body: string) => `[Context]\n\n${body}`,
    takeTodoPromptBoard: () => null,
    takeTodoPromptReminder: () => null,
    checkIsAccountsNoteCarried: () => false,
    getTextWithHeldPrompts,
    limitHeldPrompts: { listForForward: () => [] },
    getLimitNotes: () => ({ noteTurnStart: () => {} }),
    lastForwardedPrompt: world.lastForwardedPrompt,
    lastWakeNotes: new Map<string, unknown>(),
    wedgeRecoveryTier: new Map<string, unknown>(),
    // The notice of a sign-in.
    resolveDataDir: () => '/unused',
    getOpenCodeAccountTitle: async () => 'title',
    formatOpenCodeAccountTitle: () => '«Work» (OpenAI)',
    surfaceOpenCodeSignInNeeded: async (_key: SessionKey, _provider: string, { firstLine }: { firstLine?: string }) => { world.notices.push(firstLine); },
  });
  return { ...world, world, adapter, bot };
}

describe('the first prompt of a conversation that goes on in a new session', () => {
  let topic: ReturnType<typeof createWorld>;
  beforeEach(() => { topic = createWorld(); });

  it('tells what was said ahead of the notes and the words, and counts as told once it was written', async () => {
    topic.world.sleepNote = {};
    await topic.bot.forwardPromptToLiveAgent(key, topic.adapter, 'and now the logout page');
    assert.deepEqual(topic.written, [`[Context]\n\n${block}\n\n[Sleep note]\n\nand now the logout page`]);
    assert.deepEqual(topic.events, ['line', 'in flight', 'delivered']);
    assert.match(topic.lastForwardedPrompt.get(keyToString(key)) ?? '', /Earlier conversation/, 'a prompt the bot has to send again tells it again');
  });

  it('a reminder of an open request tells it too; a slash command does not', async () => {
    await topic.bot.forwardPromptToLiveAgent(key, topic.adapter, 'the request is open', undefined, { isRequestReminder: true });
    await topic.bot.forwardPromptToLiveAgent(key, topic.adapter, '/compact');
    assert.match(topic.written[0], /Earlier conversation/);
    assert.equal(topic.written[1].includes('Earlier conversation'), false);
  });

  it('a write that fails, or one into a session that is gone, leaves it for the next prompt', async () => {
    topic.world.writeError = new Error('the server is gone');
    await assert.rejects(async () => topic.bot.forwardPromptToLiveAgent(key, topic.adapter, 'one'));
    assert.deepEqual(topic.events, ['line', 'in flight', 'released']);
    topic.world.writeError = null;
    topic.world.isActive = false;
    topic.events.length = 0;
    await topic.bot.forwardPromptToLiveAgent(key, topic.adapter, 'two');
    assert.deepEqual(topic.events, ['line', 'in flight', 'released']);
  });

  it('a message `/sleep` took back before the agent read it: the next one tells it again', async () => {
    await topic.bot.forwardPromptToLiveAgent(key, topic.adapter, 'one');
    const note = topic.bot.getWakeNoteStillKept(key);
    await topic.bot.restoreWakeNote(key, note);
    assert.deepEqual(topic.restored, [topic.record]);
  });
});

it('a start removes the files of conversations that were told, ahead of any agent and any prompt', () => {
  const start = getFunctionBody('startBot');
  const removedAt = start.indexOf('\n  openCodeHandovers.removeToldFiles();');
  assert.ok(removedAt > start.indexOf('state = await getStateStore('), 'what is still to be told is read from the state');
  assert.ok(removedAt < start.indexOf('restoreTopicIsolation('), 'nothing is sent before the topics the bot may touch are known');
});

describe('a topic whose conversation goes on in a new session', () => {
  it('has a conversation to go on with, and one to hand over, though no session is saved', async () => {
    const { bot, world } = createWorld();
    assert.equal(bot.checkHasConversationToGoOnWith(key), true);
    assert.equal(await bot.checkHasConversationToHandOver(key), true);
    world.pendingFor = null;
    world.isActive = false;
    assert.equal(bot.checkHasConversationToGoOnWith(key), false);
    assert.equal(await bot.checkHasConversationToHandOver(key), false);
    world.agent = { name: openCodeAdapterName, opencodeSessionId: 'ses_new' };
    assert.equal(bot.checkHasConversationToGoOnWith(key), true);
  });

  it('what waits for OpenCode is no conversation of the Claude agent it runs', () => {
    const { bot, world } = createWorld();
    world.agent = { name: claudeJsonStreamAdapterName };
    assert.equal(bot.checkHasConversationToGoOnWith(key), false);
  });
});

it('OpenCode 2 learns the model a conversation ran, and that nobody knows it', () => {
  assert.match(botSource, /registerFormerOpenCodeModelReader\(\(key\) => openCodeHandovers\.getFormerModel\(key\), \(key\) => openCodeHandovers\.checkIsFormerModelUnknown\(key\)\);/);
});

describe('an account that OpenCode 2 has no sign-in for', () => {
  const inNewVersion = 'needs signing in for OpenCode 2.';

  it('a topic that has no answer there yet is told what the sign-in is for', async () => {
    const { bot, notices } = createWorld();
    await bot.surfaceOpenCodeAccountSignedOut(key, 'openai', false);
    assert.deepEqual(notices, [`«Work» (OpenAI) ${inNewVersion}`]);
  });

  it('once it was answered there the sign-in was lost, and a bot that never switched has none for OpenCode 2 to ask for: the ordinary words', async () => {
    const { bot, notices, world } = createWorld();
    world.agent = { name: openCodeAdapterName, opencodeSessionId: 'ses_new', seenWatermark: { sessionId: 'ses_new' } };
    await bot.surfaceOpenCodeAccountSignedOut(key, 'openai', false);
    world.agent = { name: openCodeAdapterName };
    world.isSwitched = false;
    await bot.surfaceOpenCodeAccountSignedOut(key, 'openai', false);
    assert.deepEqual(notices, [undefined, undefined]);
  });
});

describe('a kept prompt written to a backend that can say whether it took it', () => {
  let topic: ReturnType<typeof createWorld>;
  let steps: string[];
  /** What the backend says of the prompt; a rejection: the server did not take it. */
  let accept: () => Promise<boolean>;
  beforeEach(() => {
    topic = createWorld();
    topic.world.pendingFor = null;
    steps = [];
    accept = async () => true;
  });
  const keptPrompt = { onDelivered: () => { steps.push('gone from where it was kept'); } };
  const forward = async (options: Record<string, unknown>): Promise<unknown> => {
    const { name, checkIsActive } = topic.adapter;
    const adapter = {
      name,
      checkIsActive,
      sendInput: () => { steps.push('sent'); },
      sendInputUntilAccepted: async () => {
        steps.push('sent, and waited for');
        const isAccepted = await accept();
        steps.push(isAccepted ? 'accepted' : 'stopped');
        return isAccepted;
      },
    };
    return topic.bot.forwardPromptToLiveAgent(key, adapter, 'fix it', undefined, options);
  };

  it('is gone from where it was kept once it was accepted, not before', async () => {
    assert.equal(await forward({ isPersonInput: true, keptPrompt }), 'forwarded');
    assert.deepEqual(steps, ['sent, and waited for', 'accepted', 'gone from where it was kept']);
  });

  it('stays there when it was not taken, and whoever hands it on hears why', async () => {
    accept = () => Promise.reject(new Error('fetch failed'));
    await assert.rejects(async () => forward({ isPersonInput: true, keptPrompt }), /fetch failed/);
    assert.deepEqual(steps, ['sent, and waited for']);
  });

  it('that the person stopped is gone from there too, also when that closed the conversation', async () => {
    accept = async () => false;
    topic.world.isActive = false;
    await forward({ isPersonInput: true, keptPrompt });
    assert.deepEqual(steps, ['sent, and waited for', 'stopped', 'gone from where it was kept']);
  });

  it('a prompt that was never kept is sent as ever', async () => {
    await forward({ isPersonInput: true });
    await forward({});
    assert.deepEqual(steps, ['sent', 'sent']);
  });
});
