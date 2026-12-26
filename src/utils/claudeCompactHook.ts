/**
 * @description The `PreCompact` hook the bot hands every Claude session it starts,
 * so the compaction Claude runs ON ITS OWN when the context overflows gets the
 * same summary guidance as a bot-issued one.
 *
 * WHY this exists: a bot-issued compaction carries its instruction as
 * `/compact <instruction>`, but the overflow-triggered (auto) compaction is started
 * by the CLI itself and has no argument the bot could fill. It summarised with the
 * default prompt: the loaded skills were not named and no next-steps checklist
 * closed the summary, so the continuing session silently stopped following those
 * skills. The hook adds the resume guidance (`compactionResumeGuidance`: the open work of the whole session that opens the
 * summary, the skills to load again, the self-review section the bot posts to the topic, then that checklist). Claude Code runs `PreCompact` hooks before
 * EVERY compaction (`trigger` `auto` and `manual`) and appends a hook's stdout to
 * that compaction's custom instructions — measured on v2.1.289: an
 * overflow-triggered compaction's summary opened with the line the hook printed.
 * The hook rides `--settings <file>`, which is merged with the user's own settings
 * and never writes to them.
 *
 * A bot-issued compaction already carries the same text, so the hook prints
 * nothing when the compaction's `custom_instructions` (part of the JSON the hook
 * reads on stdin) already contain the resume guidance both variants share (the
 * open-work section, the loaded skills and the next-steps checklist) — otherwise the model would get the
 * instruction twice.
 *
 * The script itself lives in a file in `DATA_DIR` and the settings name it in one short command (`sh <file>`): the CLI echoes the
 * command into the conversation after every compaction, and the inline script carried the whole instruction twice (TGC-78).
 *
 * The self-review section is the part `/compact_self_review` switches: the hook runs inside the agent's process, long after
 * the bot started it, so it looks for the flag the bot keeps for the session (`utils/compactSelfReviewFlags.ts`, named by the
 * `session_id` of its stdin) and prints the instruction without the section request while the flag exists.
 *
 * The same launch settings carry ONE `PostToolUse` hook for every tool (`utils/midTurnInbox.ts`): it prints the session's mid-turn
 * inbox — the project board's changes and the accounts note (`limitNotes/`), as sections of one file — after a tool call, and nothing
 * when there is none. A json-stream / per-turn launch adds a second `PostToolUse` group for the bot's `send_messages_to_user` only
 * (`hooks/claudeSendEndTurnHook.ts`): a send marked `end_turn` whose every item landed ends the turn right there (TGC-69). Such a
 * launch's inbox hook leaves the inbox to that send: when the stop lands first, Claude Code drops the other hook's output, so a text
 * taken there would be lost; left in place, it is withdrawn at the turn's end and stays due (`utils/midTurnInbox.ts`).
 *
 * A json-stream / per-turn launch also carries the skills restore: {@link skillsRestoreSlotCount} `SessionStart` hooks with
 * the matcher `compact`, each printing one part of the skills the session had loaded (`hooks/claudeSkillsRestoreHook.ts`),
 * chained so the parts land by number. Such a launch also carries the `autoCompactWindow` of `utils/claudeAutoCompactWindow.ts`: the
 * conversation's context cap, or — for a conversation the bot compacts on idle — the full window, so the CLI's own early compaction does
 * not cut it short; the value is in the file's name, which is how the bot tells the window a live process runs under.
 * Measured on Claude Code 2.1.322 (`-p`, stream-json): a `SessionStart` `compact` hook runs after EVERY compaction — the
 * CLI's own mid-turn ones and a `/compact` turn — and what it gives as `additionalContext` is in the very next model request,
 * the same turn's when the agent goes on alone; the CLI stores it in the transcript (`hook_additional_context`), so a
 * resumed session (a stopped process, a restarted bot) still sends it. The tmux backend is frozen and gets none: a
 * compaction there keeps asking the agent to load its skills again.
 */

