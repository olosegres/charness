/**
 * @description Coverage for ending a turn right at a send marked as its last (TGC-69): the hook's decision
 * (`scheduler/sentReplyRule.ts` `checkShouldEndTurnAfterSend`), the hook process (`hooks/claudeSendEndTurnHook.ts`) run through a real
 * `sh` the way Claude Code runs it, with the `PostToolUse` JSON on stdin, and the launch settings that carry it. The tool side — the
 * confirmation only for a full delivery — is in `schedulerMcp.test.ts`; the live run with a real Claude Code is in the task's report.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  checkShouldEndTurnAfterSend,
  getSendEndTurnResultLine,
  sendEndTurnArgumentDescription,
  sentReplyRuleShortText,
  sentReplyRuleText,
  sendEndTurnConfirmation,
  sendEndTurnHookOutput,
  sendEndTurnNotAppliedText,
} from '../scheduler/sentReplyRule';
import { getSendEndTurnHookOutput } from '../hooks/claudeSendEndTurnHook';
import { buildMidTurnInboxHookCommand, buildMidTurnInboxHookOutput } from '../utils/midTurnInbox';
import {
  buildClaudeLaunchHookSettings,
  buildSendEndTurnHookCommand,
  claudeSendEndTurnHookPath,
  claudeSendMessagesToolName,
  prepareClaudeCompactHookFlags,
  sendEndTurnHookTimeoutSeconds,
} from '../utils/claudeCompactHook';

const sendToolName = 'mcp__charness__send_messages_to_user';
/** The launch's end-turn send as `prepareClaudeCompactHookFlags` builds it: the one value both hooks get. */
const endTurnSend = { sendToolName, confirmation: sendEndTurnConfirmation };
const deliveredResult = `Delivered 2 messages: 2 text.\n${sendEndTurnConfirmation} If it goes on, your whole final text is exactly \`Answered via MCP.\``;

/** A `PostToolUse` input as Claude Code writes it for an MCP tool: the result as the tool's content blocks. */
function buildHookInput(overrides: { toolName?: string; toolInput?: unknown; resultText?: string; agentId?: string; event?: string } = {}): Record<string, unknown> {
  return {
    session_id: 'abc',
    transcript_path: '/home/user/.claude/projects/x/abc.jsonl',
    cwd: '/home/user/project',
    hook_event_name: overrides.event ?? 'PostToolUse',
    tool_name: overrides.toolName ?? sendToolName,
    tool_input: overrides.toolInput ?? { messages: ['done', 'details'], end_turn: true },
    tool_response: [{ type: 'text', text: overrides.resultText ?? deliveredResult }],
    tool_use_id: 'toolu_1',
    ...(overrides.agentId === undefined ? {} : { agent_id: overrides.agentId }),
  };
}

test('the decision: the main agent\'s send marked end_turn whose result confirms a full delivery ends the turn', () => {
  assert.equal(checkShouldEndTurnAfterSend(buildHookInput(), endTurnSend), true);
  assert.equal(checkShouldEndTurnAfterSend({ ...buildHookInput(), tool_response: { content: [{ type: 'text', text: deliveredResult }] } }, endTurnSend), true, 'any response shape that carries the line');
});

test('the decision: everything else goes on — no mark, end_turn false, a partial delivery, another tool, a sub-agent, another event, a forged line, junk', () => {
  const cases: Array<[string, unknown]> = [
    ['no end_turn', buildHookInput({ toolInput: { messages: ['progress'] }, resultText: 'Delivered 1 message: 1 text.' })],
    ['end_turn false', buildHookInput({ toolInput: { messages: ['progress'], end_turn: false }, resultText: 'Delivered 1 message: 1 text.' })],
    ['end_turn as a string', buildHookInput({ toolInput: { messages: ['done'], end_turn: 'true' } })],
    ['partly delivered', buildHookInput({ resultText: `Delivered 1 of 2 messages: 1 text.\n${sendEndTurnNotAppliedText}` })],
    ['another tool', buildHookInput({ toolName: 'mcp__charness__send_file_to_user' })],
    ['another server\'s tool of the same name', buildHookInput({ toolName: 'mcp__other__send_messages_to_user' })],
    ['a sub-agent\'s send', buildHookInput({ agentId: 'agent-1' })],
    ['not PostToolUse', buildHookInput({ event: 'PreToolUse' })],
    ['the line only in the message text', buildHookInput({ toolInput: { messages: [sendEndTurnConfirmation], end_turn: true }, resultText: 'Delivered 1 of 1 messages; 1 failed.' })],
    ['null', null],
    ['an array', [buildHookInput()]],
  ];
  for (const [label, input] of cases) assert.equal(checkShouldEndTurnAfterSend(input, endTurnSend), false, label);
});

