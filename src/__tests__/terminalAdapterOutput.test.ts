/**
 * @description The terminal mode as a topic sees it: the real adapter with a real shell on a private tmux server (the folder
 * `globalTestSetup.ts` gives the run), typed into as a person does. Which lines of a screen are new: `terminalEmitPlan.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';

const outputTimeoutMs = 20_000;
const checkIntervalMs = 50;

it('the same command typed twice, or the same key pressed twice: the topic is shown its output both times (TGC-160)', async () => {
  // A plain shell with a plain prompt, whatever the account's own is; read when the module is loaded.
  process.env.SHELL = '/bin/sh';
  const { TerminalAdapter } = await import('../adapters/terminalAdapter');
  const adapter = new TerminalAdapter();
  const key = makeTelegramKey(-1001111111111, 4242);
  let shown = '';
  adapter.on('output', (_key: unknown, text: string) => { shown += text; });

  const getLastLine = (): string | undefined => adapter['sessions'].get(keyToString(key))?.lastContent.split('\n').at(-1);

  async function waitFor(what: string, checkIsThere: () => boolean): Promise<void> {
    const deadline = Date.now() + outputTimeoutMs;
    while (!checkIsThere()) {
      assert.ok(Date.now() < deadline, `${what} did not come; shown: ${JSON.stringify(shown)}`);
      await new Promise((resolve) => setTimeout(resolve, checkIntervalMs));
    }
  }

  await adapter.startSession(key, os.tmpdir());
  try {
    await waitFor('the first prompt', () => shown !== '');
    const shellPrompt = getLastLine() ?? '';

    /** `line` alone on its line: a command that was typed holds it in quotes. */
    async function checkIsShown(line: string, prompt: string, send: () => void): Promise<void> {
      shown = '';
      send();
      await waitFor(`«${line}»`, () => shown.split('\n').includes(line));
      await waitFor(`the next «${prompt}»`, () => getLastLine() === prompt);
    }

    for (const word of ['hello', 'hello', 'goodbye', 'hello']) {
      await checkIsShown(word, shellPrompt, () => adapter.sendInput(key, `echo "${word}"`));
    }
    adapter.sendInput(key, "while printf 'more?' && read -r line; do echo 'one more'; done");
    await waitFor('the question', () => getLastLine() === 'more?');
    for (let press = 0; press < 2; press += 1) await checkIsShown('one more', 'more?', () => adapter.sendEnter(key));
  } finally {
    adapter.stopSession(key);
  }
});
