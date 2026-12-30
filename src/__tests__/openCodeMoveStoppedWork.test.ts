/**
 * @description The word of an OpenCode account move, made or failed: when it stopped work the agent had left running, it names that work,
 * as the person sees no other word of the stop. A refusal ahead of the stop says nothing of one. The functions of `bot.ts` run as they stand
 * there; the tap on «Switch now» with a real bot: `openCodeV2MoveE2e.test.ts` › "«Switch now» ends it and moves the conversation".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createBotFunctions } from './botSource';
import { localeCodes, runWithLocale, t } from '../i18n';
import type { SessionKey } from '../sessionKey';
import { formatRunningWork } from '../utils/runningWorkText';

const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '42' };
const target = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5.4', account: 'second' };
const movedText = 'OpenCode account for this topic: Second.';
const unavailableText = 'The OpenCode account does not answer or does not offer this model — check its sign-in: /accounts';
const notMovedText = '⚠️ The conversation could not be moved to «Second» (disk full). It stays on the account it was on.';

/** Each way to fail behind the stop, with the topic's line and the reason alone. */
const failuresBehindStop = [
  ['notMoved', notMovedText, 'disk full'],
  ['modelRefused', unavailableText, unavailableText],
  ['removed', unavailableText, unavailableText],
] as const;

interface MoveWorld {
  /** The commands the agent left running. */
  commands?: string[];
  /** The topic runs on the picked account already: only its model changes. */
  isSameAccount?: boolean;
  /**
   * How the move fails: `notOffered` — the account does not answer, seen ahead of the stop; behind it `notMoved` — the conversation cannot
   * be brought over (the disk is full), `modelRefused` — the account does not take the model, `removed` — it is removed as the conversation comes up.
   */
  failure?: 'notOffered' | 'notMoved' | 'modelRefused' | 'removed';
}

/** The bot's move over a topic with a live conversation, after a tap on «Switch now»; `stops`: how often its session was stopped. */
function createMove({ commands = [], isSameAccount = false, failure }: MoveWorld) {
  const stops: string[] = [];
  let resumeCount = 0;
  const checkIsRunning = (): boolean => commands.length > 0 && stops.length === 0;
  const current = {
    checkIsBusy: () => false,
    checkIsWorking: checkIsRunning,
    getPendingWork: () => ({ backgroundTasks: checkIsRunning() ? commands.map((description, index) => ({ taskId: `job_${index}`, description })) : [] }),
    checkIsActive: () => true,
    getCurrentModel: () => 'openai/gpt-5.4',
    setModel: async () => null,
    stopSessionForResume: async () => { stops.push('stopped'); },
  };
  const functions = createBotFunctions(['moveOpenCodeAccountInTransition', 'stopForOpenCodeAccountMove', 'getOpenCodeRunningWork', 'checkIsTurnOrWorkRunning'], {
    getTopicBackendFamily: () => 'opencode',
    openCodeAccountRemovals: { waitForEnd: async () => {}, checkIsBeingRemoved: () => failure === 'removed' && resumeCount > 0 },
    checkIsOpenCodeTargetOffered: async () => failure !== 'notOffered',
    getThreadAdapter: () => current,
    resolveDataDir: () => '/unused',
    getOpenCodeProfile: () => ({ id: 'second', provider: 'openai', label: 'Second' }),
    state: { getAgent: () => undefined, setAgent: async () => {}, getOpenCodeSessionId: () => 'ses_1' },
    getOpenCodeProfileAdapter: () => (isSameAccount ? current : { setModel: async () => (failure === 'modelRefused' ? 'no such model' : null) }),
    loadRecordedModel: () => null,
    buildOpenCodeModelLabel: () => 'openai/gpt-5.4',
    // The way back to the account it was on works.
    resumeSleepingSession: async () => {
      resumeCount += 1;
      return failure === 'notMoved' && resumeCount === 1 ? { notMovedReason: 'disk full' } : null;
    },
    getOpenCodeAccountUnavailableText: () => unavailableText,
    updatePinnedStatus: async () => {},
    formatOpenCodeMoveTargetName: () => 'Second',
    formatRunningWork,
    t,
  });
  return { stops, run: () => functions.moveOpenCodeAccountInTransition(key, target, { isWorkIgnored: true }) };
}

it('the move stopped what the agent had left running: its word names that', async () => {
  const move = createMove({ commands: ['npm run dev', 'npm run watch'] });
  assert.deepEqual(await move.run(), { status: 'moved', text: `${movedText} Stopped: «npm run dev», «npm run watch».` });
  assert.deepEqual(move.stops, ['stopped']);
});

it('it ended by itself before the move: nothing is said to be stopped', async () => {
  const move = createMove({});
  assert.deepEqual(await move.run(), { status: 'moved', text: movedText });
  assert.deepEqual(move.stops, ['stopped'], 'precondition: the conversation did go');
});

