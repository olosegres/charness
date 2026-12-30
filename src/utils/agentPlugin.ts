/**
 * @description The skills Charness gives every agent session it starts (`agent-plugin/` at the package root, a
 * Claude Code plugin named `charness`): `charness-orchestration` (an add-on to the session's own manager skill),
 * `charness-delivery-loop` (the fallback for a session with none) and the two worker-delegation skills, which name the
 * bot's own tools. The operator's own sessions outside the bot never get them. The «Bot skills» switch
 * (`utils/botSkills.ts`, `/bot_skills`) turns them off: per conversation for Claude, for the whole instance for OpenCode.
 *
 *  - Claude Code loads the folder through `--plugin-dir` on every bot launch of an agent session — also under
 *    `--setting-sources project,local` (a Jira session), probed on 2.1.310 — and lists the skills as
 *    `charness:<folder>` beside the user's and the project's own. A CLI older than the flag
 *    (`minPluginDirClaudeCodeVersion`) refuses to start with it, so a CLI KNOWN to be that old starts without the skills;
 *    a launch never waits for the version (see {@link getClaudeAgentPluginFlags}).
 *  - OpenCode reads `OPENCODE_CONFIG_DIR` once, when its server starts, and adds the `skills/` of that folder to the
 *    project's and the user's own (probed on the installed build; `OPENCODE_CONFIG_CONTENT` was no option: its
 *    `skills` list REPLACES the project's). The folder is a bot-owned one in `DATA_DIR` whose `skills` links to the
 *    package's, because OpenCode writes files (`.gitignore`) into it — inside the package they would dirty a checkout
 *    the bot runs from. One server serves every topic, so only the INSTANCE value of the switch decides whether it gets the
 *    folder; a server started the other way round is replaced at the boot step ({@link getOpenCodeAgentSkillsServerAction}).
 */

import fs from 'fs';
import path from 'path';
import { checkIsClaudePluginDirSupported, minPluginDirClaudeCodeVersion } from './claudeCodeVersion';
import type { InstalledClaudeCode } from './claudeModelVersions';
import { getCliVersionDisplay, readCliVersionOnce, type CliVersionDisplay, type CliVersionReading } from './cliVersionRead';
import { dataDirFs } from '../dataDirFs';

/**
 * How long a `claude --version` read may take before it gives up: the version then stays unknown — launches take the flag
 * meanwhile, they never wait for the read — and the next launch reads again. The CLI answers in about a second on a calm host
 * but much slower on a loaded one; 20 s is the budget of the bot's `claude auth status` probe (`claudeAuthStatusProbeTimeoutMs`)
 * for the same reason.
 */
const claudeVersionReadTimeoutMs = 20_000;

const agentPluginDirName = 'agent-plugin';
export const agentPluginSkillsDirName = 'skills';

/**
 * @description The plugin folder that ships in the package, two levels above this module (`src/utils` under tsx,
 * `dist/utils` once built), or null when it is missing (a broken install): a launch then goes without it rather than
 * failing on a folder Claude Code cannot load.
 */
export function resolveAgentPluginDir(): string | null {
  const pluginDir = path.join(fs.realpathSync(__dirname), '..', '..', agentPluginDirName);
  return fs.existsSync(path.join(pluginDir, agentPluginSkillsDirName)) ? pluginDir : null;
}

/**
 * @description The folder of the bot's skills when a launch does NOT load them (its `pluginFlags` from
 * {@link getClaudeAgentPluginFlags} are empty: switched off, or a CLI known to be too old for the flag), else
 * `null`. The skills restore after a compaction (`utils/skillsRestore.ts`) calls a skill from there "not available now"
 * instead of handing its text to a session that cannot load it.
 */
export function getUnloadedAgentSkillsDir(pluginFlags: readonly string[], pluginDir: string | null = resolveAgentPluginDir()): string | null {
  if (pluginFlags.length > 0 || pluginDir === null) return null;
  return path.join(pluginDir, agentPluginSkillsDirName);
}

/** What `claude --version` gave (`2.1.310 (Claude Code)`), or why it gave none: {@link CliVersionReading}. */
export type ClaudeCodeVersionReading = CliVersionReading;

/**
 * How long `/version` and `/doctor` wait for a version read still under way before they say it is being read: a busy host may
 * need the read's whole deadline, and a command that waited for it would hold its topic's next updates that long.
 */
