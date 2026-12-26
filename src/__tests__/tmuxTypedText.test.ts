/**
 * @description What a person writes arrives in the pane as they wrote it, in both backends that type into a tmux session. tmux reads the
 * text as an argument of its own first: one that begins with a dash was taken for its options and refused, and a semicolon at the end was
 * taken for the end of its command and dropped. A program in a pane of a REAL tmux writes down each line it gets, on a private server in a
 * folder of the test, ended at the end.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeCliAdapter } from '../adapters/claudeCliAdapter';
import { TerminalAdapter } from '../adapters/terminalAdapter';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { startAgentTmuxSession } from '../utils/tmuxExec';

const key = makeTelegramKey(-1001111111111, 167);
const socketName = 'typed-text';
const receiveTimeoutMs = 20_000;

const typedTexts = [
  'find t.sock -exec echo HIT {} \\;',
  '-secret',
  'hunter2;',
  '- fix the login',
  '--',
  ';',
  'echo a; echo b',
  'echo \\\\;',
];

describe('a text is typed into tmux as it was written', () => {
  let folder = '';
  const { TMUX_SOCKET_NAME: savedSocketName, TMUX_TMPDIR: savedSocketFolder } = process.env;
  let hasTmux = true;

  before(() => {
    try {
      execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    } catch {
      hasTmux = false;
      return;
    }
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-'));
    Object.assign(process.env, { TMUX_SOCKET_NAME: socketName, TMUX_TMPDIR: folder });
  });

  after(() => {
    if (!hasTmux) return;
    const socketPath = path.join(folder, `tmux-${process.getuid?.()}`, socketName);
    execFileSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    delete process.env.TMUX_SOCKET_NAME;
    delete process.env.TMUX_TMPDIR;
    if (savedSocketName !== undefined) process.env.TMUX_SOCKET_NAME = savedSocketName;
    if (savedSocketFolder !== undefined) process.env.TMUX_TMPDIR = savedSocketFolder;
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** A pane whose program writes down what it is given, line by line. */
  async function openRecorder(sessionName: string): Promise<() => string[]> {
    const recordPath = path.join(folder, `${sessionName}.txt`);
    await startAgentTmuxSession('new-session', '-d', '-s', sessionName, '-x', '200', '-y', '20', `cat > '${recordPath}'`);
    return () => (fs.existsSync(recordPath) ? fs.readFileSync(recordPath, 'utf8').split('\n').slice(0, -1) : []);
  }

  async function assertArrives(readLines: () => string[], sendInput: (text: string) => void): Promise<void> {
    typedTexts.forEach((text) => sendInput(text));
    sendInput('the end');
    const deadline = Date.now() + receiveTimeoutMs;
    while (!readLines().includes('the end') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(readLines(), [...typedTexts, 'the end']);
  }

  it('into a terminal topic\'s shell', async (t) => {
    if (!hasTmux) return t.skip('tmux is not installed');
    const readLines = await openRecorder('terminal');
    const terminal = new TerminalAdapter();
    terminal['sessions'].set(keyToString(key), terminal['createSession']({ key, workDir: folder, sessionName: 'terminal' }));
    await assertArrives(readLines, (text) => terminal.sendInput(key, text));
  });

  it('into the Claude that runs in tmux', async (t) => {
    if (!hasTmux) return t.skip('tmux is not installed');
    const readLines = await openRecorder('claude');
    const claude = new ClaudeCliAdapter();
    claude['sessions'].set(keyToString(key), claude['createSession']({
      key, workDir: folder, sessionName: 'claude', claudeSessionId: '00000000-0000-4000-8000-000000000000', configDir: null,
      isActive: true, handledAutoEnter: false, handledAutoAccept: false,
    }));
    await assertArrives(readLines, (text) => claude.sendInput(key, text));
  });

  it('and nothing else in the source types a text on its own', () => {
    const sourceFolder = path.join(__dirname, '..');
    const files = fs.readdirSync(sourceFolder, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.startsWith(path.basename(__dirname)));
    const byHand = /'send-keys'[^;]*'-l'/;
    assert.match("tmuxAsync('send-keys', '-t', getTmuxPaneTarget(name), '-l', input);", byHand, 'what it looks for');
    assert.deepEqual(files.filter((file) => byHand.test(fs.readFileSync(path.join(sourceFolder, file), 'utf8'))), [], 'use getTmuxTypedTextArgs');
  });
});
