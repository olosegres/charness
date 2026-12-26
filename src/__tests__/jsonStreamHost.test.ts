/**
 * @description Host layout + IO primitives for the json-stream external-process
 * transport (plan 2026-07-05-jsonstream-restart-isolation, S1).
 *
 * Load-bearing intent (per `.claude/rules/tests.md`):
 * - the wrapper script is asserted as a GOLDEN STRING — its `0<>` fd-0
 *   read-write FIFO hold, `env -u ANTHROPIC_API_KEY`, pid/exitcode capture and
 *   quoting are exactly the shape the P1 probe proved live; any drift here
 *   silently breaks restart isolation or billing;
 * - the FIFO write-open guard is exercised against a REAL fifo: `ENXIO → null`
 *   with no reader (a blocking open would hang the whole bot forever — the P1
 *   probe's first attempt did), and a usable fd once a `sh` child holds the
 *   fifo `0<>` exactly like the wrapper does;
 * - the tail state proves byte-exact restart offsets: resume from a persisted
 *   offset, truncation reseed, a multi-byte utf8 char split across reads, and
 *   a line-boundary offset that excludes the pending partial line (so a
 *   restarted tail re-reads the unprocessed remainder, nothing twice).
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { outsideCodeBlocks } from '../utils/codeBlocks';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  buildJsonStreamTmuxSessionName,
  checkIsJsonStreamHostOwned,
  checkIsPidAlive,
  resolveAdoptedTail,
  buildWrapperScript,
  parseWrapperScriptFlag,
  claudeEffortFlag,
  claudeModelFlag,
  readWrapperScriptConfigDir,
  readWrapperScriptLaunchedAtMs,
  readWrapperScriptLaunchFlags,
  readWrapperScriptAutoCompactWindow,
  createStdoutTailState,
  decodeStdoutTailChunk,
  getJsonStreamSessionPaths,
  getStdoutLineBoundaryOffset,
  getStdoutTailDecision,
  openFifoWriterNonBlocking,
  parseJsonStreamDirName,
  parseJsonStreamTmuxSessionName,
  readExitCodeFile,
  readPidFile,
  resolveJsonStreamRoot,
  resolveJsonStreamSessionDir,
  sweepOrphanJsonStreamDirs,
  waitForPidExit,
  waitForPidExitOrKill,
  wrapperCdFailExitCode,
  writeFifoText,
  FifoWriteError,
  fifoWriteStallTimeoutMs,
} from '../utils/jsonStreamHost';
import { parseClaudeConfigDirFromCommand } from '../utils/claudeProfiles';
import { claudeJsonStreamAdapterName, claudePerTurnAdapterName } from '../adapters/adapterNames';
import type { SessionKey } from '../sessionKey';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';

const key: SessionKey = makeTelegramKey(-1001111111111, 4242);

describe('json-stream host layout codecs', () => {
  it('session dir is DATA_DIR/jsonstream/<chatId>_<threadId> and parses back', () => {
    const dir = resolveJsonStreamSessionDir('/data/dir', key);
    assert.equal(dir, '/data/dir/jsonstream/-1001111111111_4242');
    assert.deepEqual(parseJsonStreamDirName('-1001111111111_4242'), key);
  });

  it('rejects foreign dir names (janitor must never sweep by a mis-parse)', () => {
    assert.equal(parseJsonStreamDirName('not-a-thread'), null);
    assert.equal(parseJsonStreamDirName('1e5_42'), null);
    assert.equal(parseJsonStreamDirName('123_'), null);
    assert.equal(parseJsonStreamDirName('123_-5'), null);
  });

  it('tmux name binds the cjson prefix and round-trips negative chat ids', () => {
    const name = buildJsonStreamTmuxSessionName(key);
    assert.equal(name, 'cjson--1001111111111-4242');
    assert.deepEqual(parseJsonStreamTmuxSessionName(name), key);
    // The scrape backend's names must never parse as ours (no adopt cross-talk).
    assert.equal(parseJsonStreamTmuxSessionName('claude--1001111111111-4242'), null);
  });
});

describe('which threads own a json-stream host dir (the orphan sweep keeps them)', () => {
  const sessionId = 'sess-owned';

  it('a live session in either lifecycle, or a persisted json-stream row with a conversation, owns it; anything else does not', () => {
    assert.equal(checkIsJsonStreamHostOwned({ isSessionActive: true, agent: undefined }), true, 'a live session');
    assert.equal(checkIsJsonStreamHostOwned({ isSessionActive: false, agent: { name: claudeJsonStreamAdapterName, claudeSessionId: sessionId } }), true);
    assert.equal(checkIsJsonStreamHostOwned({ isSessionActive: false, agent: { name: claudePerTurnAdapterName, claudeSessionId: sessionId } }), true, 'the per-turn row too: its process outlives a restart that came mid-turn');
    assert.equal(checkIsJsonStreamHostOwned({ isSessionActive: false, agent: { name: claudePerTurnAdapterName } }), false, 'no conversation to resume');
    assert.equal(checkIsJsonStreamHostOwned({ isSessionActive: false, agent: { name: 'opencode', claudeSessionId: sessionId } }), false, 'another backend');
    assert.equal(checkIsJsonStreamHostOwned({ isSessionActive: false, agent: undefined }), false, 'no thread row');
  });

  it('the sweep removes the dir of a thread nothing owns and leaves a per-turn thread\'s (a live process may be in it)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-sweep-'));
    try {
      const perTurnKey = makeTelegramKey(-100999777, 71);
      const orphanKey = makeTelegramKey(-100999777, 72);
      fs.mkdirSync(resolveJsonStreamSessionDir(dataDir, perTurnKey), { recursive: true });
      fs.mkdirSync(resolveJsonStreamSessionDir(dataDir, orphanKey), { recursive: true });
      const removed = await sweepOrphanJsonStreamDirs(resolveJsonStreamRoot(dataDir), (key) => checkIsJsonStreamHostOwned({
        isSessionActive: false,
        agent: key.thread === perTurnKey.thread ? { name: claudePerTurnAdapterName, claudeSessionId: sessionId } : undefined,
      }));
      assert.equal(removed, 1);
      assert.deepEqual(fs.readdirSync(resolveJsonStreamRoot(dataDir)), [path.basename(resolveJsonStreamSessionDir(dataDir, perTurnKey))]);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('buildWrapperScript', () => {
  it('produces the exact probe-proven wrapper shape (golden string)', () => {
    const paths = getJsonStreamSessionPaths('/data/dir/jsonstream/-100_1');
    const script = buildWrapperScript('/opt/bin/claude', ['-p', '--session-id', 'u-u-i-d'], "/work/my dir", paths);
    assert.equal(
      script,
      `#!/bin/sh
cd '/work/my dir' || exit ${wrapperCdFailExitCode}
case "\${ANTHROPIC_BASE_URL:-}" in ''|'https://api.anthropic.com'|'https://api.anthropic.com/'*) unset ANTHROPIC_API_KEY;; esac; case "\${ANTHROPIC_API_KEY:-}" in sk-ant-*) unset ANTHROPIC_API_KEY;; esac
env -u TELEGRAM_BOT_TOKEN -u OPENCODE_PASSWORD -u CHARNESS_HOT_RELOAD -u TELEGRAMCODE_HOT_RELOAD -u CHARNESS_OPENCODE_PROCESS_FILE -u TELEGRAMCODE_OPENCODE_PROCESS_FILE -u CHARNESS_STT_OWNER_PID -u CHARNESS_STT_OWNER_START_TOKEN -u CHARNESS_HOT_SUPERVISOR_PID 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1' '/opt/bin/claude' '-p' '--session-id' 'u-u-i-d' \\
  0<> '/data/dir/jsonstream/-100_1/stdin.fifo' >> '/data/dir/jsonstream/-100_1/stdout.jsonl' 2>> '/data/dir/jsonstream/-100_1/stderr.log' &
CHILD=$!
echo $CHILD > '/data/dir/jsonstream/-100_1/pid'
wait $CHILD
echo $? > '/data/dir/jsonstream/-100_1/exitcode'
`,
    );
  });
});

describe('buildWrapperScript with a Claude account profile', () => {
  it('adds CLAUDE_CONFIG_DIR to the env call only for a non-default profile, and the value reads back from the script', () => {
    const paths = getJsonStreamSessionPaths('/data/dir/jsonstream/-100_1');
    const defaultScript = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, null);
    assert.match(defaultScript, /^env -u TELEGRAM_BOT_TOKEN -u OPENCODE_PASSWORD -u CHARNESS_HOT_RELOAD -u TELEGRAMCODE_HOT_RELOAD -u CHARNESS_OPENCODE_PROCESS_FILE -u TELEGRAMCODE_OPENCODE_PROCESS_FILE -u CHARNESS_STT_OWNER_PID -u CHARNESS_STT_OWNER_START_TOKEN -u CHARNESS_HOT_SUPERVISOR_PID 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1' '\/opt\/bin\/claude' '-p' \\$/m);
    assert.equal(readWrapperScriptConfigDirFromText(defaultScript), null);

    const profileScript = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, "/data/dir/claude-profiles/it's-work");
    assert.match(profileScript, /^env (?:-u (?:CLAUDE_CODE|ANTHROPIC)_[A-Z_]+ )+-u TELEGRAM_BOT_TOKEN -u OPENCODE_PASSWORD -u CHARNESS_HOT_RELOAD -u TELEGRAMCODE_HOT_RELOAD -u CHARNESS_OPENCODE_PROCESS_FILE -u TELEGRAMCODE_OPENCODE_PROCESS_FILE -u CHARNESS_STT_OWNER_PID -u CHARNESS_STT_OWNER_START_TOKEN -u CHARNESS_HOT_SUPERVISOR_PID 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1' 'CLAUDE_CONFIG_DIR=\/data\/dir\/claude-profiles\/it'\\''s-work' '\/opt\/bin\/claude' '-p' \\$/m);
    // Which names those are, and what they do: `claudeSignInEnvironment.test.ts`.
    assert.match(profileScript, / -u ANTHROPIC_API_KEY /);
    assert.equal(readWrapperScriptConfigDirFromText(profileScript), "/data/dir/claude-profiles/it's-work");

    const trackerScript = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, { HOME: '/home/user' }, '/data/dir/claude-profiles/work');
    assert.match(trackerScript, /^env -i 'HOME=\/home\/user' 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1' 'CLAUDE_CONFIG_DIR=\/data\/dir\/claude-profiles\/work' '\/opt\/bin\/claude' '-p' \\$/m);
  });

  it('hands the process the time of its launch (the skills restore\'s hook reads it): in both env forms, after the account', () => {
    const paths = getJsonStreamSessionPaths('/data/dir/jsonstream/-100_1');
    const script = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, '/data/dir/claude-profiles/work', 1_797_339_087_525);
    assert.match(script, / 'CLAUDE_CONFIG_DIR=\/data\/dir\/claude-profiles\/work' 'CHARNESS_AGENT_LAUNCHED_AT_MS=1797339087525' '\/opt\/bin\/claude' '-p' \\$/m);
    const trackerScript = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, { HOME: '/home/user' }, null, 42);
    assert.match(trackerScript, /^env -i 'HOME=\/home\/user' 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1' 'CHARNESS_AGENT_LAUNCHED_AT_MS=42' '\/opt\/bin\/claude' '-p' \\$/m);
    assert.ok(!buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths).includes('CHARNESS_AGENT_LAUNCHED_AT_MS'), 'none without a time');
  });

  it('sets the conversation mark in both env forms (S3): every process the conversation starts — its workers too — inherits it', () => {
    const paths = getJsonStreamSessionPaths('/data/dir/jsonstream/-100_1');
    const script = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, '/data/dir/claude-profiles/work', 42, '0123456789abcdef');
    assert.match(script, / 'CHARNESS_AGENT_LAUNCHED_AT_MS=42' 'CHARNESS_CONVERSATION_ID=0123456789abcdef' '\/opt\/bin\/claude' '-p' \\$/m);
    const trackerScript = buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, { HOME: '/home/user' }, null, null, '0123456789abcdef');
    assert.match(trackerScript, /^env -i 'HOME=\/home\/user' 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1' 'CHARNESS_CONVERSATION_ID=0123456789abcdef' '\/opt\/bin\/claude' '-p' \\$/m);
    assert.ok(!buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths).includes('CHARNESS_CONVERSATION_ID'), 'none without a mark');
  });

  it('readWrapperScriptConfigDir reads a persisted wrapper and tolerates a missing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wrapper-'));
    try {
      const paths = getJsonStreamSessionPaths(dir);
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, '/data/dir/claude-profiles/work'));
      assert.equal(readWrapperScriptConfigDir(paths.wrapperFile), '/data/dir/claude-profiles/work');
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths));
      assert.equal(readWrapperScriptConfigDir(paths.wrapperFile), null);
      assert.equal(readWrapperScriptConfigDir(path.join(dir, 'absent.sh')), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the launch time a persisted wrapper hands claude', () => {
  it('reads back the time buildWrapperScript wrote, in either env form; none without one, for an unreadable script or a missing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wrapper-launched-'));
    try {
      const paths = getJsonStreamSessionPaths(dir);
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, null, '/data/dir/claude-profiles/work', 1_797_339_087_525));
      assert.equal(readWrapperScriptLaunchedAtMs(paths.wrapperFile), 1_797_339_087_525);
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths, { HOME: '/home/user' }, null, 42));
      assert.equal(readWrapperScriptLaunchedAtMs(paths.wrapperFile), 42);
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p'], '/work', paths));
      assert.equal(readWrapperScriptLaunchedAtMs(paths.wrapperFile), null, 'a wrapper written without a time');
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p', '--append-system-prompt', 'note CHARNESS_AGENT_LAUNCHED_AT_MS=7'], '/work', paths));
      assert.equal(readWrapperScriptLaunchedAtMs(paths.wrapperFile), null, 'text inside another argument is no assignment');
      assert.equal(readWrapperScriptLaunchedAtMs(path.join(dir, 'absent.sh')), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the model and effort a persisted wrapper starts claude with', () => {
  it('reads --model and --effort back from the script the bot wrote, in either account shape', () => {
    const paths = getJsonStreamSessionPaths('/data/dir/jsonstream/-100_1');
    const args = ['-p', '--model', 'sonnet', '--effort', 'xhigh', '--resume', 'abc'];
    const scripts = [
      buildWrapperScript('/opt/bin/claude', args, '/work', paths),
      buildWrapperScript('/opt/bin/claude', args, '/work', paths, null, '/data/dir/claude-profiles/work'),
      buildWrapperScript('/opt/bin/claude', args, '/work', paths, { HOME: '/home/user' }),
    ];
    for (const script of scripts) {
      assert.equal(parseWrapperScriptFlag(script, claudeEffortFlag), 'xhigh');
      assert.equal(parseWrapperScriptFlag(script, claudeModelFlag), 'sonnet');
    }
  });

  it('is null when the script lacks the flag (claude\'s own default), and a flag-looking value elsewhere is not one', () => {
    const paths = getJsonStreamSessionPaths('/data/dir/jsonstream/-100_1');
    const bare = buildWrapperScript('/opt/bin/claude', ['-p', '--resume', 'abc'], '/work', paths);
    assert.equal(parseWrapperScriptFlag(bare, claudeEffortFlag), null);
    assert.equal(parseWrapperScriptFlag(bare, claudeModelFlag), null);
    const quoted = buildWrapperScript('/opt/bin/claude', ['-p', '--append-system-prompt', "use '--effort' 'max' --model opus"], '/work', paths);
    assert.equal(parseWrapperScriptFlag(quoted, claudeEffortFlag), null);
    assert.equal(parseWrapperScriptFlag(quoted, claudeModelFlag), null);
  });

  it('readWrapperScriptLaunchFlags reads a persisted wrapper and tolerates a missing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wrapper-flags-'));
    try {
      const paths = getJsonStreamSessionPaths(dir);
      fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p', '--model', 'opus', '--effort', 'max'], '/work', paths));
      assert.deepEqual(readWrapperScriptLaunchFlags(paths.wrapperFile), { model: 'opus', effort: 'max' });
      assert.deepEqual(readWrapperScriptLaunchFlags(path.join(dir, 'absent.sh')), { model: null, effort: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the auto-compact window a persisted wrapper starts claude under', () => {
  it('is told by the name of its --settings file: a window, an older full-window file, a file with none; no --settings, inline settings or no script — unknown', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-wrapper-window-'));
    try {
      const paths = getJsonStreamSessionPaths(dir);
      const readWith = (args: string[]): ReturnType<typeof readWrapperScriptAutoCompactWindow> => {
        fs.writeFileSync(paths.wrapperFile, buildWrapperScript('/opt/bin/claude', ['-p', ...args, '--resume', 'abc'], '/work', paths, null, '/data/dir/claude-profiles/work'));
        return readWrapperScriptAutoCompactWindow(paths.wrapperFile);
      };
      assert.deepEqual(readWith(['--settings', '/data/dir/claude-launch-hooks-window-400000.json']), { isKnown: true, tokens: 400_000 });
      assert.deepEqual(readWith(['--settings', '/data/dir/claude-launch-hooks-full-compact-window.json']), { isKnown: true, tokens: 1_000_000 });
      assert.deepEqual(readWith(['--settings', '/data/dir/claude-launch-hooks.json']), { isKnown: true, tokens: null });
      assert.deepEqual(readWith([]), { isKnown: false });
      // A key profile whose file could not be written passes its settings inline, quotes and all: nothing to tell by.
      assert.deepEqual(readWith(['--settings', JSON.stringify({ hooks: { PreCompact: [{ hooks: [{ type: 'command', command: "printf '%s' x" }] }] }, autoCompactWindow: 400_000 })]), { isKnown: false });
      assert.deepEqual(readWrapperScriptAutoCompactWindow(path.join(dir, 'absent.sh')), { isKnown: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** The parser the adopt path applies to the persisted wrapper, run on an in-memory script. */
