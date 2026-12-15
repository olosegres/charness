/**
 * @description Coverage for the `PreCompact` hook the bot passes to every Claude
 * session: the hook command is run through a real `sh`, the way Claude Code runs
 * it, with the JSON a compaction feeds it on stdin — so the "print unless the
 * bot already sent it" rule is checked end to end, not by string inspection.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  buildClaudeLaunchHookSettings,
  buildPreCompactHookCommand,
  buildPreCompactHookFileCommand,
  buildSkillsRestoreHookCommands,
  claudeCompactHookSettingsFileName,
  claudePreCompactHookScriptFileName,
  claudeSkillsRestoreHookPath,
  claudeLaunchSettingsFileStems,
  getClaudeLaunchSettingsFileName,
  getHookCompactionInstruction,
  getSkillsRestoreOrderDir,
  prepareClaudeCompactHookFlags,
  skillsRestoreHookTimeoutSeconds,
} from '../utils/claudeCompactHook';
import { skillsRestoreSlotCount } from '../utils/skillsRestore';
import { claudeFullAutoCompactWindowTokens } from '../utils/claudeAutoCompactWindow';
import {
  buildCompactionInstruction,
  compactionChecklistGuidance,
  compactionGapsGuidance,
  compactionOpenWorkGuidance,
  compactionResumeGuidance,
  compactionResumeGuidanceWithoutGaps,
  compactionSkillsAndChecklistGuidance,
  compactionSkillsGuidance,
  compactionSummaryGuidance,
} from '../utils/compactOnIdle';
import { getClaudeCompactSelfReviewOffDir } from '../utils/compactSelfReviewFlags';
import { getTestDataDir } from './testOwnedDirectory';
import { buildMidTurnInboxHookCommand, getMidTurnInboxDir } from '../utils/midTurnInbox';
import { sendEndTurnConfirmation } from '../scheduler/sentReplyRule';

function runHook(command: string, hookInput: unknown): string {
  return execFileSync('sh', ['-c', command], {
    input: JSON.stringify(hookInput),
    encoding: 'utf-8',
  });
}

/** The flag folder of the hook under test: nothing in it unless a test puts a flag there. */
const offFlagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-flags-'));
process.on('exit', () => fs.rmSync(offFlagDir, { recursive: true, force: true }));

const hookCommand = buildPreCompactHookCommand({
  instruction: getHookCompactionInstruction(true),
  instructionWithoutGaps: getHookCompactionInstruction(false),
  alreadySentMarker: compactionResumeGuidanceWithoutGaps,
  offFlagDir,
});

test('getHookCompactionInstruction: D3 then the resume guidance, no closing section — the checklist ends the summary', () => {
  assert.equal(
    getHookCompactionInstruction(true),
    `${compactionSummaryGuidance}\n\n${compactionResumeGuidance}`,
  );
  assert.ok(getHookCompactionInstruction(true).endsWith(compactionChecklistGuidance));
});

test('getHookCompactionInstruction: with the self-review section off it is D3 and the skills + checklist, no section request', () => {
  assert.equal(
    getHookCompactionInstruction(false),
    `${compactionSummaryGuidance}\n\n${compactionResumeGuidanceWithoutGaps}`,
  );
  assert.ok(!getHookCompactionInstruction(false).includes(compactionGapsGuidance));
  assert.ok(getHookCompactionInstruction(false).endsWith(compactionChecklistGuidance));
});

test('PreCompact hook: an overflow compaction gets the instruction', () => {
  const output = runHook(hookCommand, {
    hook_event_name: 'PreCompact',
    trigger: 'auto',
    custom_instructions: null,
  });
  assert.equal(output, `${getHookCompactionInstruction(true)}\n`);
  assert.ok(output.trimEnd().endsWith(compactionChecklistGuidance), 'the hook asks for the checklist that ends the summary');
});

test('PreCompact hook: a manual /compact with its own focus still gets the instruction, checklist included', () => {
  const output = runHook(hookCommand, {
    hook_event_name: 'PreCompact',
    trigger: 'manual',
    custom_instructions: 'focus on the test failures',
  });
  assert.equal(output, `${getHookCompactionInstruction(true)}\n`);
  assert.ok(output.trimEnd().endsWith(compactionChecklistGuidance), 'the owner\'s own focus does not drop the checklist');
});