const claudeVersionDisplayWaitMs = 2_000;

/**
 * @description What `/version` and `/doctor` show of Claude Code ({@link CliVersionDisplay}): `reading` while a read still runs
 * after {@link claudeVersionDisplayWaitMs} — it is never cut short: it is the version the next launches go by.
 */
export type ClaudeCodeVersionDisplay = CliVersionDisplay;

/** One binary's version state: the last version it reported, and the one `claude --version` that runs now, if any. */
interface ClaudeVersionState {
  readVersion: string | null;
  /** The file {@link readVersion} was read from ({@link readBinaryStamp}, taken as the read began). */
  readFrom: string | null;
  pendingRead: Promise<ClaudeCodeVersionReading> | null;
}

/**
 * Each Claude binary's version state, shared by every caller (a launch, `/version`, `/doctor`, the boot's warm read): one
 * `claude --version` at a time per binary, a read version kept for the bot process (a hot reload or a restart reads again;
 * `/version` refreshes it in the background), a failed read not kept, so the next call reads again. Sessions started together
 * would otherwise each start a CLI — the very load that makes the read slow.
 */
const claudeVersionStateByBinary = new Map<string, ClaudeVersionState>();

function getClaudeVersionState(claudeBinary: string): ClaudeVersionState {
  let state = claudeVersionStateByBinary.get(claudeBinary);
  if (state === undefined) {
    state = { readVersion: null, readFrom: null, pendingRead: null };
    claudeVersionStateByBinary.set(claudeBinary, state);
  }
  return state;
}

/** Which file the binary's path leads to now: an update puts another one there. `null`: none that can be looked at. */
function readBinaryStamp(claudeBinary: string): string | null {
  try {
    const { dev, ino, size, mtimeMs } = fs.statSync(claudeBinary);
    return [dev, ino, size, mtimeMs].join(':');
  } catch {
    return null;
  }
}

/** @description Run `claude --version` of `claudeBinary` once; never rejects. */
function runClaudeVersionRead(claudeBinary: string, timeoutMs: number): Promise<ClaudeCodeVersionReading> {
  return readCliVersionOnce({ command: claudeBinary, args: ['--version'] }, timeoutMs);
}

/** @description Start the binary's one read; a success becomes its version, a failure (logged with its reason) keeps whatever version it had. */
function startClaudeVersionRead(state: ClaudeVersionState, claudeBinary: string, timeoutMs: number): Promise<ClaudeCodeVersionReading> {
  const readFrom = readBinaryStamp(claudeBinary);
  const read = runClaudeVersionRead(claudeBinary, timeoutMs).then((reading) => {
    if (state.pendingRead === read) state.pendingRead = null;
    if (reading.version !== null) {
      state.readVersion = reading.version;
      state.readFrom = readFrom;
      return reading;
    }
    console.log(`[agentPlugin] \`${claudeBinary} --version\` gave no version: ${reading.failureReason}; ${state.readVersion === null ? 'the next launch reads it again' : `the version read before, ${state.readVersion}, stays`}`);
    return reading;
  });
  state.pendingRead = read;
  return read;
}

/**
 * @description `claude --version` of `claudeBinary`: the version kept for the process, else the read under way, else a new
 * read (see {@link claudeVersionStateByBinary}). `timeoutMs` bounds only a read this call starts, and every caller that comes
 * meanwhile shares that read: a short deadline here would leave the version unknown — and a too-old CLI unprotected — for them all.
 */
export function readClaudeCodeVersion(claudeBinary: string, timeoutMs: number = claudeVersionReadTimeoutMs): Promise<ClaudeCodeVersionReading> {
  const state = getClaudeVersionState(claudeBinary);
  if (state.readVersion !== null) return Promise.resolve({ version: state.readVersion });
  return state.pendingRead ?? startClaudeVersionRead(state, claudeBinary, timeoutMs);
}

/**
 * @description The version `/version` and `/doctor` show: the shared read of {@link readClaudeCodeVersion}, awaited at most
 * `waitMs` — after that `reading`, while the read itself goes on.
 */
