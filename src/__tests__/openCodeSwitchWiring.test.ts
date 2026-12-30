/**
 * @description What a restart of the bot waits for, as `bot.ts` has it: an update waits for the switch to OpenCode 2, and the switch for the
 * topics whose agents are busy, which it names. The rules of either: `openCodeSwitch.test.ts`, `selfUpdatePolicy.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import type { OpenCodeSwitchBusy } from '../opencodeSwitch/switchTypes';
import type { IdleVerdict } from '../selfUpdate/updatePolicy';
import { keyToString, type SessionKey } from '../sessionKey';
import { createBotFunctions, getSourceSlice } from './botSource';

const topics: SessionKey[] = ['41', '42', '43', '44', '45', '46'].map((thread) => ({ platform: 'telegram', space: '-1001111111111', thread }));
const [working, unread, asking, held, requesting] = topics;

const idle: IdleVerdict = { isIdle: true };

function createBot({ isSwitching = false, busy = [], verdict = idle }: { isSwitching?: boolean; busy?: readonly SessionKey[]; verdict?: IdleVerdict }) {
  const checkIsBusy = (key: SessionKey, topic: SessionKey): boolean => key === topic && busy.includes(key);
  return createBotFunctions<'getUpdateIdleVerdict' | 'readOpenCodeSwitchBusy', [boolean?]>(['getUpdateIdleVerdict', 'readOpenCodeSwitchBusy'], {
    keyToString,
    openCodeSwitch: { checkIsUnderWay: () => isSwitching },
    getBotIdleVerdict: () => verdict,
    getServedBindings: () => topics.map((key) => ({ key })),
    getThreadAdapter: () => ({ checkIsWorking: (key: SessionKey) => checkIsBusy(key, working), checkHasUnconsumedInput: (key: SessionKey) => checkIsBusy(key, unread) }),
    pendingQuestions: new Map(busy.includes(asking) ? [[keyToString(asking), {}]] : []),
    toolRequests: { checkHasHeldQuestion: (key: SessionKey) => checkIsBusy(key, held), checkHasToolRequest: (key: SessionKey) => checkIsBusy(key, requesting) },
  });
}

describe('a restart of the bot', () => {
  it('for an update waits until the switch to OpenCode 2 is over', () => {
    assert.deepEqual(createBot({ isSwitching: true }).getUpdateIdleVerdict(true), { isIdle: false, reason: 'openCodeSwitch' });
    assert.deepEqual(createBot({}).getUpdateIdleVerdict(true), idle);
  });

  it('for the switch waits for every topic that is not done, and names it', () => {
    const readBusy = (options: Parameters<typeof createBot>[0]): unknown => createBot(options).readOpenCodeSwitchBusy();
    const allBusy: OpenCodeSwitchBusy = { topics: [working, unread, asking, held, requesting] };
    assert.deepEqual(readBusy({ busy: allBusy.topics }), allBusy);
    assert.deepEqual(readBusy({ verdict: { isIdle: false, reason: 'wizard' } }), { topics: [] }, 'something else keeps the bot');
    assert.equal(readBusy({}), null);
  });

  it('is not begun once the bot is being stopped: it would come back although it was told to end', async () => {
    const source = getSourceSlice('  const restartInPlace = ', '  const readUpdateSettings = ');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
    for (const isShuttingDown of [false, true]) {
      const shutdowns: string[] = [];
      const restartInPlace = new Function('isShuttingDown', 'runShutdown', `${outputText}\nreturn restartInPlace;`)(
        isShuttingDown,
        async (reason: string) => { shutdowns.push(reason); },
      );
      await restartInPlace('update');
      assert.deepEqual(shutdowns, isShuttingDown ? [] : ['update']);
    }
  });
});
