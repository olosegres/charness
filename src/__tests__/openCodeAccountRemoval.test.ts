/**
 * @description Removing an OpenCode 2 account (`openCodeAccountRemoval.ts` over a real `StateStore`): where each topic is afterwards,
 * which starts wait and for how long, whose work goes on, and that a removal that fails changes nothing. The conversations' way to the
 * other store: `openCodeV2Move.test.ts` › "an account gives up all its conversations"; the store's end: `openCodeV2RemoveStore.test.ts`; the whole of it with the bot: `openCodeV2RemoveE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { format } from 'node:util';
import { openCodeAdapterName } from '../adapters/adapterNames';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { runWithLocale } from '../i18n';
import { createOpenCodeAccountRemovals, type OpenCodeAccountRemovalPorts } from '../openCodeAccountRemoval';
import { createOpenCodeForAllTopics } from '../openCodeForAllTopics';
import { OpenCodeV2StopFailedError } from '../openCodeV2/stopRunning';
import { OpenCodeV2ConversationStuckError, OpenCodeV2StoreUnreadError } from '../openCodeV2/moveConversation';
import { keyToString, type SessionKey } from '../sessionKey';
import { StateStore } from '../state';
import type { ApiRetryState } from '../types';
import { checkIsOpenCodeAccountMissingFromChain, type FallbackChainEntry } from '../utils/fallbackChain';
import type { OpenCodeProfile } from '../utils/openCodeProfiles';
import { createBotFunctions } from './botSource';
import { removeStoreFolder } from './stateStoreTestKit';

const chatId = -1001111111111;
const general = makeTelegramKey(chatId, 0);
const plain = makeTelegramKey(chatId, 11);
const other = makeTelegramKey(chatId, 12);
const waiting = makeTelegramKey(chatId, 13);
const onSecond = makeTelegramKey(chatId, 14);
const topics = [general, plain, other, waiting, onSecond];
const work: OpenCodeProfile = { id: 'work', provider: 'openai', label: 'Work', dataHome: '/nowhere/work' };

describe('removing an OpenCode 2 account', () => {
  let dataDir: string;
  let state: StateStore;
  let models: Map<string, string>;
  /** Topics at work, topics a usage limit holds, and what is awake on the account. */
  let cut: Set<string>;
  let limited: Set<string>;
  let awake: SessionKey[];
  /** Topics that run another agent, or a shell. */
  let elsewhere: Set<string>;
  /** Topics whose wait for a usage limit ends on the account. */
  let aimed: SessionKey[];
  let events: string[];
  let bringAll: () => Promise<void>;
  let flush: () => Promise<void>;
  let onStop: (key: SessionKey) => void;
  /** A topic whose work cannot be stopped. */
  let stuck: SessionKey | null;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-removal-'));
    state = new StateStore(dataDir);
    await state.init();
    models = new Map();
    cut = new Set();
    limited = new Set();
    elsewhere = new Set();
    awake = [];
    aimed = [];
    events = [];
    bringAll = async () => { events.push('brought'); };
    flush = () => state.flush();
    onStop = () => undefined;
    stuck = null;
    for (const key of [plain, other, waiting]) {
      await state.setAgent(key, { name: openCodeAdapterName, openCodeProfileId: 'work' });
      models.set(keyToString(key), 'openai/gpt-5.5');
    }
    await state.setAgent(onSecond, { name: openCodeAdapterName, openCodeProfileId: 'second' });
  });

  afterEach(async () => {
    await removeStoreFolder(dataDir, [state]);
  });

  const name = (key: SessionKey): string => String(topics.indexOf(key));

  const unused = (what: string) => (): never => { throw new Error(`${what} is not part of a removal`); };

  function createBot() {
    const loadRecordedModel = (key: SessionKey): string | null => models.get(keyToString(key)) ?? null;
    const saveRecordedModel = (key: SessionKey, label: string): void => { models.set(keyToString(key), label); };
    const clearRecordedModel = (key: SessionKey): void => { models.delete(keyToString(key)); };
    const forAll = createOpenCodeForAllTopics({
      state, loadRecordedModel, saveRecordedModel, clearRecordedModel,
      listConversationKeys: () => topics,
      checkHasOpenCodeConversation: () => true,
      checkRunsOpenCode: () => true,
      checkIsWorking: () => false,
      readRunningModel: async () => null,
      checkIsWaitingForLimit: () => false,
      checkIsWaitingClearOf: async () => false,
      checkIsPickWaiting: () => false,
      moveWaiting: unused('a limit move'),
      moveSession: unused('a move'),
      runInTransition: unused('a topic\'s queue'),
      tellNotMoved: unused('a refusal'),
    });
    const ports: OpenCodeAccountRemovalPorts = {
      state: {
        removeOpenCodeAccountRecords: (id) => state.removeOpenCodeAccountRecords(id),
        flush: () => flush(),
        deleteOpenCodeAccountUsage: (id) => state.deleteOpenCodeAccountUsage(id),
        checkIsOpenCodeOwed: (key) => state.checkIsOpenCodeOwed(key),
        getApiRetries: () => state.getApiRetries(),
        setApiRetry: (key, retry) => state.setApiRetry(key, retry),
        getTopicDefaults: () => state.getTopicDefaults(),
      },
      listConversationKeys: () => topics,
      checkRunsOpenCode: (key) => !elsewhere.has(keyToString(key)),
      getAccountId: forAll.getAccountId,
      getAccountName: (account, provider) => account ?? provider,
      cancelSignIns: async () => { events.push('sign-ins ended'); },
      dropWaitingPicks: async () => { events.push('picks dropped'); },
      checkIsCutByStop: (key) => cut.has(keyToString(key)),
      checkIsWaitingForLimit: (key) => limited.has(keyToString(key)),
      listWaitsAimedAt: () => aimed,
      waitForOwnReset: async (key) => { events.push(`waits for its own reset ${name(key)}`); },
      stopForMove: async (key) => {
        if (key === stuck) throw new OpenCodeV2StopFailedError(['ses_stuck']);
        events.push(`stopped ${name(key)}`);
        awake = awake.filter((one) => one !== key);
        onStop(key);
      },
      clearRecordedModel,
      clearSignInNotice: () => undefined,
      tellWorkGoesOn: async (key, names) => { events.push(`told ${name(key)}: ${names.name} → ${names.destination}`); },
      carryWorkOn: async (key) => { events.push(`goes on ${name(key)}`); },
      dropSavedWork: (key) => { events.push(`dropped ${name(key)}`); },
      deleteAccount: async () => { events.push('deleted'); },
    };
    const removals = createOpenCodeAccountRemovals(ports);
    const store = {
      setBeingRemoved: (isBeingRemoved: boolean) => { events.push(isBeingRemoved ? 'marked' : 'unmarked'); },
      listTopicsAwake: () => awake,
      bringAllToDefault: () => bringAll(),
    };
    return { removals, forAll, remove: () => removals.remove(work, store) };
  }

  /** Hold the conversations on their way until the returned function is called. */
  function holdMove(): () => void {
    let letGo = (): void => undefined;
    const gate = new Promise<void>((resolve) => { letGo = resolve; });
    bringAll = () => gate;
    return letGo;
  }

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('the topics are on the default login, with the model they ran; nothing names the account any more', async () => {
    await state.setParkedSession(onSecond, { adapterName: openCodeAdapterName, parkedAt: '2026-12-01T00:00:00.000Z', openCodeProfileId: 'work' });
    state.setOpenCodeModelLimitedUntil('work:openai/gpt-5.5', '2026-12-30T00:00:00.000Z');
    state.setOpenCodeModelLimitedUntil('second:openai/gpt-5.5', '2026-12-30T00:00:00.000Z');
    const { forAll, remove } = createBot();
    assert.deepEqual(await remove(), { kind: 'removed', movedTo: [{ name: 'openai', count: 3 }], stayed: 0 });
    for (const key of [plain, other, waiting]) {
      assert.equal(forAll.getAccountId(key), undefined);
      assert.equal(models.get(keyToString(key)), 'openai/gpt-5.5');
    }
    assert.equal(forAll.getAccountId(onSecond), 'second');
    assert.equal(state.getParkedSession(onSecond)?.openCodeProfileId, undefined, 'a conversation set aside there comes back on the default login');
    assert.deepEqual(Object.keys(state.getOpenCodeModelLimits()), ['second:openai/gpt-5.5']);
    assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'), /"work|work:/, 'saved before the account is deleted');
    assert.deepEqual(events, ['marked', 'sign-ins ended', 'picks dropped', 'stopped 1', 'stopped 2', 'stopped 3', 'brought', 'deleted']);
  });

  it('a topic goes to the setting left for it: its own other choice, else General\'s account; one line per account', async () => {
    await state.setOpenCodeForAllTopics(general, { account: 'second', model: 'openai/gpt-5.5-mini' }, []);
    await state.setOpenCodeChoice(other, { model: 'openai/own' });
    await state.setOpenCodeChoice(plain, { account: 'work', model: 'openai/gpt-5.5' });
    state.addOpenCodeOwed(waiting);
    const { forAll, remove } = createBot();
    assert.deepEqual(await remove(), { kind: 'removed', movedTo: [{ name: 'second', count: 2 }, { name: 'openai', count: 1 }], stayed: 0 });
    assert.equal(state.getTopicChoices(plain).openCode, undefined, 'its choice was the account');
    for (const [key, account, model] of [[plain, 'second', 'openai/gpt-5.5-mini'], [waiting, 'second', 'openai/gpt-5.5-mini'], [other, undefined, 'openai/own']] as const) {
      assert.equal(forAll.getAccountId(key), account);
      await forAll.adoptInherited(key);
      assert.deepEqual([state.getAgent(key)?.openCodeProfileId, models.get(keyToString(key))], [account, model]);
    }
    assert.equal(state.checkIsOpenCodeOwed(waiting), false);
  });

  it('the list of accounts, the usage and a wait of a topic elsewhere do not name it any more: a new «Work» starts with nothing of it', async () => {
    const createRung = (account: string, modelId = 'gpt-5.5') => ({ backend: 'opencode' as const, providerId: 'openai', modelId, account });
    const [onWork, second] = [createRung('work'), createRung('second')];
    await state.setFallbackChain([onWork, second, { ...createRung('work', 'gpt-5.5-mini'), disabled: true }]);
    for (const id of ['work', 'second']) state.setOpenCodeAccountUsage(id, { authKind: 'subscription', loginKey: 'a', usage: { fetchedAt: '2026-12-01T00:00:00.000Z', source: 'api', buckets: [] } });
    const wait = { kind: 'usageLimit', attempt: 1, fireAt: Date.now() + 60_000 } as const;
    await state.setApiRetry(onSecond, { ...wait, resumeOn: onWork });
    await state.setApiRetry(waiting, { ...wait, resumeOn: onWork });
    await state.setApiRetry(general, { ...wait, resumeOn: second });
    aimed = [onSecond, waiting];
    limited.add(keyToString(waiting));
    assert.equal((await createBot().remove()).kind, 'removed');
    assert.deepEqual(state.getFallbackChain(), [second]);
    assert.equal(checkIsOpenCodeAccountMissingFromChain(state.getFallbackChain(), 'openai', 'work'), true, 'a new account of the name is told that it is not in the list');
    assert.deepEqual(state.getApiRetries(), { [keyToString(onSecond)]: wait, [keyToString(waiting)]: wait, [keyToString(general)]: { ...wait, resumeOn: second } });
    assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'), /work/i);
    assert.deepEqual(events.slice(events.indexOf('brought')), ['brought', 'told 3: Work → openai', 'goes on 3', 'waits for its own reset 4', 'deleted'], 'the topic of the account goes on at once instead');
  });

  it('General\'s value naming the account goes with it, and a topic that followed it is on the default login', async () => {
    await state.setOpenCodeForAllTopics(general, { account: 'work', model: 'openai/gpt-5.5' }, []);
    const { forAll, remove } = createBot();
    assert.equal(forAll.getAccountId(general), 'work');
    const removal = await remove();
    assert.deepEqual(removal.kind === 'removed' && removal.movedTo, [{ name: 'openai', count: 4 }]);
    assert.equal(state.getTopicDefaults().openCode, undefined);
    assert.equal(forAll.getAccountId(general), undefined);
  });

  it('work that was cut and work that waits for a usage limit goes on once each, after the records are saved; a topic that came up during the stop is stopped too', async () => {
    for (const key of [plain, waiting]) cut.add(keyToString(key));
    for (const key of [other, waiting]) limited.add(keyToString(key));
    onStop = (key) => {
      if (key !== waiting) return;
      awake = [other];
      onStop = () => undefined;
    };
    await createBot().remove();
    assert.deepEqual(events.filter((event) => event.startsWith('stopped')).length, 4);
    assert.deepEqual(events.slice(events.indexOf('brought')), ['brought', ...[1, 3, 2].map((topic) => `told ${topic}: Work → openai`), 'goes on 1', 'goes on 3', 'goes on 2', 'deleted']);
  });

  it('a bot killed once the work is cut finds it at its next start: saved ahead of the stop, but not over a retry the topic waits for', async () => {
    const readSaved = () => (JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')) as { apiRetries?: Record<string, ApiRetryState> }).apiRetries ?? {};
    const own = { kind: 'transient', attempt: 3, fireAt: Date.now() + 60_000 } as const;
    await state.setApiRetry(waiting, own);
    for (const key of [plain, waiting]) cut.add(keyToString(key));
    let atStop: Record<string, ApiRetryState> = {};
    onStop = () => { atStop = readSaved(); };
    await createBot().remove();
    assert.deepEqual(Object.keys(atStop).sort(), [plain, waiting].map(keyToString).sort());
    assert.deepEqual(atStop[keyToString(waiting)], own);
    const { kind, attempt, fireAt, resumeOn } = atStop[keyToString(plain)];
    assert.deepEqual([kind, attempt, resumeOn], ['transient', 1, undefined]);
    assert.ok(fireAt <= Date.now(), 'it is due at once');
  });

  it('cut work is kept until the conversations have moved, whatever a person writes meanwhile; a topic that is ended meanwhile does not go on', async () => {
    for (const key of [plain, other]) cut.add(keyToString(key));
    const letGo = holdMove();
    const { removals, remove } = createBot();
    const allStopped = new Promise<void>((resolve) => {
      onStop = () => { if (events.filter((event) => event.startsWith('stopped')).length === 3) resolve(); };
    });
    const removal = remove();
    await allStopped;
    assert.deepEqual([plain, other, waiting].map(removals.checkIsCutWorkKept), [true, true, false]);
    removals.forgetCutWork(other);
    assert.deepEqual([plain, other].map(removals.checkIsCutWorkKept), [true, false]);
    letGo();
    await removal;
    assert.equal(removals.checkIsCutWorkKept(plain), false, 'it is on its way: the saved record goes with it');
    assert.deepEqual(events.filter((event) => /^(told|goes on)/.test(event)), ['told 1: Work → openai', 'goes on 1']);
  });

  for (const { title, end, kind } of [
    { title: 'removed', end: async () => undefined, kind: 'removed' },
    { title: 'not removed after all', end: () => Promise.reject(new Error('no space left')), kind: 'failed' },
  ]) {
    it(`a topic at work that became a terminal, or another agent's, meanwhile: nothing goes on there, nor after a restart (${title})`, async () => {
      cut.add(keyToString(plain));
      cut.add(keyToString(other));
      bringAll = () => {
        elsewhere.add(keyToString(plain));
        // The agent there waits for a limit of its own.
        elsewhere.add(keyToString(waiting));
        limited.add(keyToString(waiting));
        return end();
      };
      const { remove } = createBot();
      assert.equal((await remove()).kind, kind);
      assert.deepEqual(events.filter((event) => /^(told|goes on|dropped)/.test(event)), [
        'dropped 1',
        ...(kind === 'removed' ? ['told 2: Work → openai'] : []),
        'goes on 2',
      ]);
    });
  }

  it('an update of the bot waits for a removal, but not for one that hangs', async () => {
    const letGo = holdMove();
    const { removals, remove } = createBot();
    assert.equal(removals.checkIsAnyExpected(60_000), false);
    const removal = remove();
    await settle();
    assert.deepEqual([removals.checkIsAnyExpected(60_000), removals.checkIsAnyExpected(0)], [true, false]);
    letGo();
    await removal;
    assert.equal(removals.checkIsAnyExpected(60_000), false);
  });

  it('a start of a topic on the account, or on its way there, waits until the conversations have moved; any other goes ahead', async () => {
    await state.setOpenCodeForAllTopics(general, { account: 'work', model: 'openai/gpt-5.5' }, [onSecond]);
    const letGo = holdMove();
    const { removals, remove } = createBot();
    const removal = remove();
    assert.equal(removals.checkIsBeingRemoved('work'), true);
    assert.equal(removals.checkIsBeingRemoved(undefined), false);
    const ready: string[] = [];
    const starts = [plain, onSecond].map((key) => removals.waitForEnd(key).then(() => ready.push(name(key))));
    await state.setAgent(other, { name: openCodeAdapterName, openCodeProfileId: 'third' });
    await removals.waitForEnd(other);
    await settle();
    assert.deepEqual(ready, []);
    letGo();
    await Promise.all([...starts, removal]);
    assert.deepEqual(ready.sort(), [name(plain), name(onSecond)]);
    assert.equal(removals.checkIsBeingRemoved('work'), false);
  });

  describe('a start under way when the account goes', () => {
    /** The start of `key` as the bot makes it: up once `letUp` is called, and stopped again by the removal right after. */
    function beginStart(removals: ReturnType<typeof createBot>['removals'], key: SessionKey) {
      let letUp = (): void => undefined;
      const up = new Promise<void>((resolve) => { letUp = resolve; });
      const accounts: Array<string | undefined> = [];
      let isAwake = false;
      const stopped = new Promise<void>((resolve) => { onStop = (one) => { if (one === key) { void up.then(() => { isAwake = false; resolve(); }); } }; });
      const start = removals.startUncut(key, async () => {
        accounts.push(state.getAgent(key)?.openCodeProfileId);
        await up;
        isAwake = true;
      }, () => isAwake);
      return { letUp, accounts, start, stopped, checkIsAwake: () => isAwake };
    }

    it('is stopped, and made again once the conversations have moved', async () => {
      const letGo = holdMove();
      const { removals, remove } = createBot();
      const { letUp, accounts, start, stopped, checkIsAwake } = beginStart(removals, plain);
      await settle();
      const removal = remove();
      letUp();
      await stopped;
      await settle();
      assert.deepEqual(accounts, ['work'], 'not before they have moved');
      letGo();
      await Promise.all([start, removal]);
      assert.deepEqual(accounts, ['work', undefined]);
      assert.equal(checkIsAwake(), true);
    });

    it('refused by the account that goes: made again too', async () => {
      const letGo = holdMove();
      const { removals, remove } = createBot();
      let tries = 0;
      let removal: ReturnType<typeof remove> | undefined;
      const start = removals.startUncut(plain, async () => {
        tries += 1;
        if (tries > 1) return;
        removal = remove();
        throw new Error('«Work» is being removed');
      }, () => tries > 1);
      await settle();
      letGo();
      await Promise.all([start, removal]);
      assert.equal(tries, 2);
    });

    it('one that fails by itself, or does not come up, is made once; so is one of a topic elsewhere', async () => {
      const { removals, remove } = createBot();
      let tries = 0;
      await assert.rejects(removals.startUncut(plain, async () => { tries += 1; throw new Error('no server'); }, () => false), /no server/);
      await removals.startUncut(plain, async () => { tries += 1; }, () => false);
      await removals.startUncut(onSecond, async () => { tries += 1; await remove(); }, () => false);
      assert.equal(tries, 3);
    });
  });

  it('asked for twice: the second one is told, and changes nothing', async () => {
    const letGo = holdMove();
    const { remove } = createBot();
    const first = remove();
    await settle();
    const eventsBefore = [...events];
    assert.deepEqual(await remove(), { kind: 'failed', text: '«Work» is being removed.' });
    assert.deepEqual(events, eventsBefore);
    letGo();
    assert.equal((await first).kind, 'removed');
  });

  describe('that fails', () => {
    const failures = [
      { title: 'an account that cannot be read', error: new OpenCodeV2StoreUnreadError(), text: '⚠️ «Work» was not removed: its conversations could not be read. Nothing is lost. Try again later.' },
      { title: 'a conversation that cannot be moved', error: new OpenCodeV2ConversationStuckError('The parser', new Error('database or disk is full')), text: '⚠️ «Work» was not removed: the conversation «The parser» could not be moved (database or disk is full). Nothing is lost.' },
      { title: 'anything else, with the path left out', error: new Error('ENOSPC: no space left, open /home/user/x/state.json'), text: '⚠️ «Work» was not removed (ENOSPC: no space left, open …). Nothing is lost.' },
    ];
    for (const { title, error, text } of failures) {
      it(`${title}: everything is as it was, and the cut work goes on there`, async () => {
        cut.add(keyToString(plain));
        limited.add(keyToString(waiting));
        bringAll = () => Promise.reject(error);
        const { removals, forAll, remove } = createBot();
        assert.deepEqual(await remove(), { kind: 'failed', text });
        assert.equal(forAll.getAccountId(plain), 'work');
        assert.deepEqual(events.slice(-2), ['unmarked', 'goes on 1'], 'the wait for a limit stays armed');
        assert.equal(removals.checkIsBeingRemoved('work'), false);
        await removals.waitForEnd(plain);
      });
    }

    it('the log says why, and not the title of the conversation: that is a person\'s words', async () => {
      const lines: string[] = [];
      const warn = mock.method(console, 'warn', (...parts: unknown[]) => { lines.push(format(...parts)); });
      try {
        bringAll = () => Promise.reject(new OpenCodeV2ConversationStuckError('hunter2 is my password', new Error('database or disk is full')));
        await createBot().remove();
      } finally {
        warn.mock.restore();
      }
      const line = lines.find((text) => text.includes('was not removed')) ?? '';
      assert.match(line, /the OpenCode account work was not removed: .*database or disk is full/);
      assert.ok(!lines.join('\n').includes('hunter2'), lines.join('\n'));
    });

    it('nor does the log get it from the removal of an account whose first sign-in was given up', async () => {
      let remove: (profile: OpenCodeProfile) => Promise<void> = unused('nothing');
      createBotFunctions(['newOpenCodeLogins'], {
        createNewOpenCodeLogins: (ports: { remove: typeof remove }) => { remove = ports.remove; },
        removeOpenCodeLogin: async () => ({ kind: 'failed', text: 'the conversation «hunter2 is my password» could not be moved' }),
      });
      await assert.rejects(remove(work), (error: Error) => {
        assert.doesNotMatch(format(error), /hunter2/, 'the error is logged as it is (`openCodeNewLogins.ts`)');
        return true;
      });
    });

    it('work of one topic cannot be stopped: told in the words of the chat, and what was cut in the others goes on', async () => {
      cut.add(keyToString(plain));
      cut.add(keyToString(other));
      stuck = other;
      const { remove } = createBot();
      const removal = await runWithLocale('ru', remove);
      assert.deepEqual(removal, { kind: 'failed', text: '⚠️ «Work» не удалён (не удалось остановить то, что ещё работает). Ничего не потеряно.' });
      assert.deepEqual(events.slice(events.indexOf('unmarked')), ['unmarked', 'goes on 1', 'goes on 2'], 'nobody is told of another account');
    });

    it('at the save: what it took is put back, but not over what was set meanwhile', async () => {
      await state.setOpenCodeForAllTopics(general, { account: 'work', model: 'openai/gpt-5.5' }, []);
      await state.setOpenCodeChoice(plain, { account: 'work', model: 'openai/gpt-5.5' });
      await state.setOpenCodeChoice(other, { model: 'openai/own' });
      state.setOpenCodeModelLimitedUntil('work:openai/gpt-5.5', '2026-12-30T00:00:00.000Z');
      const chain: FallbackChainEntry[] = [{ backend: 'opencode', providerId: 'openai', modelId: 'gpt-5.5', account: 'work' }];
      await state.setFallbackChain(chain);
      const retry = { kind: 'usageLimit', attempt: 1, fireAt: Date.now() + 60_000, resumeOn: chain[0] } as const;
      await state.setApiRetry(onSecond, retry);
      let modelsAtSave = new Map<string, string>();
      flush = async () => {
        assert.equal(state.getTopicDefaults().openCode, undefined, 'precondition: the records are gone');
        modelsAtSave = new Map(models);
        await state.setOpenCodeChoice(plain, { model: 'openai/new' });
        throw new Error('no space left');
      };
      const allModels = Array.from({ length: 3 }, () => 'openai/gpt-5.5');
      const { forAll, remove } = createBot();
      assert.equal((await remove()).kind, 'failed');
      assert.deepEqual(state.getTopicDefaults().openCode, { account: 'work', model: 'openai/gpt-5.5' });
      assert.deepEqual(state.getTopicChoices(plain).openCode, { model: 'openai/new' });
      assert.deepEqual([plain, other, waiting].map((key) => forAll.getAccountId(key)), ['work', 'work', 'work']);
      assert.deepEqual([modelsAtSave, models].map((saved) => [plain, other, waiting].map((key) => saved.get(keyToString(key)))), [allModels, allModels], 'a bot killed before the save is done has them too');
      assert.equal(state.getOpenCodeModelLimitedUntil('work:openai/gpt-5.5'), '2026-12-30T00:00:00.000Z');
      assert.deepEqual(state.getFallbackChain(), chain);
      assert.deepEqual(state.getApiRetries()[keyToString(onSecond)], retry);
      assert.equal(events.includes('deleted'), false);
    });
  });
});
