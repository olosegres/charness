import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { createOpenCodeHold, openCodeNotSwitching, type KeptPromptDelivery, type OpenCodeHoldPorts, type OpenCodeHoldView } from '../openCodeHold';
import { AgentBackendNoticeError, AgentBackendUnavailableError } from '../adapters/backendUnavailableError';
import { createKeptPromptDelivery } from '../openCodeKeptPrompts';
import { keyToString, type SessionKey } from '../sessionKey';
import { LimitHeldPromptQueue } from '../utils/limitHeldPromptQueue';
import type { LimitHeldPrompt, OpenCodeHeldPrompt } from '../utils/limitHeldPrompts';

const topicA = makeTelegramKey(-1001111111111, 11);
const topicB = makeTelegramKey(-1001111111111, 12);
const issue: SessionKey = { platform: 'jira', space: 'DEMO', thread: 'DEMO-1' };

const switching: OpenCodeHoldView = { ...openCodeNotSwitching, isSwitching: true };
const failed: OpenCodeHoldView = { ...openCodeNotSwitching, failure: 'no space left on the disk' };

interface World {
  held: Map<string, LimitHeldPrompt[]>;
  delivered: string[];
  told: string[];
  saves: string[][];
  serverStarts: string[];
  resumedRequests: string[];
  answered: Set<string>;
  onOpenCode: Set<string>;
  terminals: Set<string>;
  handovers: Set<string>;
  blocked: Set<string>;
  openRequests: SessionKey[];
  signIns: Map<string, { account: string | null; provider: string | null }>;
  deliver: (key: SessionKey, prompt: OpenCodeHeldPrompt) => Promise<KeptPromptDelivery>;
  startServer: () => Promise<void>;
  save: () => Promise<void>;
}

const keys = new Map([topicA, topicB, issue].map((key) => [keyToString(key), key]));

function createWorld() {
  const world: World = {
    held: new Map(),
    delivered: [],
    told: [],
    saves: [],
    serverStarts: [],
    resumedRequests: [],
    answered: new Set(['store']),
    onOpenCode: new Set([keyToString(topicA), keyToString(topicB), keyToString(issue)]),
    terminals: new Set(),
    handovers: new Set(),
    blocked: new Set(),
    openRequests: [],
    signIns: new Map(),
    deliver: () => Promise.resolve({ isOver: true }),
    startServer: () => Promise.resolve(),
    save: () => Promise.resolve(),
  };
  const queue = new LimitHeldPromptQueue({
    store: {
      getLimitHeldPrompts: (key) => world.held.get(keyToString(key)) ?? [],
      setLimitHeldPrompts: (key, prompts) => { world.held.set(keyToString(key), [...prompts]); },
    },
    checkIsLimitWaitArmed: () => false,
  });
  const getSignInOf = (key: SessionKey) => world.signIns.get(keyToString(key)) ?? { account: null, provider: null };
  const getServer = (key: SessionKey): string => getSignInOf(key).account ?? 'store';
  const listTexts = (key: SessionKey): string[] => queue.listOpenCodePrompts(key).map(({ text }) => text);
  const ports: OpenCodeHoldPorts = {
    queue,
    listKeysWithHeldPrompts: () => [...world.held].flatMap(([topic, prompts]) => (prompts.length > 0 ? keys.get(topic) ?? [] : [])),
    listKeysWithOpenRequest: () => world.openRequests,
    checkIsOnOpenCode: (key) => world.onOpenCode.has(keyToString(key)),
    checkIsTerminal: (key) => world.terminals.has(keyToString(key)),
    getSignInOf,
    checkIsHandoverPending: (key) => world.handovers.has(keyToString(key)),
    checkHasServerAnswered: (key) => world.answered.has(getServer(key)),
    bringServerUp: async (key) => {
      world.serverStarts.push(getServer(key));
      await world.startServer();
      world.answered.add(getServer(key));
    },
    waitForConversationChange: () => Promise.resolve(),
    checkIsDeliveryBlocked: (key) => world.blocked.has(keyToString(key)),
    deliver: async (key, prompt, onDelivered) => {
      const delivery = await world.deliver(key, prompt);
      if (delivery.isOver) {
        world.delivered.push(prompt.text);
        onDelivered();
      }
      return delivery;
    },
    resumeOpenRequests: (key) => { world.resumedRequests.push(keyToString(key)); },
    save: async () => {
      await world.save();
      world.saves.push([...keys.values()].flatMap(listTexts));
    },
    tellTopic: (_key, getText) => { world.told.push(getText()); },
    getVersion: () => '2',
  };
  return { world, queue, listTexts, hold: createOpenCodeHold(ports) };
}