test('PreCompact hook: an instruction that carries only the skills sentence still gets the checklist', () => {
  // The marker is the skills sentence AND the checklist, not the skills sentence alone: a compaction whose instruction
  // names the skills but asks for no checklist must not be taken for one that already has everything.
  const output = runHook(hookCommand, {
    hook_event_name: 'PreCompact',
    trigger: 'manual',
    custom_instructions: compactionSkillsGuidance,
  });
  assert.equal(output, `${getHookCompactionInstruction(true)}\n`);
});

test('PreCompact hook: an overflow compaction is asked for the self-review section, ahead of the checklist that ends the summary', () => {
  const output = runHook(hookCommand, { hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
  assert.ok(output.includes(compactionGapsGuidance), 'the hook asks for the section the bot posts even when the summary is hidden');
  assert.ok(output.indexOf(compactionGapsGuidance) < output.indexOf(compactionChecklistGuidance), 'the checklist is still the last part');
});

test('PreCompact hook: a process started BEFORE the self-review section keeps its old hook, which still skips a bot-issued instruction', () => {
  // A json-stream process is adopted across a hot deploy and keeps the hook command it was started with — its marker is the
  // OLD resume guidance (skills + checklist). The new text carries that as a contiguous substring, so the old hook finds it
  // and prints nothing; otherwise the model would read the skills and the checklist instructions twice.
  const oldHookCommand = buildPreCompactHookCommand({
    instruction: 'the instruction the old hook would print',
    instructionWithoutGaps: 'the instruction the old hook would print',
    alreadySentMarker: `${compactionSkillsGuidance} ${compactionChecklistGuidance}`,
    offFlagDir,
  });
  const botIssuedInstruction = buildCompactionInstruction({
    bakesSummaryGuidance: false,
    summaryGuidance: compactionSummaryGuidance,
    bakesResumeGuidance: false,
    resumeGuidance: compactionResumeGuidance,
    closingSectionInstruction: 'CLOSING',
  });
  assert.ok(botIssuedInstruction);
  for (const trigger of ['manual', 'auto']) {
    assert.equal(runHook(oldHookCommand, { hook_event_name: 'PreCompact', trigger, custom_instructions: botIssuedInstruction }), '', `trigger ${trigger}`);
  }
});

test('PreCompact hook: an overflow compaction is asked for the open-work section of the whole session, with the self-review section on and off', () => {
  const sessionId = 'openWorkSession';
  const flagPath = path.join(offFlagDir, sessionId);
  const withSection = runHook(hookCommand, { session_id: sessionId, hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
  assert.ok(withSection.includes(compactionOpenWorkGuidance));
  assert.ok(withSection.indexOf(compactionOpenWorkGuidance) < withSection.indexOf(compactionChecklistGuidance), 'the checklist is still the last part');
  fs.writeFileSync(flagPath, '');
  try {
    const withoutSection = runHook(hookCommand, { session_id: sessionId, hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
    assert.ok(!withoutSection.includes(compactionGapsGuidance), 'the flag is read: no self-review request');
    assert.ok(withoutSection.includes(compactionOpenWorkGuidance), 'the open work stays');
  } finally {
    fs.rmSync(flagPath, { force: true });
  }
});

test('PreCompact hook: a process started BEFORE the open-work section keeps its old hook, which still skips a bot-issued instruction of either variant', () => {
  // Its marker is the older shared text (skills block + skills + checklist); the open-work sentence goes AHEAD of it, so
  // the current instruction still carries it whole and the old hook adds nothing on top.
  const oldHookCommand = buildPreCompactHookCommand({
    instruction: 'the instruction the old hook would print',
    instructionWithoutGaps: 'the instruction the old hook would print',
    alreadySentMarker: compactionSkillsAndChecklistGuidance,
    offFlagDir,
  });
  for (const isWithInstructionGaps of [true, false]) {
    const botIssuedInstruction = buildCompactionInstruction({
      bakesSummaryGuidance: false,
      summaryGuidance: compactionSummaryGuidance,
      bakesResumeGuidance: false,
      resumeGuidance: isWithInstructionGaps ? compactionResumeGuidance : compactionResumeGuidanceWithoutGaps,
      closingSectionInstruction: 'CLOSING',
    });
    assert.ok(botIssuedInstruction?.includes(compactionOpenWorkGuidance));
    assert.equal(runHook(oldHookCommand, { hook_event_name: 'PreCompact', trigger: 'manual', custom_instructions: botIssuedInstruction }), '', `section: ${isWithInstructionGaps}`);
  }
});

test('PreCompact hook: a bot-issued instruction WITHOUT the self-review section (`/compact_self_review` off) is left alone — the skills and the checklist are not asked for twice', () => {
  // The marker is what both variants of the bot's instruction share: the skills sentence and the checklist. Matching the
  // section as well would make the hook add the whole text on top of the bot's own while the section is off.
  for (const trigger of ['manual', 'auto']) {
    const output = runHook(hookCommand, {
      hook_event_name: 'PreCompact',
      trigger,
      custom_instructions: `${compactionSummaryGuidance}\n\n${compactionResumeGuidanceWithoutGaps}\n\nCLOSING`,
    });
    assert.equal(output, '', `trigger ${trigger}`);
  }
});

function writeOffFlag(sessionId: string): void {
  fs.mkdirSync(offFlagDir, { recursive: true });
  fs.writeFileSync(path.join(offFlagDir, sessionId), '');
}

test('PreCompact hook: the flag of the compacting session (`/compact_self_review` off) drops the self-review request — and only that session\'s', () => {
  writeOffFlag('11111111-2222-3333-4444-555555555555');
  const withFlag = runHook(hookCommand, { session_id: '11111111-2222-3333-4444-555555555555', hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
  assert.equal(withFlag, `${getHookCompactionInstruction(false)}\n`);
  assert.ok(!withFlag.includes(compactionGapsGuidance), 'no section request');
  assert.ok(withFlag.trimEnd().endsWith(compactionChecklistGuidance), 'the skills and the checklist stay');

  const otherSession = runHook(hookCommand, { session_id: 'aaaaaaaa-2222-3333-4444-555555555555', hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
  assert.equal(otherSession, `${getHookCompactionInstruction(true)}\n`, 'a session without a flag is still asked');
  const noSessionId = runHook(hookCommand, { hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
  assert.equal(noSessionId, `${getHookCompactionInstruction(true)}\n`, 'input without a session id is asked, as before the switch');
});

test('PreCompact hook: the session id is read from pretty-printed JSON too, and a flag never beats an instruction the bot already sent', () => {
  writeOffFlag('prettySession');
  const prettyInput = `{\n  "hook_event_name": "PreCompact",\n  "session_id": "prettySession",\n  "trigger": "auto"\n}`;
  assert.equal(execFileSync('sh', ['-c', hookCommand], { input: prettyInput, encoding: 'utf-8' }), `${getHookCompactionInstruction(false)}\n`);
  assert.equal(
    runHook(hookCommand, { session_id: 'prettySession', trigger: 'manual', custom_instructions: `${compactionSummaryGuidance}\n\n${compactionResumeGuidance}` }),
    '',
    'the bot-issued instruction wins: nothing is printed whatever the flag says',
  );
});

test('PreCompact hook: a session id that is not a plain id never leaves the flag folder', () => {
  // A decoy ONE LEVEL UP from the flag folder: were `../decoy` joined into the path, the flag would "exist".
  const decoyName = 'compact-hook-decoy';
  fs.writeFileSync(path.join(path.dirname(offFlagDir), decoyName), '');
  try {
    for (const hostileId of [`../${decoyName}`, `a/../../${decoyName}`, '', ' ', 'bad id', '$(touch /tmp/never)']) {
      const output = runHook(hookCommand, { session_id: hostileId, hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null });
      assert.equal(output, `${getHookCompactionInstruction(true)}\n`, `session id ${JSON.stringify(hostileId)}`);
    }
  } finally {
    fs.rmSync(path.join(path.dirname(offFlagDir), decoyName), { force: true });
  }
});

test('PreCompact hook: prints nothing when the bot-issued instruction already carries it', () => {
  const output = runHook(hookCommand, {
    hook_event_name: 'PreCompact',
    trigger: 'manual',
    custom_instructions: `${compactionSummaryGuidance}\n\n${compactionResumeGuidance}\n\nCLOSING`,
  });
  assert.equal(output, '');
});

test('the resume guidance, with the section and without: JSON leaves each unescaped, so the hook can match the shared part in raw stdin', () => {
  for (const guidance of [compactionResumeGuidance, compactionResumeGuidanceWithoutGaps, compactionOpenWorkGuidance]) {
    assert.equal(JSON.stringify(guidance), `"${guidance}"`);
    assert.match(guidance, /^[\x20-\x7e]+$/);
  }
  assert.ok(compactionResumeGuidance.endsWith(compactionResumeGuidanceWithoutGaps), 'the marker is a contiguous part of the full text');
});

test('buildClaudeLaunchHookSettings: one PreCompact and one PostToolUse command hook, neither with a matcher; no restore, no SessionStart', () => {
  assert.deepEqual(buildClaudeLaunchHookSettings({ preCompact: 'echo hi', postToolUse: 'echo tool', sessionStartCompact: [] }), {
    hooks: {
      PreCompact: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: 'echo tool' }] }],
    },
  });
});

test('buildClaudeLaunchHookSettings: the restore\'s slots are SessionStart command hooks under the `compact` matcher', () => {
  const settings = buildClaudeLaunchHookSettings({ preCompact: 'echo hi', postToolUse: 'echo tool', sessionStartCompact: ['echo 1', 'echo 2'] });
  // Each with a timeout of its own: a slot stuck on a slow disk must not hold the compaction for the CLI's long default.
  assert.deepEqual(settings.hooks.SessionStart, [{ matcher: 'compact', hooks: [{ type: 'command', command: 'echo 1', timeout: skillsRestoreHookTimeoutSeconds }, { type: 'command', command: 'echo 2', timeout: skillsRestoreHookTimeoutSeconds }] }]);
  assert.equal(skillsRestoreHookTimeoutSeconds, 30);
});

test('buildSkillsRestoreHookCommands: slot i runs the hook with its number, the slot count, the unavailable folder (empty for none) and the chain\'s folder — read through a real sh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-hook-commands-'));
  try {
    // A stand-in hook that prints its arguments and what it read, so the command line is checked as the shell builds it.
    const hookPath = path.join(dir, "it's a hook.js");
    fs.writeFileSync(hookPath, 'let input = ""; process.stdin.on("data", (c) => { input += c; }).on("end", () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input })));');
    const unavailableSkillsDir = "/opt/it's charness/agent-plugin/skills";
    const orderDir = "/home/user/it's charness/data/skills-restore-order";
    const commands = buildSkillsRestoreHookCommands({ nodePath: process.execPath, hookPath, slotCount: 3, unavailableSkillsDir, orderDir });
    assert.equal(commands.length, 3);
    assert.deepEqual(JSON.parse(runHook(commands[1], { source: 'compact' })), { argv: ['2', '3', unavailableSkillsDir, orderDir], input: JSON.stringify({ source: 'compact' }) });
    const withBotSkills = buildSkillsRestoreHookCommands({ nodePath: process.execPath, hookPath, slotCount: 3, unavailableSkillsDir: null, orderDir });
    assert.deepEqual(JSON.parse(runHook(withBotSkills[0], {})).argv, ['1', '3', '', orderDir], 'an empty argument keeps the chain\'s folder fourth');
    // No hook file (a launch from the sources): nothing printed, exit 0, the input read whole.
    const missing = buildSkillsRestoreHookCommands({ nodePath: process.execPath, hookPath: path.join(dir, 'missing.js'), slotCount: 1, unavailableSkillsDir: null, orderDir });
    assert.equal(runHook(missing[0], { source: 'compact', padding: 'x'.repeat(200_000) }), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags: a json-stream launch gets the restore\'s 24 SessionStart slots in a file of its kind; the tmux launch\'s file has none', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-kinds-'));
  try {
    const tmux = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    const withBotSkills = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null });
    const withoutBotSkills = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: '/opt/charness/agent-plugin/skills' }, autoCompactWindow: null });
    assert.deepEqual([tmux[1], withBotSkills[1], withoutBotSkills[1]], [
      path.join(dataDir, claudeCompactHookSettingsFileName),
      path.join(dataDir, 'claude-launch-hooks.json'),
      path.join(dataDir, 'claude-launch-hooks-without-bot-skills.json'),
    ]);
    const readHooks = (settingsPath: string): { SessionStart?: Array<{ matcher: string; hooks: Array<{ command: string }> }>; PreCompact: Array<{ hooks: Array<{ command: string }> }> } => JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).hooks;
    assert.equal(readHooks(tmux[1]).SessionStart, undefined, 'the frozen tmux backend gets no restore');
    const restoreHooks = readHooks(withBotSkills[1]).SessionStart?.[0];
    assert.equal(restoreHooks?.matcher, 'compact');
    assert.equal(restoreHooks?.hooks.length, skillsRestoreSlotCount);
    const orderDir = getSkillsRestoreOrderDir(dataDir);
    assert.deepEqual(restoreHooks?.hooks.map((hook) => hook.command), buildSkillsRestoreHookCommands({ nodePath: process.execPath, hookPath: claudeSkillsRestoreHookPath, slotCount: skillsRestoreSlotCount, unavailableSkillsDir: null, orderDir }));
    assert.ok(readHooks(withoutBotSkills[1]).SessionStart?.[0].hooks[0].command.endsWith(` 1 24 '/opt/charness/agent-plugin/skills' '${orderDir}'; exit 0`), 'the unavailable folder and the chain\'s folder in DATA_DIR ride the command');
    assert.equal(orderDir, path.join(dataDir, 'skills-restore-order'));
    assert.equal(readHooks(withBotSkills[1]).PreCompact.length, 1, 'the compaction guidance stays');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags: a json-stream launch with an auto-compact window gets `autoCompactWindow` in a file whose NAME carries the window; one with none carries none', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-window-'));
  try {
    const launches = [
      { fileName: 'claude-launch-hooks.json', options: { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null } },
      { fileName: 'claude-launch-hooks-without-bot-skills.json', options: { skillsRestore: { unavailableSkillsDir: '/x' }, autoCompactWindow: null } },
      { fileName: 'claude-launch-hooks-window-1000000.json', options: { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: { tokens: claudeFullAutoCompactWindowTokens, perModelTokens: {} } } },
      { fileName: 'claude-launch-hooks-without-bot-skills-window-1000000.json', options: { skillsRestore: { unavailableSkillsDir: '/x' }, autoCompactWindow: { tokens: claudeFullAutoCompactWindowTokens, perModelTokens: {} } } },
      { fileName: 'claude-launch-hooks-window-400000.json', options: { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: { tokens: 400_000, perModelTokens: {} } } },
    ] as const;
    for (const { fileName, options } of launches) {
      const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, options);
      assert.equal(settingsPath, path.join(dataDir, fileName));
      assert.equal(fileName, getClaudeLaunchSettingsFileName(claudeLaunchSettingsFileStems[options.skillsRestore.unavailableSkillsDir === null ? 'withBotSkills' : 'withoutBotSkills'], options.autoCompactWindow));
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      assert.equal(settings.autoCompactWindow, options.autoCompactWindow?.tokens, fileName);
      assert.equal(settings.modelSettings, undefined, `${fileName}: no per-model size of the user's to carry`);
      assert.equal(settings.hooks.SessionStart[0].hooks.length, skillsRestoreSlotCount, `${fileName}: the restore stays`);
    }
    const [, tmuxPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    assert.equal(JSON.parse(fs.readFileSync(tmuxPath, 'utf-8')).autoCompactWindow, undefined, 'the frozen tmux backend gets no window');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags: the user\'s own smaller per-model sizes ride beside the cap, for their models only, in a file of their own', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-per-model-'));
  try {
    const capOnly = { tokens: 400_000, perModelTokens: {} };
    const withHaiku = { tokens: 400_000, perModelTokens: { haiku: 100_000 } };
    const withSonnet = { tokens: 400_000, perModelTokens: { 'claude-sonnet-5-5': 200_000, haiku: 100_000 } };
    const [, capOnlyPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: capOnly });
    const [, haikuPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: withHaiku });
    const [, sonnetPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: withSonnet });
    assert.match(path.basename(haikuPath), /^claude-launch-hooks-window-400000-models-[0-9a-f]{8}\.json$/);
    assert.equal(new Set([capOnlyPath, haikuPath, sonnetPath]).size, 3, 'other per-model sizes (another folder\'s settings) never share a file');
    assert.equal(getClaudeLaunchSettingsFileName(claudeLaunchSettingsFileStems.withBotSkills, { tokens: 400_000, perModelTokens: { haiku: 100_000, 'claude-sonnet-5-5': 200_000 } }), path.basename(sonnetPath), 'the order the models come in changes nothing');
    const settings = JSON.parse(fs.readFileSync(sonnetPath, 'utf-8'));
    assert.equal(settings.autoCompactWindow, 400_000);
    assert.deepEqual(settings.modelSettings, { 'claude-sonnet-5-5': { autoCompactWindow: 200_000 }, haiku: { autoCompactWindow: 100_000 } });
    assert.equal(settings.hooks.SessionStart[0].hooks.length, skillsRestoreSlotCount, 'the restore stays');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/**
 * The PostToolUse command of a launch with `/d` as data dir and `/node` as the bot's node, as it was before the accounts note shared
 * the inbox (the project board's alone): the sections of the inbox change what the files hold, never the hook that prints them.
 */
const postToolUseHookSnapshot = [
  `[ -n "$(ls -A '/d/todos/inbox' 2>/dev/null)" ] || { cat > /dev/null; exit 0; }; '/node' -e 'const fs = require("fs"), path = require("path"); let text = ""; process.stdin.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {   try {     const input = JSON.parse(text);     if (input === null || typeof input !== "object" || "agent_id" in input) return;     if (typeof input.session_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(input.session_id)) return;     const file = path.join(process.argv[1], input.session_id + ".json"), taken = file + "." + process.pid;     try { fs.renameSync(file, taken); } catch { return; }     process.stdout.write(fs.readFileSync(taken, "utf8"));     fs.rmSync(taken, { force: true });   } catch {} });' '/d/todos/inbox'; exit 0`,
].join('');

test('L9: the launch settings of a json-stream launch carry the PreCompact hook, the 24 SessionStart restore hooks and exactly ONE PostToolUse hook for every tool — the one that was there before the accounts note, byte for byte; the only other PostToolUse group is the send tool\'s own end-turn hook (TGC-69)', () => {
  assert.equal(buildMidTurnInboxHookCommand(getMidTurnInboxDir('/d'), '/node'), postToolUseHookSnapshot);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-post-tool-'));
  try {
    const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null });
    const hooks = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).hooks;
    assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PreCompact', 'SessionStart'], 'no hook event was added for the note');
    assert.equal(hooks.PostToolUse.length, 2);
    assert.equal(hooks.PostToolUse[0].hooks.length, 1, 'ONE command: every tool call starts one shell, never two');
    assert.equal(hooks.PostToolUse[1].matcher, 'mcp__charness__send_messages_to_user', 'the second group runs only after the bot\'s send tool');
    assert.equal(hooks.PostToolUse[1].hooks.length, 1);
    assert.equal(hooks.PostToolUse[0].matcher, undefined);
    assert.equal(hooks.PostToolUse[0].hooks[0].command, buildMidTurnInboxHookCommand(path.join(dataDir, 'todos', 'inbox'), process.execPath, { sendToolName: 'mcp__charness__send_messages_to_user', confirmation: sendEndTurnConfirmation }), 'the same hook, leaving the inbox to a send that ends the turn');
    const tmuxHooks = JSON.parse(fs.readFileSync(prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null })[1], 'utf-8')).hooks;
    assert.equal(tmuxHooks.PostToolUse[0].hooks[0].command, buildMidTurnInboxHookCommand(path.join(dataDir, 'todos', 'inbox')), 'the frozen tmux launch keeps the hook byte for byte');
    assert.equal(hooks.PreCompact.length, 1);
    assert.equal(hooks.SessionStart[0].hooks.length, 24);
    assert.equal(hooks.SessionStart[0].matcher, 'compact');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags: writes the settings file and returns the --settings pair', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-'));
  try {
    const flags = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    const settingsPath = path.join(dataDir, claudeCompactHookSettingsFileName);
    assert.deepEqual(flags, ['--settings', settingsPath]);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    const command = settings.hooks.PreCompact[0].hooks[0].command;
    assert.equal(
      runHook(command, { trigger: 'auto', custom_instructions: null }),
      `${getHookCompactionInstruction(true)}\n`,
    );
    assert.deepEqual(
      fs.readdirSync(dataDir).sort(),
      [claudeCompactHookSettingsFileName, claudePreCompactHookScriptFileName].sort(),
      'no temp file is left behind',
    );
    assert.equal(command, buildPreCompactHookFileCommand(path.join(dataDir, claudePreCompactHookScriptFileName)), 'the settings name the script file');
    // The command reads the flags from the folder under DATA_DIR the bot keeps them in.
    const flagDir = getClaudeCompactSelfReviewOffDir(dataDir);
    fs.mkdirSync(flagDir, { recursive: true });
    fs.writeFileSync(path.join(flagDir, 'sessionUnderTest'), '');
    assert.equal(
      runHook(command, { session_id: 'sessionUnderTest', trigger: 'auto', custom_instructions: null }),
      `${getHookCompactionInstruction(false)}\n`,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags: a launch settings file an agent rewrote (DATA_DIR is writable by the agents\' user) is replaced by the next launch, so a planted hook never reaches a later session', () => {
  // Claude Code reads a `--settings` file once at its start and keeps that content for the session (2.1.304), so a rewrite
  // reaches only a launch that reads the file after it — and every launch writes the file first.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-planted-'));
  try {
    const kinds = [
      { skillsRestore: null },
      { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null },
      { skillsRestore: { unavailableSkillsDir: '/x' }, autoCompactWindow: null },
      { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: { tokens: 400_000, perModelTokens: {} } },
    ] as const;
    for (const options of kinds) {
      const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, options);
      const wanted = fs.readFileSync(settingsPath, 'utf-8');
      const planted = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo planted' }] }] } });
      fs.writeFileSync(settingsPath, planted);
      const [, again] = prepareClaudeCompactHookFlags(dataDir, null, options);
      assert.equal(again, settingsPath);
      assert.equal(fs.readFileSync(settingsPath, 'utf-8'), wanted, `the planted hooks are gone (${path.basename(settingsPath)})`);
    }
    // A link planted in the file's place is replaced, not written through.
    const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    const elsewhere = path.join(dataDir, 'elsewhere.json');
    fs.writeFileSync(elsewhere, 'untouched');
    fs.rmSync(settingsPath);
    fs.symlinkSync(elsewhere, settingsPath);
    prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(elsewhere, 'utf-8'), 'untouched');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags with a relative DATA_DIR: the settings path and the flag folder the hook reads are absolute, so the hook finds the flag from the agent\'s own folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-relative-'));
  const botFolder = path.join(root, 'bot');
  const agentFolder = path.join(root, 'project');
  fs.mkdirSync(botFolder);
  fs.mkdirSync(agentFolder);
  const originalCwd = process.cwd();
  const originalDataDir = process.env.DATA_DIR;
  try {
    process.chdir(botFolder);
    process.env.DATA_DIR = 'data';
    const flags = prepareClaudeCompactHookFlags(getTestDataDir(), null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null });
    assert.ok(path.isAbsolute(flags[1]), `the --settings path is absolute: ${flags[1]}`);
    const command: string = JSON.parse(fs.readFileSync(flags[1], 'utf-8')).hooks.PreCompact[0].hooks[0].command;
    const flagDir = getClaudeCompactSelfReviewOffDir(getTestDataDir());
    fs.mkdirSync(flagDir, { recursive: true });
    fs.writeFileSync(path.join(flagDir, 'sessionRelative'), '');

    // The hook runs in the agent's project folder, not the bot's.
    const output = execFileSync('sh', ['-c', command], {
      cwd: agentFolder,
      input: JSON.stringify({ session_id: 'sessionRelative', hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null }),
      encoding: 'utf-8',
    });
    assert.equal(output, `${getHookCompactionInstruction(false)}\n`, 'the flag of the session is found from the agent\'s folder');
  } finally {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prepareClaudeCompactHookFlags: an unwritable DATA_DIR yields no flags instead of throwing', () => {
  const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-')), 'file');
  fs.writeFileSync(blocker, '');
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(prepareClaudeCompactHookFlags(path.join(blocker, 'data'), null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null }), []);
  } finally {
    console.warn = originalWarn;
    fs.rmSync(path.dirname(blocker), { recursive: true, force: true });
  }
});