import { createHash } from 'crypto';
import path from 'path';
import { buildCompactionInstruction } from './compactOnIdle';
import {
  compactionResumeGuidanceWithoutGaps,
  compactionSummaryGuidance,
  getCompactionResumeGuidance,
} from '../opencodePlugin/compactionGuidance';
import { getClaudeCompactSelfReviewOffDir } from './compactSelfReviewFlags';
import { shellSingleQuote } from './tmuxExec';
import { claudeProfileLaunchSettingsFileName, claudeProfileLaunchSettingsFileStems } from './claudeProfiles';
import { claudeApiKeyHelperName } from './claudeSignInEnvironment';
import type { ClaudeAccountSettings, ClaudeLaunchAccount } from './claudeAccountSettings';
import { claudeSettingsFlag } from './claudeApiKeyHelper';
import type { LaunchAutoCompactWindowSetting } from './claudeAutoCompactWindow';
import { buildMidTurnInboxHookCommand, getMidTurnInboxDir } from './midTurnInbox';
import { skillsRestoreSlotCount } from './skillsRestore';
import { schedulerMcpServerName } from '../scheduler/injection';
import { sendEndTurnConfirmation, type ClaudeEndTurnSend } from '../scheduler/sentReplyRule';
import { dataDirFs } from '../dataDirFs';

/**
 * Names of the launch settings files inside `DATA_DIR`, one per kind of launch: ONE file shared by every session of that kind
 * (its content is the same for all of them, and a session that outlives the bot must never find it deleted under it), and a
 * file per kind, so two sessions starting at once never read each other's hooks. The tmux backend's file keeps its name and
 * content (no skills restore); a json-stream launch takes the one that matches whether it loads the bot's skills and the
 * `autoCompactWindow` it carries ({@link getClaudeLaunchSettingsFileName}).
 */
export const claudeCompactHookSettingsFileName = 'claude-compact-hook.json';
export const claudeLaunchSettingsFileStems = {
  withBotSkills: 'claude-launch-hooks',
  withoutBotSkills: 'claude-launch-hooks-without-bot-skills',
} as const;

/** A json-stream launch's settings: with or without the bot's skills (the window rides the file's name). */
export type ClaudeLaunchSettingsKind = keyof typeof claudeLaunchSettingsFileStems;

/** How many hex digits of a content hash a file name carries: enough to keep two users' sizes, or two projects' settings, apart. */
const fileNameHashLength = 8;

/**
 * @description The name of a json-stream launch's settings file: the kind's `stem`, then `-window-<tokens>` when it carries an
 * `autoCompactWindow`, and `-models-<hash>` when the user's own per-model sizes ride beside it — the name tells the window a live
 * process was launched under (`getAutoCompactWindowOfSettingsArgument`), and a launch under another window, or with other per-model
 * sizes (another folder's settings), never rewrites the file a running or starting process reads.
 */
export function getClaudeLaunchSettingsFileName(stem: string, autoCompactWindow: LaunchAutoCompactWindowSetting | null): string {
  if (autoCompactWindow === null) return `${stem}.json`;
  const perModelEntries = Object.entries(autoCompactWindow.perModelTokens).sort(([left], [right]) => left.localeCompare(right));
  if (perModelEntries.length === 0) return `${stem}-window-${autoCompactWindow.tokens}.json`;
  return `${stem}-window-${autoCompactWindow.tokens}-models-${getFileNameHash(perModelEntries)}.json`;
}

function getFileNameHash(content: object): string {
  return createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, fileNameHashLength);
}

/** The stem of an account's settings file, by what it empties: two projects whose settings files differ never rewrite each other's file. */
function getAccountFileStem(stem: string, { env, apiKeyHelper }: ClaudeAccountSettings): string {
  const emptiedNames = [...Object.keys(env).filter((name) => env[name] === ''), ...(apiKeyHelper === '' ? [claudeApiKeyHelperName] : [])];
  return emptiedNames.length === 0 ? stem : `${stem}-without-${getFileNameHash(emptiedNames)}`;
}

/** The settings fragment of a launch's window: the top-level size and the user's own smaller per-model sizes beside it. */
function buildAutoCompactWindowSettings(autoCompactWindow: LaunchAutoCompactWindowSetting): { autoCompactWindow: number; modelSettings?: Record<string, { autoCompactWindow: number }> } {
  const perModelEntries = Object.entries(autoCompactWindow.perModelTokens);
  if (perModelEntries.length === 0) return { autoCompactWindow: autoCompactWindow.tokens };
  return {
    autoCompactWindow: autoCompactWindow.tokens,
    modelSettings: Object.fromEntries(perModelEntries.map(([model, tokens]) => [model, { autoCompactWindow: tokens }])),
  };
}

/**
 * Where the restore hook is: `dist/hooks/claudeSkillsRestoreHook.js`, beside this module's `dist/utils/`. Run by the bot's own
 * `node` (written at every launch, as the todo hook's); the hook command checks the file first, so a launch from the sources
 * (the test runner, where it is `.ts`) simply has no restore.
 */
