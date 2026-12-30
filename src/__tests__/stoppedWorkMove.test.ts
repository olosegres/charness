/**
 * @description Where stopped work goes on when the account a person picked meanwhile cannot take it (`utils/stoppedWorkMove.ts`, TGC-149):
 * the bot's own choice is tried once, never an account paid per request, and a pick made later still comes first. That `bot.ts` does so
 * after a usage limit, a used-up credit and a refused sign-in: `topicMovesWiring.test.ts`; at process level: `pickDuringLimitDecisionE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FallbackChainEntry } from '../utils/fallbackChain';
import { chooseAfterFailedPick, moveStoppedWork, type FailedPick, type OwnChoice } from '../utils/stoppedWorkMove';

function buildClaudeRung(profile: string, model: string | null = null): FallbackChainEntry {
  return { backend: 'claude', profile, model };
}

const picked: FailedPick = { to: buildClaudeRung('spare'), error: 'it did not start', isTold: false };

function buildChoices(...choices: Array<[name: string, isPaidPerRequest: boolean]>): OwnChoice[] {
  return choices.map(([name, isPaidPerRequest]) => ({ to: buildClaudeRung(name), isPaidPerRequest }));
}

describe('chooseAfterFailedPick', () => {
  it("takes the first of the bot's own choices, past the account that just failed, whatever model the list names for it", () => {
    assert.deepEqual(chooseAfterFailedPick(buildChoices(['work', false], ['home', false]), picked), { kind: 'own', to: buildClaudeRung('work') });
    const choices: OwnChoice[] = [{ to: buildClaudeRung('spare', 'opus'), isPaidPerRequest: false }, ...buildChoices(['home', false])];
    assert.deepEqual(chooseAfterFailedPick(choices, picked), { kind: 'own', to: buildClaudeRung('home') });
  });

  it('never takes an account paid per request, also when it is first in the list; alone it is only named', () => {
    assert.deepEqual(chooseAfterFailedPick(buildChoices(['console', true], ['home', false]), picked), { kind: 'own', to: buildClaudeRung('home') });
    assert.deepEqual(chooseAfterFailedPick(buildChoices(['console', true], ['console2', true]), picked), { kind: 'onlyPaid', paid: buildClaudeRung('console') });
  });

  it('tells «nothing is free» from «the automatic switch is off»', () => {
    assert.deepEqual(chooseAfterFailedPick([], picked), { kind: 'nothingFree' });
    assert.deepEqual(chooseAfterFailedPick(buildChoices(['spare', false]), picked), { kind: 'nothingFree' });
    assert.deepEqual(chooseAfterFailedPick(null, picked), { kind: 'switchOff' });
  });
});

describe('moveStoppedWork', () => {
  /** Runs the move over `targets`, one per look; a name in `failing` does not take the work, one in `picks` is a person's pick. */
  async function run(targets: Array<string | 'overtaken' | null>, { failing = [], picks = [] }: { failing?: string[]; picks?: string[] } = {}) {
    let failedPick: FailedPick | undefined;
    const tried: string[] = [];
    const left = [...targets];
    const outcome = await moveStoppedWork<{ name: string }>({
      findTarget: async () => {
        const next = left.shift();
        assert.notEqual(next, undefined, 'looked once too often');
        return next === null || next === undefined || next === 'overtaken' ? next ?? null : { name: next };
      },
      moveTo: async ({ name }) => {
        tried.push(name);
        if (name === 'busy') return 'deferred';
        if (!failing.includes(name)) return 'moved';
        if (picks.includes(name)) failedPick = { to: buildClaudeRung(name), error: 'failed', isTold: false };
        return 'failed';
      },
      getFailedPick: () => failedPick,
    });
    return { outcome, tried };
  }

  it('looks once more after a pick that failed, and goes where that look says', async () => {
    assert.deepEqual(await run(['spare', 'work'], { failing: ['spare'], picks: ['spare'] }), { outcome: 'moved', tried: ['spare', 'work'] });
  });

  it("tries the bot's own choice once: the work stays when that fails too, as when nothing was picked", async () => {
    assert.deepEqual(await run(['spare', 'work'], { failing: ['spare', 'work'], picks: ['spare'] }), { outcome: 'failed', tried: ['spare', 'work'] });
    assert.deepEqual(await run(['work'], { failing: ['work'] }), { outcome: 'failed', tried: ['work'] });
  });

  it('is done with a move that waits for the current answer to end', async () => {
    assert.deepEqual(await run(['busy']), { outcome: 'deferred', tried: ['busy'] });
  });

  it('stays with nowhere to go, and is done when a pick carries the work on itself, also after a pick that failed', async () => {
    assert.deepEqual(await run([null]), { outcome: 'noTarget', tried: [] });
    assert.deepEqual(await run(['spare', null], { failing: ['spare'], picks: ['spare'] }), { outcome: 'noTarget', tried: ['spare'] });
    assert.deepEqual(await run(['spare', 'overtaken'], { failing: ['spare'], picks: ['spare'] }), { outcome: 'overtaken', tried: ['spare'] });
  });
});
