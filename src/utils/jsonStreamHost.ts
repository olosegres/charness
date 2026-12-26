/**
 * @description Host layout + IO primitives for the json-stream Claude backend's
 * EXTERNAL process transport (plan 2026-07-05-jsonstream-restart-isolation).
 *
 * The `claude -p … stream-json` process is NOT a bot child any more: a `#!/bin/sh`
 * wrapper hosts it inside a detached tmux session, with stdio rerouted to files
 * under `DATA_DIR/jsonstream/<serialized key with ":" → "_">/` (Telegram:
 * `<chatId>_<threadId>`):
 *
 *   stdin.fifo    ← the bot's control/user-turn writes (claude holds it `0<>`,
 *                   i.e. open read-write on fd 0, so a bot restart — the writer
 *                   dying — never EOFs claude's stdin; proven by the P1 probe)
 *   stdout.jsonl  ← append-only stream-json event log the bot TAILS from a byte
 *                   offset (deltas keep landing while the bot is down)
 *   stderr.log    ← passive; read only for spawn-fail / exit diagnostics
 *   pid, exitcode ← written by the wrapper; the adapter's poll tick uses them
 *                   for exit detection (pid-alive + exitcode file)
 *   wrapper.sh    ← the generated host script itself
 *   question.json ← the pending AskUserQuestion control_request (written when
 *                   surfaced, removed when resolved) so an adopt after a bot
 *                   restart can still answer it over the FIFO
 *
 * Everything here is either pure decision logic (tail offsets, wrapper text,
 * name codecs) or a thin fs primitive (FIFO open/write, pid/exitcode readers)
 * — the orchestration lives in `adapters/claudeJsonStreamAdapter.ts`.
 */

import { conversationMarkEnvName } from '../accountLoad/conversationMark';
import { agentLaunchedAtVariableName } from './agentLaunchTime';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import type { ClaudeBackgroundTask } from './claudeStreamJson';
import { outsideCodeBlocks, type CodeBlockState } from './codeBlocks';
import type { ScheduledJob } from './claudeScheduledJobs';
import { setTimeout as sleep } from 'timers/promises';
import { keyToSlug, tryKeyFromSlug, type SessionKey } from '../sessionKey';
import { checkIsJsonStreamBackend } from '../adapters/adapterNames';
import type { JsonStreamTailOffset } from '../types';
import { buildTmuxSessionName, parseTmuxSessionName } from './tmuxSessionName';
import { getBotOnlyUnsetArguments } from './agentEnvironment';
import { shellSingleQuote } from './tmuxExec';
import { claudeConfigDirVariableName, parseClaudeConfigDirFromCommand } from './claudeProfiles';
import { buildMainAccountKeyLine, claudeNamedAccountUnsetNames } from './claudeSignInEnvironment';
import { dataDirFs } from '../dataDirFs';
import { getAutoCompactWindowOfSettingsArgument, type LaunchAutoCompactWindow } from './claudeAutoCompactWindow';
import { claudeSettingsFlag } from './claudeApiKeyHelper';

/** Subdirectory of `DATA_DIR` that holds every thread's json-stream host dir. */
export const jsonStreamRootDirName = 'jsonstream';

/** tmux session-name prefix for this backend — distinct from the scrape
 *  backend's `claude` and the terminal's `term`, so adopt-at-boot scans never
 *  cross-talk (locked decision). */
export const jsonStreamTmuxPrefix = 'cjson';

/** Exit code the wrapper reports when `cd <workDir>` fails (folder vanished
 *  between bind and spawn) — claude must never run in the wrong directory. */
export const wrapperCdFailExitCode = 96;

/** How long a fresh spawn waits for the wrapper to write the `pid` file. */
export const pidFileWaitTimeoutMs = 5000;
export const pidFilePollIntervalMs = 100;
/** How long a stopped process is waited for: the CLI writes its transcript metadata back at exit, a moment after the signal. */
export const pidExitWaitTimeoutMs = 5000;
export const pidExitPollIntervalMs = 25;
/** How long a process that was killed (SIGKILL) after it ignored its stop is waited for: a kill takes effect at once, so this only bounds a stuck pid. */
export const pidKillWaitTimeoutMs = 2000;

