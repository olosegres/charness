/**
 * @description The count of S3 (`accountLoad/`): which processes are workers and how each counts ONCE (`workerProcesses.ts`, `/proc`
 * fixtures), the places per account and the workers per conversation with the asker's exclusions (`occupancy.ts`), the reservations —
 * who uses one up, the `replaces` stand-in — (`reservations.ts`), the snapshot the CLI counts from (`snapshot.ts`) and the conversation
 * mark (`conversationMark.ts`). The rank with places is `claudeUsagePlaces.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { conversationMarkEnvName, getConversationMark, readConversationMark } from '../accountLoad/conversationMark';
import { countOccupancy, type OccupancyItems } from '../accountLoad/occupancy';
import { createReservationBook, planReservationUseUp, type WorkerReservation } from '../accountLoad/reservations';
import { accountLoadSnapshotFreshMs, getAccountLoadSnapshotPath, parseAccountLoadSnapshot, readAccountLoadSnapshot } from '../accountLoad/snapshot';
import {
  groupWorkerProcesses,
  parseProcEnviron,
  parseProcStatParentPid,
  readProcWorkerCandidates,
  readWorkerCommand,
  type ProcProcess,
  type WorkerProcessView,
} from '../accountLoad/workerProcesses';

const markX = getConversationMark('telegram:-1001111111111:7');
const markY = getConversationMark('jira:PROJ:PROJ-2');

function proc(pid: number, ppid: number, argv: string[], env: Record<string, string> | null = {}): ProcProcess {
  return { pid, ppid, argv, env };
}

function group(processes: ProcProcess[], botSessionIds: string[] = []): WorkerProcessView[] {
  return groupWorkerProcesses({
    processes,
    isBotProcess: (_process, command) => command.sessionId !== null && botSessionIds.includes(command.sessionId),
    resolveAccount: (configDir) => (configDir === null ? 'default' : path.basename(configDir)),
  });
}

describe('conversation mark', () => {
  it('is 16 hex characters of the key, stable, distinct per conversation, and read back only when well formed', () => {
    assert.match(markX, /^[0-9a-f]{16}$/);
    assert.equal(getConversationMark('telegram:-1001111111111:7'), markX);
    assert.notEqual(markX, markY);
    assert.equal(readConversationMark({ [conversationMarkEnvName]: markX }), markX);
    assert.equal(readConversationMark({ [conversationMarkEnvName]: 'telegram:1:2' }), null);
    assert.equal(readConversationMark({}), null);
  });
});

describe('readWorkerCommand', () => {
  it('a worker is `claude` in print mode or `opencode run` — never a shell, an interactive claude, `claude auth status` or `opencode serve`', () => {
    assert.deepEqual(readWorkerCommand(['claude', '-p', '--session-id', 'u-1', '--model', 'opus']), { kind: 'claude', sessionId: 'u-1' });
    assert.deepEqual(readWorkerCommand(['/usr/bin/claude', '--print', '-r', 'u-2']), { kind: 'claude', sessionId: 'u-2' });
    assert.deepEqual(readWorkerCommand(['claude', '-p', '--resume=u-3']), { kind: 'claude', sessionId: 'u-3' });
    assert.deepEqual(readWorkerCommand(['claude', '-p', '--continue']), { kind: 'claude', sessionId: null });
    assert.deepEqual(readWorkerCommand(['node', '--max-old-space-size=4096', '/lib/node_modules/@anthropic-ai/claude-code/cli.js', '-p']), { kind: 'claude', sessionId: null }, 'a `node` running Claude Code');
    assert.deepEqual(readWorkerCommand(['opencode', 'run', '-s', 'ses_x', 'go on']), { kind: 'opencode', sessionId: 'ses_x' });
    assert.deepEqual(readWorkerCommand(['node', '/lib/node_modules/opencode-ai/bin/opencode', 'run', '--session', 'ses_y']), { kind: 'opencode', sessionId: 'ses_y' }, 'the npm launcher');
    assert.deepEqual(readWorkerCommand(['/x/.opencode', 'run', 'task']), { kind: 'opencode', sessionId: null }, 'the native child, no session yet');
    assert.equal(readWorkerCommand(['bash', '-c', 'claude -p --session-id u-1']), null);
    assert.equal(readWorkerCommand(['claude']), null);
    assert.equal(readWorkerCommand(['claude', 'auth', 'status']), null);
    assert.equal(readWorkerCommand(['opencode', 'serve', '--port', '4096']), null);
    assert.equal(readWorkerCommand(['node', '/srv/app.js', '-p']), null);
  });

  it('a json-stream conversation is never a worker, this bot\'s or another instance\'s; a `claude.mjs` launcher is Claude Code', () => {
    assert.equal(readWorkerCommand(['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json']), null);
    assert.equal(readWorkerCommand(['node', '/lib/node_modules/@anthropic-ai/claude-code/cli.js', '-p', '--input-format=stream-json']), null);
    assert.deepEqual(readWorkerCommand(['claude', '-p', '--output-format', 'stream-json', '--session-id', 'u-4']), { kind: 'claude', sessionId: 'u-4' }, 'a worker streams its OUTPUT');
    assert.deepEqual(readWorkerCommand(['node', '/home/user/bin/claude.mjs', '--print']), { kind: 'claude', sessionId: null });
    assert.deepEqual(readWorkerCommand(['bun', '/home/user/.bun/bin/opencode', 'run', '--auto']), { kind: 'opencode', sessionId: null });
    assert.equal(readWorkerCommand(['/usr/bin/claudex', '-p']), null);
  });
});

describe('groupWorkerProcesses', () => {
  it('one worker counts once: the npm launcher and its native child, a node Claude Code under its launcher, two processes of one session', () => {
    const marked = { [conversationMarkEnvName]: markX };
    const workers = group([
      proc(10, 1, ['bash', '-c', 'claude -p --session-id u-1'], marked),
      proc(11, 10, ['claude', '-p', '--session-id', 'u-1'], { ...marked, CLAUDE_CONFIG_DIR: '/data/profiles/work' }),
      proc(20, 1, ['node', '/lib/node_modules/opencode-ai/bin/opencode', 'run', 'task'], marked),
      proc(21, 20, ['/lib/node_modules/opencode-ai/bin/.opencode', 'run', 'task'], marked),
      proc(30, 1, ['claude', '-p', '-r', 'u-3'], null),
      proc(31, 1, ['claude', '-p', '--resume', 'u-3'], null),
      proc(40, 1, ['opencode', 'run', 'a'], null),
      proc(41, 40, ['opencode', 'run', 'a'], null),
    ]);
    assert.deepEqual(workers, [
      { id: 'u-1', pid: 11, kind: 'claude', mark: markX, account: 'work' },
      { id: 'pid:20', pid: 20, kind: 'opencode', mark: markX, account: null },
      { id: 'u-3', pid: 30, kind: 'claude', mark: null, account: 'default' },
      { id: 'pid:40', pid: 40, kind: 'opencode', mark: null, account: null },
    ]);
  });

  it('a sub-worker with another mark, or started through a shell, counts on its own; the bot\'s own conversations count nothing', () => {
    const workers = group([
      proc(10, 1, ['claude', '-p', '--session-id', 'u-1'], { [conversationMarkEnvName]: markX }),
      proc(11, 10, ['claude', '-p', '--session-id', 'u-2'], { [conversationMarkEnvName]: markY }),
      proc(12, 10, ['opencode', 'run', 'x'], { [conversationMarkEnvName]: markX }),
      proc(50, 1, ['claude', '-p', '--resume', 'bot-session'], { [conversationMarkEnvName]: markX }),
    ], ['bot-session']);
    assert.deepEqual(workers.map((worker) => worker.id), ['u-1', 'u-2', 'pid:12']);
  });

  it('a claude worker with no `CLAUDE_CONFIG_DIR` runs on the account of ITS home folder: one under another home is not on the bot\'s default account', () => {
    const workers = groupWorkerProcesses({
      processes: [
        proc(10, 1, ['claude', '-p', '--session-id', 'own-home'], { HOME: '/home/user' }),
        proc(11, 1, ['claude', '-p', '--session-id', 'other-home'], { HOME: '/home/other' }),
        proc(12, 1, ['claude', '-p', '--session-id', 'named'], { HOME: '/home/other', CLAUDE_CONFIG_DIR: '/data/profiles/work' }),
        proc(13, 1, ['claude', '-p', '--session-id', 'no-home'], {}),
        proc(14, 1, ['claude', '-p', '--session-id', 'unreadable'], null),
      ],
      isBotProcess: () => false,
      // As the bot resolves it: unset or its own `~/.claude` = the default account, a profile folder = its id, anything else none.
      resolveAccount: (configDir) => (configDir === null || configDir === '/home/user/.claude' ? 'default' : configDir === '/data/profiles/work' ? 'work' : null),
    });
    assert.deepEqual(workers.map(({ id, account }) => [id, account]), [['own-home', 'default'], ['other-home', null], ['named', 'work'], ['no-home', 'default'], ['unreadable', 'default']]);
  });
});

describe('/proc reading', () => {
  it('reads the parent pid past a command name with spaces and parentheses, and only the variables of the environment the count needs', () => {
    assert.equal(parseProcStatParentPid('123 (claude (x) y) S 77 123 123 0'), 77);
    assert.deepEqual(parseProcEnviron(`PATH=/bin\0HOME=/home/user\0CLAUDE_CONFIG_DIR=/p/work\0${conversationMarkEnvName}=${markX}\0SECRET=x\0`), { HOME: '/home/user', CLAUDE_CONFIG_DIR: '/p/work', [conversationMarkEnvName]: markX });
  });

  it('lists the worker candidates of a /proc tree with their parent and environment; a missing root lists nothing (null)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
    try {
      const write = (pid: number, argv: string[], ppid: number, env: string): void => {
        fs.mkdirSync(path.join(root, String(pid)));
        fs.writeFileSync(path.join(root, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
        fs.writeFileSync(path.join(root, String(pid), 'stat'), `${pid} (x) S ${ppid} 0 0`);
        fs.writeFileSync(path.join(root, String(pid), 'environ'), env);
      };
      write(100, ['claude', '-p', '--session-id', 'u-1'], 1, `${conversationMarkEnvName}=${markX}\0`);
      write(101, ['bash', '-c', 'claude -p'], 1, '');
      fs.mkdirSync(path.join(root, 'self'));
      assert.deepEqual(readProcWorkerCandidates({ procRoot: root }), [
        { pid: 100, ppid: 1, argv: ['claude', '-p', '--session-id', 'u-1'], env: { [conversationMarkEnvName]: markX } },
      ]);
      assert.equal(readProcWorkerCandidates({ procRoot: path.join(root, 'absent') }), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('countOccupancy', () => {
  const items: OccupancyItems = {
    turns: [{ account: 'a' }, { account: 'a' }],
    workers: [{ id: 'w1', mark: markX, account: 'a' }, { id: 'w2', mark: markX, account: 'b' }, { id: 'w3', mark: null, account: 'b' }, { id: 'pid:9', mark: markX, account: null }],
    reservations: [{ account: 'b', mark: markY, replaces: null }],
  };

  it('places = running turns + claude workers + reservations per account; workers = marked workers + owned reservations', () => {
    const occupancy = countOccupancy(items);
    assert.deepEqual([...occupancy.placesByAccount].sort(), [['a', 3], ['b', 3]]);
    assert.deepEqual([...occupancy.workersByMark].sort(), [[markX, 3], [markY, 1]].sort());
  });

  it('the asker\'s own running turn is left out of its account (once), and the resumed worker with a reservation that replaces it', () => {
    const asked = countOccupancy({ ...items, reservations: [...items.reservations, { account: 'a', mark: markX, replaces: 'w1' }] }, { askerTurnAccount: 'a', resumeSessionId: 'w1' });
    assert.equal(asked.placesByAccount.get('a'), 1, 'one turn left out, w1 and the reservation replacing it left out');
    assert.equal(asked.workersByMark.get(markX), 2);
  });

  it('a reservation that replaces a listed worker stands in only where that worker does not count already', () => {
    const resumeOnSame = countOccupancy({ turns: [], workers: [{ id: 'w1', mark: markX, account: 'a' }], reservations: [{ account: 'a', mark: markX, replaces: 'w1' }] });
    assert.equal(resumeOnSame.placesByAccount.get('a'), 1);
    assert.equal(resumeOnSame.workersByMark.get(markX), 1, 'the old process while listed, never the reservation beside it');
    const resumeMoving = countOccupancy({ turns: [], workers: [{ id: 'w1', mark: markX, account: 'a' }], reservations: [{ account: 'b', mark: markX, replaces: 'w1' }] });
    assert.equal(resumeMoving.placesByAccount.get('b'), 1, 'a resume that moves holds the new account\'s place at once');
    assert.equal(resumeMoving.placesByAccount.get('a'), 1, 'while the old process still holds the old one');
    assert.equal(resumeMoving.workersByMark.get(markX), 1);
    const oldGone = countOccupancy({ turns: [], workers: [], reservations: [{ account: 'b', mark: markX, replaces: 'w1' }] });
    assert.equal(oldGone.workersByMark.get(markX), 1, 'once the old process is gone, the reservation counts');
  });
});

describe('reservations', () => {
  const worker = (id: string, pid: number, mark: string | null, account: string | null): WorkerProcessView => ({ id, pid, kind: 'claude', mark, account });
  const reservation = (id: number, fields: Partial<WorkerReservation>): WorkerReservation => ({ id, account: 'a', mark: markX, replaces: null, knownWorkers: [], expiresAtMs: 1e15, ...fields });

  it('the owner\'s first new marked worker uses its reservation up, on any account; another conversation\'s worker never does', () => {
    const plan = planReservationUseUp({ reservations: [reservation(1, {})], workers: [worker('y1', 5, markY, 'a'), worker('x1', 6, markX, 'b')], usedWorkerKeys: new Set() });
    assert.deepEqual(plan.usedReservationIds, [1]);
    assert.deepEqual(plan.workerKeys, ['x1#6']);
  });

  it('a resume\'s reservation is used up by the NEW process of its session (same id, new pid), first; a known one never fits', () => {
    const known = [{ id: 'w1', pid: 10 }];
    const reservations = [reservation(1, { knownWorkers: known }), reservation(2, { replaces: 'w1', knownWorkers: known })];
    assert.deepEqual(planReservationUseUp({ reservations, workers: [worker('w1', 10, markX, 'a')], usedWorkerKeys: new Set() }).usedReservationIds, [], 'the old process was listed at both asks');
    const plan = planReservationUseUp({ reservations, workers: [worker('w1', 11, markX, 'a')], usedWorkerKeys: new Set() });
    assert.deepEqual(plan.usedReservationIds, [2], 'the one that replaces its id first, not the older one');
  });

  it('no owner: any new claude worker on its account; each worker uses up one at most', () => {
    const reservations = [reservation(1, { mark: null }), reservation(2, { mark: null })];
    const plan = planReservationUseUp({ reservations, workers: [worker('u', 3, null, 'a')], usedWorkerKeys: new Set() });
    assert.deepEqual(plan.usedReservationIds, [1]);
  });

  it('the book lapses a reservation after its time and keeps a worker from using up two over time', () => {
    const book = createReservationBook(1000);
    book.add({ account: 'a', mark: markX, replaces: null, knownWorkers: [] }, 0);
    book.add({ account: 'a', mark: markX, replaces: null, knownWorkers: [] }, 0);
    assert.equal(book.useUp([worker('x1', 6, markX, 'a')], 10), 1);
    assert.equal(book.useUp([worker('x1', 6, markX, 'a')], 20), 0, 'the same worker on the next read uses up nothing more');
    assert.equal(book.list(500).reservations.length, 1);
    assert.deepEqual(book.list(1000), { reservations: [], lapsedCount: 1 });
  });
});

describe('snapshot', () => {
  it('a fresh snapshot is read back item by item; a stale one names its instant; a missing or broken one reads as missing', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-load-'));
    try {
      const nowMs = Date.parse('2026-12-21T10:00:00Z');
      const snapshot = { at: new Date(nowMs - 5000).toISOString(), maxPerAccount: 3, maxWorkersPerConversation: 2, turns: [{ account: 'a' }], workers: [{ id: 'w', mark: markX, account: 'a' }], reservations: [{ account: null, mark: markX, replaces: 'ses_x' }] };
      assert.deepEqual(readAccountLoadSnapshot(dataDir, nowMs), { kind: 'missing' });
      fs.writeFileSync(getAccountLoadSnapshotPath(dataDir), JSON.stringify(snapshot));
      assert.deepEqual(readAccountLoadSnapshot(dataDir, nowMs), { kind: 'fresh', snapshot });
      assert.deepEqual(readAccountLoadSnapshot(dataDir, nowMs + accountLoadSnapshotFreshMs), { kind: 'stale', at: snapshot.at });
      fs.writeFileSync(getAccountLoadSnapshotPath(dataDir), '{');
      assert.deepEqual(readAccountLoadSnapshot(dataDir, nowMs), { kind: 'missing' });
      assert.equal(parseAccountLoadSnapshot({ ...snapshot, maxPerAccount: -1 }), null);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
