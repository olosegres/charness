/**
 * @description A person's words end an armed usage-limit wait, whichever way they reach the agent: the person took over, so the wait's own
 * «continue» must not come on top of their work later, nor hold the topic's scheduled runs until the reset. Each route cancels the wait
 * itself, ahead of its delivery, so a new route is easily left without it: `/schedule` was, and so was the text typed with `/claude`
 * (TGC-55; its place in the start is pinned in `startText.test.ts`).
 *
 * `bot.ts` cannot be imported by a test (`forwardPromptWiring.test.ts` says why), so the routes are read from its source. The behaviour
 * itself: `telegramCommandsE2e.test.ts` (`/claude <text>`, `/schedule <text>`) and `questionSetAsideE2e.test.ts` (a late answer).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { botSource, getSourceSlice } from './botSource';

/** Each route: where its handler starts and ends in the source, and its first step towards the agent (a wake counts: it brings the process up). */
const personRoutes: ReadonlyArray<{ name: string; start: string; end: string; firstStep: string }> = [
  { name: 'typed text', start: "bot.on(message('text'), async (ctx) => {", end: "bot.on(message('voice')", firstStep: 'await deliverPromptDuringStartup(' },
  { name: 'a topic member\'s text', start: 'async function deliverTalkerText(', end: 'async function refuseTalkerInTerminalTopic(', firstStep: 'await deliverPromptDuringStartup(' },
  { name: 'a voice note', start: "bot.on(message('voice'), async (ctx) => {", end: 'const albumCollector = ', firstStep: 'await deliverPromptDuringStartup(' },
  { name: 'an album', start: 'const albumCollector = createMediaGroupCollector<AlbumItem>({', end: 'async function handleIncomingFile(', firstStep: 'deliverPromptByState(' },
  { name: 'a file', start: 'async function handleIncomingFile(', end: 'async function deliverPromptDuringStartup(', firstStep: 'await deliverPromptByState(' },
  { name: 'a late answer', start: 'async function deliverLateAnswerPrompt(', end: 'function checkAdapterSupportsDraftStreaming(', firstStep: 'return deliverPromptByState(' },
  { name: '/schedule', start: "command('schedule', async (ctx, key, parsed) => {", end: 'const reminderWizards = ', firstStep: 'await sessionTransitions.run(' },
];

describe('a person\'s words end an armed usage-limit wait ahead of their delivery', () => {
  for (const { name, start, end, firstStep } of personRoutes) {
    it(name, () => {
      const handler = getSourceSlice(start, end);
      const cancel = handler.indexOf('cancelApiRetry(key);');
      const step = handler.indexOf(firstStep);
      assert.ok(step > 0, `${firstStep} is its first step`);
      assert.ok(cancel > 0 && cancel < step, 'the wait is cancelled first');
    });
  }

  it('no route is missing here: the places that hand a person\'s prompt to `deliverPromptByState` themselves', () => {
    // `/schedule`, an album, a file, a late answer (above), and the two shared routes the text and voice handlers (above) and the start
    // command go through: `deliverPromptDuringStartup`, `deliverActivePrompt`. A new one belongs in the table.
    assert.equal(botSource.match(/(?:await|return|=>) *\n? *deliverPromptByState\(/g)?.length, 6);
  });
});
