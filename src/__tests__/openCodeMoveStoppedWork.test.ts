/**
 * @description The word of a made OpenCode account move: when the move stopped work the agent had left running, it names that work, as the
 * person sees no other word of the stop. A move that did not happen says nothing of it. The functions of `bot.ts` run as they stand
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

interface MoveWorld {
  /** The commands the agent left running. */
  commands?: string[];
  /** The topic runs on the picked account already: only its model changes. */
  isSameAccount?: boolean;
  /** Why the conversation could not be brought to the account. */
  notMovedReason?: string;
}

/** The bot's move over a topic with a live conversation, after a tap on «Switch now»; `stops`: how often its session was stopped. */
function createMove({ commands = [], isSameAccount = false, notMovedReason }: MoveWorld) {
  const stops: string[] = [];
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
    openCodeAccountRemovals: { waitForEnd: async () => {}, checkIsBeingRemoved: () => false },
    checkIsOpenCodeTargetOffered: async () => true,
    getThreadAdapter: () => current,
    resolveDataDir: () => '/unused',
    getOpenCodeProfile: () => ({ id: 'second', provider: 'openai', label: 'Second' }),
    state: { getAgent: () => undefined, setAgent: async () => {}, getOpenCodeSessionId: () => 'ses_1' },
    getOpenCodeProfileAdapter: () => (isSameAccount ? current : { setModel: async () => null }),
    loadRecordedModel: () => null,
    buildOpenCodeModelLabel: () => 'openai/gpt-5.4',
    // The way back to the account it was on works.
    resumeSleepingSession: async () => (notMovedReason === undefined || stops.push('resumed') > 2 ? null : { notMovedReason }),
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

it('the conversation could not be moved: only that is told', async () => {
  const move = createMove({ commands: ['npm run dev'], notMovedReason: 'disk full' });
  const text = '⚠️ The conversation could not be moved to «Second» (disk full). It stays on the account it was on.';
  assert.deepEqual(await move.run(), { status: 'refused', text, notMovedReason: 'disk full' });
});

it('the stopped work is named in every language', async () => {
  for (const locale of localeCodes) {
    const move = createMove({ commands: ['npm run dev'] });
    const outcome = await runWithLocale(locale, () => move.run());
    assert.match(JSON.stringify(outcome), /Second.*«npm run dev»/, locale);
  }
});
