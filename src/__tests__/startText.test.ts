/**
 * @description TGC-55: the text typed with a start command (`/claude <text>`, `/opencode <text>`) always reaches the agent, and
 * reaches it once. A backend may take it as the first prompt of a FRESH session itself (OpenCode, the deprecated tmux Claude); every
 * other way the session comes up takes none of it — a sleeping conversation is resumed (the topic's own, or the parked one of the
 * backend it returns to), another trigger woke it just ahead of the command, the json-stream Claude starts fresh — so the command
 * sends it as a message of the person's.
 *
 * `bot.ts` cannot be imported by a test (`forwardPromptWiring.test.ts` says why), so its half is read from the source. The behaviour
 * itself, a sleeping topic included: `sleepCommandE2e.test.ts`, `sleepCommandOpenCodeE2e.test.ts`, `telegramCommandsE2e.test.ts` and
 * `questionSetAsideE2e.test.ts`, their steps marked TGC-55. That OpenCode's fresh start sends the text: `openCodeStartReady.test.ts`.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeCliAdapter } from '../adapters/claudeCliAdapter';
import { ClaudeJsonStreamAdapter } from '../adapters/claudeJsonStreamAdapter';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { TerminalAdapter } from '../adapters/terminalAdapter';
import { getUntakenStartText } from '../utils/startText';
import { getFunctionBody } from './botSource';

const text = 'fix the failing test';

describe('getUntakenStartText', () => {
  const agents = [new ClaudeJsonStreamAdapter(), new ClaudeCliAdapter(), new OpenCodeAdapter()];

  it('a session that was resumed or already up took no text, whatever the backend: the command sends it', () => {
    for (const adapter of agents) {
      assert.equal(getUntakenStartText({ text, adapter, isSessionUp: true, isFreshStart: false }), text, adapter.name);
    }
  });

  it('a fresh start: the json-stream Claude ignores the text, so the command sends it; OpenCode and the tmux Claude sent it themselves, so it is not sent twice', () => {
    const untakenTexts = agents.map((adapter) => getUntakenStartText({ text, adapter, isSessionUp: true, isFreshStart: true }));
    assert.deepEqual(untakenTexts, [text, null, null]);
  });

  it('nothing is sent without a text, into a session that did not come up (the topic is told why), or into a raw shell, which would run it', () => {
    const [adapter] = agents;
    assert.equal(getUntakenStartText({ text: undefined, adapter, isSessionUp: true, isFreshStart: false }), null);
    assert.equal(getUntakenStartText({ text, adapter, isSessionUp: false, isFreshStart: false }), null);
    assert.equal(getUntakenStartText({ text, adapter: new TerminalAdapter(), isSessionUp: true, isFreshStart: true }), null);
  });
});

describe('the start command in bot.ts', () => {
  it('the wake of a sleeping conversation and a first start both say what text they left', () => {
    const start = getFunctionBody('handleAgentStart');
    assert.match(start, /const ensured = await ensureAgentSession\(key, \{ args, accountChoice: 'person' \}\);\n\s+started = \{\n\s+message: ensured\.message,\n\s+untakenText: getUntakenStartText\(\{ text: args, adapter: getThreadAdapter\(key\), isSessionUp: ensured\.ok, isFreshStart: ensured\.ok && ensured\.isFresh \}\)/);
    assert.match(start, /const message = await startAgentSession\(key, args\);\n\s+const adapter = getThreadAdapter\(key\);\n\s+return \{ message, untakenText: getUntakenStartText\(\{ text: args, adapter, isSessionUp: adapter\.checkIsActive\(key\), isFreshStart: true \}\) \};/);
  });

  it('that text is delivered as a typed message, once the start no longer refuses messages (it would refuse its own)', () => {
    const start = getFunctionBody('handleAgentStart');
    const refusalEnd = start.indexOf('stopRefusingMessages?.();');
    const delivery = start.indexOf('await deliverStartText(key, { ...startText, text: started.untakenText });');
    assert.ok(refusalEnd > 0 && delivery > refusalEnd, 'delivered after the refusal is over');
    const deliver = getFunctionBody('deliverStartText');
    assert.match(deliver, /await deliverPromptDuringStartup\(key, text, intake\);/);
    assert.match(deliver, /await deliverActivePrompt\(key, getThreadAdapter\(key\), text, intake, sentAtMs\);/);
  });
});