/** FIFO write-open guard (P1 probe): `O_WRONLY|O_NONBLOCK` raises `ENXIO`
 *  while nothing holds the read end — a BLOCKING open would hang forever.
 *  Retried because claude opens its `0<>` end asynchronously during spawn;
 *  `ENXIO` persisting past the retries means the process is dead. */
export const fifoOpenMaxTries = 10;
export const fifoOpenRetryDelayMs = 500;

/** A full FIFO buffer raises `EAGAIN` on a non-blocking write — transient: claude drains it, but a CLI that is still
 *  starting reads nothing for a while (a resume whose initialize handshake times out after 15 s, then more). A write
 *  waits as long as the reader keeps taking bytes and gives up only after this long without a single byte taken, so
 *  a truly wedged reader can't hold the write forever. */
export const fifoWriteStallTimeoutMs = 2 * 60 * 1000;
/** The first wait after an `EAGAIN`; it doubles up to {@link fifoWriteRetryMaxDelayMs}, and starts again after progress. */
export const fifoWriteRetryDelayMs = 50;
export const fifoWriteRetryMaxDelayMs = 1000;

/** No rotation in v1 (locked decision): the file is per-session and deleted on
 *  stop/release. Past this size we log ONE warning, never rotate. */
export const stdoutOversizeWarnBytes = 256 * 1024 * 1024;

/** Cap for the stderr excerpt quoted into spawn-fail / unexpected-exit logs. */
export const stderrTailMaxChars = 400;

/** Absolute paths of every file in one thread's json-stream host dir. */
export interface JsonStreamSessionPaths {
  dir: string;
  stdinFifo: string;
  stdoutFile: string;
  stderrFile: string;
  pidFile: string;
  exitCodeFile: string;
  wrapperFile: string;
  questionFile: string;
}

/** Absolute path of the `jsonstream/` root under a given data dir. */
export function resolveJsonStreamRoot(dataDir: string): string {
  return path.join(dataDir, jsonStreamRootDirName);
}

/**
 * @description Separator standing in for the serialized key's `:` inside a
 * directory name — `:` is illegal on some filesystems. Same convention as
 * `botFileStorage`'s intake dirs.
 */
const threadDirSeparator = '_';

/** The per-thread host dir name — the key slug, for Telegram `<chatId>_<threadId>`. */
function threadDirName(key: SessionKey): string {
  return keyToSlug(key, threadDirSeparator);
}

/** Absolute path of one thread's json-stream host dir. */
export function resolveJsonStreamSessionDir(dataDir: string, key: SessionKey): string {
  return path.join(resolveJsonStreamRoot(dataDir), threadDirName(key));
}

/**
 * @description Inverse of the host-dir naming for the orphan-dir janitor.
 * Strictness lives in the connector's codec (mirrors `parseTmuxSessionName`),
 * so a foreign dir that happens to sit under `jsonstream/` is skipped, never
 * swept by a mis-parse.
 */
export function parseJsonStreamDirName(name: string): SessionKey | null {
  return tryKeyFromSlug(name, threadDirSeparator);
}

export function getJsonStreamSessionPaths(dir: string): JsonStreamSessionPaths {
  return {
    dir,
    stdinFifo: path.join(dir, 'stdin.fifo'),
    stdoutFile: path.join(dir, 'stdout.jsonl'),
    stderrFile: path.join(dir, 'stderr.log'),
    pidFile: path.join(dir, 'pid'),
    exitCodeFile: path.join(dir, 'exitcode'),
    wrapperFile: path.join(dir, 'wrapper.sh'),
    questionFile: path.join(dir, 'question.json'),
  };
}

/** tmux session name for a json-stream thread (`cjson-<chatId>-<threadId>`). */
export function buildJsonStreamTmuxSessionName(key: SessionKey): string {
  return buildTmuxSessionName(jsonStreamTmuxPrefix, key);
}

/** Inverse of {@link buildJsonStreamTmuxSessionName}; `null` for foreign names. */
export function parseJsonStreamTmuxSessionName(name: string): SessionKey | null {
  return parseTmuxSessionName(jsonStreamTmuxPrefix, name);
}