test('every end_turn text an OpenCode agent reads too says that only Claude Code ends the turn at the call, and what to write when the turn goes on', () => {
  const texts: Array<[string, string]> = [
    ['the full rule', sentReplyRuleText],
    ['the short rule', sentReplyRuleShortText],
    ['the argument', sendEndTurnArgumentDescription],
    ['the result line', getSendEndTurnResultLine({ isEndTurn: true, undeliveredCount: 0 }) ?? ''],
  ];
  for (const [label, text] of texts) {
    assert.match(text, /Claude Code/, `${label}: names the CLI the turn ends on`);
    assert.match(text, /`Answered via MCP\.`/, `${label}: the final text of a turn that goes on`);
    assert.doesNotMatch(text, /(—|:) your turn ends right/, `${label}: no flat promise`);
  }
});

test('the tool\'s result line: the confirmation only for end_turn with nothing undelivered', () => {
  assert.equal(getSendEndTurnResultLine({ isEndTurn: false, undeliveredCount: 0 }), null);
  assert.equal(getSendEndTurnResultLine({ isEndTurn: true, undeliveredCount: 0 })?.startsWith(sendEndTurnConfirmation), true);
  assert.equal(getSendEndTurnResultLine({ isEndTurn: true, undeliveredCount: 1 }), sendEndTurnNotAppliedText);
  assert.ok(!sendEndTurnConfirmation.includes('"') && !sendEndTurnConfirmation.includes('\\'), 'JSON leaves it unescaped, so the hook finds it in the raw response');
});

test('the hook\'s output: the stop for a confirmed send, nothing for anything else or for input it cannot read', () => {
  assert.equal(getSendEndTurnHookOutput(JSON.stringify(buildHookInput()), endTurnSend), `${sendEndTurnHookOutput}\n`);
  assert.deepEqual(JSON.parse(sendEndTurnHookOutput).continue, false);
  assert.equal(getSendEndTurnHookOutput(JSON.stringify(buildHookInput({ toolInput: { messages: ['x'] } })), endTurnSend), '');
  assert.equal(getSendEndTurnHookOutput('not json', endTurnSend), '');
  assert.equal(getSendEndTurnHookOutput('', endTurnSend), '');
});

/** Run a hook command through `sh` with `input` on stdin, as Claude Code does: its stdout and exit code. */
function runHookCommand(command: string, input: string): { stdout: string; status: number } {
  try {
    return { stdout: execFileSync('sh', ['-c', command], { input, encoding: 'utf-8', timeout: 20_000 }), status: 0 };
  } catch (e) {
    const failure = e as { stdout?: string; status?: number };
    return { stdout: failure.stdout ?? '', status: failure.status ?? -1 };
  }
}

