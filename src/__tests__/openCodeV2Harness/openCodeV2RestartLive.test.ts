/**
 * @description An answer of OpenCode 2 the bot's restart cuts in two (TGC-126), on the REAL pinned binary: the old bot goes away in the
 * middle of the message's SECOND text, the new one says the rest of that text and none of the first. It holds what the unit tests
 * (`openCodeV2Restart.test.ts`) take for granted: how the events and the history number a message's texts.
 *
 * Run: `yarn test:live` (or this file with the global setup and `CHARNESS_OPENCODE2_BIN`). Test case: N/A — Charness has no
 * Jira tracker.
 */

import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import type { OutboundHints } from '../../platform/outbound';
import { OpenCodeV2Adapter } from '../../openCodeV2/openCodeV2Adapter';
import type { SessionKey } from '../../sessionKey';
import type { AgentTextPosition } from '../../utils/shownAnswers';
import { resolveOpenCodeV2Binary } from './binary';
import { startScriptedModel, type ScriptedModelServer } from './scriptedModel';
import { startOpenCodeV2Server, type OpenCodeV2Server } from './server';

const binary = resolveOpenCodeV2Binary();
const turnTimeoutMs = 60_000;
const waitStepMs = 50;
const earlierText = 'First I read the parser.';
const text = 'Then I wrote the lexer, and now both of them work.';

describe('an answer cut by a restart of the bot on the real OpenCode 2 binary', { skip: binary.skipReason, timeout: 5 * 60_000 }, () => {
  const key: SessionKey = { platform: 'telegram', space: '-1001111111111', thread: '7' };
  let model: ScriptedModelServer;
  let server: OpenCodeV2Server;
  let adapter: OpenCodeV2Adapter;
  const adapters: OpenCodeV2Adapter[] = [];
  /** Where the topic was shown the answer last, kept over the restart. */
  let shown: AgentTextPosition | null = null;
  let outputs: Array<{ text: string; meta: OutboundHints }>;

  function createAdapter(): OpenCodeV2Adapter {
    const created = new OpenCodeV2Adapter({ externalUrl: server.baseUrl, env: { ...process.env, OPENCODE_PASSWORD: server.password } });
    adapters.push(created);
    outputs = [];
    created.on('output', (_topic: SessionKey, output: string, meta: OutboundHints) => {
      outputs.push({ text: output, meta });
      shown = meta.position ?? shown;
    });
    created.setShownAnswers({ getPosition: () => shown, passOver: (_topic, position) => { shown = position; }, release: () => { shown = null; } });
    return created;
  }

  async function waitUntil(check: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`did not happen: ${label}\n${server.log().slice(-2000)}`);
      await sleep(waitStepMs);
    }
  }

  before(async () => {
    model = await startScriptedModel();
    server = await startOpenCodeV2Server({ binaryPath: binary.binaryPath ?? '', model });
  });

  after(async () => {
    await Promise.all(adapters.map((created) => created.stopSessionAndWait(key)));
    await server?.stop();
    await model?.close();
  });

  for (const isEndedMeanwhile of [false, true]) {
    test(`the text ends ${isEndedMeanwhile ? 'while the bot is away' : 'after the bot is back'}: every word once`, async () => {
      const [folder] = server.projects;
      shown = null;
      adapter = createAdapter();
      await adapter.startSession(key, folder);
      const sessionId = adapter.getOpenCodeSessionId(key) ?? '';
      model.enqueue({ kind: 'text', reasoning: 'Thinking.', earlierText, text, chunks: 10, delayMs: 700 });
      adapter.sendInput(key, 'write them');
      await waitUntil(() => shown?.partId === '1', 'the first words of the second text');
      const told = outputs.map((output) => output.text).join('');
      assert.ok(told.startsWith(earlierText) && told.length < earlierText.length + text.length, told);

      // The bot that goes away: nothing of it listens any more, and the turn runs on.
      adapter.removeAllListeners('output');
      const away = adapter;
      if (isEndedMeanwhile) await waitUntil(() => !away.checkIsBusy(key), 'the turn ends');
      adapter = createAdapter();
      await adapter.resumeSession(key, folder, sessionId, { isBotRestart: true, isAtBotStart: true });
      await waitUntil(() => shown?.length === text.length && !adapter.checkIsBusy(key), 'the rest');
      assert.equal(told + outputs.map((output) => output.text).join(''), earlierText + text);
      assert.equal(outputs[0].meta.textShownBefore, told.slice(earlierText.length));
    });
  }
});
