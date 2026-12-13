/**
 * @description Mid-turn delivery of the project board (shared todo registry S4, D21, D22): the `PostToolUse` inbox
 * hook command as `sh` runs it (it prints a session's inbox once and removes it, prints nothing without one, never
 * reaches outside the inbox, always exits 0), the inbox's lifecycle (written while busy, not rewritten for the same
 * changes, seen once taken, withdrawn at a turn start, cleared at boot), the OpenCode path, and the poll that drives it.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString, type SessionKey } from '../sessionKey';
import { createTodoMidTurn, todoRunningTurnNoteHeader } from '../todos/midTurn';
import { buildMidTurnInboxHookCommand, buildMidTurnInboxHookOutput, createMidTurnInbox, getMidTurnInboxDir, midTurnInboxMaxChars, type MidTurnInbox } from '../utils/midTurnInbox';
import type { TodoBoardChanges } from '../todos/board';
import { TodoReminderEngine } from '../todos/reminderEngine';
import { createTodoRegistry } from '../todos/registry';
import { TodoStore } from '../todos/store';
import type { SessionTurnProbe } from '../requests/wakeUpRules';
import { claudeSendMessagesToolName, prepareClaudeCompactHookFlags } from '../utils/claudeCompactHook';
import { sendEndTurnConfirmation } from '../scheduler/sentReplyRule';

const topicKey = makeTelegramKey(-1001111111111, 222);
const sessionId = '5a836301-382a-444f-8076-26b744c36d01';

function runHook(command: string, input: string): { stdout: string; status: number | null } {
  const ran = spawnSync('sh', ['-c', command], { input, encoding: 'utf8' });
  return { stdout: ran.stdout, status: ran.status };
}

describe('the PostToolUse inbox hook', () => {
  let dataDir: string;
  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-todo-inbox-')); });
  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  it('prints the session\'s inbox once and removes it; another session or none prints nothing; it always exits 0', () => {
    const inboxDir = getMidTurnInboxDir(dataDir);
    fs.mkdirSync(inboxDir, { recursive: true });
    const output = buildMidTurnInboxHookOutput('[Project board — changes since 12:00]\n#topic 111 (proj-a) — working now');
    fs.writeFileSync(path.join(inboxDir, `${sessionId}.json`), output);
    const command = buildMidTurnInboxHookCommand(inboxDir);
    const input = JSON.stringify({ session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: `x`.repeat(200_000), session_id: 'not-this-one' } });
    assert.deepEqual(runHook(command, input), { stdout: output, status: 0 });
    assert.deepEqual(fs.readdirSync(inboxDir), [], 'taken: nothing left, not even the moved copy');
    assert.deepEqual(runHook(command, input), { stdout: '', status: 0 }, 'delivered once');
    fs.writeFileSync(path.join(inboxDir, `${sessionId}.json`), output);
    assert.deepEqual(runHook(command, JSON.stringify({ session_id: 'another-session' })), { stdout: '', status: 0 });
    assert.deepEqual(runHook(command, '{ "no": "session" }'), { stdout: '', status: 0 });
  });

  it('a sub-agent\'s tool call (same session_id, an agent_id) leaves the inbox for the main agent; a tool input naming agent_id does not', () => {
    const inboxDir = getMidTurnInboxDir(dataDir);
    fs.mkdirSync(inboxDir, { recursive: true });
    const output = buildMidTurnInboxHookOutput('changes');
    fs.writeFileSync(path.join(inboxDir, `${sessionId}.json`), output);
    const command = buildMidTurnInboxHookCommand(inboxDir);
    // The field order of Claude Code 2.1.310's hook input.
    const subAgentInput = JSON.stringify({ session_id: sessionId, cwd: '/w', agent_id: 'a1d69d11bd557a8a3', agent_type: 'general-purpose', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'echo' }, tool_response: {} });
    assert.deepEqual(runHook(command, subAgentInput), { stdout: '', status: 0 });
    assert.ok(fs.existsSync(path.join(inboxDir, `${sessionId}.json`)), 'still waiting for the main agent');
    // The same fields in another order: the top-level ones decide wherever they come.
    const reorderedSubAgentInput = JSON.stringify({ session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'echo' }, tool_response: {}, agent_type: 'general-purpose', agent_id: 'a1d69d11bd557a8a3' });
    assert.deepEqual(runHook(command, reorderedSubAgentInput), { stdout: '', status: 0 });
    assert.ok(fs.existsSync(path.join(inboxDir, `${sessionId}.json`)), 'a sub-agent in any field order leaves it');
    const mainInput = JSON.stringify({ tool_input: { command: 'echo "agent_id": x', session_id: 'not-this-one' }, tool_response: { stdout: '{"agent_id": "y"}' }, session_id: sessionId, cwd: '/w', hook_event_name: 'PostToolUse', tool_name: 'Bash' });
    assert.deepEqual(runHook(command, mainInput), { stdout: output, status: 0 }, 'a tool\'s input or output naming agent_id or session_id is no top-level field');
  });

  it('with no inbox waiting, the hook only reads its input: node starts only while an inbox waits', () => {
    const inboxDir = getMidTurnInboxDir(dataDir);
    const markerPath = path.join(dataDir, 'node-started');
    const fakeNodePath = path.join(dataDir, 'fake-node');
    fs.writeFileSync(fakeNodePath, `#!/bin/sh\ncat > /dev/null\ntouch '${markerPath}'\n`, { mode: 0o755 });
    const command = buildMidTurnInboxHookCommand(inboxDir, fakeNodePath);
    const input = JSON.stringify({ session_id: sessionId, tool_response: { stdout: 'x'.repeat(200_000) } });
    assert.deepEqual(runHook(command, input), { stdout: '', status: 0 }, 'no inbox dir yet');
    fs.mkdirSync(inboxDir, { recursive: true });
    assert.deepEqual(runHook(command, input), { stdout: '', status: 0 }, 'an empty inbox dir');
    assert.equal(fs.existsSync(markerPath), false, 'node never started');
    fs.writeFileSync(path.join(inboxDir, 'another-session.json'), buildMidTurnInboxHookOutput('changes'));
    assert.equal(runHook(command, input).status, 0);
    assert.equal(fs.existsSync(markerPath), true, 'an inbox waits: the input is parsed');
    assert.equal(runHook(buildMidTurnInboxHookCommand(inboxDir, path.join(dataDir, 'no-such-node')), input).status, 0, 'a node that is gone still exits 0');
  });

  it('a session id that would leave the inbox matches nothing', () => {
    const inboxDir = getMidTurnInboxDir(dataDir);
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'todos', 'secret.json'), 'never printed');
    const command = buildMidTurnInboxHookCommand(inboxDir);
    assert.equal(runHook(command, JSON.stringify({ session_id: '../secret' })).stdout, '');
    assert.equal(runHook(command, JSON.stringify({ session_id: '../../todos/secret' })).stdout, '');
  });

  it('the hook output is Claude\'s PostToolUse JSON, cut below its cap; the launch settings carry the hook', () => {
    assert.deepEqual(JSON.parse(buildMidTurnInboxHookOutput('hello')), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'hello' } });
    const cut = JSON.parse(buildMidTurnInboxHookOutput('y'.repeat(midTurnInboxMaxChars + 50))).hookSpecificOutput.additionalContext;
    assert.equal([...cut].length, midTurnInboxMaxChars);
    const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, isWithFullAutoCompactWindow: false });
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    // A json-stream launch: the same hook, leaving the inbox to a send that ends the turn (TGC-69, `sendEndTurnHook.test.ts`).
    assert.equal(settings.hooks.PostToolUse[0].hooks[0].command, buildMidTurnInboxHookCommand(getMidTurnInboxDir(dataDir), process.execPath, { sendToolName: claudeSendMessagesToolName, confirmation: sendEndTurnConfirmation }));
    assert.equal(settings.hooks.PostToolUse[0].matcher, undefined, 'every tool');
  });
});

describe('the inbox lifecycle', () => {
  let dataDir: string;
  let changes: TodoBoardChanges | null;
  let seen: Array<Record<string, number>>;
  let claudeSessionId: string | null;
  let runningTurnNotes: string[];
  let isNoteAccepted: boolean;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-todo-midturn-'));
    changes = { text: '[Project board — changes since 12:00]\n#a — working now', revisions: { a: 3 } };
    seen = [];
    claudeSessionId = sessionId;
    runningTurnNotes = [];
    isNoteAccepted = true;
  });
  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let inbox: MidTurnInbox;
  function createMidTurn() {
    inbox = createMidTurnInbox({ inboxDir: getMidTurnInboxDir(dataDir) });
    return createTodoMidTurn({
      board: { peekChanges: () => changes, markSeenRevisions: (_key, revisions) => { seen.push({ ...revisions }); } },
      inbox,
      getClaudeSessionId: () => claudeSessionId,
      postRunningTurnNote: async (_key, text) => { runningTurnNotes.push(text); return isNoteAccepted; },
    });
  }
  const inboxPath = (): string => path.join(getMidTurnInboxDir(dataDir), `${sessionId}.json`);

  it('writes the changes for a busy Claude session; the same changes are not rewritten; taken = seen', async () => {
    const midTurn = createMidTurn();
    await midTurn.deliverIfPending(topicKey);
    assert.equal(JSON.parse(fs.readFileSync(inboxPath(), 'utf8')).hookSpecificOutput.additionalContext, changes?.text);
    assert.equal(fs.statSync(inboxPath()).mode & 0o777, 0o600);
    const writtenAt = fs.statSync(inboxPath()).mtimeMs;
    await midTurn.deliverIfPending(topicKey);
    assert.equal(fs.statSync(inboxPath()).mtimeMs, writtenAt, 'not rewritten');
    midTurn.reconcile();
    assert.deepEqual(seen, [], 'not seen while the inbox waits');
    runHook(buildMidTurnInboxHookCommand(getMidTurnInboxDir(dataDir)), JSON.stringify({ session_id: sessionId }));
    midTurn.reconcile();
    assert.deepEqual(seen, [{ a: 3 }], 'seen once the hook took it');
  });

  it('newer changes replace a waiting inbox; a turn start withdraws it unseen; boot clears every inbox', async () => {
    const midTurn = createMidTurn();
    await midTurn.deliverIfPending(topicKey);
    changes = { text: 'newer', revisions: { a: 4 } };
    await midTurn.deliverIfPending(topicKey);
    assert.match(fs.readFileSync(inboxPath(), 'utf8'), /"newer"/);
    midTurn.discardInbox(topicKey);
    assert.equal(fs.existsSync(inboxPath()), false);
    assert.deepEqual(seen, [], 'withdrawn, not seen: the prompt carries it');
    await midTurn.deliverIfPending(topicKey);
    fs.writeFileSync(path.join(getMidTurnInboxDir(dataDir), 'left-by-an-ended-session.json'), '{}');
    inbox.clearAll();
    assert.equal(fs.existsSync(getMidTurnInboxDir(dataDir)), false);
  });

  it('nothing changed: nothing written; an OpenCode session gets the note into its turn, seen only once accepted; an odd session id writes nothing', async () => {
    changes = null;
    const midTurn = createMidTurn();
    await midTurn.deliverIfPending(topicKey);
    assert.equal(fs.existsSync(getMidTurnInboxDir(dataDir)), false);
    changes = { text: 'x', revisions: { a: 1 } };
    claudeSessionId = null;
    isNoteAccepted = false;
    await midTurn.deliverIfPending(topicKey);
    assert.deepEqual(runningTurnNotes, [`${todoRunningTurnNoteHeader}\n\nx`]);
    assert.deepEqual(seen, [], 'a refused note (no running turn, a provider retry) is not seen');
    isNoteAccepted = true;
    await midTurn.deliverIfPending(topicKey);
    assert.deepEqual(seen, [{ a: 1 }]);
    claudeSessionId = '../escape';
    await midTurn.deliverIfPending(topicKey);
    assert.equal(fs.existsSync(getMidTurnInboxDir(dataDir)), false);
  });
  it('withdrawing an inbox removes any session\'s copy a hook moved aside and never removed — only once that hook is gone', async () => {
    const midTurn = createMidTurn();
    const inboxDir = getMidTurnInboxDir(dataDir);
    fs.mkdirSync(inboxDir, { recursive: true });
    const deadPid = spawnSync('true').pid;
    const livePid = process.pid;
    const names = {
      deadOwn: `${sessionId}.json.${deadPid}`,
      deadEarlierSession: `earlier-session.json.${deadPid}`,
      live: `${sessionId}.json.${livePid}`,
      botTemp: `${sessionId}.json.${deadPid}.tmp`,
    };
    for (const name of Object.values(names)) fs.writeFileSync(path.join(inboxDir, name), 'x');
    midTurn.discardInbox(topicKey);
    assert.deepEqual(fs.readdirSync(inboxDir).sort(), [names.live, names.botTemp].sort(), 'a live hook may still be reading its copy; a temp file is the bot\'s');
  });
});

describe('the poll drives the mid-turn delivery', () => {
  it('a turn\'s end and a turn held open withdraw the inbox — the dir is empty between turns; a held turn is handed nothing', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-todo-midpoll-'));
    try {
      const endingKey = makeTelegramKey(-1001111111111, 1);
      const heldKey = makeTelegramKey(-1001111111111, 2);
      const adapterEndKey = makeTelegramKey(-1001111111111, 3);
      const delivered: string[] = [];
      const discarded: string[] = [];
      const busy: SessionTurnProbe = { isActive: true, isBusy: true, hasUnconsumedInput: false, isTurnEndBlocked: false };
      const probes = new Map<string, SessionTurnProbe>([
        [keyToString(endingKey), busy],
        [keyToString(heldKey), { ...busy, isTurnEndBlocked: true }],
        [keyToString(adapterEndKey), { ...busy, isBusy: false }],
      ]);
      const engine = new TodoReminderEngine({
        registry: createTodoRegistry({ store: new TodoStore(dataDir), getNowMs: Date.now }),
        listConversations: (): SessionKey[] => [endingKey, heldKey],
        probeTurn: (key) => probes.get(keyToString(key)) ?? { isActive: false, isBusy: false, hasUnconsumedInput: null, isTurnEndBlocked: false },
        getGate: () => ({ hasOpenRequest: false, isAnswerTailFollowed: false, isLimited: false, isApiBilled: false, isStoppingAfterTurn: false }),
        getIntervalMs: () => null,
        checkIsEnabled: () => true,
        postReminder: async () => true,
        midTurn: { reconcile: () => {}, deliverIfPending: async (key) => { delivered.push(keyToString(key)); }, discardInbox: (key) => { discarded.push(keyToString(key)); } },
      });
      await engine.poll();
      assert.deepEqual(delivered, [keyToString(endingKey)], 'a held turn is handed nothing');
      assert.deepEqual(discarded, [keyToString(heldKey)], 'its waiting inbox is withdrawn');
      probes.set(keyToString(endingKey), { ...busy, isBusy: false });
      discarded.length = 0;
      await engine.poll();
      assert.deepEqual(discarded, [keyToString(endingKey), keyToString(heldKey)], 'the busy → idle edge withdraws it');
      discarded.length = 0;
      await engine.noteAdapterTurnEnd(adapterEndKey);
      assert.deepEqual(discarded, [keyToString(adapterEndKey)], 'and so does the adapter\'s own turn end');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a session that ends mid-turn (busy → inactive) withdraws its inbox; a session that stays gone is no new edge', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-todo-midpoll-'));
    try {
      const endedKey = makeTelegramKey(-1001111111111, 1);
      const discarded: string[] = [];
      let probe: SessionTurnProbe = { isActive: true, isBusy: true, hasUnconsumedInput: false, isTurnEndBlocked: false };
      const engine = new TodoReminderEngine({
        registry: createTodoRegistry({ store: new TodoStore(dataDir), getNowMs: Date.now }),
        listConversations: (): SessionKey[] => [endedKey],
        probeTurn: () => probe,
        getGate: () => ({ hasOpenRequest: false, isAnswerTailFollowed: false, isLimited: false, isApiBilled: false, isStoppingAfterTurn: false }),
        getIntervalMs: () => null,
        checkIsEnabled: () => true,
        postReminder: async () => true,
        midTurn: { reconcile: () => {}, deliverIfPending: async () => {}, discardInbox: (key) => { discarded.push(keyToString(key)); } },
      });
      await engine.poll();
      probe = { isActive: false, isBusy: false, hasUnconsumedInput: null, isTurnEndBlocked: false };
      await engine.poll();
      assert.deepEqual(discarded, [keyToString(endedKey)], 'withdrawn when the session is gone');
      await engine.poll();
      assert.deepEqual(discarded, [keyToString(endedKey)], 'once: an asleep session is no new edge');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('only busy sessions are handed changes; it runs with the reminder off; not at all with the lists off', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charness-todo-midpoll-'));
    try {
      const busyKey = makeTelegramKey(-1001111111111, 1);
      const idleKey = makeTelegramKey(-1001111111111, 2);
      const delivered: string[] = [];
      let reconciled = 0;
      let isEnabled = true;
      const probes = new Map<string, SessionTurnProbe>([
        [keyToString(busyKey), { isActive: true, isBusy: true, hasUnconsumedInput: false, isTurnEndBlocked: false }],
        [keyToString(idleKey), { isActive: true, isBusy: false, hasUnconsumedInput: false, isTurnEndBlocked: false }],
      ]);
      const engine = new TodoReminderEngine({
        registry: createTodoRegistry({ store: new TodoStore(dataDir), getNowMs: Date.now }),
        listConversations: (): SessionKey[] => [busyKey, idleKey],
        probeTurn: (key) => probes.get(keyToString(key)) ?? { isActive: false, isBusy: false, hasUnconsumedInput: null, isTurnEndBlocked: false },
        getGate: () => ({ hasOpenRequest: false, isAnswerTailFollowed: false, isLimited: false, isApiBilled: false, isStoppingAfterTurn: false }),
        getIntervalMs: () => null,
        checkIsEnabled: () => isEnabled,
        postReminder: async () => true,
        midTurn: { reconcile: () => { reconciled += 1; }, deliverIfPending: async (key) => { delivered.push(keyToString(key)); }, discardInbox: () => {} },
      });
      await engine.poll();
      assert.deepEqual(delivered, [keyToString(busyKey)]);
      assert.equal(reconciled, 1);
      isEnabled = false;
      await engine.poll();
      assert.deepEqual(delivered, [keyToString(busyKey)], 'off: nothing');
      assert.equal(reconciled, 1);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