test('the hook command, through a real sh and node: prints the stop for a confirmed send, nothing for a send without the mark, and exits 0 either way', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-end-turn-hook-'));
  try {
    // The command runs `<node> <hook> <tool>`; from the sources the hook is TypeScript, so `node` here is a wrapper that loads tsx.
    const nodeWrapper = path.join(dir, 'node-with-tsx');
    fs.writeFileSync(nodeWrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --import tsx "$@"\n`, { mode: 0o755 });
    const hookSource = path.join(__dirname, '..', 'hooks', 'claudeSendEndTurnHook.ts');
    const command = buildSendEndTurnHookCommand({ nodePath: nodeWrapper, hookPath: hookSource, endTurnSend });
    const stopped = runHookCommand(command, JSON.stringify(buildHookInput()));
    assert.deepEqual(stopped, { stdout: `${sendEndTurnHookOutput}\n`, status: 0 });
    const goesOn = runHookCommand(command, JSON.stringify(buildHookInput({ toolInput: { messages: ['progress'] }, resultText: 'Delivered 1 message: 1 text.' })));
    assert.deepEqual(goesOn, { stdout: '', status: 0 });
    const junk = runHookCommand(command, '{"broken');
    assert.deepEqual(junk, { stdout: '', status: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the inbox hook beside it (json-stream launch) leaves the inbox to exactly the sends that end the turn — the same inputs, the same answer as the end-turn decision; the tmux launch\'s hook takes it as before', () => {
  // Measured on Claude Code 2.1.346 (round 3 of the task's report): when the end-turn hook's stop lands first, the CLI drops the
  // inbox hook's `additionalContext` — the note was lost in 3 of 6 stopped turns while its file was taken every time.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-end-turn-inbox-'));
  try {
    const inboxDir = path.join(dir, 'inbox');
    const withEndTurn = buildMidTurnInboxHookCommand(inboxDir, process.execPath, endTurnSend);
    const plain = buildMidTurnInboxHookCommand(inboxDir);
    const note = buildMidTurnInboxHookOutput('[Accounts note] code word PELICAN-42');
    const runWithInbox = (command: string, input: unknown): { isTaken: boolean; stdout: string } => {
      fs.mkdirSync(inboxDir, { recursive: true });
      const file = path.join(inboxDir, 'abc.json');
      fs.writeFileSync(file, note);
      const { stdout } = runHookCommand(command, JSON.stringify(input));
      const isTaken = !fs.existsSync(file);
      fs.rmSync(file, { force: true });
      return { isTaken, stdout };
    };
    const cases: Array<[string, Record<string, unknown>]> = [
      ['the ending send', buildHookInput()],
      ['no end_turn', buildHookInput({ toolInput: { messages: ['progress'] }, resultText: 'Delivered 1 message: 1 text.' })],
      ['end_turn false', buildHookInput({ toolInput: { messages: ['progress'], end_turn: false }, resultText: 'Delivered 1 message: 1 text.' })],
      ['end_turn as a string', buildHookInput({ toolInput: { messages: ['done'], end_turn: 'true' } })],
      ['partly delivered', buildHookInput({ resultText: `Delivered 1 of 2 messages: 1 text.\n${sendEndTurnNotAppliedText}` })],
      ['another tool', buildHookInput({ toolName: 'mcp__charness__send_file_to_user' })],
      ['another server\'s tool of the same name', buildHookInput({ toolName: 'mcp__other__send_messages_to_user' })],
      ['the line only in the message text', buildHookInput({ toolInput: { messages: [sendEndTurnConfirmation], end_turn: true }, resultText: 'Delivered 1 of 1 messages; 1 failed.' })],
      ['a Bash call', { ...buildHookInput({ toolName: 'Bash', toolInput: { command: 'ls' }, resultText: 'a.txt' }) }],
    ];
    for (const [label, input] of cases) {
      const isEndingSend = checkShouldEndTurnAfterSend(input, endTurnSend);
      const { isTaken, stdout } = runWithInbox(withEndTurn, input);
      assert.equal(isTaken, !isEndingSend, `${label}: taken unless the send ends the turn`);
      assert.equal(stdout, isTaken ? note : '', `${label}: printed only when taken`);
    }
    assert.equal(checkShouldEndTurnAfterSend(cases[0][1], endTurnSend), true, 'precondition: the first case ends the turn');
    assert.equal(runWithInbox(plain, buildHookInput()).isTaken, true, 'the tmux launch has no end-turn hook: its inbox hook takes the inbox as before');
    assert.equal(runWithInbox(withEndTurn, buildHookInput({ agentId: 'agent-1' })).isTaken, false, 'a sub-agent never takes it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ROUND 4: both hooks of one launch key on the sentence BAKED into its settings, never on the one in the code they run — after a change of that sentence a session launched before it loses only the stop, never the inbox note', () => {
  // The review's case: the settings were written with an older sentence, `dist/` (the tool's result, the hook files) now has another.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-end-turn-agree-'));
  try {
    const nodeWrapper = path.join(dir, 'node-with-tsx');
    fs.writeFileSync(nodeWrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --import tsx "$@"\n`, { mode: 0o755 });
    const hookSource = path.join(__dirname, '..', 'hooks', 'claudeSendEndTurnHook.ts');
    const inboxDir = path.join(dir, 'inbox');
    const bakedSend = { sendToolName, confirmation: '[charness] end_turn: the sentence of an older launch.' };
    assert.notEqual(bakedSend.confirmation, sendEndTurnConfirmation, 'precondition: the code holds another sentence');
    const endTurnCommand = buildSendEndTurnHookCommand({ nodePath: nodeWrapper, hookPath: hookSource, endTurnSend: bakedSend });
    const inboxCommand = buildMidTurnInboxHookCommand(inboxDir, process.execPath, bakedSend);
    const runBoth = (resultSentence: string): { isStopped: boolean; isInboxTaken: boolean } => {
      fs.mkdirSync(inboxDir, { recursive: true });
      const file = path.join(inboxDir, 'abc.json');
      fs.writeFileSync(file, buildMidTurnInboxHookOutput('[Accounts note] code word PELICAN-42'));
      const input = JSON.stringify(buildHookInput({ resultText: `Delivered 2 messages: 2 text.\n${resultSentence}` }));
      const isStopped = runHookCommand(endTurnCommand, input).stdout === `${sendEndTurnHookOutput}\n`;
      runHookCommand(inboxCommand, input);
      const isInboxTaken = !fs.existsSync(file);
      fs.rmSync(file, { force: true });
      return { isStopped, isInboxTaken };
    };
    assert.deepEqual(runBoth(bakedSend.confirmation), { isStopped: true, isInboxTaken: false }, 'the baked sentence: the stop, and the note is left for the turn\'s end');
    assert.deepEqual(runBoth(sendEndTurnConfirmation), { isStopped: false, isInboxTaken: true }, 'the code\'s newer sentence: no stop — so the inbox hook may take the note, which the turn that goes on reads');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a command that passes no confirmation (empty) never stops a turn and never leaves the inbox', () => {
  const noSentence = { sendToolName, confirmation: '' };
  assert.equal(checkShouldEndTurnAfterSend(buildHookInput(), noSentence), false);
  assert.equal(getSendEndTurnHookOutput(JSON.stringify(buildHookInput()), noSentence), '');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-end-turn-empty-'));
  try {
    const inboxDir = path.join(dir, 'inbox');
    fs.mkdirSync(inboxDir);
    fs.writeFileSync(path.join(inboxDir, 'abc.json'), buildMidTurnInboxHookOutput('note'));
    runHookCommand(buildMidTurnInboxHookCommand(inboxDir, process.execPath, noSentence), JSON.stringify(buildHookInput()));
    assert.equal(fs.existsSync(path.join(inboxDir, 'abc.json')), false, 'taken as on any call');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the hook command with no hook file (a launch from the sources): reads its input, prints nothing, exits 0', () => {
  const command = buildSendEndTurnHookCommand({ nodePath: process.execPath, hookPath: '/nonexistent/claudeSendEndTurnHook.js', endTurnSend });
  assert.deepEqual(runHookCommand(command, JSON.stringify(buildHookInput())), { stdout: '', status: 0 });
});

test('the launch settings: a second PostToolUse group under the send tool\'s exact name, after the inbox hook that every tool keeps', () => {
  const settings = buildClaudeLaunchHookSettings({ preCompact: 'echo hi', postToolUse: 'echo tool', sendEndTurn: 'echo end', sessionStartCompact: [] });
  assert.deepEqual(settings.hooks.PostToolUse, [
    { hooks: [{ type: 'command', command: 'echo tool' }] },
    { matcher: 'mcp__charness__send_messages_to_user', hooks: [{ type: 'command', command: 'echo end', timeout: sendEndTurnHookTimeoutSeconds }] },
  ]);
  assert.equal(claudeSendMessagesToolName, sendToolName);
  assert.deepEqual(buildClaudeLaunchHookSettings({ preCompact: 'echo hi', postToolUse: 'echo tool', sendEndTurn: null, sessionStartCompact: [] }).hooks.PostToolUse, [
    { hooks: [{ type: 'command', command: 'echo tool' }] },
  ]);
});

test('prepareClaudeCompactHookFlags: every json-stream / per-turn launch kind carries the end-turn hook with the built hook\'s path; the frozen tmux launch does not', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-end-turn-settings-'));
  try {
    type Groups = Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number }> }>;
    const readPostToolUse = (flags: string[]): Groups => JSON.parse(fs.readFileSync(flags[1], 'utf-8')).hooks.PostToolUse as Groups;
    const expectedCommand = buildSendEndTurnHookCommand({ nodePath: process.execPath, hookPath: claudeSendEndTurnHookPath, endTurnSend });
    for (const unavailableSkillsDir of [null, '/opt/charness/agent-plugin/skills']) {
      for (const autoCompactWindow of [null, { tokens: 400_000, perModelTokens: {} }]) {
        const groups = readPostToolUse(prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir }, autoCompactWindow }));
        const endTurnGroup = groups.find((group) => group.matcher === sendToolName);
        assert.equal(endTurnGroup?.hooks[0].command, expectedCommand, `${unavailableSkillsDir ?? 'bot skills'}, window ${autoCompactWindow?.tokens ?? 'none'}`);
        assert.equal(groups.filter((group) => group.matcher === undefined).length, 1, 'the inbox hook stays the one hook for every tool');
      }
    }
    assert.equal(path.basename(claudeSendEndTurnHookPath), 'claudeSendEndTurnHook.js');
    assert.equal(path.basename(path.dirname(claudeSendEndTurnHookPath)), 'hooks');
    // Both hooks of the launch carry the same two arguments, the tool's name and the confirmation, in the same quoting.
    const groups = readPostToolUse(prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null }));
    const bakedArguments = `'${sendToolName}' '${sendEndTurnConfirmation}'`;
    assert.ok(groups[0].hooks[0].command.includes(bakedArguments), 'the inbox hook');
    assert.ok(groups.find((group) => group.matcher === sendToolName)?.hooks[0].command.includes(bakedArguments), 'the end-turn hook');
    const tmuxGroups = readPostToolUse(prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null }));
    assert.ok(tmuxGroups.every((group) => group.matcher === undefined), 'the tmux backend is frozen: no end-turn hook');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