let nextMessageId = 1;
function createMessage(text: string, extra: Partial<OpenCodeHeldPrompt> = {}): Omit<OpenCodeHeldPrompt, 'id'> {
  nextMessageId += 1;
  return { kind: 'person', text, messageId: nextMessageId, ...extra };
}

/** Lets everything that waits for nothing outside go on. */
const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

describe('the hold: an instance that does not switch', () => {
  it('holds nobody, starts no server and tells nothing', async () => {
    const { world, hold } = createWorld();
    world.answered.clear();
    await hold.openAll();
    assert.equal(hold.checkIsHeld(topicA), null);
    assert.equal(hold.checkIsLineNeeded(topicA), false);
    assert.equal(hold.getCommandRefusal(topicA), null);
    assert.equal(hold.getCommandRefusalForAll(), null);
    assert.deepEqual([world.serverStarts, world.told, world.saves], [[], [], []]);
  });
});

describe('the hold: while the bot switches', () => {
  it('holds every OpenCode topic and no Claude topic', () => {
    const { world, hold } = createWorld();
    world.onOpenCode.delete(keyToString(topicB));
    hold.setView(switching);
    assert.deepEqual(hold.checkIsHeld(topicA), { kind: 'switching' });
    assert.equal(hold.checkIsHeld(topicB), null);
    assert.equal(hold.getCommandRefusal(topicA), 'Switching OpenCode — try again in a minute');
    assert.equal(hold.getCommandRefusal(topicB), null);
    assert.equal(hold.getCommandRefusalForAll(), 'Switching OpenCode — try again in a minute');
  });

  it('keeps what comes, saved at once and without a word, and hands it on in order when the switch is over', async () => {
    const { world, hold } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    await hold.keep(topicA, { kind: 'scheduler', text: 'run' });
    await hold.keep(topicA, createMessage('two'));
    await hold.open(topicA);
    assert.deepEqual(world.saves, [['one'], ['one', 'run'], ['one', 'run', 'two']]);
    assert.deepEqual([world.delivered, world.told], [[], []]);
    hold.setView(openCodeNotSwitching);
    await hold.open(topicA);
    assert.deepEqual(world.delivered, ['one', 'run', 'two']);
    assert.deepEqual(world.saves.slice(3), [['run', 'two'], ['two'], []]);
    assert.equal(hold.checkIsLineNeeded(topicA), false);
  });

  it('keeps the same words sent twice as two messages, one message only once, and more than ten', async () => {
    const { hold, listTexts } = createWorld();
    hold.setView(switching);
    const yes = createMessage('yes');
    await hold.keep(topicA, yes);
    await hold.keep(topicA, createMessage('yes'));
    await hold.keep(topicA, yes);
    for (let index = 0; index < 12; index += 1) await hold.keep(topicA, createMessage(`message ${index}`));
    assert.equal(listTexts(topicA).length, 14);
    assert.deepEqual(listTexts(topicA).slice(0, 3), ['yes', 'yes', 'message 0']);
  });

  it('lines up what comes while the kept ones are handed on', async () => {
    const { world, hold } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    let isSecondKept = false;
    world.deliver = async () => {
      if (!isSecondKept) {
        isSecondKept = true;
        assert.equal(hold.checkIsLineNeeded(topicA), true);
        await hold.keep(topicA, createMessage('two'));
      }
      return { isOver: true };
    };
    hold.setView(openCodeNotSwitching);
    await hold.open(topicA);
    assert.deepEqual(world.delivered, ['one', 'two']);
  });

  it('hands on what was kept right after its last look at the queue', async () => {
    const { world, hold } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    let isSecondKept = false;
    // The save after the last one handed on: the queue is empty by then.
    world.save = () => {
      if (world.delivered.length === 1 && !isSecondKept) {
        isSecondKept = true;
        void settle().then(() => hold.keep(topicA, createMessage('two')));
      }
      return Promise.resolve();
    };
    hold.setView(openCodeNotSwitching);
    await settle();
    await settle();
    await settle();
    assert.deepEqual(world.delivered, ['one', 'two']);
  });

  it('says that a message is kept only until the bot restarts when it could not be saved', async () => {
    const { world, hold } = createWorld();
    world.save = () => Promise.reject(Object.assign(new Error('write'), { code: 'ENOSPC' }));
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    await hold.keep(topicA, { kind: 'scheduler', text: 'run' });
    assert.deepEqual(world.told, ['OpenCode 2 is not ready yet: no space left on the disk. Your message is kept until the bot restarts.']);
  });

  it('gives what was kept to Claude when the topic was moved there', async () => {
    const { world, hold } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    world.onOpenCode.delete(keyToString(topicA));
    await hold.open(topicA);
    assert.deepEqual(world.delivered, ['one']);
    assert.deepEqual(world.serverStarts, []);
  });
});