export const claudeSkillsRestoreHookPath = path.join(__dirname, '..', 'hooks', 'claudeSkillsRestoreHook.js');

/**
 * @description The folder inside `DATA_DIR` where the restore's slots of one compaction leave their done-markers, so the parts
 * land strictly by number (`hooks/claudeSkillsRestoreHook.ts`). Shared by every session: a marker is named after its
 * compaction, and old ones are swept by the slots themselves.
 */
export function getSkillsRestoreOrderDir(dataDir: string): string {
  return path.join(dataDir, 'skills-restore-order');
}

/**
 * @description The instruction the hook adds to a compaction the bot did not
 * issue: D3 + the resume guidance, with the self-review section while `/compact_self_review` is on for the session's topic
 * and without it while off. No closing section — that one exists for the
 * bot's own idle-compaction report, which an overflow compaction never feeds; the
 * checklist then ends the summary itself.
 */
export function getHookCompactionInstruction(isWithInstructionGaps: boolean): string {
  return buildCompactionInstruction({
    bakesSummaryGuidance: false,
    summaryGuidance: compactionSummaryGuidance,
    bakesResumeGuidance: false,
    resumeGuidance: getCompactionResumeGuidance(isWithInstructionGaps),
  }) ?? '';
}

/**
 * The shell that reads the session id out of the hook's stdin JSON (`session_id`, which is what the bot named the flag
 * after) and empties it unless it is made of the characters a flag name may hold: the text comes from outside the bot and
 * must never take the path out of the flag folder.
 */
const readSessionIdFromHookInputShell = `sed -n 's/.*"session_id" *: *"\\([^"]*\\)".*/\\1/p'`;

/**
 * @description Build the hook's shell script (written to {@link claudePreCompactHookScriptFileName}): print nothing when the hook's stdin (the `PreCompact` input JSON) already
 * contains `alreadySentMarker`; otherwise print `instructionWithoutGaps` when a flag named after the input's `session_id`
 * exists in `offFlagDir` (the topic's `/compact_self_review` is off, `utils/compactSelfReviewFlags.ts`) and `instruction` when it
 * does not. The marker is matched as a fixed string against the raw JSON, so it must be text JSON leaves unescaped — the
 * caller passes the resume guidance both variants share, and a test pins that it qualifies.
 */
export function buildPreCompactHookScript(input: {
  instruction: string;
  instructionWithoutGaps: string;
  alreadySentMarker: string;
  offFlagDir: string;
}): string {
  return [
    'input=$(cat)',
    `if printf '%s' "$input" | grep -qF -e ${shellSingleQuote(input.alreadySentMarker)}; then exit 0; fi`,
    `session=$(printf '%s' "$input" | ${readSessionIdFromHookInputShell})`,
    `case "$session" in ''|*[!A-Za-z0-9_-]*) session= ;; esac`,
    `if [ -n "$session" ] && [ -e ${shellSingleQuote(input.offFlagDir)}/"$session" ]; then printf '%s\\n' ${shellSingleQuote(input.instructionWithoutGaps)}; else printf '%s\\n' ${shellSingleQuote(input.instruction)}; fi`,
  ].join('; ');
}

/**
 * The file in `DATA_DIR` that holds the `PreCompact` hook's script ({@link buildPreCompactHookScript}). The launch settings name it
 * in a short command ({@link buildPreCompactHookFileCommand}): after every compaction Claude Code writes `PreCompact [<command>]
 * completed successfully` into the conversation, and the script inline carried the instruction text twice — about 3 000 tokens
 * per compaction in every topic (TGC-78). Shared by every launch: its text is the same for all of them.
 */
export const claudePreCompactHookScriptFileName = 'claude-pre-compact-hook.sh';

/**
 * @description The `PreCompact` command the launch settings carry: `sh <scriptPath>`, which runs the script with the hook's own
 * stdin. A plain `sh` call, as every hook command already is, so it needs no exec bit and runs wherever the inline script ran.
 */
export function buildPreCompactHookFileCommand(scriptPath: string): string {
  return `sh ${shellSingleQuote(scriptPath)}`;
}

