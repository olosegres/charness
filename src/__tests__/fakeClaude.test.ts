/**
 * @description The fake `claude`'s entry (`jiraE2e/fakeClaude.ts`): a call that is not a session launch — `--version`,
 * `auth status` — is answered and logged without loading the agent (`fakeClaudeSession.ts`) or its MCP client. A bot asks
 * both at boot and before its launches; on a 4-CPU runner booting many instances at once, the full module load of every such
 * call made the version read time out and the sessions start without the bot's skills. The flows check what the answers say
 * (`telegramCommandsE2e.test.ts` › `/version`, `apiBilledAccountE2e.test.ts` › the auth status probe).
 *
 * And one rule of a session (`fakeClaudeSession.ts`) that no flow can hold, because there it is a race: a `pause-aware` turn makes way
 * for a message written while it works. What the bot does in that race is `taskPause.test.ts` › "a resume before the running turn read
 * the notice".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { fakeClaudePath } from './e2e/isolatedCharness';
import { fakeClaudeLogFileNames, fakeClaudeVersion, type FakeClaudeAnswer, type FakeClaudeTurn } from './jiraE2e/fakeClaudeContract';

const repoRoot = path.resolve(__dirname, '..', '..');
/** What only a session launch may load: the agent's module and the MCP SDK it talks to the bot with. */
const sessionOnlyModuleMarks = [`${path.sep}jiraE2e${path.sep}fakeClaudeSession.ts`, `${path.sep}@modelcontextprotocol${path.sep}`];
/** Preloaded into the fake: at exit it writes every CommonJS module the process loaded (tsx loads the TS ones that way). */
const loadedModulesRecorderSource = `process.on('exit', () => require('fs').writeFileSync(process.env.LOADED_MODULES_FILE, Object.keys(require.cache).join('\\n')));\n`;

let root = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-entry-'));
  fs.writeFileSync(path.join(root, 'recordLoadedModules.cjs'), loadedModulesRecorderSource);
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Run the fake as its launcher does (node + tsx), with `args`; its stdout and the modules it loaded. */
function runFakeClaude(args: string[]): { stdout: string; status: number | null; loadedModules: string[] } {
  const loadedModulesFile = path.join(root, `loaded-${args.join('-')}.txt`);
  const result = spawnSync(process.execPath, ['--require', path.join(root, 'recordLoadedModules.cjs'), '--import', 'tsx', fakeClaudePath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, FAKE_CLAUDE_LOG_DIR: root, FAKE_CLAUDE_STATE_DIR: root, LOADED_MODULES_FILE: loadedModulesFile },
  });
  assert.equal(result.stderr, '', 'nothing on stderr');
  return { stdout: result.stdout, status: result.status, loadedModules: fs.readFileSync(loadedModulesFile, 'utf8').split('\n') };
}

function assertNoSessionModules(loadedModules: string[], call: string): void {
  assert.ok(loadedModules.some((modulePath) => modulePath === fakeClaudePath), `${call}: the recorder saw the entry itself`);
  const sessionModules = loadedModules.filter((modulePath) => sessionOnlyModuleMarks.some((mark) => modulePath.includes(mark)));
  assert.deepEqual(sessionModules, [], `${call}: nothing of the session was loaded`);
}

test('`claude --version` prints the version line and loads nothing of the session', () => {
  const { stdout, status, loadedModules } = runFakeClaude(['--version']);
  assert.equal(stdout, `${fakeClaudeVersion}\n`);
  assert.equal(status, 0);
  assertNoSessionModules(loadedModules, '--version');
});

test('`claude auth status` answers (no sign-in known: the version line, exit 0) and loads nothing of the session', () => {
  const { stdout, status, loadedModules } = runFakeClaude(['auth', 'status', '--json']);
  assert.equal(stdout, `${fakeClaudeVersion}\n`);
  assert.equal(status, 0);
  assertNoSessionModules(loadedModules, 'auth status');
});

test('every call is still in the launches log, marked as no session launch', () => {
  const launches = fs.readFileSync(path.join(root, fakeClaudeLogFileNames.launches), 'utf8').split('\n').filter(Boolean)
    .map((line): { argv: string[]; isSessionLaunch: boolean } => JSON.parse(line));
  assert.deepEqual(launches.map(({ argv, isSessionLaunch }) => ({ argv, isSessionLaunch })), [
    { argv: ['--version'], isSessionLaunch: false },
    { argv: ['auth', 'status', '--json'], isSessionLaunch: false },
  ]);
});

/** A launch of the fake (node + tsx) and a turn, with room to spare on a loaded machine. */
const sessionStepTimeoutMs = 20_000;
const sessionStepPollMs = 25;
/** Longer than several tool calls of a `pause-aware` turn: a turn that ends by itself would have ended by then. */
const undisturbedWorkMs = 1_000;

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + sessionStepTimeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, sessionStepPollMs));
  }
}

test('a `pause-aware` turn with no pause notice works on until a message is written behind it, then that message gets its turn and the answer', async () => {
  const sessionDir = fs.mkdtempSync(path.join(root, 'session-'));
  const readRecords = <TRecord>(fileName: string): TRecord[] => {
    const filePath = path.join(sessionDir, fileName);
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map((line): TRecord => JSON.parse(line)) : [];
  };
  const session = spawn(
    process.execPath,
    ['--import', 'tsx', fakeClaudePath, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--session-id', randomUUID()],
    { cwd: repoRoot, env: { ...process.env, HOME: sessionDir, CLAUDE_CONFIG_DIR: sessionDir, FAKE_CLAUDE_LOG_DIR: sessionDir, FAKE_CLAUDE_STATE_DIR: sessionDir }, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = new Promise<void>((resolve) => { session.once('exit', () => resolve()); });
  let output = '';
  session.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  const countEndedTurns = (): number => output.split('\n').filter((line) => line.includes('"type":"result"')).length;
  const write = (content: string): void => { session.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`); };
  try {
    write('[Request req_paused01 · from: PROJ-2 assigned to you by Requester]\n[fake:pause-aware] Task PROJ-2');
    await waitUntil('its first turn', () => readRecords<FakeClaudeTurn>(fakeClaudeLogFileNames.turns).length === 1);
    await new Promise((resolve) => setTimeout(resolve, undisturbedWorkMs));
    assert.equal(countEndedTurns(), 0, 'nothing told it to stop: the turn still works');

    write('[Issue resumed · request req_paused01 is open]\nContinue the work where you left it.');
    await waitUntil('the answer of the message\'s own turn', () => readRecords<FakeClaudeAnswer>(fakeClaudeLogFileNames.answers).length === 1);
    await waitUntil('both turns ended', () => countEndedTurns() === 2);
    assert.deepEqual(readRecords<FakeClaudeTurn>(fakeClaudeLogFileNames.turns).map(({ requestId, turnCount }) => ({ requestId, turnCount })), [
      { requestId: 'req_paused01', turnCount: 1 },
      { requestId: 'req_paused01', turnCount: 2 },
    ]);
    assert.deepEqual(readRecords<FakeClaudeAnswer>(fakeClaudeLogFileNames.answers).map(({ requestId, kind }) => ({ requestId, kind })), [{ requestId: 'req_paused01', kind: 'final' }]);
  } finally {
    session.kill('SIGKILL');
    await exited;
  }
});