/**
 * The CLI's opt-in to `system/session_state_changed` frames: `running` marks a turn at its START (72 ms after a
 * finished background task empties its list, measured on 2.1.310), not at its first output after the API round-trip.
 * Set by every wrapper beside the environment it starts claude with (`utils/jsonStreamPendingWork.ts`).
 */
export const claudeSessionStateEventsVariableName = 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS';

/**
 * @description The `#!/bin/sh` host script (exact shape proven by the P1 probe
 * `p1-probe2.mjs`): background claude with its stdio rerouted to the host files,
 * record the child pid, then `wait` and record the exit code. `0<>` opens the
 * stdin FIFO READ-WRITE on fd 0 — the load-bearing trick: claude itself holds a
 * read end open, so the bot (a plain writer) can die and reconnect freely.
 * Dropping `ANTHROPIC_API_KEY` keeps subscription billing (`apiKeySource:"none"`)
 * even if the tmux server environment carries a key — decided by the script itself, on the environment it really has: beside a
 * foreign address (the environment's, or `settingsAddress`, the one of Claude Code's settings files) the main account keeps it. A named
 * account starts without every variable that would replace its own sign-in or send it elsewhere (`claudeSignInEnvironment.ts`); and the bot's own secrets
 * (`getBotOnlyUnsetArguments`) never reach claude, whoever started that server. With an `environment`
 * (a tracker conversation, R32) claude gets exactly those variables instead —
 * `env -i`, so nothing of the tmux server's environment reaches it (no API key
 * either). A non-default Claude account profile adds `CLAUDE_CONFIG_DIR=<dir>` to
 * either `env` form (`utils/claudeProfiles.ts`); the default profile adds nothing.
 * The variable sits in the process environment — not only in the CLI's own
 * reading of it — so a child `claude` the agent starts inherits the same account.
 * Both forms also set {@link claudeSessionStateEventsVariableName}, and with `launchedAtMs` the time the bot
 * launched this process ({@link agentLaunchedAtVariableName}): the skills restore's hook, which inherits the CLI's
 * environment, tells by it which skill loads this very process made. With `conversationMark` both forms set
 * `CHARNESS_CONVERSATION_ID` (`accountLoad/conversationMark.ts`): every process the conversation starts — its workers, theirs
 * too — inherits it, so the bot counts the conversation's workers with no help from the agent. All embedded
 * strings are single-quoted; `claudePath` must be ABSOLUTE (tmux server PATH differs).
 */
export function buildWrapperScript(
  claudePath: string,
  args: readonly string[],
  workDir: string,
  paths: JsonStreamSessionPaths,
  environment: Readonly<Record<string, string>> | null = null,
  configDir: string | null = null,
  launchedAtMs: number | null = null,
  conversationMark: string | null = null,
  settingsAddress: string | null = null,
): string {
  const command = [claudePath, ...args].map(shellSingleQuote).join(' ');
  const configDirAssignment = configDir === null ? [] : [shellSingleQuote(`${claudeConfigDirVariableName}=${configDir}`)];
  const launchedAtAssignment = launchedAtMs === null ? [] : [shellSingleQuote(`${agentLaunchedAtVariableName}=${launchedAtMs}`)];
  const markAssignment = conversationMark === null ? [] : [shellSingleQuote(`${conversationMarkEnvName}=${conversationMark}`)];
  const ownAssignments = [shellSingleQuote(`${claudeSessionStateEventsVariableName}=1`), ...configDirAssignment, ...launchedAtAssignment, ...markAssignment];
  const signInUnsetNames = configDir === null ? [] : claudeNamedAccountUnsetNames;
  const mainAccountKeyLine = environment === null && configDir === null ? `${buildMainAccountKeyLine(settingsAddress, shellSingleQuote)}\n` : '';
  const envCommand = environment === null
    ? ['env', ...signInUnsetNames.flatMap((name) => ['-u', name]), ...getBotOnlyUnsetArguments(), ...ownAssignments].join(' ')
    : ['env', '-i', ...Object.entries(environment).map(([name, value]) => shellSingleQuote(`${name}=${value}`)), ...ownAssignments].join(' ');
  return `#!/bin/sh
cd ${shellSingleQuote(workDir)} || exit ${wrapperCdFailExitCode}
${mainAccountKeyLine}${envCommand} ${command} \\
  0<> ${shellSingleQuote(paths.stdinFifo)} >> ${shellSingleQuote(paths.stdoutFile)} 2>> ${shellSingleQuote(paths.stderrFile)} &
CHILD=$!
echo $CHILD > ${shellSingleQuote(paths.pidFile)}
wait $CHILD
echo $? > ${shellSingleQuote(paths.exitCodeFile)}
`;
}