/**
 * @description The shell commands of the restore's `SessionStart` hook slots: slot `i` (1-based) runs `nodePath hookPath i
 * slotCount <unavailableSkillsDir or ''> orderDir` and prints part `i` of the restore, or nothing, in turn after slot `i - 1`
 * (the chain's markers go to `orderDir`). The folders come after the numbers, an empty argument for none, so a hook of either
 * age reads a command line of either age (an older one ignores the chain's folder; a newer one without it runs no chain). A
 * missing hook file (a launch from the sources) prints nothing; every command reads its input whole (the CLI must never
 * write into a closed pipe) and exits 0 — a hook failure must never stop the agent.
 */
export function buildSkillsRestoreHookCommands(input: { nodePath: string; hookPath: string; slotCount: number; unavailableSkillsDir: string | null; orderDir: string }): string[] {
  const hook = shellSingleQuote(input.hookPath);
  const folderArguments = `${shellSingleQuote(input.unavailableSkillsDir ?? '')} ${shellSingleQuote(input.orderDir)}`;
  return Array.from({ length: input.slotCount }, (_unused, index) => [
    `[ -f ${hook} ] || { cat > /dev/null; exit 0; }`,
    `${shellSingleQuote(input.nodePath)} ${hook} ${index + 1} ${input.slotCount} ${folderArguments}`,
    'exit 0',
  ].join('; '));
}

/**
 * Where the send's end-turn hook is: `dist/hooks/claudeSendEndTurnHook.js`, beside this module's `dist/utils/`, run by the bot's own
 * `node`; the command checks the file first, so a launch from the sources (the test runner, where it is `.ts`) never ends a turn.
 */
export const claudeSendEndTurnHookPath = path.join(__dirname, '..', 'hooks', 'claudeSendEndTurnHook.js');

/** The bot's send tool as Claude Code names it: the end-turn hook's matcher, and the one tool name the hook acts on. */
export const claudeSendMessagesToolName = `mcp__${schedulerMcpServerName}__send_messages_to_user`;

/**
 * How long the CLI lets the end-turn hook run, in seconds: it reads its stdin and prints one line, and the CLI holds the agent until
 * it ends — a hook cut off prints nothing, so the turn just goes on.
 */
export const sendEndTurnHookTimeoutSeconds = 10;

/**
 * @description The shell command of the send's end-turn `PostToolUse` hook (`hooks/claudeSendEndTurnHook.ts`, TGC-69): `nodePath
 * hookPath <send tool name> <confirmation>`, which prints `{"continue": false}` when the send was marked as the turn's last and every
 * item landed. The two values are the launch's `endTurnSend`, the one its inbox hook gets too. A missing hook file prints nothing; the
 * command reads its input whole and exits 0 — a hook failure must never stop the agent.
 */
export function buildSendEndTurnHookCommand(input: { nodePath: string; hookPath: string; endTurnSend: ClaudeEndTurnSend }): string {
  const hook = shellSingleQuote(input.hookPath);
  const { sendToolName, confirmation } = input.endTurnSend;
  return [
    `[ -f ${hook} ] || { cat > /dev/null; exit 0; }`,
    `${shellSingleQuote(input.nodePath)} ${hook} ${shellSingleQuote(sendToolName)} ${shellSingleQuote(confirmation)}`,
    'exit 0',
  ].join('; ');
}

/** Command hooks under one matcher (none: every compaction, every tool); `timeout` in seconds (none: the CLI's default). */
type CommandHookGroups = Array<{ matcher?: string; hooks: Array<{ type: 'command'; command: string; timeout?: number }> }>;

/** The `SessionStart` source of a compaction, auto or manual: the matcher of the restore's hooks. */
const sessionStartCompactMatcher = 'compact';

/**
 * How long the CLI lets one restore slot run, in seconds. The CLI holds the compaction — and so the agent — until its hooks
 * end, and its default is far longer than this work needs (read one transcript epoch and a few files, then wait for the
 * slots before it — the chain gives up by itself well inside this, `skillsRestoreSlotChainTimings`); a slot cut off prints
 * nothing, which every slot already does on any failure.
 */
export const skillsRestoreHookTimeoutSeconds = 30;

/**
 * @description The `--settings` payload: the `PreCompact` command hook (auto AND manual compactions), the ONE `PostToolUse`
 * inbox hook (every tool: the project board's changes and the accounts note reach a working agent with its next tool result,
 * `utils/midTurnInbox.ts`), when given the send's end-turn `PostToolUse` hook under the send tool's own matcher
 * ({@link claudeSendMessagesToolName}) and, when there are any, the restore's `SessionStart` hooks for the `compact` source.
 */
