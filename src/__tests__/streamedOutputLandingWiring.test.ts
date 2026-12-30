/**
 * @description Wiring guard for the wait of a post on the text the agent streamed before it (`bot.ts`, which a test cannot import:
 * its module-scope `parseEnv()` exits the process). What the agent's tool call posts — the «🔧 tool» status frame, a question, an
 * answer, the messages of `send_messages_to_user` — waits until that text has landed, so it lands below it; but at most
 * `streamedOutputLandingLimitMs`, so a landing that never ends holds nothing for ever. The limit itself is covered by
 * `streamedOutputLanding.test.ts`; this pins that every such wait goes through it.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');

/** A top-level function's body — up to the next top-level declaration. */
function getFunctionBody(name: string): string {
  const startIdx = botSource.search(new RegExp(`\\n(?:async )?function ${name}\\(`));
  assert.notEqual(startIdx, -1, `${name} must exist in bot.ts`);
  const nextIdx = botSource.slice(startIdx + 1).search(/\n(?:async function|function|interface|const|\/\*\*)/);
  return botSource.slice(startIdx, nextIdx === -1 ? undefined : startIdx + 1 + nextIdx);
}

/** The lines of `source` that are not comments. */
function getCodeLines(source: string): string[] {
  return source.split('\n').filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'));
}

test('the «🔧 tool» status frame waits for the streamed text at most the landing limit', () => {
  const body = getFunctionBody('handleAgentStatus');
  assert.match(body, /await landStreamedOutputWithinLimit\(\(\) => getOutboundFor\(key\)\.finalize\(key\), keyToString\(key\)\);/);
  assert.deepEqual(getCodeLines(body).filter((line) => line.includes('await getOutboundFor(key).finalize(key)')), [], 'no wait without the limit');
});

test('every wait of a post on the streamed text goes through the landing limit', () => {
  // The bare landing is awaited in exactly one place, the one that every capped wait wraps.
  const bareLandings = getCodeLines(botSource).filter((line) => line.includes('await getOutboundFor(key).finalize(key)'));
  assert.equal(bareLandings.length, 1, bareLandings.join('\n'));
  assert.match(getFunctionBody('landStreamedOutputOfThread'), /await getOutboundFor\(key\)\.finalize\(key\);/);
  // Its callers: the question path wraps it; the tool sends — `send_messages_to_user`, the answer, `send_file_to_user` — get it as the
  // port of the one line they stand in, which wraps it (`utils/toolSendLine.ts`).
  const callers = getCodeLines(botSource).filter((line) => line.includes('landStreamedOutputOfThread') && !line.includes('async function landStreamedOutputOfThread'));
  assert.deepEqual(callers.map((line) => line.trim()), [
    // Ahead of a compaction's first line (`commands/compaction.ts`).
    'landStreamedOutput: (key) => landStreamedOutputWithinLimit(() => landStreamedOutputOfThread(key), keyToString(key)),',
    // Ahead of a tool server's request and of the web search question (`agentRequestPorts`).
    'await landStreamedOutputWithinLimit(() => landStreamedOutputOfThread(key), keyToString(key));',
    'const streamedOutputLanding = landStreamedOutputWithinLimit(() => landStreamedOutputOfThread(key), keyToString(key));',
    'landStreamedOutput: landStreamedOutputOfThread,',
  ]);
  const lineSource = fs.readFileSync(path.join(__dirname, '..', 'utils', 'toolSendLine.ts'), 'utf8');
  assert.match(lineSource, /const landing = landStreamedOutputWithinLimit\(\(\) => deps\.landStreamedOutput\(target\), conversation\);/);
  assert.equal(getCodeLines(lineSource).filter((line) => line.includes('deps.landStreamedOutput(')).length, 1);
  // The landing limit, and the time of the agent's call, whichever ends first.
  assert.match(lineSource, /await Promise\.race\(\[Promise\.all\(\[landing, earlierTurns\]\), callEnd\]\);/);
});

test('files, messages and answers stand in ONE line per topic: both senders get the same one', () => {
  assert.equal(botSource.match(/createToolSendLine</g)?.length, 1);
  assert.match(botSource, /\n {2}postInTurn: \(key, signal, post\) => postInToolSendTurn\(key, signal, post\),\n/, 'the files');
  assert.match(botSource, /\n {2}postInTurn: postInToolSendTurn,\n/, 'the messages, and the answers on top of them');
});