export async function getClaudeCodeVersionDisplay(claudeBinary: string, waitMs: number = claudeVersionDisplayWaitMs): Promise<ClaudeCodeVersionDisplay> {
  let waitTimer: NodeJS.Timeout | undefined;
  const waitEnd = new Promise<null>((resolve) => {
    waitTimer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    const reading = await Promise.race([readClaudeCodeVersion(claudeBinary), waitEnd]);
    if (reading === null) return { kind: 'reading' };
    return getCliVersionDisplay(reading);
  } finally {
    clearTimeout(waitTimer);
  }
}

/**
 * @description Read a kept version again in the background — `/version` shows the kept one and the next `/version` the fresh
 * one (Claude Code updates itself in place); a failed read keeps the old version. Nothing when no version is kept or a read
 * already runs. Resolves the started read, else null.
 */
export function refreshClaudeCodeVersion(claudeBinary: string): Promise<ClaudeCodeVersionReading> | null {
  const state = getClaudeVersionState(claudeBinary);
  if (state.readVersion === null || state.pendingRead !== null) return null;
  return startClaudeVersionRead(state, claudeBinary, claudeVersionReadTimeoutMs);
}

/**
 * @description The version kept for `claudeBinary`, or null while none is (a read still runs, or the last one failed) —
 * without waiting. With nothing kept and no read running it starts one, so a later launch knows.
 */
export function getKnownClaudeCodeVersion(claudeBinary: string): string | null {
  const state = getClaudeVersionState(claudeBinary);
  if (state.readVersion === null && state.pendingRead === null) void startClaudeVersionRead(state, claudeBinary, claudeVersionReadTimeoutMs);
  return state.readVersion;
}

/**
 * @description What is known now of the Claude Code the next start runs, for a screen that must not wait and must not show what an older one
 * said. Claude Code updates itself under the running bot: once another file stands at the binary's path, its version is read in the
 * background and `changed` answers until it is known. A wrapper script at that path hides an update, until `/version` reads it again.
 */
export function getInstalledClaudeCode(claudeBinary: string): InstalledClaudeCode {
  const version = getKnownClaudeCodeVersion(claudeBinary);
  if (version === null) return { kind: 'notRead' };
  const state = getClaudeVersionState(claudeBinary);
  if (state.readFrom === readBinaryStamp(claudeBinary)) return { kind: 'known', version };
  if (state.pendingRead === null) void startClaudeVersionRead(state, claudeBinary, claudeVersionReadTimeoutMs);
  return { kind: 'changed' };
}

let isOldClaudeAnnounced = false;
/** The binaries a launch started with the flag before their version was known: said once per binary. */
const binariesLaunchedWithUnknownVersion = new Set<string>();

/**
 * @description The Claude Code flags that load the bot's skills into an agent session: `--plugin-dir <folder>` — none
 * when the conversation has the skills switched off (`isBotSkillsEnabled`, read at every launch and resume), when the
 * folder is missing, or when the CLI is KNOWN to be older than the flag (announced once): an unknown option would stop the
 * launch itself. A launch never waits for the version read: on a loaded host it takes many seconds (a CI runner booting
 * 16 bots: past the 20 s a test gave the launch), and the version is only kept once read. While it is not known — read
 * under way, or failed (its reason is logged) — the launch takes the flag: only a CLI older than 2.0.25 refuses it, and
 * the next launch of such a CLI, its version read by then, goes without.
 */
export async function getClaudeAgentPluginFlags(
  claudeBinary: string,
  isBotSkillsEnabled: boolean,
  pluginDir: string | null = resolveAgentPluginDir(),
  getKnownVersion: (binary: string) => string | null = getKnownClaudeCodeVersion,
): Promise<string[]> {
  if (!isBotSkillsEnabled || pluginDir === null) return [];
  const version = getKnownVersion(claudeBinary);
  if (version === null) {
    if (!binariesLaunchedWithUnknownVersion.has(claudeBinary)) {
      binariesLaunchedWithUnknownVersion.add(claudeBinary);
      console.log(`[agentPlugin] the version of Claude Code (${claudeBinary}) is not known yet; its sessions get --plugin-dir without waiting for it, as any ${minPluginDirClaudeCodeVersion} or newer takes the flag`);
    }
    return ['--plugin-dir', pluginDir];
  }
  if (!checkIsClaudePluginDirSupported(version)) {
    if (!isOldClaudeAnnounced) {
      isOldClaudeAnnounced = true;
      console.log(`[agentPlugin] Claude Code ${version} predates --plugin-dir (${minPluginDirClaudeCodeVersion}); its sessions start without the bot's skills`);
    }
    return [];
  }
  return ['--plugin-dir', pluginDir];
}

/** OpenCode's variable naming an extra config folder, searched like a project's `.opencode` (its `skills/` included). */
export const openCodeConfigDirEnvName = 'OPENCODE_CONFIG_DIR';
/** The bot's OpenCode config folder inside `DATA_DIR` (it holds the `skills` link). */
export const openCodeAgentConfigDirName = 'opencode-config';

/** @description The bot-owned OpenCode config folder in `DATA_DIR`. */
export function getOpenCodeAgentConfigDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), openCodeAgentConfigDirName);
}