function readWrapperScriptConfigDirFromText(script: string): string | null {
  return parseClaudeConfigDirFromCommand(script);
}

describe('pid / exitcode file readers', () => {
  it('parse strict digits and return null for missing or garbage files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-pid-'));
    try {
      const pidFile = path.join(dir, 'pid');
      assert.equal(readPidFile(pidFile), null, 'missing file');
      fs.writeFileSync(pidFile, '12345\n');
      assert.equal(readPidFile(pidFile), 12345);
      fs.writeFileSync(pidFile, 'oops');
      assert.equal(readPidFile(pidFile), null, 'garbage content');
      const exitFile = path.join(dir, 'exitcode');
      fs.writeFileSync(exitFile, '0\n');
      assert.equal(readExitCodeFile(exitFile), 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('waitForPidExit', () => {
  const lingering: ChildProcess[] = [];

  after(() => {
    for (const child of lingering) if (child.exitCode === null) child.kill('SIGKILL');
  });

  it('resolves true once a running process has exited (and not before), at once for one that is gone', async () => {
    const child = spawn('sh', ['-c', 'sleep 0.4'], { stdio: 'ignore' });
    lingering.push(child);
    assert.ok(child.pid, 'the child started');
    const startedAt = Date.now();
    assert.equal(await waitForPidExit(child.pid, 5000), true);
    assert.ok(Date.now() - startedAt >= 300, 'it waited for the exit, not for the deadline');
    assert.equal(child.exitCode, 0);
    const gone = Date.now();
    assert.equal(await waitForPidExit(child.pid, 5000), true);
    assert.ok(Date.now() - gone < 200, 'a process that is already gone costs nothing');
  });

  it('resolves false at the deadline while the process still runs', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    lingering.push(child);
    assert.ok(child.pid);
    const startedAt = Date.now();
    assert.equal(await waitForPidExit(child.pid, 150), false);
    assert.ok(Date.now() - startedAt >= 100, 'it waited until the deadline');
    child.kill('SIGKILL');
  });
});

describe('waitForPidExitOrKill', () => {
  const lingering: ChildProcess[] = [];

  after(() => {
    for (const child of lingering) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  it('a process that leaves within the wait is \'exited\' and is not killed', async () => {
    const child = spawn('sh', ['-c', 'sleep 0.3'], { stdio: 'ignore' });
    lingering.push(child);
    assert.ok(child.pid);
    assert.equal(await waitForPidExitOrKill(child.pid, { exitTimeoutMs: 5000, killTimeoutMs: 1000 }), 'exited');
    assert.equal(child.signalCode, null, 'it left by itself');
  });

  it('a process still running at the deadline is killed (SIGKILL) and reported \'killed\' once it is gone', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    lingering.push(child);
    assert.ok(child.pid);
    const startedAt = Date.now();
    assert.equal(await waitForPidExitOrKill(child.pid, { exitTimeoutMs: 200, killTimeoutMs: 2000 }), 'killed');
    assert.ok(Date.now() - startedAt >= 150, 'it waited out the exit wait first');
    assert.equal(checkIsPidAlive(child.pid), false);
    assert.equal(child.signalCode, 'SIGKILL');
  });

  it('a process that survives the kill too is \'stuck\' — reported, never waited for forever', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    lingering.push(child);
    assert.ok(child.pid);
    const killed: number[] = [];
    assert.equal(await waitForPidExitOrKill(child.pid, { exitTimeoutMs: 100, killTimeoutMs: 100, kill: (pid) => { killed.push(pid); } }), 'stuck');
    assert.deepEqual(killed, [child.pid], 'the kill was tried once');
    child.kill('SIGKILL');
  });

  it('a process that is already gone is \'exited\' at once and nothing is killed', async () => {
    const child = spawn('true', [], { stdio: 'ignore' });
    assert.ok(child.pid);
    await new Promise((resolve) => child.once('exit', resolve));
    const killed: number[] = [];
    assert.equal(await waitForPidExitOrKill(child.pid, { exitTimeoutMs: 100, killTimeoutMs: 100, kill: (pid) => { killed.push(pid); } }), 'exited');
    assert.deepEqual(killed, []);
  });
});

describe('openFifoWriterNonBlocking (real fifo)', () => {
  let holder: ChildProcess | null = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstream-fifo-'));
  const fifoPath = path.join(dir, 'stdin.fifo');

  after(() => {
    if (holder && holder.exitCode === null) holder.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns null (never blocks) while nothing holds the read end', async () => {
    execFileSync('mkfifo', [fifoPath]);
    const fd = await openFifoWriterNonBlocking(fifoPath, 2);
    assert.equal(fd, null, 'ENXIO must persist into null, not a hang');
  });

  it('returns a writable fd once a sh child holds the fifo 0<> like the wrapper', async () => {
    // The wrapper's exact hold: a long-lived child with the fifo open RDWR on fd 0.
    holder = spawn('sh', ['-c', `exec sleep 30 0<> ${fifoPath}`], { stdio: 'ignore' });
    const fd = await openFifoWriterNonBlocking(fifoPath);
    assert.notEqual(fd, null, 'a held fifo must open non-blocking');
    if (fd === null) return;
    await writeFifoText(fd, '{"type":"user"}\n');
    fs.closeSync(fd);
    // Writer death must not kill the holder (the isolation property itself).
    assert.equal(holder.exitCode, null, 'holder survives the writer closing');
  });
});

describe('writeFifoText — waits for a slow reader, never gives up on one that takes bytes, and says how much it wrote', () => {
  /** A FIFO stand-in: each call takes what `takes` says (a number of bytes, or `EAGAIN`) — then the rest, once it runs out. */
  function createReader(takes: Array<number | 'EAGAIN' | 'EPIPE'>): { writeSync: (fd: number, buffer: Buffer, offset: number, length: number) => number; received: Buffer[] } {
    const received: Buffer[] = [];
    let call = 0;
    return {
      received,
      writeSync: (_fd, buffer, offset, length) => {
        const take = call < takes.length ? takes[call] : length;
        call += 1;
        if (take === 'EAGAIN' || take === 'EPIPE') throw Object.assign(new Error(`${take}: write`), { code: take });
        const count = Math.min(take, length);
        received.push(Buffer.from(buffer.subarray(offset, offset + count)));
        return count;
      },
    };
  }

  /** A clock that moves only when the write waits. */
  function createClock(): { now: () => number; sleep: (ms: number) => Promise<void>; waits: number[] } {
    let nowMs = 0;
    const waits: number[] = [];
    return {
      now: () => nowMs,
      sleep: async (ms) => {
        waits.push(ms);
        nowMs += ms;
      },
      waits,
    };
  }

  it('a CLI still starting (a full buffer for 20 s — four times the old 5 s budget) gets the whole frame once it reads', async () => {
    const clock = createClock();
    // 20 s of EAGAIN at the capped one-second wait, then the reader drains.
    const reader = createReader([...Array.from({ length: 26 }, (): 'EAGAIN' => 'EAGAIN')]);
    await writeFifoText(7, '{"type":"user"}\n', { writeSync: reader.writeSync, sleep: clock.sleep, now: clock.now });
    assert.equal(Buffer.concat(reader.received).toString('utf8'), '{"type":"user"}\n');
    assert.ok(clock.now() >= 20_000, `it waited ${clock.now()} ms`);
    assert.deepEqual(clock.waits.slice(0, 6), [50, 100, 200, 400, 800, 1000], 'the wait doubles, up to a second');
  });

  it('a reader that takes NOTHING for the stall budget fails it — nothing written, so the stream is intact and the frame can be sent again', async () => {
    const clock = createClock();
    const reader = createReader(Array.from({ length: 1000 }, (): 'EAGAIN' => 'EAGAIN'));
    const failure = await writeFifoText(7, 'frame\n', { writeSync: reader.writeSync, sleep: clock.sleep, now: clock.now }).catch((e: unknown) => e);
    assert.ok(failure instanceof FifoWriteError, String(failure));
    assert.equal(failure.writtenBytes, 0);
    assert.equal(failure.isTorn, false);
    assert.match(failure.message, /^EAGAIN: the reader took nothing for 120 s \(0 of 6 bytes written\)$/);
    assert.ok(clock.now() >= fifoWriteStallTimeoutMs && clock.now() < fifoWriteStallTimeoutMs + 2000, `gave up at ${clock.now()} ms`);
  });

  it('every byte the reader takes starts the stall clock again: a slow reader is waited for past the budget, the frame lands whole', async () => {
    const clock = createClock();
    // A byte, then 100 s of EAGAIN (under the 120 s budget), five times over: 500 s in all, never a stall of 120 s.
    const stall = Array.from({ length: 101 }, (): 'EAGAIN' => 'EAGAIN');
    const reader = createReader([1, ...stall, 1, ...stall, 1, ...stall, 1, ...stall, 1, ...stall]);
    await writeFifoText(7, 'abcdefgh', { writeSync: reader.writeSync, sleep: clock.sleep, now: clock.now });
    assert.equal(Buffer.concat(reader.received).toString('utf8'), 'abcdefgh');
    assert.ok(clock.now() > 400_000, `it waited ${clock.now()} ms`);
  });

  it('a reader that stops mid-frame for the whole budget leaves the frame TORN, and the error says how much it holds', async () => {
    const clock = createClock();
    const reader = createReader([4, ...Array.from({ length: 1000 }, (): 'EAGAIN' => 'EAGAIN')]);
    const failure = await writeFifoText(7, 'abcdefgh', { writeSync: reader.writeSync, sleep: clock.sleep, now: clock.now }).catch((e: unknown) => e);
    assert.ok(failure instanceof FifoWriteError);
    assert.equal(failure.writtenBytes, 4);
    assert.equal(failure.totalBytes, 8);
    assert.equal(failure.isTorn, true);
  });

  it('the caller abandons the wait (the process is being stopped): it ends at the next wait, without the budget', async () => {
    const clock = createClock();
    let isStopping = false;
    const reader = createReader(['EAGAIN', 'EAGAIN', 'EAGAIN']);
    const write = writeFifoText(7, 'frame\n', {
      writeSync: reader.writeSync,
      sleep: async (ms) => {
        await clock.sleep(ms);
        isStopping = true;
      },
      now: clock.now,
      checkIsAbandoned: () => isStopping,
    });
    const failure = await write.catch((e: unknown) => e);
    assert.ok(failure instanceof FifoWriteError);
    assert.match(failure.message, /abandoned/);
    assert.equal(clock.waits.length, 1, 'one wait, then the abandon');
  });

  it('anything but EAGAIN (a reader that is gone) fails at once, with no wait', async () => {
    const clock = createClock();
    const reader = createReader(['EPIPE']);
    const failure = await writeFifoText(7, 'frame\n', { writeSync: reader.writeSync, sleep: clock.sleep, now: clock.now }).catch((e: unknown) => e);
    assert.ok(failure instanceof FifoWriteError);
    assert.match(failure.message, /^EPIPE: write \(0 of 6 bytes written\)$/);
    assert.deepEqual(clock.waits, []);
  });
});

describe('resolveAdoptedTail — where an adopt resumes, and the background tasks in force there', () => {
  it('a trusted record (same session) restores its offset AND its background-task list', () => {
    assert.deepEqual(
      resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 120, backgroundTaskIds: ['b1', 'a2'] }, 'sess-1', 500),
      { startOffset: 120, backgroundTasks: [{ taskId: 'b1', description: '' }, { taskId: 'a2', description: '' }], isTurnInFlight: false, outstandingToolUseIds: [], claudeCodeVersion: null, reportedModel: null, notificationTurnPendingSinceMs: null, lastTurnEndedAtMs: null, scheduledJobs: [], isConfigDirSwitchPending: false, isAnswerEmittedInTurn: false, answerCodeBlock: outsideCodeBlocks },
    );
  });

  it('a record of another session (or none) seeds to EOF with no tasks — no backlog flood, no inherited list', () => {
    assert.deepEqual(resolveAdoptedTail({ sessionId: 'other', offsetBytes: 120, backgroundTaskIds: ['b1'] }, 'sess-1', 500), { startOffset: 500, backgroundTasks: [], isTurnInFlight: false, outstandingToolUseIds: [], claudeCodeVersion: null, reportedModel: null, notificationTurnPendingSinceMs: null, lastTurnEndedAtMs: null, scheduledJobs: [], isConfigDirSwitchPending: false, isAnswerEmittedInTurn: false, answerCodeBlock: outsideCodeBlocks });
    assert.deepEqual(resolveAdoptedTail(null, 'sess-1', 500), { startOffset: 500, backgroundTasks: [], isTurnInFlight: false, outstandingToolUseIds: [], claudeCodeVersion: null, reportedModel: null, notificationTurnPendingSinceMs: null, lastTurnEndedAtMs: null, scheduledJobs: [], isConfigDirSwitchPending: false, isAnswerEmittedInTurn: false, answerCodeBlock: outsideCodeBlocks });
  });

  it('restores the CLI version of a trusted record (the auto-stop gate, L-D10); a foreign or older record has none', () => {
    assert.equal(resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 1, claudeCodeVersion: '2.1.287' }, 'sess-1', 5).claudeCodeVersion, '2.1.287');
    assert.equal(resolveAdoptedTail({ sessionId: 'other', offsetBytes: 1, claudeCodeVersion: '2.1.287' }, 'sess-1', 5).claudeCodeVersion, null);
    assert.equal(resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 1 }, 'sess-1', 5).claudeCodeVersion, null);
  });

  it('restores the model the process answered with from a trusted record; a foreign or older record has none', () => {
    assert.equal(resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 1, reportedModel: 'claude-opus-4-8' }, 'sess-1', 5).reportedModel, 'claude-opus-4-8');
    assert.equal(resolveAdoptedTail({ sessionId: 'other', offsetBytes: 1, reportedModel: 'claude-opus-4-8' }, 'sess-1', 5).reportedModel, null);
    assert.equal(resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 1 }, 'sess-1', 5).reportedModel, null);
  });

  it('restores the turn in flight and its outstanding tools from a trusted record; a foreign record never implies a turn', () => {
    const trusted = resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 120, isTurnInFlight: true, outstandingToolUseIds: ['toolu_1'] }, 'sess-1', 500);
    assert.equal(trusted.isTurnInFlight, true);
    assert.deepEqual(trusted.outstandingToolUseIds, ['toolu_1'], 'the tool in flight rides along: it vetoes the busy-idle watchdog');
    const foreign = resolveAdoptedTail({ sessionId: 'other', offsetBytes: 120, isTurnInFlight: true, outstandingToolUseIds: ['toolu_1'] }, 'sess-1', 500);
    assert.equal(foreign.isTurnInFlight, false);
    assert.deepEqual(foreign.outstandingToolUseIds, []);
  });

  it('restores whether answer text of the turn in flight was emitted: only for a turn in flight, a record without the flag reads as emitted, a foreign record as not', () => {
    const resolve = (record: Parameters<typeof resolveAdoptedTail>[0]): boolean => resolveAdoptedTail(record, 'sess-1', 500).isAnswerEmittedInTurn;
    assert.equal(resolve({ sessionId: 'sess-1', offsetBytes: 1, isTurnInFlight: true, isAnswerEmittedInTurn: true }), true);
    assert.equal(resolve({ sessionId: 'sess-1', offsetBytes: 1, isTurnInFlight: true, isAnswerEmittedInTurn: false }), false, 'nothing emitted: the replay holds the whole turn');
    assert.equal(resolve({ sessionId: 'sess-1', offsetBytes: 1, isTurnInFlight: true }), true, 'a record from before the flag: the safe side');
    assert.equal(resolve({ sessionId: 'sess-1', offsetBytes: 1, isAnswerEmittedInTurn: true }), false, 'no turn in flight: there is no cursor to distrust');
    assert.equal(resolve({ sessionId: 'other', offsetBytes: 1, isTurnInFlight: true, isAnswerEmittedInTurn: true }), false, 'a foreign record implies nothing');
  });

  it('restores the code block the answer goes on in from a trusted record; a foreign record or one without it stands outside of any', () => {
    const openCodeBlock = { isInBlock: true, lineInProgress: '' };
    assert.deepEqual(resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 1, openCodeBlock }, 'sess-1', 5).answerCodeBlock, openCodeBlock);
    assert.deepEqual(resolveAdoptedTail({ sessionId: 'other', offsetBytes: 1, openCodeBlock }, 'sess-1', 5).answerCodeBlock, outsideCodeBlocks);
  });

  it('clamps the offset to the file size; a record written before the list was tracked reads as no tasks', () => {
    assert.deepEqual(resolveAdoptedTail({ sessionId: 'sess-1', offsetBytes: 900 }, 'sess-1', 500), { startOffset: 500, backgroundTasks: [], isTurnInFlight: false, outstandingToolUseIds: [], claudeCodeVersion: null, reportedModel: null, notificationTurnPendingSinceMs: null, lastTurnEndedAtMs: null, scheduledJobs: [], isConfigDirSwitchPending: false, isAnswerEmittedInTurn: false, answerCodeBlock: outsideCodeBlocks });
  });
});