describe('the hold: the version cannot run', () => {
  it('tells the topics with something kept why, once, and a person at each message', async () => {
    const { world, hold } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    await hold.keep(topicB, { kind: 'scheduler', text: 'run' });
    hold.setView(failed);
    assert.deepEqual(world.told, [
      'OpenCode 2 is not ready yet: no space left on the disk. Your message is kept.',
      'OpenCode 2 is not ready yet: no space left on the disk.',
    ]);
    await hold.keep(topicA, createMessage('two'));
    await hold.keep(topicB, { kind: 'scheduler', text: 'another run' });
    assert.equal(world.told.length, 3);
    assert.equal(hold.getCommandRefusal(topicA), 'OpenCode 2 is not ready: no space left on the disk. /opencode2 in General has the way on.');
    assert.deepEqual(world.delivered, []);
  });

  it('a start of the bot with it tells the topics with something kept only once the sessions are back', async () => {
    const { world, queue, hold } = createWorld();
    queue.addOpenCodePrompt(topicA, createMessage('one'));
    hold.startWith(failed);
    assert.deepEqual([hold.checkIsHeld(topicA), world.told], [{ kind: 'failed', reason: 'no space left on the disk' }, []]);
    await hold.openAll();
    assert.deepEqual(world.told, ['OpenCode 2 is not ready yet: no space left on the disk. Your message is kept.']);
    assert.deepEqual(world.delivered, []);
  });

  it('tells a tracker issue nothing', async () => {
    const { world, hold } = createWorld();
    hold.setView(failed);
    await hold.keep(issue, { kind: 'update', text: 'a comment' });
    assert.deepEqual(world.told, []);
  });
});