/**
 * @description Make the bot's OpenCode config folder hold a `skills` link to the package's skills (created, or
 * re-pointed when a move of the package left it stale) and return the folder; null when there is nothing to link or a
 * `skills` there is not the bot's link (left alone) or the folder cannot be written — the server then starts without
 * the bot's skills.
 */
export function prepareOpenCodeAgentConfigDir(dataDir: string, pluginDir: string | null = resolveAgentPluginDir()): string | null {
  if (pluginDir === null) return null;
  const configDir = getOpenCodeAgentConfigDir(dataDir);
  const skillsLink = path.join(configDir, agentPluginSkillsDirName);
  const skillsTarget = path.join(pluginDir, agentPluginSkillsDirName);
  try {
    dataDirFs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const existing = fs.lstatSync(skillsLink, { throwIfNoEntry: false });
    if (existing && !existing.isSymbolicLink()) {
      console.warn(`[agentPlugin] ${skillsLink} is not the bot's link; OpenCode starts without the bot's skills`);
      return null;
    }
    if (existing && fs.readlinkSync(skillsLink) === skillsTarget) return configDir;
    if (existing) dataDirFs.unlinkSync(skillsLink);
    dataDirFs.symlinkSync(skillsTarget, skillsLink, 'dir');
    return configDir;
  } catch (e) {
    console.warn(`[agentPlugin] cannot prepare ${configDir}; OpenCode starts without the bot's skills:`, e instanceof Error ? e.message : e);
    return null;
  }
}

let isOperatorConfigDirAnnounced = false;

/**
 * @description What the `opencode serve` the bot starts gets on top of its environment: `OPENCODE_CONFIG_DIR` naming the
 * bot's folder — nothing when the instance has the skills switched off (`isBotSkillsEnabled`, the instance value), the
 * operator set the variable (theirs is kept; announced once) or the folder cannot be prepared.
 */
export function getOpenCodeAgentConfigEnv(env: NodeJS.ProcessEnv, dataDir: string, isBotSkillsEnabled: boolean): Record<string, string> {
  if (!isBotSkillsEnabled) return {};
  if (env[openCodeConfigDirEnvName]) {
    if (!isOperatorConfigDirAnnounced) {
      isOperatorConfigDirAnnounced = true;
      console.log(`[agentPlugin] ${openCodeConfigDirEnvName} is set by the operator and kept; OpenCode topics go without the bot's skills`);
    }
    return {};
  }
  const configDir = prepareOpenCodeAgentConfigDir(dataDir);
  return configDir === null ? {} : { [openCodeConfigDirEnvName]: configDir };
}

/**
 * @name OpenCodeServerLaunchReading
 * @description What the bot can read about the running OpenCode server's launch: `none` — no server answers on its
 * endpoint (a Claude-only instance, OpenCode not started yet); `unknown` — a server answers but is not a process it
 * can identify as `opencode … serve` (a server elsewhere, a test's stand-in, no `/proc`, a listener whose PID it
 * cannot read — another user's, or no `lsof` / `ss`); otherwise the
 * `OPENCODE_CONFIG_DIR` it was started with (null: none) and whether the bot owns it (its process record).
 */
export type OpenCodeServerLaunchReading =
  | { kind: 'none' }
  | { kind: 'unknown' }
  | { kind: 'openCodeServe'; configDir: string | null; isOwnedByBot: boolean };

/**
 * @description The reading when no listener PID could be found: `none` only if no server answers its health check —
 * a PID that cannot be read (another user's process, no `lsof` / `ss`) does not prove there is no server.
 */