export function buildClaudeLaunchHookSettings(commands: { preCompact: string; postToolUse: string; sendEndTurn?: string | null; sessionStartCompact: readonly string[] }): {
  hooks: { PreCompact: CommandHookGroups; PostToolUse: CommandHookGroups; SessionStart?: CommandHookGroups };
} {
  const hooks: { PreCompact: CommandHookGroups; PostToolUse: CommandHookGroups; SessionStart?: CommandHookGroups } = {
    PreCompact: [{ hooks: [{ type: 'command', command: commands.preCompact }] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: commands.postToolUse }] }],
  };
  if (commands.sendEndTurn !== undefined && commands.sendEndTurn !== null) {
    hooks.PostToolUse.push({
      matcher: claudeSendMessagesToolName,
      hooks: [{ type: 'command', command: commands.sendEndTurn, timeout: sendEndTurnHookTimeoutSeconds }],
    });
  }
  if (commands.sessionStartCompact.length > 0) {
    hooks.SessionStart = [{
      matcher: sessionStartCompactMatcher,
      hooks: commands.sessionStartCompact.map((command) => ({ type: 'command' as const, command, timeout: skillsRestoreHookTimeoutSeconds })),
    }];
  }
  return { hooks };
}

/**
 * What a launch's settings include besides the compaction guidance and the todo inbox. A json-stream / per-turn launch:
 *
 *  - `skillsRestore` — the skills restore. `unavailableSkillsDir`: the folder of the bot's own skills when this launch does NOT
 *    load them (switched off, or a CLI too old for `--plugin-dir`), so the restore calls them "not available now" instead of
 *    handing their text to a session that cannot load them;
 *  - `autoCompactWindow` — the `autoCompactWindow` the launch carries (`getLaunchAutoCompactWindow`: the context cap, or the
 *    full window of a conversation the bot compacts on idle, with the user's own smaller per-model sizes beside it), `null` for none
 *    (`utils/claudeAutoCompactWindow.ts`).
 *
 * A json-stream / per-turn launch also carries the send's end-turn hook (TGC-69). The tmux backend (frozen) gets none of these:
 * `skillsRestore: null`.
 */
export type ClaudeLaunchHookOptions =
  | { skillsRestore: null }
  | { skillsRestore: { unavailableSkillsDir: string | null }; autoCompactWindow: LaunchAutoCompactWindowSetting | null };

/**
 * @description Write the launch settings file and return the `--settings <path>` argument pair for a Claude
 * launch of `account` (`null` = the main one, `~/.claude`). Rewritten on every launch
 * (atomic rename, so a concurrently starting session never reads a half-written file) so a changed guidance
 * reaches the next session — and a file an agent rewrote between launches (`DATA_DIR` is writable by the agents' user) never does:
 * Claude Code reads the file once at its start and keeps that content (2.1.304). Each kind of launch
 * ({@link ClaudeLaunchHookOptions}) has a file of its own.
 *
 * Only the LAST `--settings` a launch carries counts (probed on 2.1.304), so a named account gets ONE file of its own per kind, in its
 * directory: the hooks plus what keeps it on its own sign-in — the address, what the settings files set emptied, the `apiKeyHelper` that
 * reads a pasted key. The main account's launches share the hook file in `dataDir`. A write failure of the shared file returns
 * `[]` and only logs (the hooks improve a summary, they must never stop an agent from starting); a named account's
 * settings go inline instead: it must never start without them.
 */