describe('stdout tail state', () => {
  it('resumes from a persisted offset: reads exactly [offset..size)', () => {
    const state = createStdoutTailState(50);
    assert.deepEqual(getStdoutTailDecision(state, 50), { kind: 'none' });
    assert.deepEqual(getStdoutTailDecision(state, 90), { kind: 'read', startOffset: 50, endOffset: 90 });
    // The decision does not advance offsets — decoding by ACTUAL bytes does.
    assert.deepEqual(getStdoutTailDecision(state, 90), { kind: 'read', startOffset: 50, endOffset: 90 });
  });

  it('reseeds to the new EOF when the file shrank below the consumed offset', () => {
    const state = createStdoutTailState(100);
    assert.deepEqual(getStdoutTailDecision(state, 40), { kind: 'reseed' });
    assert.equal(state.consumedBytes, 40);
    assert.deepEqual(getStdoutTailDecision(state, 40), { kind: 'none' });
  });

  it('re-pairs a multi-byte utf8 char split across two reads', () => {
    const full = Buffer.from('{"t":"привет"}\n', 'utf8');
    // Split INSIDE a Cyrillic character (each is 2 bytes; ASCII prefix is 6).
    const splitAt = 7;
    const state = createStdoutTailState(0);
    const first = decodeStdoutTailChunk(state, full.subarray(0, splitAt));
    const second = decodeStdoutTailChunk(state, full.subarray(splitAt));
    assert.equal(first + second, full.toString('utf8'), 'no replacement chars at the seam');
    assert.equal(state.consumedBytes, full.length);
    assert.equal(state.decoderRetainedBytes, 0, 'nothing retained once the char completed');
  });

  it('line-boundary offset excludes the pending partial line AND retained utf8 bytes', () => {
    const line = '{"a":1}\n';
    const partial = '{"b":"д'; // ends mid-value; the 'д' is 2 bytes
    const chunk = Buffer.from(line + partial, 'utf8');
    // Cut one byte into the trailing 'д' so the decoder retains it.
    const state = createStdoutTailState(0);
    const text = decodeStdoutTailChunk(state, chunk.subarray(0, chunk.length - 1));
    assert.equal(state.decoderRetainedBytes, 1, 'the split char byte is retained');
    // The caller's line reader would hold everything after the last newline.
    const pending = text.slice(text.indexOf('\n') + 1);
    assert.equal(
      getStdoutLineBoundaryOffset(state, Buffer.byteLength(pending, 'utf8')),
      Buffer.byteLength(line, 'utf8'),
      'persisted offset lands exactly on the line boundary',
    );
  });
});