it('the topic is on the account already, its commands run on: nothing is said to be stopped', async () => {
  const move = createMove({ commands: ['npm run dev'], isSameAccount: true });
  assert.deepEqual(await move.run(), { status: 'moved', text: movedText });
  assert.deepEqual(move.stops, []);
});

it('the move failed after the stop: the refusal names what was stopped, and its reason alone does not', async () => {
  for (const [failure, text, notMovedReason] of failuresBehindStop) {
    const move = createMove({ commands: ['npm run dev'], failure });
    assert.deepEqual(await move.run(), { status: 'refused', text: `${text}\nStopped: «npm run dev».`, notMovedReason }, failure);
    assert.deepEqual(move.stops, ['stopped'], failure);
  }
});

it('the move failed with nothing running: the refusal says nothing of a stop', async () => {
  for (const [failure, text, notMovedReason] of failuresBehindStop) {
    assert.deepEqual(await createMove({ failure }).run(), { status: 'refused', text, notMovedReason }, failure);
  }
});

it('refused ahead of the stop: the command runs on, and nothing is said of it', async () => {
  const move = createMove({ commands: ['npm run dev'], failure: 'notOffered' });
  assert.deepEqual(await move.run(), { status: 'refused', text: unavailableText });
  assert.deepEqual(move.stops, []);
});

it('the stopped work is named in every language, on a made move and on a failed one', async () => {
  for (const locale of localeCodes) {
    for (const failure of [undefined, 'notMoved'] as const) {
      const move = createMove({ commands: ['npm run dev'], failure });
      const outcome = await runWithLocale(locale, () => move.run());
      assert.match(JSON.stringify(outcome), /Second.*«npm run dev»/, `${locale} ${failure}`);
    }
  }
});

/** A failed move of a topic whose chosen model is `recorded`, over adapters that keep a model set on them as the topic's choice, as the real ones do. */
async function runFailedMove({ recorded, running, isWayBackRefused = false }: { recorded: string | null; running: string; isWayBackRefused?: boolean }) {
  let choice = recorded;
  const warnings: string[] = [];
  const current = {
    checkIsBusy: () => false,
    checkIsWorking: () => false,
    checkIsActive: () => true,
    getCurrentModel: () => running,
    setModel: async (_key: SessionKey, model: string) => {
      if (isWayBackRefused) return 'no such model here';
      choice = model;
      return null;
    },
    stopSessionForResume: async () => {},
  };
  let resumeCount = 0;
  const { moveOpenCodeAccountInTransition } = createBotFunctions(['moveOpenCodeAccountInTransition', 'stopForOpenCodeAccountMove', 'getOpenCodeRunningWork', 'checkIsTurnOrWorkRunning'], {
    getTopicBackendFamily: () => 'opencode',
    openCodeAccountRemovals: { waitForEnd: async () => {}, checkIsBeingRemoved: () => false },
    checkIsOpenCodeTargetOffered: async () => true,
    getThreadAdapter: () => current,
    getOpenCodeProfile: () => ({ id: 'second', provider: 'openai', label: 'Second' }),
    state: { getAgent: () => undefined, setAgent: async () => {}, getOpenCodeSessionId: () => 'ses_1' },
    getOpenCodeProfileAdapter: () => ({ setModel: async () => { choice = 'openai/gpt-5.4'; return null; } }),
    loadRecordedModel: () => choice,
    clearModelPref: () => { choice = null; },
    saveModelPref: (_key: SessionKey, model: string) => { choice = model; },
    buildOpenCodeModelLabel: () => 'openai/gpt-5.4',
    keyToString: () => 'topic',
    console: { log: () => {}, warn: (...words: string[]) => { warnings.push(words.join(' ')); } },
    resumeSleepingSession: async () => {
      resumeCount += 1;
      return resumeCount === 1 ? { notMovedReason: 'disk full' } : null;
    },
    formatOpenCodeMoveTargetName: () => 'Second',
    t,
  });
  const outcome = await moveOpenCodeAccountInTransition(key, target, { isWorkIgnored: true });
  return { status: JSON.stringify(outcome).includes('"refused"'), choice, warnings };
}

it('after a failed move the topic has the choice of a model it had before, «none» too, whatever it runs on (TGC-125)', async () => {
  assert.deepEqual(await runFailedMove({ recorded: null, running: 'openai/gpt-5-mini' }), { status: true, choice: null, warnings: [] });
  assert.deepEqual(await runFailedMove({ recorded: 'openai/gpt-5-mini', running: 'openai/gpt-5-mini' }), { status: true, choice: 'openai/gpt-5-mini', warnings: [] });
});

it('a model the account it goes back to refuses is logged, and stays the choice of the topic (TGC-125)', async () => {
  const { choice, warnings } = await runFailedMove({ recorded: 'openai/gpt-5-mini', running: 'openai/gpt-5-mini', isWayBackRefused: true });
  assert.equal(choice, 'openai/gpt-5-mini');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /topic: .*openai\/gpt-5-mini.*no such model here/);
});