/**
 * @description The `CLAUDE_CONFIG_DIR` a persisted wrapper script starts claude with, `null` for the default
 * profile or an unreadable script. Read at adopt: the running process keeps the account it was spawned with,
 * and the bot compares it with the profile its topic has now.
 */
export function readWrapperScriptConfigDir(wrapperFile: string): string | null {
  try {
    return parseClaudeConfigDirFromCommand(fs.readFileSync(wrapperFile, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @description The time the bot launched the process a persisted wrapper script starts (the {@link agentLaunchedAtVariableName}
 * assignment `buildWrapperScript` wrote), `null` when the script has none or cannot be read. Read at adopt: the surviving process keeps
 * the launch time it was given, which says whether it started before or after something (a CLI refusal of its account).
 */
export function readWrapperScriptLaunchedAtMs(wrapperFile: string): number | null {
  try {
    const launchedAt = fs.readFileSync(wrapperFile, 'utf8').match(new RegExp(`(?:^|\\s)'${agentLaunchedAtVariableName}=(\\d+)'`))?.[1];
    return launchedAt === undefined ? null : Number(launchedAt);
  } catch {
    return null;
  }
}

/** The claude flags a session's model and effort ride on — written by the spawn, read back from the wrapper at adopt. */
export const claudeModelFlag = '--model';
export const claudeEffortFlag = '--effort';

/**
 * @description The value of `flag` on a wrapper script's command line, `null` when it has none. The bot's own
 * quoting wraps every argument (`'--effort' 'xhigh'`), so a flag-looking text inside another argument never matches.
 */
export function parseWrapperScriptFlag(script: string, flag: string): string | null {
  return script.match(new RegExp(`(?:^|\\s)'${flag}'\\s+'([^']*)'`))?.[1] ?? null;
}

/** @name WrapperScriptLaunchFlags @description The model and effort a wrapper starts claude with; `null` = not passed. */
export interface WrapperScriptLaunchFlags {
  model: string | null;
  effort: string | null;
}

/**
 * @description The `--model` and `--effort` a persisted wrapper script starts claude with, both `null` for an
 * unreadable script. Read at adopt: the surviving process keeps what it was spawned with, so a later re-spawn
 * (effort, model, account) passes on what it does not change instead of dropping it, and `/status`, the banner and
 * `/effort` name the level a session really runs.
 */
export function readWrapperScriptLaunchFlags(wrapperFile: string): WrapperScriptLaunchFlags {
  try {
    const script = fs.readFileSync(wrapperFile, 'utf8');
    return { model: parseWrapperScriptFlag(script, claudeModelFlag), effort: parseWrapperScriptFlag(script, claudeEffortFlag) };
  } catch {
    return { model: null, effort: null };
  }
}

/**
 * @description The `autoCompactWindow` a persisted wrapper script starts claude under, told by the name of its `--settings` file
 * (`getAutoCompactWindowOfSettingsArgument`); unknown for an unreadable script. Read at adopt: a process keeps the window it was
 * launched with, and one under another window than the one in force is brought to it at its next user-idle mark.
 */
export function readWrapperScriptAutoCompactWindow(wrapperFile: string): LaunchAutoCompactWindow {
  try {
    return getAutoCompactWindowOfSettingsArgument(parseWrapperScriptFlag(fs.readFileSync(wrapperFile, 'utf8'), claudeSettingsFlag));
  } catch {
    return { isKnown: false };
  }
}

/**
 * @description Open the stdin FIFO for writing WITHOUT ever blocking: a plain
 * `open(O_WRONLY)` on a FIFO with no reader hangs forever (the P1 probe's first
 * attempt did exactly that). `O_NONBLOCK` turns "no reader" into `ENXIO`,
 * retried on a short delay while claude is still coming up. Returns the fd, or
 * `null` when `ENXIO` persists — i.e. the claude process is NOT holding the
 * FIFO, so the session is dead.
 */
export async function openFifoWriterNonBlocking(
  fifoPath: string,
  maxTries: number = fifoOpenMaxTries,
): Promise<number | null> {
  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      return dataDirFs.openSync(fifoPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENXIO') throw e;
      await sleep(fifoOpenRetryDelayMs);
    }
  }
  return null;
}

/**
 * @name FifoWriteError
 * @description A FIFO write that did not complete. `writtenBytes` of the payload's `totalBytes` reached the reader:
 * none — the stream is intact and the payload can be sent again; some — the reader holds the start of a line whose
 * rest never comes ({@link FifoWriteError.isTorn}), so anything written after it would be read as part of that line.
 */
export class FifoWriteError extends Error {
  constructor(message: string, readonly writtenBytes: number, readonly totalBytes: number) {
    super(message);
    this.name = 'FifoWriteError';
  }

  get isTorn(): boolean {
    return this.writtenBytes > 0 && this.writtenBytes < this.totalBytes;
  }
}

/** @name FifoWriteOptions @description How {@link writeFifoText} waits; the I/O and the clock are injectable for tests. */
export interface FifoWriteOptions {
  /** Asked before every wait: `true` — stop waiting (the process is being stopped; nobody will read the rest). */
  checkIsAbandoned?: () => boolean;
  /** How long the reader may take nothing before the write gives up; absent: {@link fifoWriteStallTimeoutMs}. */
  stallTimeoutMs?: number;
  writeSync?: (fd: number, buffer: Buffer, offset: number, length: number) => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * @description Write `text` to a non-blocking FIFO fd, continuing partial writes (a payload larger than the FIFO buffer
 * lands in chunks) and waiting out `EAGAIN` (buffer full — claude drains it) for as long as the reader keeps taking
 * bytes: the stall clock starts again with every byte taken, and the write gives up after `stallTimeoutMs` without one.
 * Every failure is a {@link FifoWriteError} that says how much of the payload was written — `EAGAIN` past the stall,
 * the caller's abandon, and at once anything else (`EPIPE` after claude died, `ERR_OUT_OF_RANGE` for the number a closed session is left with).
 */
export async function writeFifoText(fd: number, text: string, options: FifoWriteOptions = {}): Promise<void> {
  const payload = Buffer.from(text, 'utf8');
  const write = options.writeSync ?? dataDirFs.writeSync;
  const wait = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const stallTimeoutMs = options.stallTimeoutMs ?? fifoWriteStallTimeoutMs;
  let written = 0;
  let delayMs = fifoWriteRetryDelayMs;
  let lastProgressAt = now();
  const fail = (reason: string): FifoWriteError => new FifoWriteError(`${reason} (${written} of ${payload.length} bytes written)`, written, payload.length);
  while (written < payload.length) {
    let count = 0;
    try {
      count = write(fd, payload, written, payload.length - written);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EAGAIN') throw fail(e instanceof Error ? e.message : String(e));
    }
    if (count > 0) {
      written += count;
      lastProgressAt = now();
      delayMs = fifoWriteRetryDelayMs;
      continue;
    }
    // EAGAIN (a full buffer), or a write that took nothing: wait for the reader.
    if (options.checkIsAbandoned?.()) throw fail('the write was abandoned: the process is being stopped');
    if (now() - lastProgressAt >= stallTimeoutMs) throw fail(`EAGAIN: the reader took nothing for ${Math.round(stallTimeoutMs / 1000)} s`);
    await wait(delayMs);
    delayMs = Math.min(delayMs * 2, fifoWriteRetryMaxDelayMs);
  }
}

/** Parse a `pid`/`exitcode` file: strict digits, `null` for missing/garbage. */
function readIntFile(filePath: string): number | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

export function readPidFile(pidFile: string): number | null {
  return readIntFile(pidFile);
}

export function readExitCodeFile(exitCodeFile: string): number | null {
  return readIntFile(exitCodeFile);
}

/** `kill(pid, 0)` liveness probe (no signal actually delivered). */
export function checkIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wait (bounded) until `pid` is gone. `true` when it is, `false` when it still runs at the deadline. */
export async function waitForPidExit(
  pid: number,
  timeoutMs: number = pidExitWaitTimeoutMs,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (checkIsPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(pidExitPollIntervalMs);
  }
  return true;
}

/** How a stop ended: the process `exited` within the wait, was `killed` (SIGKILL) after it, or is `stuck` — still there after the kill. */
export type PidStopOutcome = 'exited' | 'killed' | 'stuck';

/**
 * @description Wait (bounded) for `pid` to be gone and, when it still runs at the deadline, SIGKILL it and wait (bounded) again:
 * whoever stops a process and then starts its replacement on the same conversation must not leave the two side by side.
 * `kill` is injectable for a test of the `stuck` branch.
 */
export async function waitForPidExitOrKill(
  pid: number,
  options: { exitTimeoutMs?: number; killTimeoutMs?: number; kill?: (pid: number) => void } = {},
): Promise<PidStopOutcome> {
  const { exitTimeoutMs = pidExitWaitTimeoutMs, killTimeoutMs = pidKillWaitTimeoutMs, kill = (target: number) => process.kill(target, 'SIGKILL') } = options;
  if (await waitForPidExit(pid, exitTimeoutMs)) return 'exited';
  try { kill(pid); } catch { /* gone meanwhile, or not ours to kill: the second wait says which */ }
  return (await waitForPidExit(pid, killTimeoutMs)) ? 'killed' : 'stuck';
}

/** Wait (bounded) for the wrapper to write the `pid` file after tmux spawn.
 *  Returns the pid, or `null` on timeout (spawn diagnostics read stderr). */
export async function waitForPidFile(
  pidFile: string,
  timeoutMs: number = pidFileWaitTimeoutMs,
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = readPidFile(pidFile);
    if (pid !== null) return pid;
    await sleep(pidFilePollIntervalMs);
  }
  return readPidFile(pidFile);
}

/** Last `maxChars` of the passive stderr log — spawn-fail / exit diagnostics
 *  only (locked decision: no live stderr consumer). Empty when absent. */
export function readStderrTail(stderrFile: string, maxChars: number = stderrTailMaxChars): string {
  try {
    const raw = fs.readFileSync(stderrFile, 'utf8').trim();
    return raw.length > maxChars ? raw.slice(-maxChars) : raw;
  } catch {
    return '';
  }
}

/** File size in bytes, or `null` when the file doesn't exist (yet). */
export function getFileSize(filePath: string): number | null {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return null;
  }
}

/** Read the byte range `[startOffset..endOffset)` of a file. May return fewer
 *  bytes than asked on a race — the tail accounts by ACTUAL bytes consumed. */
export function readFileByteRange(filePath: string, startOffset: number, endOffset: number): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const wanted = endOffset - startOffset;
    const buffer = Buffer.alloc(wanted);
    const bytesRead = fs.readSync(fd, buffer, 0, wanted, startOffset);
    return bytesRead === wanted ? buffer : buffer.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

/** Where an adopting bot resumes the stdout tail, and the background-task list
 *  in force at that point (see {@link resolveAdoptedTail}). */
export interface AdoptedTailStart {
  startOffset: number;
  backgroundTasks: ClaudeBackgroundTask[];
  isTurnInFlight: boolean;
  outstandingToolUseIds: string[];
  claudeCodeVersion: string | null;
  reportedModel: string | null;
  notificationTurnPendingSinceMs: number | null;
  /** `null` when the record carries none (nothing was pending): the adopt counts the hold from now. */
  lastTurnEndedAtMs: number | null;
  scheduledJobs: ScheduledJob[];
  isConfigDirSwitchPending: boolean;
  /** Answer text of the turn in flight was emitted before the offset (see `JsonStreamTailOffset.isAnswerEmittedInTurn`); only meaningful with `isTurnInFlight`. */
  isAnswerEmittedInTurn: boolean;
  /** Where the answer goes on behind the offset: inside of a code block or not. */
  answerCodeBlock: CodeBlockState;
}

/**
 * @description Decide where an ADOPT resumes the stdout tail. A persisted offset
 * is trusted only when it was recorded for the SAME claude session — a foreign /
 * unknown offset seeds to the current EOF (no backlog flood, the first-migration
 * case) — and is clamped to the file size (an externally truncated file). The
 * background-task list persisted with the offset is restored on the same
 * condition: the frames that built it lie before the offset and will not
 * replay, so without it an adopted session with a running background task
 * would read as idle and could be stopped (L-D2). The turn-in-flight flag and
 * the outstanding tool calls are restored the same way — a turn in a long,
 * silent tool call leaves no frame after the offset either, and the outstanding
 * tool is what keeps the busy-idle watchdog from clearing the restored turn.
 */
export function resolveAdoptedTail(
  persistedTail: JsonStreamTailOffset | null,
  claudeSessionId: string,
  stdoutSizeBytes: number,
): AdoptedTailStart {
  if (persistedTail === null || persistedTail.sessionId !== claudeSessionId) {
    return {
      startOffset: stdoutSizeBytes, backgroundTasks: [], isTurnInFlight: false, outstandingToolUseIds: [], claudeCodeVersion: null, reportedModel: null,
      notificationTurnPendingSinceMs: null, lastTurnEndedAtMs: null, scheduledJobs: [], isConfigDirSwitchPending: false, isAnswerEmittedInTurn: false,
      answerCodeBlock: outsideCodeBlocks,
    };
  }
  return {
    startOffset: Math.min(persistedTail.offsetBytes, stdoutSizeBytes),
    // A record written before the descriptions were kept has the ids alone.
    backgroundTasks: persistedTail.backgroundTasks ?? (persistedTail.backgroundTaskIds ?? []).map((taskId) => ({ taskId, description: '' })),
    isTurnInFlight: persistedTail.isTurnInFlight ?? false,
    outstandingToolUseIds: persistedTail.outstandingToolUseIds ?? [],
    claudeCodeVersion: persistedTail.claudeCodeVersion ?? null,
    reportedModel: persistedTail.reportedModel ?? null,
    notificationTurnPendingSinceMs: persistedTail.notificationTurnPendingSinceMs ?? null,
    lastTurnEndedAtMs: persistedTail.lastTurnEndedAtMs ?? null,
    scheduledJobs: persistedTail.scheduledJobs ?? [],
    isConfigDirSwitchPending: persistedTail.isConfigDirSwitchPending ?? false,
    // Only a turn in flight has an answer cursor to trust. A record written before the flag was kept reads as "emitted" (the unknown cursor
    // skips a backstop, a known one could repeat a message).
    isAnswerEmittedInTurn: (persistedTail.isTurnInFlight ?? false) && (persistedTail.isAnswerEmittedInTurn ?? true),
    answerCodeBlock: persistedTail.openCodeBlock ?? outsideCodeBlocks,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  stdout tail state — offset bookkeeping for the append-only stream-json log
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @description Tail bookkeeping for ONE session's `stdout.jsonl` (the pattern of
 * `claudeSubagentTail`, adapted to a single file feeding the stream-json line
 * reader). Byte-exact so the offset persisted across bot restarts always lands
 * on a LINE BOUNDARY — the restarted tail resumes on clean JSON, never a torn
 * line:
 *
 *   consumedBytes        — file bytes read + fed to the utf8 decoder
 *   decoderRetainedBytes — bytes the decoder holds back (a multi-byte char split
 *                          at a read boundary; stdout is block-buffered, so
 *                          splits mid-char DO happen with non-ASCII deltas)
 *
 * The line-boundary offset additionally subtracts the line reader's pending
 * partial line ({@link getStdoutLineBoundaryOffset}) — those bytes were consumed
 * but not yet processed, so a restart re-reads exactly them and nothing twice.
 */
export interface StdoutTailState {
  consumedBytes: number;
  decoderRetainedBytes: number;
  decoder: StringDecoder;
}

export function createStdoutTailState(startOffsetBytes: number): StdoutTailState {
  return { consumedBytes: startOffsetBytes, decoderRetainedBytes: 0, decoder: new StringDecoder('utf8') };
}

/** What one tail poll should do given the file's current size. */
export type StdoutTailDecision =
  /** Nothing new. */
  | { kind: 'none' }
  /** Read `[startOffset..endOffset)` and feed it through the decoder/reader. */
  | { kind: 'read'; startOffset: number; endOffset: number }
  /** The file SHRANK below the consumed offset (external truncation — should
   *  not happen for the append-only log). State was reset to the new EOF; the
   *  caller must reset its line reader too (a stale partial would corrupt the
   *  next line). */
  | { kind: 'reseed' };

/**
 * @description Decide the next tail action. Does NOT advance offsets on a
 * `read` — {@link decodeStdoutTailChunk} advances by the bytes ACTUALLY read,
 * so a short read (race with a concurrent append) self-heals next poll.
 */
export function getStdoutTailDecision(state: StdoutTailState, sizeBytes: number): StdoutTailDecision {
  if (sizeBytes < state.consumedBytes) {
    state.consumedBytes = sizeBytes;
    state.decoderRetainedBytes = 0;
    state.decoder = new StringDecoder('utf8');
    return { kind: 'reseed' };
  }
  if (sizeBytes === state.consumedBytes) return { kind: 'none' };
  return { kind: 'read', startOffset: state.consumedBytes, endOffset: sizeBytes };
}

/**
 * @description Feed one appended byte chunk through the stateful utf8 decoder.
 * Returns the decoded text (possibly empty while a multi-byte char is split);
 * advances `consumedBytes` by the chunk length and re-derives the decoder's
 * retained-byte count (`retainedNew = retainedPrior + chunkLen - decodedLen`,
 * clamped defensively — invalid utf8 replacement chars could otherwise skew it
 * negative).
 */
export function decodeStdoutTailChunk(state: StdoutTailState, chunk: Buffer): string {
  const text = state.decoder.write(chunk);
  const retained = state.decoderRetainedBytes + chunk.length - Buffer.byteLength(text, 'utf8');
  state.decoderRetainedBytes = Math.max(0, retained);
  state.consumedBytes += chunk.length;
  return text;
}

/**
 * @description The byte offset up to which every line has been processed — the
 * value persisted across bot restarts. `pendingByteCount` is what the line
 * reader still holds (`ClaudeStreamLineReader.pendingByteCount`): those bytes
 * were consumed but not yet processed, so the persisted offset excludes them
 * and a restarted tail re-reads exactly the unprocessed remainder.
 */
export function getStdoutLineBoundaryOffset(state: StdoutTailState, pendingByteCount: number): number {
  return state.consumedBytes - state.decoderRetainedBytes - pendingByteCount;
}

/**
 * @description Whether a thread still owns its json-stream host dir (what {@link sweepOrphanJsonStreamDirs} keeps): a live
 * session in EITHER json-stream lifecycle — they are two adapter instances over the same host dir, and the per-turn one is
 * the one a process outlives a restart in when a turn was running — or a persisted json-stream agent row (both backends)
 * with a conversation to resume.
 */
export function checkIsJsonStreamHostOwned(input: { isSessionActive: boolean; agent: { name: string; claudeSessionId?: string } | null | undefined }): boolean {
  if (input.isSessionActive) return true;
  return !!input.agent && checkIsJsonStreamBackend(input.agent.name) && !!input.agent.claudeSessionId;
}

/**
 * @description Janitor: remove `jsonstream/` host dirs whose thread no longer
 * owns a json-stream session (crash leftovers — the normal stop/release paths
 * delete the dir themselves, and reattach handles live tmux sessions).
 * `checkIsThreadOwned` is injected by the bot (persisted json-stream agent row
 * with a session id, or a currently-active adapter session). Unparseable dir
 * names are skipped, never swept. Returns the number of dirs removed. Runs at
 * boot + the daily file sweep.
 */
export async function sweepOrphanJsonStreamDirs(
  jsonStreamRoot: string,
  checkIsThreadOwned: (key: SessionKey) => boolean,
): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(jsonStreamRoot, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[jsonStreamSweep] cannot read ${jsonStreamRoot}:`, e);
    }
    return 0;
  }
  let removedCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const key = parseJsonStreamDirName(entry.name);
    if (!key || checkIsThreadOwned(key)) continue;
    try {
      await dataDirFs.promises.rm(path.join(jsonStreamRoot, entry.name), { recursive: true, force: true });
      removedCount += 1;
    } catch (e) {
      console.warn(`[jsonStreamSweep] cannot remove orphan dir ${entry.name}:`, e);
    }
  }
  return removedCount;
}
