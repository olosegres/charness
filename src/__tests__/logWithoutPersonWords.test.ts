/**
 * @description The bot's log keeps no words of a person (TGC-162): what is typed into a terminal topic may be a password, a message to
 * an agent may hold anything. A line says how long the text was. The output trace's own previews: `recvPreviewRedaction.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { format } from 'node:util';
import ts from 'typescript';
import { ClaudeCliAdapter } from '../adapters/claudeCliAdapter';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { TerminalAdapter } from '../adapters/terminalAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { tmuxOrThrowAsync } from '../utils/tmuxExec';
import { createBotFunctions } from './botSource';
import { OpenCodeApiFailure, useStubbedOpenCodeServer } from './openCodeServerStub';
import { createOpenCodeSessionFixture } from './openCodeSessionFixture';

const openCodeServer = useStubbedOpenCodeServer();
const key = makeTelegramKey(-1001111111111, 162);
const typed = 'hunter2 is my password';
const typedLength = `${typed.length} characters`;

describe('the log keeps no words of a person (TGC-162)', () => {
  let logged: string[] = [];
  const getLog = (): string => logged.join('\n');
  const assertNoWords = (text: string): void => assert.ok(!text.includes('hunter2'), `the words stand in: ${text}`);

  beforeEach(() => {
    logged = [];
    for (const method of ['log', 'warn', 'error'] as const) mock.method(console, method, (...parts: unknown[]) => { logged.push(format(...parts)); });
  });
  afterEach(() => mock.restoreAll());

  describe('typed into a terminal: the terminal mode and Claude Code\'s own screen', () => {
    /** A stand-in `tmux` that opens no session and names no word of what it was given: no tmux server is reached. */
    let binDir: string;
    const originalPath = process.env.PATH;
    before(() => {
      binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-faketmux-'));
      fs.writeFileSync(path.join(binDir, 'tmux'), '#!/bin/sh\ncase "$*" in *new-session*) echo "no space for a session" >&2; exit 1;; esac\n', { mode: 0o755 });
      process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    });
    after(() => {
      process.env.PATH = originalPath;
      fs.rmSync(binDir, { recursive: true, force: true });
    });

    it('a line says how long the typed text was, and whether Enter went with it', () => {
      const terminal = new TerminalAdapter();
      terminal['sessions'].set(keyToString(key), terminal['createSession']({ key, workDir: '/tmp/work', sessionName: 'terminal-test' }));
      terminal.sendInput(key, typed);
      terminal.sendInput(key, typed, { appendEnter: false });
      const claude = new ClaudeCliAdapter();
      claude['sessions'].set(keyToString(key), claude['createSession']({
        key, workDir: '/tmp/work', sessionName: 'claude-test', claudeSessionId: '00000000-0000-4000-8000-000000000000', configDir: null,
        isActive: true, handledAutoEnter: false, handledAutoAccept: false,
      }));
      claude.sendInput(key, typed);
      terminal.stopSession(key);
      claude.stopSession(key);

      assertNoWords(getLog());
      for (const line of [`[Terminal] sendInput: ${typedLength}`, `[Terminal] sendInput: ${typedLength} (no Enter)`, `[Claude] sendInput: ${typedLength}`]) {
        assert.ok(logged.includes(line), `«${line}» in: ${getLog()}`);
      }
    });

    it('Claude Code is started with a first message and tmux fails: neither the log nor the error names it, the reason is there', async () => {
      const originalClaudeBin = process.env.CLAUDE_BIN;
      process.env.CLAUDE_BIN = '/usr/bin/true';
      try {
        await assert.rejects(new ClaudeCliAdapter().startSession(key, binDir, typed), (error: Error) => {
          assertNoWords(format(error));
          assert.match(error.message, /^Failed to start Claude session: tmux new-session failed: no space for a session$/);
          return true;
        });
      } finally {
        if (originalClaudeBin === undefined) delete process.env.CLAUDE_BIN;
        else process.env.CLAUDE_BIN = originalClaudeBin;
      }
      assertNoWords(getLog());
      assert.match(getLog(), new RegExp(`Starting tmux session .* with a first message of ${typedLength}`));
      assert.match(getLog(), /Failed to create tmux session: .*no space for a session/);
    });
  });

  it('tmux is not on the machine, or was killed: the error says so', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-notmux-'));
    const originalPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      await assert.rejects(tmuxOrThrowAsync('new-session', typed), { message: 'tmux new-session failed: tmux was not found' });
      fs.writeFileSync(path.join(binDir, 'tmux'), '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
      await assert.rejects(tmuxOrThrowAsync('new-session', typed), { message: 'tmux new-session failed: tmux was ended by SIGKILL' });
    } finally {
      process.env.PATH = originalPath;
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  describe('sent to OpenCode', () => {
    function createAdapter(): OpenCodeAdapter {
      const adapter = new OpenCodeAdapter();
      adapter['connectSse'] = () => {};
      adapter['fallbackRenameGraceMs'] = 0;
      adapter['sessions'].set(keyToString(key), createOpenCodeSessionFixture({ key, sessionId: 'ses_words', workDir: '/tmp/work', isModelInfoShown: true, isAutoNamePending: true }));
      return adapter;
    }

    async function waitForLog(part: string): Promise<void> {
      for (let turn = 0; turn < 200 && !getLog().includes(part); turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(getLog().includes(part), `«${part}» in: ${getLog()}`);
    }

    it('a message, the name its conversation gets from it and a name the person gave are not logged', async () => {
      openCodeServer.answerApiWith(({ method }) => (method === 'GET' ? { id: 'ses_words', title: 'New session - 2026-06-04T19:07:28.705Z' } : undefined));
      const adapter = createAdapter();
      adapter.sendInput(key, typed);
      await waitForLog('Fallback-renamed untitled session ses_words');
      assert.equal(await adapter.renameSession(key, typed), null);
      await waitForLog('Renamed session ses_words');
      assert.ok(getLog().includes(`[OpenCode] sendPromptAsync: ${typedLength}`), getLog());
      assertNoWords(getLog());
    });

    it('OpenCode refuses the message and repeats it in its answer (1.18): what is wrong is said, the words are cut, in the log and in the topic', async () => {
      const refusals = [
        { sent: JSON.stringify([typed]), at: '\n  at ["parts"][0]["text"]' },
        { sent: JSON.stringify({ type: 'text', text: `first line\n  at ["hunter2"]\n${typed}, got hunter2` }), at: '\n  at ["parts"][0]' },
        { sent: JSON.stringify(typed), at: '' },
      ];
      for (const { sent, at } of refusals) {
        logged = [];
        openCodeServer.answerApiWith(({ method }) => {
          if (method !== 'POST') return undefined;
          throw new OpenCodeApiFailure(400, JSON.stringify({ name: 'BadRequest', data: { message: `Expected string, got ${sent}${at}`, kind: 'Payload' } }));
        });
        const adapter = createAdapter();
        const told: string[] = [];
        adapter.on('error', (_key: unknown, error: Error) => told.push(error.message));
        adapter.sendInput(key, typed);
        await waitForLog('Failed to send message');
        assertNoWords(getLog());
        assertNoWords(told.join('\n'));
        assert.ok(told[0]?.includes(JSON.stringify(`Expected string${at}`)), `the reason is kept: ${told[0]}`);
      }
    });
  });

  it('what a terminal prints begins with the command that was typed: only its length is logged; an agent\'s answer as before', () => {
    const lines: string[] = [];
    const scope = { console: { log: (line: string) => lines.push(line) }, keyToString, terminalAdapterName: 'terminal', getThreadAdapterNameRaw: () => 'terminal' };
    const { handleAgentOutput } = createBotFunctions<'checkIsTerminalTopic' | 'handleAgentOutput', [typeof key, string]>(['checkIsTerminalTopic', 'handleAgentOutput'], scope);
    handleAgentOutput(key, `$ mysql -p${typed}`);
    scope.getThreadAdapterNameRaw = () => 'claude-json-stream';
    handleAgentOutput(key, 'The fix is in.');
    assert.deepEqual(lines, [`[Bot] output ${keyToString(key)} (${`$ mysql -p${typed}`.length})`, `[Bot] output ${keyToString(key)} (14): The fix is in....`]);
  });
});

it('no log call in the code prints a text a person typed or said: its length at most (TGC-162)', () => {
  /** What the code calls a person's text; printed whole or cut (`input.slice(…)`) it is a finding, `input.length` or `input.messageId` is not. */
  const personTextNames = new Set(['input', 'text', 'rawText', 'userText', 'promptText', 'prompt', 'transcript', 'args', 'title', 'snippet', 'reply', 'answer', 'caption']);
  const textCuts = new Set(['slice', 'trim', 'substring', 'toString', 'replace', 'split']);
  const sourceDir = path.join(__dirname, '..');
  const files = fs.readdirSync(sourceDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.startsWith('__tests__') && !file.startsWith('walkthrough') && !file.includes('node_modules'));
  assert.ok(files.length > 300, 'the whole source is read');

  const findings: string[] = [];
  let logCallCount = 0;
  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(sourceDir, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const checkIsPrintedText = (node: ts.Node): boolean => {
      if (!ts.isIdentifier(node) || !personTextNames.has(node.text)) return false;
      const { parent } = node;
      if (ts.isPropertyAccessExpression(parent)) return parent.expression === node && textCuts.has(parent.name.text);
      // The condition of `args ? … : ''` prints nothing.
      return !(ts.isConditionalExpression(parent) && parent.condition === node) && !ts.isPropertyAssignment(parent);
    };
    const visit = (node: ts.Node, logCall: ts.CallExpression | null): void => {
      const isLogCall = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText(source) === 'console';
      if (isLogCall) logCallCount += 1;
      if (logCall && checkIsPrintedText(node)) findings.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${logCall.getText(source).slice(0, 120)}`);
      ts.forEachChild(node, (child) => visit(child, isLogCall ? node : logCall));
    };
    visit(source, null);
  }
  assert.ok(logCallCount > 900, `the log calls are found: ${logCallCount}`);
  assert.deepEqual(findings, []);
});