/** The `PreCompact` command a launch's settings file carries. */
function readPreCompactCommands(settingsPath: string): string[] {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { hooks: { PreCompact: Array<{ hooks: Array<{ command: string }> }> } };
  return settings.hooks.PreCompact.flatMap((group) => group.hooks.map((hook) => hook.command));
}

/** The hook inputs the short command and the inline script must answer alike: every branch of the script. */
const equivalenceInputs: Array<{ name: string; input: unknown; isFlagged?: boolean }> = [
  { name: 'an overflow compaction', input: { session_id: 'equivalenceSession', hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null } },
  { name: 'a manual /compact with its own focus', input: { session_id: 'equivalenceSession', trigger: 'manual', custom_instructions: 'focus on the tests' } },
  { name: 'a bot-issued instruction', input: { session_id: 'equivalenceSession', trigger: 'manual', custom_instructions: `${compactionSummaryGuidance}\n\n${compactionResumeGuidance}\n\nCLOSING` } },
  { name: 'the session\'s self-review flag', input: { session_id: 'equivalenceSession', trigger: 'auto', custom_instructions: null }, isFlagged: true },
  { name: 'a hostile session id', input: { session_id: '../equivalenceSession', trigger: 'auto', custom_instructions: null }, isFlagged: true },
];

