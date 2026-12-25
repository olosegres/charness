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
import { buildEnsureNotice } from '../utils/ensureNotice';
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

  it('an error that breaks the ensure for a person\'s words off is a failed start with its reason, and closes the window it opened (TGC-114)', () => {
    // End to end, for Claude and OpenCode 2: openCodeV2LimitHeldMessageE2e.test.ts › "a wake that breaks off with an internal error". The window has no way in there.
    assert.match(getFunctionBody('ensureAgentSessionForWordsNow'), /const isWindowOpenAlready = startupPromptBuffer\.checkIsStarting\(kStr\);\n\s*try \{[^]*\} catch \(e\) \{[^]*if \(!isWindowOpenAlready\) startupPromptBuffer\.discardPrompts\(kStr\);[^]*reason: 'start-failed'/);
  });

  it('a wake says it for a person\'s message, `/schedule` for a text typed with it — a bare `/schedule` loses nothing', () => {
    assert.match(getFunctionBody('wakeSleepingSessionForPrompt'), /const notice = buildEnsureNotice\(ensured, \{ isMessageWaiting: isMessage, label: getThreadAdapter\(key\)\.label \}\);\n\s*if \(notice\) await sendNotice\(notice\);/);
    const schedule = getSourceSlice("command('schedule', async (ctx, key, parsed) => {", 'const reminderWizards = ');
    assert.match(schedule, /const message = result\.reason === 'no-adapter' \? t\('schedule\.noAgent'\) : buildEnsureNotice\(result, \{ isMessageWaiting: text !== '', label: getThreadAdapter\(key\)\.label \}\);\n\s*await replyToThread\(key, message\);/);
  });
});