describe('the hold: the server does not answer', () => {
  it('has a topic with a handover wait, starts the server for its message and then hands it on', async () => {
    const { world, hold } = createWorld();
    world.answered.clear();
    world.handovers.add(keyToString(topicA));
    assert.deepEqual(hold.checkIsHeld(topicA), { kind: 'serverSilent' });
    assert.equal(hold.checkIsHeld(topicB), null);
    assert.equal(hold.getCommandRefusal(topicA), null, 'a command starts the server itself');
    assert.deepEqual(world.serverStarts, [], 'asking starts nothing');
    await hold.keep(topicA, createMessage('one'));
    await hold.open(topicA);
    assert.deepEqual([world.serverStarts, world.delivered, world.told], [['store'], ['one'], []]);
  });

  it('says why when it stays down, keeps the message, and tries again at the next one', async () => {
    const { world, hold, listTexts } = createWorld();
    world.answered.clear();
    world.handovers.add(keyToString(topicA));
    world.startServer = () => Promise.reject(new Error('the server did not start within 60 s.'));
    await hold.keep(topicA, createMessage('one'));
    await hold.open(topicA);
    const line = 'OpenCode 2 is not ready yet: the server did not start within 60 s. Your message is kept.';
    assert.deepEqual([world.told, listTexts(topicA)], [[line], ['one']]);
    world.startServer = () => Promise.resolve();
    await hold.keep(topicA, createMessage('two'));
    await hold.open(topicA);
    assert.deepEqual([world.delivered, world.told], [['one', 'two'], [line]]);
  });

  it('hands on what the other topics of the account wait with as well, once a message in one of them had the server start', async () => {
    const { world, hold } = createWorld();
    world.answered.clear();
    world.startServer = () => Promise.reject(new Error('port taken'));
    await hold.keep(topicA, createMessage('one'));
    await hold.keep(topicB, createMessage('other'));
    await Promise.all([hold.open(topicA), hold.open(topicB)]);
    assert.deepEqual(world.delivered, []);
    world.startServer = () => Promise.resolve();
    await hold.keep(topicA, createMessage('two'));
    await hold.open(topicA);
    await settle();
    assert.deepEqual([...world.delivered].sort(), ['one', 'other', 'two']);
  });

  it('says why in words for a person: how the start failed stays in the log', async () => {
    const reasons = [
      [new AgentBackendUnavailableError('OpenCode', new Error('the server (pid 7) died before it answered')), 'the server does not start'],
      [new AgentBackendUnavailableError('OpenCode', new Error('ENOSPC: no space left on device, write')), 'no space left on the disk'],
      [new AgentBackendNoticeError('OpenCode', 'The server on port 4097 is not OpenCode 2.', new Error('refused')), 'The server on port 4097 is not OpenCode 2'],
    ] as const;
    for (const [error, reason] of reasons) {
      const { world, hold } = createWorld();
      world.answered.clear();
      world.startServer = () => Promise.reject(error);
      await hold.keep(topicA, createMessage('one'));
      await hold.open(topicA);
      assert.deepEqual(world.told, [`OpenCode 2 is not ready yet: ${reason}. Your message is kept.`]);
    }
  });

  it('has only the topics of that account wait, and starts its server once for all of them', async () => {
    const { world, hold } = createWorld();
    world.signIns.set(keyToString(topicB), { account: 'second', provider: 'openai' });
    world.startServer = () => Promise.reject(new Error('port taken'));
    world.handovers.add(keyToString(topicA));
    world.handovers.add(keyToString(topicB));
    assert.equal(hold.checkIsHeld(topicA), null);
    await hold.keep(topicB, createMessage('one'));
    await Promise.all([hold.open(topicB), hold.open(topicB)]);
    assert.deepEqual(world.serverStarts.filter((server) => server !== 'second'), []);
    assert.deepEqual(hold.checkIsHeld(topicB), { kind: 'serverSilent' });
  });

  it('starts the server of a topic with an open request, and has the agent reminded once it is up', async () => {
    const { world, hold } = createWorld();
    world.answered.clear();
    world.handovers.add(keyToString(topicA));
    world.openRequests = [topicA, topicB];
    await hold.openAll();
    assert.deepEqual([world.serverStarts, world.resumedRequests], [['store'], [keyToString(topicA)]]);
  });
});

describe('the hold: a key not tried yet', () => {
  it('holds the topics of that account; of the login that is no account only those of the provider', () => {
    const { world, hold } = createWorld();
    world.signIns.set(keyToString(topicA), { account: null, provider: 'openai' });
    world.signIns.set(keyToString(topicB), { account: 'second', provider: null });
    hold.setView({ ...openCodeNotSwitching, untriedKeys: [{ account: null, provider: 'google' }] });
    assert.equal(hold.checkIsHeld(topicA), null);
    hold.setView({ ...openCodeNotSwitching, untriedKeys: [{ account: null, provider: 'openai' }] });
    assert.deepEqual([hold.checkIsHeld(topicA), hold.checkIsHeld(topicB)], [{ kind: 'keyNotTried' }, null]);
    hold.setView({ ...openCodeNotSwitching, untriedKeys: [{ account: 'second', provider: 'openai' }] });
    assert.deepEqual([hold.checkIsHeld(topicA), hold.checkIsHeld(topicB)], [null, { kind: 'keyNotTried' }]);
    assert.equal(hold.getCommandRefusal(topicB), 'Switching OpenCode — try again in a minute');
  });
});

