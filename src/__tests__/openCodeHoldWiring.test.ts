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
import { createOpenCodeHold, openCodeNotSwitching, type OpenCodeHoldPorts } from '../openCodeHold';
import { keyToString, type SessionKey } from '../sessionKey';
import type { TaskPausePorts } from '../trackers/taskPause';
import { checkIsServerAwaitedByCommand, getHeldCommandReach } from '../utils/openCodeHeldCommands';
import type { OpenCodeReopeningPorts } from '../openCodeReopening';
import { LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import type { LimitHeldPrompt } from '../utils/limitHeldPrompts';
import { botSource, createBotFunctions, getFunctionBody, getSourceSlice } from './botSource';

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
    listKeysLeftUnopened: () => [],
    checkIsProgramMissing: () => false,
    checkIsProgramDownloading: () => false,
    forgetDownloadFailure: () => {},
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
  const world = { openCodeHold, queue, replies, handled, written, handlers, hasConversation: true, isLeft: false, picks: 0, claims: [] as boolean[] };
  const adapter = { name: openCodeAdapterName, checkIsActive: () => true, sendInputAndWait: async (_key: SessionKey, text: string) => { written.push(text); } };
  const bot = createBotFunctions<(typeof names)[number], unknown[]>(names, {
    keyToString,
    t,
    openCodeAdapterName,
    openCodeHold,
    checkIsServerAwaitedByCommand,
    getHeldCommandReach,
    openCodeReopening: { checkIsLeft: () => world.isLeft },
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

  it('one that must wait for a silent server says so at once, and goes on; one that waits for nothing, or in another topic, says nothing', async () => {
    topic.world.openCodeHold.setView(openCodeNotSwitching);
    const notOpen = topic.world.openCodeHold.getNotOpenText();
    topic.world.isLeft = true;
    for (const name of ['claude', 'model', 'compact']) await topic.run(openCodeTopic, name);
    assert.deepEqual([topic.world.handled, topic.world.replies], [['claude', 'model', 'compact'], [notOpen, notOpen, notOpen]]);
    await topic.run(openCodeTopic, 'status');
    topic.world.isLeft = false;
    await topic.run(openCodeTopic, 'model');
    assert.deepEqual([topic.world.handled.length, topic.world.replies.length], [5, 3]);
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
    const loop = getSourceSlice('for (const { key, sessionId, opencodeAdapter } of openCodeConversations) {', 'await reopenOpenCodeConversation(');
    assert.match(loop, /const hold = openCodeHold\.checkIsHeld\(key\);\n\s*openCodeTopicsToReopen\.add\(keyToString\(key\)\);[^]*\n\s*if \(hold !== null\) continue;/);
    assert.match(botSource, /void openCodeHold\.openAll\(\);/);
  });

  it('a start waits for no server of OpenCode 2: its conversations are left for later, and the one opener brings each server up', () => {
    const loop = getSourceSlice('for (const { key, sessionId, opencodeAdapter } of openCodeConversations) {', 'await reopenOpenCodeConversation(');
    assert.match(loop, /if \(isOpenedInBackground && \(hold === null \|\| hold\.kind === 'serverSilent'\)[^\n]*\{\n\s*openCodeReopening\.leave\(key, sessionId\);\n\s*continue;/);
    assert.match(botSource, /const isOpenedInBackground = getRunningOpenCodeVersion\(\) === 2;/);
    assert.match(botSource, /bringServerUp: \(key\) => openCodeReopening\.reopenAccount\(getOpenCodeAccountOf\(key\)\)/);
  });

  it('`/schedule` starts no agent for words that are kept', () => {
    assert.match(getSourceSlice("t('schedule.interviewPromptTemplate'", "t('schedule.noAgent')"), /const result = checkIsMessageKeptForOpenCode\(key\)\n\s*\? \{ ok: true as const, message: '' \}\n\s*: await sessionTransitions\.run/);
  });
});

describe('a conversation the start left for later', () => {
  /** `openCodeReopening`’s ports as `bot.ts` builds them, over `scope`. */
  function readPorts(scope: Record<string, unknown>): OpenCodeReopeningPorts {
    const built: OpenCodeReopeningPorts[] = [];
    createBotFunctions(['openCodeReopening'], { createOpenCodeReopening: (ports: OpenCodeReopeningPorts) => { built.push(ports); }, ...scope });
    const [ports] = built;
    assert.ok(ports);
    return ports;
  }

  it('its account’s server is told that it is still to come, and it is opened once a removal of the account is over', async () => {
    const steps: string[] = [];
    const ports = readPorts({
      getOpenCodeAdapterOfAccount: (account: string | null) => ({ setAwaitedSessions: (ids: string[]) => { steps.push(`${account} awaits ${ids.join(' ')}`); } }),
      openCodeAccountRemovals: { waitForEnd: async () => { await Promise.resolve(); steps.push('the removal is over'); } },
      reopenOpenCodeConversation: async (_key: SessionKey, sessionId: string) => { steps.push(`open ${sessionId}`); },
    });
    ports.setAwaitedSessions('work', ['ses_a', 'ses_b']);
    await ports.reopen(openCodeTopic, 'ses_a');
    assert.deepEqual(steps, ['work awaits ses_a ses_b', 'the removal is over', 'open ses_a']);
  });

  it('its start time and its banner follow the opening, and the start draws no banner for it', () => {
    const steps: string[] = [];
    const ports = readPorts({
      keyToString,
      state: { getPendingQuestions: () => ({}) },
      toolRequests: { showWaitingRequests: async () => {} },
      checkIsTelegramKey: () => true,
      backfillSessionStart: async () => { steps.push('start time'); },
      updatePinnedStatus: async () => { steps.push('banner'); },
    });
    ports.onSettled(openCodeTopic, 'ses_a');
    assert.deepEqual(steps, ['start time', 'banner']);
    assert.match(botSource, /state\.listBindings\(\)\.flatMap\(\(\{ key \}\) => \(openCodeReopening\.checkIsLeft\(key\) \? \[\] : \[updatePinnedStatus\(key\)/);
  });

  it('a tracker issue’s open request is not woken by the start; one whose session is really gone is', () => {
    const left: SessionKey = { platform: 'jira', space: 'PROJ', thread: 'PROJ-1' };
    const gone: SessionKey = { platform: 'jira', space: 'PROJ', thread: 'PROJ-2' };
    const woken: SessionKey[] = [];
    const bot = createBotFunctions<'scheduleRestartWakesAtBoot', [object]>(['scheduleRestartWakesAtBoot'], {
      keyToString,
      checkIsTelegramKey: () => false,
      checkIsWakingStopped: () => false,
      getThreadAdapter: () => ({ checkIsActive: () => false }),
      openCodeReopening: { checkIsLeft: (key: SessionKey) => key === left },
      getArmedApiRetry: () => undefined,
      scheduleTrackerRestartWake: (key: SessionKey) => { woken.push(key); },
    });
    bot.scheduleRestartWakesAtBoot({ listOpenRequests: () => [left, gone].map((key) => ({ key, request: {} })) });
    assert.deepEqual(woken, [gone]);
  });

  it('the agent’s own compaction waits for it', () => {
    assert.match(botSource, /waitForConversation: \(threadKeyStr\) => openCodeReopening\.waitBriefly\(keyFromString\(threadKeyStr\)\),/);
  });

  it('released, or replaced by another agent’s: what the start put off for it follows at once, also when no agent starts after that', async () => {
    const steps: string[] = [];
    const bot = createBotFunctions<'releaseConversationIds' | 'noteConversationChanged', [SessionKey, { isConversationKept?: boolean }?]>(['releaseConversationIds', 'noteConversationChanged'], {
      checkIsTelegramKey: () => false,
      pendingOpenCodeMoves: { drop: async () => {} },
      openCodeForAllTopics: { releaseOwedTopic: async () => {} },
      state: { setWaitingForClaudeAccount: async () => {}, clearAgentSessionIds: async () => { steps.push('released'); } },
      toolRequests: { endRequests: () => { steps.push('requests ended'); } },
      closeOpenQuestionsInBackground: () => {},
      openCodeReopening: { settleIfGone: () => { steps.push('settled'); } },
    });
    await bot.releaseConversationIds(openCodeTopic);
    assert.deepEqual(steps, ['released', 'requests ended', 'settled']);
    steps.length = 0;
    bot.noteConversationChanged(openCodeTopic);
    assert.deepEqual(steps, ['settled']);
    // Between two agents the topic has no conversation: looked at then, the questions an automatic move keeps would be closed.
    bot.noteConversationChanged(openCodeTopic, { isConversationKept: true });
    assert.deepEqual(steps, ['settled'], 'an automatic move is looked at once the next agent is up');
    assert.match(getFunctionBody('switchThreadAdapter'), /await state\.setAgent\(key, next\);\n\s*noteConversationChanged\(key, options\);/);
    assert.match(getFunctionBody('persistSessionStart'), /await persistAdapterSessionIds\(key, adapter, state\);\n\s*noteConversationChanged\(key\);/);
  });
});

describe('what the hold is given', () => {
  /** `openCodeHold`’s ports as `bot.ts` builds them, over `scope`. */
  function readPorts(scope: Record<string, unknown>): OpenCodeHoldPorts {
    const built: OpenCodeHoldPorts[] = [];
    createBotFunctions(['openCodeHold', 'checkIsOnOpenCode'], { keyToString, openCodeAdapterName, createOpenCodeHold: (ports: OpenCodeHoldPorts) => { built.push(ports); }, ...scope });
    const [ports] = built;
    assert.ok(ports);
    return ports;
  }

  it('the sign-in a topic with nothing of its own runs on is the one it takes from General, as for its agent', () => {
    const own = { account: undefined as string | undefined, model: null as string | null };
    const ports = readPorts({
      state: { getAgent: () => undefined },
      loadRecordedModel: () => own.model,
      openCodeForAllTopics: { getAccountId: () => own.account ?? 'general', getInheritedModel: () => 'openai/gpt' },
    });
    assert.deepEqual(ports.getSignInOf(openCodeTopic), { account: 'general', provider: 'openai' });
    own.account = 'work';
    own.model = 'xai/grok';
    assert.deepEqual(ports.getSignInOf(openCodeTopic), { account: 'work', provider: 'xai' });
  });

  it('a sleeping Claude conversation is brought up for a post of the bot in its turn only, for a person at once', async () => {
    const steps: string[] = [];
    const bot = createBotFunctions<'startSessionForKeptPrompt', [SessionKey, boolean]>(['startSessionForKeptPrompt'], {
      withThreadLocale: (_key: SessionKey, run: () => Promise<unknown>) => run(),
      awaitColdWakeSlot: async () => { steps.push('slot'); },
      getConversationAdapterName: () => 'claude-json-stream',
      ensureAgentSession: async (_key: SessionKey, options: { accountChoice?: string }) => { steps.push(`ensure for ${options.accountChoice ?? 'the bot'}`); return { ok: true, message: '' }; },
    });
    await bot.startSessionForKeptPrompt(claudeTopic, false);
    await bot.startSessionForKeptPrompt(claudeTopic, true);
    assert.deepEqual(steps, ['slot', 'ensure for the bot', 'ensure for person']);
  });
});

describe('what a topic’s end or change does with its kept messages', () => {
  it('a command that ends the conversation drops them and tells the topic, also while the bot is still starting', async () => {
    const { world: { openCodeHold, queue } } = createWorld();
    openCodeHold.setView(switching);
    await openCodeHold.keep(openCodeTopic, { kind: 'person', text: 'fix it', messageId: 7 });
    const told: SessionKey[] = [];
    const bot = createBotFunctions<'cancelEndingConversationRequests', [SessionKey, undefined, { nextAdapterName?: string }?]>(['cancelEndingConversationRequests'], {
      keyToString, openCodeHold, requestWakeUpEngine: null, readEndedConversation: () => undefined, checkIsTelegramKey: () => true, tellMessageNotRead: (key: SessionKey) => { told.push(key); },
    });
    bot.cancelEndingConversationRequests(openCodeTopic, undefined, { nextAdapterName: 'claude-json-stream' });
    assert.equal(queue.listOpenCodePrompts(openCodeTopic).length, 1, 'a move to another agent takes them along');
    bot.cancelEndingConversationRequests(openCodeTopic, undefined);
    assert.deepEqual([queue.listOpenCodePrompts(openCodeTopic), told], [[], [openCodeTopic]]);
    bot.cancelEndingConversationRequests(openCodeTopic, undefined);
    assert.equal(told.length, 1, 'with nothing kept there is nothing to tell');
  });

  it('a switch to a terminal drops them too, without the advice to send them again: a shell would run them (TGC-171)', async () => {
    const { world: { openCodeHold } } = createWorld();
    openCodeHold.setView(switching);
    await openCodeHold.keep(openCodeTopic, { kind: 'person', text: 'fix it', messageId: 7 });
    const told: string[] = [];
    const bot = createBotFunctions<'cancelEndingConversationRequests', [SessionKey, undefined, { nextAdapterName?: string }?]>(['cancelEndingConversationRequests'], {
      keyToString, openCodeHold, terminalAdapterName: 'terminal', requestWakeUpEngine: null, readEndedConversation: () => undefined, checkIsTelegramKey: () => true, tellMessageNotRead: (_key: SessionKey, lineKey: string) => { told.push(lineKey); },
    });
    bot.cancelEndingConversationRequests(openCodeTopic, undefined, { nextAdapterName: 'terminal' });
    assert.deepEqual(told, ['agent.not_delivered_topic_changed']);
  });

  it('a topic the bot may touch again gets them, once the bot has started', () => {
    const reviews: number[] = [];
    const create = (isOperatorAlertOpen: boolean) => createBotFunctions<'noteTopicIsolationChanged', [object]>(['noteTopicIsolationChanged'], {
      isOperatorAlertOpen, state: { setTopicIsolationInForce: async () => {} }, openCodeHold: { review: () => { reviews.push(1); } },
    });
    create(false).noteTopicIsolationChanged({});
    assert.equal(reviews.length, 0, 'the conversations are not back yet: the start hands on what is kept');
    create(true).noteTopicIsolationChanged({});
    assert.equal(reviews.length, 1);
    assert.match(botSource, /const readTopicIsolation = createTopicIsolationReader\([^\n]*, noteTopicIsolationChanged\);/);
  });

  it('a tracker issue whose pause is over gets them', () => {
    const opened: SessionKey[] = [];
    let ports: Pick<TaskPausePorts, 'handOnKeptPrompts'> | undefined;
    const bot = createBotFunctions<'createTaskPause', [object, object, null]>(['createTaskPause'], {
      TaskPause: class { constructor(given: TaskPausePorts) { ports = given; } },
      openCodeHold: { open: async (key: SessionKey) => { opened.push(key); } },
    });
    bot.createTaskPause({}, {}, null);
    ports?.handOnKeptPrompts(openCodeTopic);
    assert.deepEqual(opened, [openCodeTopic]);
  });

  it('the turn a kept «continue» will start is watched from the moment it is kept: nothing else lifts what a limit stopped', async () => {
    const watched: unknown[] = [];
    let delivery = 'held';
    const bot = createBotFunctions<'resumeTopicOnNewSession', [SessionKey, object]>(['resumeTopicOnNewSession'], {
      keyToString,
      ensureAgentSession: async () => ({ ok: true, message: '' }),
      deliverPromptOrBuffer: async () => delivery,
      requestWakeUpEngine: { trackContinuationTurn: async (_key: SessionKey, options: unknown) => { watched.push(options); } },
    });
    const options = { getFirstPrompt: () => ({ text: 'continue', carriedRequestIds: ['req-1'] }) };
    await bot.resumeTopicOnNewSession(openCodeTopic, options);
    assert.deepEqual(watched, [{ isCountersReset: true, carriedRequestIds: ['req-1'] }]);
    delivery = 'noSession';
    await bot.resumeTopicOnNewSession(openCodeTopic, options);
    assert.equal(watched.length, 1, 'one no session took starts no turn');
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