export function getPidlessServerLaunchReading(isServerAnswering: boolean): OpenCodeServerLaunchReading {
  return isServerAnswering ? { kind: 'unknown' } : { kind: 'none' };
}

/** @description What the `/proc` entries of a server's process say, before the bot's own record of who started it. */
export type OpenCodeServeProcessReading = { kind: 'unknown' } | { kind: 'openCodeServe'; configDir: string | null };

const openCodeServeCommand = 'serve';
const openCodeExecutableNamePrefix = 'opencode';
const procEntrySeparator = '\0';

/**
 * @description Whether a process's argv is an `opencode … serve` (the executable's name starts with `opencode`): a test's
 * stand-in, a runner holding a fixture server or another tool on the port is not — and is never stopped.
 */
export function checkIsOpenCodeServeCommand(argv: readonly string[]): boolean {
  return path.basename(argv[0] ?? '').startsWith(openCodeExecutableNamePrefix) && argv.includes(openCodeServeCommand);
}

/** @description Read a server's launch from its argv and its `/proc/<pid>/environ` contents. */
export function parseOpenCodeServerLaunch(argv: readonly string[], environ: string): OpenCodeServeProcessReading {
  if (!checkIsOpenCodeServeCommand(argv)) return { kind: 'unknown' };
  const prefix = `${openCodeConfigDirEnvName}=`;
  const entry = environ.split(procEntrySeparator).find((variable) => variable.startsWith(prefix));
  return { kind: 'openCodeServe', configDir: entry === undefined ? null : entry.slice(prefix.length) };
}

/**
 * @name OpenCodeAgentSkillsExpectation
 * @description What the boot step expects of the running server's launch: `unmanaged` — the bot offers no folder and never
 * replaces a server for the skills (the operator's own `OPENCODE_CONFIG_DIR`, no plugin folder, a folder that cannot be
 * prepared: a replacement would come up the same way and the next boot would replace it again); `offered` — the server must
 * have been started with `configDir`; `withheld` — the instance switched the skills off, so the server must NOT carry the
 * bot's `configDir`.
 */
export type OpenCodeAgentSkillsExpectation =
  | { kind: 'unmanaged' }
  | { kind: 'offered'; configDir: string }
  | { kind: 'withheld'; configDir: string };

/**
 * @description The expectation for a server of the instance whose switch reads `isBotSkillsEnabled`. The folder an
 * `offered` server must carry is prepared here, so it is the folder a new server WOULD get.
 */
export function getOpenCodeAgentSkillsExpectation(env: NodeJS.ProcessEnv, dataDir: string, isBotSkillsEnabled: boolean): OpenCodeAgentSkillsExpectation {
  if (env[openCodeConfigDirEnvName]) return { kind: 'unmanaged' };
  if (!isBotSkillsEnabled) return { kind: 'withheld', configDir: getOpenCodeAgentConfigDir(dataDir) };
  const configDir = prepareOpenCodeAgentConfigDir(dataDir);
  return configDir === null ? { kind: 'unmanaged' } : { kind: 'offered', configDir };
}

/**
 * @name OpenCodeAgentSkillsServerAction
 * @description What the boot step does about the running server: nothing (no server runs, it was started the way the
 * switch says, or the bot manages nothing); replace it (an `opencode serve` the bot owns, started the other way); or leave
 * it and say why — a server the bot does not own (locked decision D5: never touched), or a listener it cannot identify.
 */
export type OpenCodeAgentSkillsServerAction = 'none' | 'replace' | 'skipNotOwned' | 'skipUnidentified';

/** @description Decide the boot step's action from the server's launch and what the switch expects of it. */
export function getOpenCodeAgentSkillsServerAction(reading: OpenCodeServerLaunchReading, expectation: OpenCodeAgentSkillsExpectation): OpenCodeAgentSkillsServerAction {
  if (expectation.kind === 'unmanaged' || reading.kind === 'none') return 'none';
  if (reading.kind === 'unknown') return 'skipUnidentified';
  const isCarryingBotFolder = reading.configDir === expectation.configDir;
  if (isCarryingBotFolder === (expectation.kind === 'offered')) return 'none';
  return reading.isOwnedByBot ? 'replace' : 'skipNotOwned';
}