describe('the hold: handing on', () => {
  it('leaves a message that does not reach the agent in its place, and says so', async () => {
    const { world, hold, listTexts } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    await hold.keep(topicA, createMessage('two'));
    world.deliver = () => Promise.resolve({ isOver: false, getText: () => 'it did not start\nYour message is kept.' });
    hold.setView(openCodeNotSwitching);
    await hold.open(topicA);
    assert.deepEqual([listTexts(topicA), world.told], [['one', 'two'], ['it did not start\nYour message is kept.']]);
    world.deliver = () => Promise.resolve({ isOver: true });
    await hold.openAll();
    assert.deepEqual(world.delivered, ['one', 'two']);
  });

  it('does not say that a message is kept when `/new` dropped it while it was being sent', async () => {
    const { world, hold } = createWorld();
    let failSend = (): void => {};
    world.deliver = () => new Promise((resolve) => { failSend = () => resolve({ isOver: false, getText: () => 'fetch failed\nYour message is kept.' }); });
    await hold.keep(topicA, createMessage('one'));
    await settle();
    assert.equal(hold.dropPersonPrompts(topicA), true);
    failSend();
    await settle();
    assert.deepEqual([world.told, world.delivered], [[], []]);
  });

  it('waits behind a limit or a pause, and goes on when that is over', async () => {
    const { world, hold, listTexts } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one'));
    world.blocked.add(keyToString(topicA));
    hold.setView(openCodeNotSwitching);
    await hold.open(topicA);
    assert.deepEqual(listTexts(topicA), ['one']);
    world.blocked.clear();
    await hold.open(topicA);
    assert.deepEqual(world.delivered, ['one']);
  });

  it('lets a shell take what is typed there, and gives it nothing kept for an agent', async () => {
    const { world, hold, listTexts } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, { kind: 'scheduler', text: 'run' });
    world.onOpenCode.delete(keyToString(topicA));
    world.terminals.add(keyToString(topicA));
    assert.equal(hold.checkIsLineNeeded(topicA), false);
    await hold.open(topicA);
    assert.deepEqual([listTexts(topicA), world.delivered], [['run'], []]);
  });

  it('holds a retry back until the topic is open', async () => {
    const { hold } = createWorld();
    hold.setView(switching);
    let isOpen = false;
    const waiting = hold.waitUntilOpen(topicA).then(() => { isOpen = true; });
    await settle();
    assert.equal(isOpen, false);
    hold.setView(openCodeNotSwitching);
    await waiting;
    await hold.waitUntilOpen(topicB);
  });

  it('tells a topic taken over by Claude why its messages wait when Claude does not start, and keeps their order', async () => {
    const { world, hold, listTexts } = createWorld();
    const fail = (): never => { throw new Error('nothing is written while no agent is up'); };
    const deliver = createKeptPromptDelivery({
      checkHasConversation: () => true,
      startSession: async () => ({ isUp: false, isHopeless: false, text: 'Failed to start Claude: no space left.' }),
      deliverPersonPrompt: fail,
      settleRequest: fail,
      tellNoSession: fail,
      postRun: fail,
      post: async () => ({ ok: false, reason: 'start-failed' }),
      listOpenRequests: () => [],
      trackTurn: fail,
      getAgentLabel: () => 'Claude',
      notePosted: fail,
      settleIfPosted: fail,
    });
    world.deliver = (key, prompt) => deliver(key, prompt, () => {});
    hold.setView(switching);
    await hold.keep(topicA, { kind: 'scheduler', text: 'run' });
    await hold.keep(topicA, createMessage('one'));
    world.onOpenCode.delete(keyToString(topicA));
    await hold.open(topicA);
    assert.deepEqual(world.told, ['Failed to start Claude: no space left.']);
    assert.deepEqual(listTexts(topicA), ['run', 'one']);
  });

  it('starts the server for a retry that is due', async () => {
    const { world, hold } = createWorld();
    world.answered.clear();
    world.handovers.add(keyToString(topicA));
    await hold.waitUntilOpen(topicA);
    assert.deepEqual(world.serverStarts, ['store']);
  });

  it('names the requests it keeps, and drops only what people wrote when the conversation ends', async () => {
    const { hold, listTexts } = createWorld();
    hold.setView(switching);
    await hold.keep(topicA, createMessage('one', { requestId: 'req-1' }));
    await hold.keep(topicA, { kind: 'scheduler', text: 'run' });
    assert.deepEqual(hold.listKeptRequestIds(topicA), ['req-1']);
    assert.equal(hold.dropPersonPrompts(topicA), true);
    assert.equal(hold.dropPersonPrompts(topicA), false);
    assert.deepEqual(listTexts(topicA), ['run']);
  });
});
