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
import { checkIsStartTextLost, getFreshStartText, getUntakenStartText } from '../utils/startText';
import { getFunctionBody } from './botSource';

const text = 'fix the failing test';

const agents = [new ClaudeJsonStreamAdapter(), new ClaudeCliAdapter(), new OpenCodeAdapter()];

describe('getUntakenStartText', () => {
  it('a session that was resumed or already up took no text, whatever the backend: the command sends it', () => {
    for (const adapter of agents) {
      assert.equal(getUntakenStartText({ text, adapter, isSessionUp: true, freshStartText: undefined }), text, adapter.name);
    }
  });

  it('a fresh start: the json-stream Claude ignores the text, so the command sends it; OpenCode and the tmux Claude sent it themselves, so it is not sent twice', () => {
    const untakenTexts = agents.map((adapter) => getUntakenStartText({ text, adapter, isSessionUp: true, freshStartText: text }));
    assert.deepEqual(untakenTexts, [text, null, null]);
  });

  it('nothing is sent without a text, into a session that did not come up (the text is lost then, told by the next test), or into a raw shell, which would run it', () => {
    const [adapter] = agents;
    assert.equal(getUntakenStartText({ text: undefined, adapter, isSessionUp: true, freshStartText: undefined }), null);
    assert.equal(getUntakenStartText({ text, adapter, isSessionUp: false, freshStartText: undefined }), null);
    assert.equal(getUntakenStartText({ text, adapter: new TerminalAdapter(), isSessionUp: true, freshStartText: text }), null);
  });
});

describe('checkIsStartTextLost', () => {
  it('no session came up: the text typed for the agent is lost, whatever the backend', () => {
    for (const adapter of agents) {
      assert.equal(checkIsStartTextLost({ text, adapter, isSessionUp: false }), true, adapter.name);
      assert.equal(checkIsStartTextLost({ text, adapter, isSessionUp: true }), false, adapter.name);
    }
  });

  it('with no text, or for a raw shell, which takes none, nothing is lost', () => {
    assert.equal(checkIsStartTextLost({ text: undefined, adapter: agents[0], isSessionUp: false }), false);
    assert.equal(checkIsStartTextLost({ text, adapter: new TerminalAdapter(), isSessionUp: false }), false);
  });
});

describe('getFreshStartText', () => {
  it('a fresh start is handed the bare text only when that is all there is to send: a quoted message or a request goes with the message the command sends, which a start knows nothing of', () => {
    assert.equal(getFreshStartText({ text, hasMessageContext: false, isOpeningRequest: false }), text);
    assert.equal(getFreshStartText({ text, hasMessageContext: true, isOpeningRequest: false }), undefined);
    assert.equal(getFreshStartText({ text, hasMessageContext: false, isOpeningRequest: true }), undefined);
    assert.equal(getFreshStartText({ text: undefined, hasMessageContext: false, isOpeningRequest: false }), undefined);
  });

  it('a text the start was not handed is sent by the command, also on a backend that takes one', () => {
    for (const adapter of agents) {
      const freshStartText = getFreshStartText({ text, hasMessageContext: true, isOpeningRequest: false });
      assert.equal(getUntakenStartText({ text, adapter, isSessionUp: true, freshStartText }), text, adapter.name);
    }
  });
});