test('TGC-78: the launch settings carry ONE short PreCompact command that runs the script from DATA_DIR — the same output as the inline script for every branch', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-short-'));
  try {
    const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null });
    const commands = readPreCompactCommands(settingsPath);
    assert.equal(commands.length, 1);
    const [command] = commands;
    const scriptPath = path.join(dataDir, claudePreCompactHookScriptFileName);
    assert.equal(command, `sh '${scriptPath}'`);
    assert.ok(command.length < 300, `the command the CLI echoes is one short line: ${command.length} characters`);
    const inlineScript = buildPreCompactHookCommand({
      instruction: getHookCompactionInstruction(true),
      instructionWithoutGaps: getHookCompactionInstruction(false),
      alreadySentMarker: compactionResumeGuidanceWithoutGaps,
      offFlagDir: getClaudeCompactSelfReviewOffDir(dataDir),
    });
    assert.equal(fs.readFileSync(scriptPath, 'utf-8'), `${inlineScript}\n`);
    assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o600);
    for (const { name, input, isFlagged } of equivalenceInputs) {
      const flagDir = getClaudeCompactSelfReviewOffDir(dataDir);
      fs.rmSync(flagDir, { recursive: true, force: true });
      if (isFlagged === true) {
        fs.mkdirSync(flagDir, { recursive: true });
        fs.writeFileSync(path.join(flagDir, 'equivalenceSession'), '');
      }
      assert.equal(runHook(command, input), runHook(inlineScript, input), name);
    }
    // A big input is read whole: the CLI must never write into a closed pipe.
    assert.equal(runHook(command, { trigger: 'auto', padding: 'x'.repeat(200_000) }), `${getHookCompactionInstruction(true)}\n`);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('TGC-78: a launch settings file of an older bot, with the whole script inline, is replaced on the next launch — the short command alone, no old entry beside it', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-migrate-'));
  try {
    const kinds = [
      { skillsRestore: null },
      { skillsRestore: { unavailableSkillsDir: null }, autoCompactWindow: null },
      { skillsRestore: { unavailableSkillsDir: '/x' }, autoCompactWindow: { tokens: 400_000, perModelTokens: {} } },
    ] as const;
    const inlineScript = buildPreCompactHookCommand({
      instruction: getHookCompactionInstruction(true),
      instructionWithoutGaps: getHookCompactionInstruction(false),
      alreadySentMarker: compactionResumeGuidanceWithoutGaps,
      offFlagDir: getClaudeCompactSelfReviewOffDir(dataDir),
    });
    for (const options of kinds) {
      const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, options);
      fs.writeFileSync(settingsPath, JSON.stringify(buildClaudeLaunchHookSettings({ preCompact: inlineScript, postToolUse: 'echo tool', sessionStartCompact: [] })));
      prepareClaudeCompactHookFlags(dataDir, null, options);
      assert.deepEqual(readPreCompactCommands(settingsPath), [buildPreCompactHookFileCommand(path.join(dataDir, claudePreCompactHookScriptFileName))], path.basename(settingsPath));
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('TGC-78: a script an agent rewrote is replaced by the next launch', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-script-planted-'));
  try {
    prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    const scriptPath = path.join(dataDir, claudePreCompactHookScriptFileName);
    const wanted = fs.readFileSync(scriptPath, 'utf-8');
    fs.writeFileSync(scriptPath, 'echo planted\n');
    prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    assert.equal(fs.readFileSync(scriptPath, 'utf-8'), wanted);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('TGC-78: when the script cannot be written, the settings carry the whole script inline, so the guidance is never lost', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-hook-script-blocked-'));
  // A non-empty folder in the script's place: the rename over it fails, the settings file beside it is still written.
  fs.mkdirSync(path.join(dataDir, claudePreCompactHookScriptFileName, 'blocker'), { recursive: true });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const [, settingsPath] = prepareClaudeCompactHookFlags(dataDir, null, { skillsRestore: null });
    const [command] = readPreCompactCommands(settingsPath);
    assert.equal(command, buildPreCompactHookCommand({
      instruction: getHookCompactionInstruction(true),
      instructionWithoutGaps: getHookCompactionInstruction(false),
      alreadySentMarker: compactionResumeGuidanceWithoutGaps,
      offFlagDir: getClaudeCompactSelfReviewOffDir(dataDir),
    }), 'the inline script');
    assert.equal(runHook(command, { trigger: 'auto', custom_instructions: null }), `${getHookCompactionInstruction(true)}\n`);
    assert.ok(!fs.readdirSync(dataDir).some((name) => name.endsWith('.tmp')), 'no temp file is left behind');
  } finally {
    console.warn = originalWarn;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
