/**
 * @description What the bot does with commands, buttons, messages and reattached conversations while OpenCode is not ready for a topic:
 * its functions of `bot.ts` run here as they stand there, over a real `createOpenCodeHold`. Which command or button waits:
 * `openCodeHeldCommands.test.ts`; what is kept, told and handed on: `openCodeHold.test.ts`; with a real bot: `openCodeHoldE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { t } from '../i18n';
import { createOpenCodeHold, openCodeNotSwitching } from '../openCodeHold';
import { keyToString, type SessionKey } from '../sessionKey';
import { getHeldCommandReach } from '../utils/openCodeHeldCommands';
import { LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import type { LimitHeldPrompt } from '../utils/limitHeldPrompts';
import { botSource, createBotFunctions, getSourceSlice } from './botSource';

const openCodeTopic: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const claudeTopic: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '43' };
const switching = { ...openCodeNotSwitching, isSwitching: true };

const names = [
  'checkIsArrivalRoutedAtWrite', 'checkIsMessageKeptForOpenCode', 'command', 'forwardPromptToLiveAgent', 'getHeldRefusal', 'getOpenCodeStartRefusal', 'holdPromptForLimitResume', 'keepAtWrite',
  'readOpenCodeSignInStanding',
  'switchTopicByOperator',
] as const;

type RegisteredHandler = (event: { key: SessionKey; raw: unknown }, parsed: { name: string }) => Promise<void>;

function createWorld() {
  const stored = new Map<string, readonly LimitHeldPrompt[]>();
  const queue = new LimitHeldPromptQueue({
    store: {
      getLimitHeldPrompts: (key) => [...(stored.get(keyToString(key)) ?? [])],
      setLimitHeldPrompts: async (key, prompts) => { stored.set(keyToString(key), prompts); },
    },
    checkIsLimitWaitArmed: () => false,
    checkIsPauseHolding: () => false,
  });
  const openCodeHold = createOpenCodeHold({
    queue,
    listKeysWithHeldPrompts: () => [openCodeTopic, claudeTopic],
    listKeysWithOpenRequest: () => [],
    checkIsOnOpenCode: (key) => key === openCodeTopic,
    checkIsTerminal: () => false,
    getSignInOf: () => ({ account: null, provider: null }),
    checkIsHandoverPending: () => false,
    checkHasServerAnswered: () => true,
    bringServerUp: async () => {},
    waitForConversationChange: async () => {},
    checkIsDeliveryBlocked: () => true,
    deliver: async () => ({ isOver: true }),
    resumeOpenRequests: () => {},
    save: async () => {},
    tellTopic: () => {},
    getVersion: () => '2',
  });
  const replies: string[] = [];
  const handled: string[] = [];
  const written: string[] = [];
  const handlers = new Map<string, RegisteredHandler>();
  const world = { openCodeHold, queue, replies, handled, written, handlers, hasConversation: true, picks: 0, claims: [] as boolean[] };
  const adapter = { name: openCodeAdapterName, checkIsActive: () => true, sendInputAndWait: async (_key: SessionKey, text: string) => { written.push(text); } };
  const bot = createBotFunctions<(typeof names)[number], unknown[]>(names, {
    keyToString,
    t,
    openCodeAdapterName,
    openCodeHold,
    getHeldCommandReach,
    checkIsGeneral: () => false,
    checkHasConversationForMessage: () => world.hasConversation,
    getTopicBackendFamily: () => 'opencode',
    state: { getAgent: () => ({ openCodeProfileId: 'work' }) },
    isOperatorAlertOpen: true,
    getThreadAdapter: () => adapter,
    apiErrorsInHandling: new Set(),
    checkIsThreadCompacting: () => false,
    holdPromptForLimitOrPause: () => false,
    startupPromptBuffer: { checkIsStarting: () => false, checkIsReplaying: () => false },
    conversationEndings: { checkIsRefusingMessages: () => false },
    openCodeAccountRemovals: { checkIsBeingRemoved: () => false },
    openCodeForAllTopics: { runPersonPick: async () => { world.picks += 1; return { kind: 'switched' }; } },
    keepOpenCodeChoice: async () => {},
    getPromptWithMessageContext: (text: string) => text,
    replyToThread: async (_key: SessionKey, text: string) => { replies.push(text); },
    commandRouter: { register: (name: string, handler: RegisteredHandler) => { handlers.set(name, handler); } },
  });
  const run = async (key: SessionKey, name: string): Promise<void> => {
    bot.command(name, async () => { handled.push(name); });
    await handlers.get(name)?.({ key, raw: {} }, { name });
  };
  return { world, adapter, bot, run };
}

describe('while OpenCode is not ready for a topic', () => {
  let topic: ReturnType<typeof createWorld>;
  beforeEach(() => {
    topic = createWorld();
    topic.world.openCodeHold.setView(switching);
  });

  it('a command that ends the conversation is answered with the reason and does nothing; one that only shows something works', async () => {
    await topic.run(openCodeTopic, 'new');
    assert.deepEqual([topic.world.handled, topic.world.replies], [[], [t('openCodeSwitch.commandTryAgainSoon')]]);
    await topic.run(openCodeTopic, 'status');
    assert.deepEqual(topic.world.handled, ['status']);
  });

  it('in a topic on Claude `/new` works, and only a move to OpenCode is refused', async () => {
    await topic.run(claudeTopic, 'new');
    await topic.run(claudeTopic, 'opencode');
    assert.deepEqual([topic.world.handled, topic.world.replies], [['new'], [t('openCodeSwitch.commandTryAgainSoon')]]);
  });

  it('once it is ready every command works again', async () => {
    topic.world.openCodeHold.setView(openCodeNotSwitching);
    await topic.run(openCodeTopic, 'new');
    await topic.run(claudeTopic, 'opencode');
    assert.deepEqual([topic.world.handled, topic.world.replies], [['new', 'opencode'], []]);
  });

  it('a pick on the limits board or among the accounts is refused with the reason, ahead of any change', async () => {
    const refused = { kind: 'refused', text: t('openCodeSwitch.commandTryAgainSoon') };
    const toClaude = { backend: 'claude', profile: 'work', model: null };
    const toOpenCode = { backend: 'opencode', providerId: 'openai', modelId: 'gpt' };
    assert.deepEqual(await topic.bot.switchTopicByOperator(openCodeTopic, toClaude), refused);
    assert.deepEqual(await topic.bot.switchTopicByOperator(claudeTopic, toOpenCode), refused);
    assert.equal(topic.world.picks, 0);
    assert.deepEqual(await topic.bot.switchTopicByOperator(claudeTopic, toClaude), { kind: 'switched' });
  });

  it('a message goes where it is kept only when there is a conversation it is for', () => {
    assert.equal(topic.bot.checkIsArrivalRoutedAtWrite(openCodeTopic), true);
    assert.equal(topic.bot.checkIsArrivalRoutedAtWrite(claudeTopic), false);
    topic.world.hasConversation = false;
    assert.equal(topic.bot.checkIsArrivalRoutedAtWrite(openCodeTopic), false, 'as today: the topic is told how to start an agent');
  });

  it('a post of the bot is kept, not written, and is no request’s twice', () => {
    assert.equal(topic.bot.holdPromptForLimitResume(openCodeTopic, 'the run', 'the run, due 09:30', { kind: 'request', requestId: 'req-1' }), true);
    assert.deepEqual(topic.world.openCodeHold.listKeptRequestIds(openCodeTopic), ['req-1']);
    assert.equal(topic.bot.holdPromptForLimitResume(claudeTopic, 'the run'), false);
  });
});

describe('a prompt that reaches its write although OpenCode is not ready', () => {
  let topic: ReturnType<typeof createWorld>;
  const claim = { messageId: 7, checkIsLost: () => false, claimHandOver: () => true };
  beforeEach(() => {
    topic = createWorld();
    topic.world.openCodeHold.setView(switching);
  });
  const listKept = (): Array<[string, string, number | undefined]> => topic.world.queue.listOpenCodePrompts(openCodeTopic).map(({ kind, text, messageId }) => [kind, text, messageId]);

  it('is kept instead of written, a person’s with its message', async () => {
    assert.equal(await topic.bot.forwardPromptToLiveAgent(openCodeTopic, topic.adapter, 'fix it', undefined, { isPersonInput: true, arrival: claim }), 'held');
    assert.deepEqual([topic.world.written, listKept()], [[], [['person', 'fix it', 7]]]);
  });

  it('whose sender was told to send it again is not kept as well', async () => {
    const lost = { ...claim, claimHandOver: () => false };
    assert.equal(await topic.bot.forwardPromptToLiveAgent(openCodeTopic, topic.adapter, 'fix it', undefined, { isPersonInput: true, arrival: lost }), 'noSession');
    assert.deepEqual(listKept(), []);
  });

  it('is kept once when it came from there, and a reminder of the bot’s own is dropped', async () => {
    const keptPrompt = { onDelivered: () => {} };
    assert.equal(await topic.bot.forwardPromptToLiveAgent(openCodeTopic, topic.adapter, 'fix it', undefined, { keptPrompt }), 'held');
    assert.equal(await topic.bot.forwardPromptToLiveAgent(openCodeTopic, topic.adapter, 'still there?', undefined, { isTechnicalPrompt: true }), 'dropped');
    assert.deepEqual([topic.world.written, listKept()], [[], []]);
  });
});

describe('where the bot asks', () => {
  it('every button is asked ahead of its handler, and only an admin’s tap is answered with the reason', () => {
    const gate = getSourceSlice('// While the bot changes its OpenCode version, a button', '//  Constants');
    assert.match(gate, /getHeldRefusal\(key, getHeldButtonReach\(data, \{ isGeneral: checkIsGeneral\(key\) \}\)\);\n\s*if \(refusal === null \|\| \(await authoriseContext\(ctx\)\) === null\) return next\(\);/);
    assert.ok(botSource.indexOf('getHeldButtonReach(data') < botSource.indexOf('\nbot.action('), 'ahead of the first button handler');
  });

  it('a start does not reopen the conversation of a topic that is held, and hands on what is kept once the others are back', () => {
    assert.match(getSourceSlice('for (const { key, sessionId, opencodeAdapter } of openCodeConversations) {', 'getWorkDirStartDecision'), /openCodeTopicsToReopen\.add\(keyToString\(key\)\);\n[^\n]*\n\s*if \(openCodeHold\.checkIsHeld\(key\) !== null\) continue;/);
    assert.match(botSource, /void openCodeHold\.openAll\(\);/);
  });

  it('`/schedule` starts no agent for words that are kept', () => {
    assert.match(getSourceSlice("t('schedule.interviewPromptTemplate'", "t('schedule.noAgent')"), /const result = checkIsMessageKeptForOpenCode\(key\)\n\s*\? \{ ok: true as const, message: '' \}\n\s*: await sessionTransitions\.run/);
  });
});

it('an account is signed in again while the version changes, or cannot run: its topic goes on when that is over', () => {
  const { bot, world: { openCodeHold } } = createWorld();
  const wait = { account: 'work' };
  const readStanding = () => bot.readOpenCodeSignInStanding(openCodeTopic, wait);
  assert.equal(readStanding(), 'free');
  openCodeHold.setView(switching);
  assert.equal(readStanding(), 'held');
  openCodeHold.setView({ ...openCodeNotSwitching, failure: 'no space left on the disk' });
  assert.equal(readStanding(), 'held');
  openCodeHold.setView(openCodeNotSwitching);
  assert.equal(readStanding(), 'free');
});