describe('the start command in bot.ts', () => {
  it('the wake of a sleeping conversation and a first start both say what text they left', () => {
    const start = getFunctionBody('startAgentByCommand');
    assert.match(start, /const ensured = await ensureAgentSession\(key, \{ args: freshStartText, accountChoice: 'person' \}\);\n\s+started = \{\n\s+message: ensured\.message,\n\s+untakenText: getUntakenStartText\(\{ text, adapter: getThreadAdapter\(key\), isSessionUp: ensured\.ok, freshStartText: ensured\.ok && ensured\.isFresh \? freshStartText : undefined \}\),\n\s+isTextLost: checkIsStartTextLost\(\{ text, adapter: getThreadAdapter\(key\), isSessionUp: ensured\.ok \}\),/);
    assert.match(start, /const message = await startAgentSession\(key, freshStartText\);\n\s+const adapter = getThreadAdapter\(key\);\n\s+const isSessionUp = adapter\.checkIsActive\(key\);\n\s+return \{ message, untakenText: getUntakenStartText\(\{ text, adapter, isSessionUp, freshStartText \}\), isTextLost: checkIsStartTextLost\(\{ text, adapter, isSessionUp \}\) \};/);
  });

  it('an agent that runs already gets the text too, wherever the command finds it running: before the switch, after it, and in the start\'s own turn of the queue; «already running» is said only when there is nothing to send', () => {
    const running = getFunctionBody('getRunningAgentStartOutcome');
    assert.match(running, /const untakenText = getUntakenStartText\(\{ text, adapter, isSessionUp: true, freshStartText: undefined \}\);/);
    assert.match(running, /return \{ message: untakenText === null \? t\('agent\.already_active', \{ label: adapter\.label \}\) : '', untakenText, isTextLost: false \};/);
    const start = getFunctionBody('startAgentByCommand');
    assert.equal(start.match(/getRunningAgentStartOutcome\(key, text\)/g)?.length, 3, 'the three places');
    assert.doesNotMatch(start, /agent\.already_active/, 'no place answers it past the text');
  });

  it('that text is delivered as a typed message, once the start itself no longer refuses messages (it would refuse its own)', () => {
    const start = getFunctionBody('startAgentByCommand');
    // The command's OWN refusal, by the source: its `finally` closes first. That no refusal of a move the bot has under way meets the text
    // either is seen only in a run: `pickDuringLimitDecisionE2e.test.ts`, its `/claude` and `/opencode` steps with a text.
    assert.match(start, /\} finally \{\n\s*stopRefusingMessages\?\.\(\);\n {2}\}\n(?:\s*\/\/[^\n]*\n)* {2}await finishAgentStart\(key, started, startText\);/, 'delivered after the command\'s own refusal is over');
    assert.equal(start.match(/stopRefusingMessages\?\.\(\);/g)?.length, 1);
    assert.match(getFunctionBody('finishAgentStart'), /if \(startText !== undefined && outcome\.untakenText !== null\) await deliverStartText\(key, \{ \.\.\.startText, text: outcome\.untakenText \}\);/);
    const deliver = getFunctionBody('deliverStartText');
    assert.match(deliver, /if \(getThreadAdapter\(key\)\.isLoginPastePending\?\.\(key\)\) \{\n\s*await replyToThread\(key, t\('access\.loginPendingForTalkerNotice'\)\);\n\s*return;\n\s*\}/, 'an open sign-in box of the tmux Claude is not ended by a prompt: the person is told');
    assert.match(deliver, /await deliverPromptDuringStartup\(key, text, intake, messageContext\);/);
    assert.match(deliver, /await deliverActivePrompt\(key, getThreadAdapter\(key\), text, intake, sentAtMs, messageContext, \{ replyToMessageId: message\.replyToMessageId, message, isStartText: true \}\);/, 'with what the command replies to, as a typed message');
  });

  it('the text takes over from an armed usage-limit wait, as typed text does: ahead of the wake and of the start (a fresh OpenCode start sends the text itself), once it is known that the text is sent — never for a hand-over question still to be answered, a text-less command or a shell', () => {
    const start = getFunctionBody('startAgentByCommand');
    const cancel = start.indexOf('if (text !== undefined && targetFamily !== null) cancelApiRetry(key);');
    const question = start.indexOf('await askBeforeCrossBackendSwitch(key, targetFamily, ');
    assert.ok(question > 0 && cancel > question, 'after the question');
    for (const send of ['getRunningAgentStartOutcome(key, text)', 'const switchAdapter = ', 'await ensureAgentSession(', 'await startAgentSession(']) {
      assert.ok(cancel > 0 && cancel < start.indexOf(send), `ahead of ${send}`);
    }
    // The other one ends a wait for a start WITHOUT a text, which goes on with the work the bot's own move had stopped (TGC-143).
    const resume = start.slice(start.lastIndexOf('await finishAgentStart(key, started, startText);'));
    assert.match(resume, /if \([^\n]*\|\| text !== undefined \|\| move\.shared\.interruption === undefined\) return;\n\s*cancelApiRetry\(key\);\n\s*await resumeTopicOnNewSession\(/);
    assert.equal(start.match(/cancelApiRetry\(/g)?.length, 2);
  });

  it('the hand-over question takes the text with the message the command replies to: the new agent reads both inside the bridge', () => {
    const start = getFunctionBody('startAgentByCommand');
    const folded = start.indexOf("const handOverText = text === undefined ? undefined : getPromptWithMessageContext(text, { context: startText?.messageContext, isShellInput: false });");
    const question = start.indexOf('await askBeforeCrossBackendSwitch(key, targetFamily, handOverText)');
    assert.ok(folded > 0 && question > folded, 'the quote is folded in ahead of the question');
  });

  it('a text whose target does not start is told as not delivered, not only the failed start: over a hand-over, also when the switch breaks off before the start, and with nothing to hand over (TGC-99)', () => {
    const move = getFunctionBody('executeBackendSwitch');
    assert.match(move, /const isTextTyped = options\.isBridged && options\.userMessage !== undefined;/);
    assert.match(move, /leaveHandOver\(key, move\.shared, bridge === null \? undefined : \{ text: bridge, isMessageCarried: isTextTyped \|\| endReading\?\.isMessageCarried === true \}\);/, 'its failed start is told by the second half of the move');
    assert.match(move, /\} catch \(e\) \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(isTextTyped \|\| checkIsCarriedMessageLost\(key, target\.backend, endReading\)\) tellMessageNotRead\(key\);\n\s*throw e;/, 'one line for the text and for a message the bridge carried');
    assert.ok(move.search(/if \(isTextTyped \|\| [^\n]* tellMessageNotRead\(key\);/) < move.indexOf('await resumeTopicOnNewSession('), 'only for the first half: the second one tells its own');
    assert.match(getFunctionBody('finishAgentStart'), /if \(startText !== undefined && outcome\.isTextLost\) await replyToThread\(key, t\('agent\.queued_prompt_dropped', \{ label: getThreadAdapter\(key\)\.label \}\)\);/);
  });

  it('a start that breaks off with an exception tells the lost text too, under the name of the agent that was to start, and the exception goes on to the log (TGC-99)', () => {
    const start = getFunctionBody('startAgentByCommand');
    assert.match(start, /\} catch \(e\) \{\n(?:\s*\/\/[^\n]*\n)*\s*await tellStartTextLost\(key, adapterName, text\);\n\s*throw e;\n\s*\} finally \{\n\s*stopRefusingMessages\?\.\(\);/);
    const caught = start.search(/\} catch \(e\) \{\n(?:\s*\/\/[^\n]*\n)*\s*await tellStartTextLost\(/);
    assert.match(start, /if \(lastPickEnding === null\) \{\n[^\n]*\n\s*await tellStartTextLost\(key, adapterName, text\);\n\s*return;/, 'nor is it lost in silence when a later pick replaced the start');
    for (const step of ['.run(switchAdapter)', 'runCommandSessionTransition(key, switchAdapter)', 'await ensureAgentSession(', 'await applyPersonStartAccountChoice(key);', 'await startAgentSession(']) {
      assert.ok(start.indexOf(step) > start.indexOf('  try {') && start.indexOf(step) < caught, `covers ${step}`);
    }
    assert.ok(caught < start.lastIndexOf('await finishAgentStart('), 'not the end of a start, which tells its own');
    const tell = getFunctionBody('tellStartTextLost');
    assert.match(tell, /const adapter = getAdapter\(adapterName, key\);\n\s*if \(!checkIsStartTextLost\(\{ text, adapter, isSessionUp: false \}\)\) return;/, 'nothing for a command without a text, a button or a shell');
    assert.match(tell, /await replyToThread\(key, t\('agent\.queued_prompt_dropped', \{ label: adapter\.label \}\)\);/);
    assert.match(tell, /\} catch \(e\) \{\n\s*console\.warn\(/, 'a line that cannot be sent does not hide why the start broke off');
  });

  it('what the command message replies to is read with its text, and only for an agent: a shell takes no text', () => {
    const command = getFunctionBody('handleStartCommand');
    assert.match(command, /messageContext: adapterName === 'terminal' \? undefined : await getMessageContext\(key, ctx\.message\),\n\s*message: getPersonMessage\(ctx\.message\),/);
  });
});