export function prepareClaudeCompactHookFlags(dataDir: string, account: ClaudeLaunchAccount | null, options: ClaudeLaunchHookOptions): string[] {
  const { skillsRestore } = options;
  // ONE value for both hooks of this launch, baked into its settings: they agree on which send ends the turn by construction, whatever
  // `dist/` holds later (a changed sentence then costs a session launched before it the stop, never the inbox note).
  const endTurnSend: ClaudeEndTurnSend | null = skillsRestore === null ? null : { sendToolName: claudeSendMessagesToolName, confirmation: sendEndTurnConfirmation };
  const autoCompactWindow = options.skillsRestore === null ? null : options.autoCompactWindow;
  const hookSettings = buildClaudeLaunchHookSettings({
    preCompact: preparePreCompactHookCommand(dataDir),
    // Beside the end-turn hook the inbox stays for a send that ends the turn: the stop can drop this hook's output (TGC-69).
    postToolUse: buildMidTurnInboxHookCommand(getMidTurnInboxDir(dataDir), process.execPath, endTurnSend),
    sendEndTurn: endTurnSend === null ? null : buildSendEndTurnHookCommand({ nodePath: process.execPath, hookPath: claudeSendEndTurnHookPath, endTurnSend }),
    sessionStartCompact: skillsRestore === null
      ? []
      : buildSkillsRestoreHookCommands({
        nodePath: process.execPath,
        hookPath: claudeSkillsRestoreHookPath,
        slotCount: skillsRestoreSlotCount,
        unavailableSkillsDir: skillsRestore.unavailableSkillsDir,
        orderDir: getSkillsRestoreOrderDir(dataDir),
      }),
  });
  const launchSettings = autoCompactWindow === null ? hookSettings : { ...hookSettings, ...buildAutoCompactWindowSettings(autoCompactWindow) };
  const settingsKind: ClaudeLaunchSettingsKind | null = skillsRestore === null ? null : skillsRestore.unavailableSkillsDir === null ? 'withBotSkills' : 'withoutBotSkills';
  if (account !== null) {
    const settings = { ...launchSettings, ...account.settings };
    const kindStem = settingsKind === null ? path.parse(claudeProfileLaunchSettingsFileName).name : claudeProfileLaunchSettingsFileStems[settingsKind];
    const fileName = getClaudeLaunchSettingsFileName(getAccountFileStem(kindStem, account.settings), autoCompactWindow);
    const written = writeLaunchSettingsFile(account.configDir, path.join(account.configDir, fileName), settings);
    return [claudeSettingsFlag, written ?? JSON.stringify(settings)];
  }
  const fileName = settingsKind === null ? claudeCompactHookSettingsFileName : getClaudeLaunchSettingsFileName(claudeLaunchSettingsFileStems[settingsKind], autoCompactWindow);
  const written = writeLaunchSettingsFile(dataDir, path.join(dataDir, fileName), launchSettings);
  return written === null ? [] : [claudeSettingsFlag, written];
}

/**
 * @description The `PreCompact` script of an instance whose data folder is `dataDir`: both variants of the instruction, the marker
 * of a bot-issued one, and the folder of the `/compact_self_review` flags in `dataDir`.
 */
export function getPreCompactHookScript(dataDir: string): string {
  return buildPreCompactHookScript({
    instruction: getHookCompactionInstruction(true),
    instructionWithoutGaps: getHookCompactionInstruction(false),
    alreadySentMarker: compactionResumeGuidanceWithoutGaps,
    offFlagDir: getClaudeCompactSelfReviewOffDir(dataDir),
  });
}

/**
 * @description Write the `PreCompact` script to `DATA_DIR` ({@link claudePreCompactHookScriptFileName}) and return the short command
 * that runs it. Rewritten on every launch, as the settings files are, so a changed guidance — or a script an agent rewrote — is
 * replaced; a session already running then runs the current script at its next compaction, whose skip marker is the text the
 * bot's own `/compact` carries now. A write failure falls back to the whole script inline (the command before TGC-78): the
 * guidance must never be lost to a full disk. Every launch settings file is written whole, so an old inline entry never stays
 * beside the short one.
 */
function preparePreCompactHookCommand(dataDir: string): string {
  const script = getPreCompactHookScript(dataDir);
  const scriptPath = writeDataFileAtomically(dataDir, path.join(dataDir, claudePreCompactHookScriptFileName), `${script}\n`);
  return scriptPath === null ? script : buildPreCompactHookFileCommand(scriptPath);
}

/** Write `settings` to `settingsPath` atomically (`0600`); the path, or `null` when the write failed (logged). */
function writeLaunchSettingsFile(dir: string, settingsPath: string, settings: object): string | null {
  return writeDataFileAtomically(dir, settingsPath, JSON.stringify(settings));
}

/** Write `text` to `filePath` atomically (`0600`, a temp file renamed over it); the path, or `null` when the write failed (logged). */
function writeDataFileAtomically(dir: string, filePath: string, text: string): string | null {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    dataDirFs.mkdirSync(dir, { recursive: true });
    dataDirFs.writeFileSync(tmpPath, text, { mode: 0o600 });
    dataDirFs.renameSync(tmpPath, filePath);
  } catch (e) {
    console.warn(`[compact-hook] cannot write ${filePath}:`, e);
    try { dataDirFs.unlinkSync(tmpPath); } catch { /* never written */ }
    return null;
  }
  return filePath;
}
