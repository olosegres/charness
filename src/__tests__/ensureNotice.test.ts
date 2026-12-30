/**
 * @description What the topic is told after the bot tried to bring its agent up for something a person did
 * (`utils/ensureNotice.ts`): the reason of a failed start, and under it that the person's words did not reach the agent. The two ways
 * in that post it — the wake of a sleeping conversation and `/schedule` — are pinned in `bot.ts`, which no test can import.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enDict } from '../i18n/en';
import { runWithLocale } from '../i18n';
import { createArrivingInputs } from '../utils/arrivingInputs';
import { buildEnsureNotice, tellEnsureOutcome, type EnsureOutcomeText } from '../utils/ensureNotice';
import { deliverLatePrompt } from '../utils/promptDelivery';
import { getFunctionBody, getSourceSlice } from './botSource';

const label = 'Claude Code (stream)';
const reasonText = 'Failed to start Claude Code (stream): exit 1';
const lostLine = enDict['agent.queued_prompt_dropped'].replace('{label}', label);

function build(ensured: Parameters<typeof buildEnsureNotice>[0], isMessageWaiting: boolean): string {
  return runWithLocale('en', () => buildEnsureNotice(ensured, { isMessageWaiting, label }));
}

describe('the notice after an agent was to be brought up for a person (TGC-99)', () => {
  it('a start that failed under a person\'s words: the reason, and that they did not reach the agent, in one message', () => {
    assert.equal(build({ ok: false, reason: 'start-failed', message: reasonText }, true), `${reasonText}\n${lostLine}`);
    assert.equal(build({ ok: false, reason: 'start-failed', message: '' }, true), lostLine, 'a failure with no reason of its own still says it');
  });

  it('nothing of the person\'s waited: the reason alone', () => {
    assert.equal(build({ ok: false, reason: 'start-failed', message: reasonText }, false), reasonText);
  });

  it('no start was tried, or it worked: its own message, or nothing', () => {
    assert.equal(build({ ok: false, reason: 'unbound', message: 'Bind a folder first' }, true), 'Bind a folder first');
    assert.equal(build({ ok: true, message: 'A fresh session was started' }, true), 'A fresh session was started');
    assert.equal(build({ ok: true, message: '' }, true), '');
  });

  /** A message waits for the ensure; `stopAt` is when the bot stops. What the ensure told, and how many messages the stop is left to tell of. */
  async function tellDuringStop(ensured: EnsureOutcomeText, stopAt: 'beforeNotice' | 'duringNotice'): Promise<{ toldTexts: string[]; lostCount: number; isTold: boolean }> {
    const inputs = createArrivingInputs<string>({ waitLimitMs: 1000 });
    const toldTexts: string[] = [];
    let lostCount = 0;
    const isTold = await inputs.track({ key: 'topic', kind: 'text', messageId: 7 }, async (arrival) => {
      if (stopAt === 'beforeNotice') lostCount = inputs.close().length;
      return runWithLocale('en', () => tellEnsureOutcome(ensured, {
        isMessageWaiting: true,
        label,
        claimUntaken: async () => arrival.claimHandOver(),
        sendNotice: async (text) => {
          toldTexts.push(text);
          if (stopAt === 'duringNotice') lostCount = inputs.close().length;
        },
      }));
    });
    return { toldTexts, lostCount, isTold };
  }

  it('the bot stops while it says that the agent did not start and the message did not reach it: the stop does not ask for the message again as well (TGC-145)', async () => {
    const failedStart = { ok: false, reason: 'start-failed', message: reasonText };
    assert.deepEqual(await tellDuringStop(failedStart, 'duringNotice'), { toldTexts: [`${reasonText}\n${lostLine}`], lostCount: 0, isTold: true });
    assert.deepEqual(await tellDuringStop(failedStart, 'beforeNotice'), { toldTexts: [], lostCount: 1, isTold: false }, 'asked for by the stop already');
  });

  it('a start that worked with a notice leaves the message on its way: a stop still asks for it', async () => {
    const freshStart = { ok: true, message: 'A fresh session was started' };
    assert.deepEqual(await tellDuringStop(freshStart, 'duringNotice'), { toldTexts: ['A fresh session was started'], lostCount: 1, isTold: false });
  });

  it('a fresh agent that is gone by the time its notice is out: the person is told that nobody took the message (TGC-145)', async () => {
    const said: string[] = [];
    const inputs = createArrivingInputs<string>({ waitLimitMs: 1000 });
    const outcome = await inputs.track({ key: 'topic', kind: 'text', messageId: 7 }, (arrival) => deliverLatePrompt({
      checkIsWindowOpen: () => false,
      checkIsSessionActive: () => false,
      buffer: async () => { said.push('buffered'); },
      forward: async () => { said.push('forwarded'); return 'forwarded'; },
      wake: async () => {
        const isFailureTold = await tellEnsureOutcome({ ok: true, message: 'A fresh session was started' }, {
          isMessageWaiting: true,
          label,
          claimUntaken: async () => arrival.claimHandOver(),
          sendNotice: async (text) => { said.push(text); },
        });
        return { isAwake: false, isFailureTold };
      },
      reportNoSession: async (isAlreadyTold) => { if (!isAlreadyTold) said.push('No agent running'); },
      arrival,
    }));
    assert.equal(outcome, 'noSession');
    assert.deepEqual(said, ['A fresh session was started', 'No agent running']);
  });

  it('an album told that a fresh session was started still hears that no agent took it: only the notice of a failed start stands for that', () => {
    assert.match(getFunctionBody('handleAlbumFile'), /if \(isHintSent\) return;\n[^]*?isHintSent = albumIntakeGate\.checkIsRefused\(groupKey\);\n\s*await replyToThread\(key, text, extra\);/);
  });

  it('an error that breaks the ensure for a person\'s words off is a failed start with its reason; whoever made the wake, it ends the window the start opened (TGC-114)', () => {
    // End to end, for Claude and OpenCode 2: openCodeV2LimitHeldMessageE2e.test.ts › "a wake that breaks off with an internal error". What
    // the end of the window does: startupPromptBuffer.test.ts › "an error that breaks a start off".
    assert.match(getFunctionBody('ensureAgentSessionForWordsNow'), /try \{\n\s*return await ensureAgentSessionNow\([^]*\} catch \(e\) \{[^]*reason: 'start-failed'/);
    assert.match(getFunctionBody('ensureAgentSessionNow'), /return runAheadOfKeptPrompts\(key, \(\) => startupPromptBuffer\.runStart\(keyToString\(key\), \(\) => bringAgentSessionUp\(key, options\)\)\);/);
  });

  it('a wake says it for a person\'s message, `/schedule` for a text typed with it — a bare `/schedule` loses nothing', () => {
    assert.match(getFunctionBody('wakeSleepingSessionForPrompt'), /const isFailureTold = await tellEnsureOutcome\(ensured, \{\n\s*isMessageWaiting: isMessage,\n\s*label: getThreadAdapter\(key\)\.label,\n[^}]*\bsendNotice,\n\s*\}\);/);
    const schedule = getSourceSlice("command('schedule', async (ctx, key, parsed) => {", 'const reminderWizards = ');
    assert.match(schedule, /const message = result\.reason === 'no-adapter' \? t\('schedule\.noAgent'\) : buildEnsureNotice\(result, \{ isMessageWaiting: text !== '', label: getThreadAdapter\(key\)\.label \}\);\n\s*await replyToThread\(key, message\);/);
  });
});
