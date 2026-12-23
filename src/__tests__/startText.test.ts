/**
 * @description TGC-55: the text typed with a start command (`/claude <text>`, `/opencode <text>`) always reaches the agent, and
 * reaches it once. A backend may take it as the first prompt of a FRESH session itself (OpenCode, the deprecated tmux Claude); in
 * every other case nothing took it — the agent is awake already, a sleeping conversation is resumed (the topic's own, or the parked one
 * of the backend it returns to), another trigger woke it just ahead of the command, the json-stream Claude starts fresh — so the
 * command sends it as a message of the person's.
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

  it('an agent that runs already gets the text too, wherever the command finds it running: before the switch, after it, and in the start\'s own turn of the queue; «already running» is said only when there is nothing to send', () => {
    const running = getFunctionBody('getRunningAgentStartOutcome');
    assert.match(running, /const untakenText = getUntakenStartText\(\{ text, adapter, isSessionUp: true, isFreshStart: false \}\);/);
    assert.match(running, /return \{ message: untakenText === null \? t\('agent\.already_active', \{ label: adapter\.label \}\) : '', untakenText \};/);
    const start = getFunctionBody('handleAgentStart');
    assert.equal(start.match(/getRunningAgentStartOutcome\(key, args\)/g)?.length, 3, 'the three places');
    assert.doesNotMatch(start, /agent\.already_active/, 'no place answers it past the text');
  });

  it('that text is delivered as a typed message, once the start no longer refuses messages (it would refuse its own)', () => {
    const start = getFunctionBody('handleAgentStart');
    const refusalEnd = start.indexOf('stopRefusingMessages?.();');
    const delivery = start.lastIndexOf('await finishAgentStart(key, started, startText);');
    assert.ok(refusalEnd > 0 && delivery > refusalEnd, 'delivered after the refusal is over');
    assert.match(getFunctionBody('finishAgentStart'), /if \(startText !== undefined && outcome\.untakenText !== null\) await deliverStartText\(key, \{ \.\.\.startText, text: outcome\.untakenText \}\);/);
    const deliver = getFunctionBody('deliverStartText');
    assert.match(deliver, /if \(getThreadAdapter\(key\)\.isLoginPastePending\?\.\(key\)\) \{\n\s*await replyToThread\(key, t\('access\.loginPendingForTalkerNotice'\)\);\n\s*return;\n\s*\}/, 'an open sign-in box of the tmux Claude is not ended by a prompt: the person is told');
    assert.match(deliver, /await deliverPromptDuringStartup\(key, text, intake\);/);
    assert.match(deliver, /await deliverActivePrompt\(key, getThreadAdapter\(key\), text, intake, sentAtMs\);/);
  });
});
