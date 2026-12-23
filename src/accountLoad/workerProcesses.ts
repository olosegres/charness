import * as fs from 'node:fs';
import * as path from 'node:path';
import { conversationMarkEnvName, readConversationMark } from './conversationMark';

/**
 * @description The detached workers running on this machine, as the bot counts them (plan `2026-12-14-account-load-and-context-caps`
 * S3): a WORKER is one agent, not one process. Pure classification and grouping over a process listing ({@link groupWorkerProcesses}),
 * plus the Linux `/proc` reader of this OS user's processes ({@link readProcWorkerCandidates}); another platform lists none.
 */

/** The CLI a worker runs. */
export type WorkerCliKind = 'claude' | 'opencode';

/** The environment variable that names a `claude` process's account folder. */
export const claudeConfigDirEnvName = 'CLAUDE_CONFIG_DIR';

/** The home folder of a process: a `claude` with no `CLAUDE_CONFIG_DIR` keeps its login in `.claude` there. */
const homeEnvName = 'HOME';

/**
 * @name ProcProcess
 * @description One process as the listing reads it: its pid, its DIRECT parent's pid, its command line and the variables the count
 * reads of its environment (`null` when the environment could not be read).
 */
export interface ProcProcess {
  pid: number;
  ppid: number;
  argv: readonly string[];
  env: Readonly<Record<string, string>> | null;
}

/**
 * @name WorkerCommand
 * @description What a command line says of a worker: its CLI and the session id it names (`claude`: `--session-id`, `--resume` / `-r`;
 * `opencode run`: `--session` / `-s`), `null` when it names none (a new `opencode run`, `--continue`).
 */
export interface WorkerCommand {
  kind: WorkerCliKind;
  sessionId: string | null;
}

/**
 * @name WorkerProcessView
 * @description One worker: its id (the session id, else `pid:<pid>` of its top process), that top process's pid, its CLI, the
 * conversation mark it carries (`CHARNESS_CONVERSATION_ID`, `null` = none) and its Claude account (`null` for an `opencode run` worker,
 * and for a `claude` one whose folder is no account of the bot's).
 */
export interface WorkerProcessView {
  id: string;
  pid: number;
  kind: WorkerCliKind;
  mark: string | null;
  account: string | null;
}

/** The interpreters a CLI's JavaScript entry may run under. */
const scriptRunnerNames: ReadonlySet<string> = new Set(['node', 'nodejs', 'bun']);

/** The executable names of the native OpenCode binary (the npm package installs it as `.opencode` beside its launcher). */
const openCodeExecutableNames: ReadonlySet<string> = new Set(['opencode', '.opencode']);

/** The script an interpreter runs, by the CLI it is: a `claude` / `opencode` launcher (`.js` / `.mjs` / `.cjs` too) or a file of the npm package. */
const cliScriptPatterns: Readonly<Record<WorkerCliKind, RegExp>> = {
  claude: /(?:^|\/)claude(?:\.[cm]?js)?$|\/@anthropic-ai\/claude-code\//,
  opencode: /(?:^|\/)\.?opencode(?:\.[cm]?js)?$|\/opencode-ai\//,
};

/** What the bot's OWN json-stream conversations are launched with (`--input-format stream-json`): such a process is never a worker. */
const claudeStreamInputFormat = 'stream-json';

/** The flags of `claude` that name the session a process runs. */
const claudeSessionFlags: readonly string[] = ['--session-id', '--resume', '-r'];

/** The flags of `opencode run` that name the session a process runs. */
const openCodeSessionFlags: readonly string[] = ['--session', '-s'];

/** The print-mode flags of `claude`: an interactive `claude` is never a detached worker. */
const claudePrintFlags: ReadonlySet<string> = new Set(['-p', '--print']);

/** The value of the first of `flags` in `args` (`--flag value` or `--flag=value`); `null` when none names one. */
function readFlag(args: readonly string[], flags: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    for (const flag of flags) {
      if (arg === flag) {
        const value = args[i + 1];
        if (value !== undefined && value !== '' && !value.startsWith('-')) return value;
      } else if (flag.startsWith('--') && arg.startsWith(`${flag}=`) && arg.length > flag.length + 1) {
        return arg.slice(flag.length + 1);
      }
    }
  }
  return null;
}

/** The arguments after the script a JavaScript runner runs (its own flags skipped), with that script; `null` when it names none. */
function splitScriptRun(argv: readonly string[]): { script: string; args: readonly string[] } | null {
  for (let i = 1; i < argv.length; i += 1) {
    if (!argv[i].startsWith('-')) return { script: argv[i], args: argv.slice(i + 1) };
  }
  return null;
}

/** The CLI and the arguments after its executable: `claude` / `opencode` itself, or the runner of their JavaScript entry. */
function splitCli(argv: readonly string[]): { kind: WorkerCliKind; args: readonly string[] } | null {
  const executable = argv[0];
  if (executable === undefined) return null;
  const name = path.basename(executable);
  if (name === 'claude') return { kind: 'claude', args: argv.slice(1) };
  if (openCodeExecutableNames.has(name)) return { kind: 'opencode', args: argv.slice(1) };
  if (!scriptRunnerNames.has(name)) return null;
  const run = splitScriptRun(argv);
  if (run === null) return null;
  if (cliScriptPatterns.claude.test(run.script)) return { kind: 'claude', args: run.args };
  if (cliScriptPatterns.opencode.test(run.script)) return { kind: 'opencode', args: run.args };
  return null;
}

/**
 * @description THE answer to «is this command line an agent worker?», as the `charness-delegate-*` skills launch one — read by the
 * place count (`/proc`) and by `/sleep` (`utils/sleepPlan.ts`) alike: a `claude` in print mode (`-p` / `--print`; the binary, or a
 * JavaScript runner of Claude Code) that is not a json-stream conversation (`--input-format stream-json`: a topic's or an issue's own
 * agent, this bot's or another instance's), or `opencode` with the `run` subcommand (the native binary, or a runner of the npm launcher)
 * — with the session id it names. `null` for anything else: a shell that launches one (`bash -c '… claude -p …'`), an interactive
 * `claude`, `claude auth status`, `opencode serve`, a look-alike name.
 */
export function readWorkerCommand(argv: readonly string[]): WorkerCommand | null {
  const cli = splitCli(argv);
  if (cli === null) return null;
  if (cli.kind === 'claude') {
    if (!cli.args.some((arg) => claudePrintFlags.has(arg))) return null;
    if (readFlag(cli.args, ['--input-format']) === claudeStreamInputFormat) return null;
    return { kind: 'claude', sessionId: readFlag(cli.args, claudeSessionFlags) };
  }
  if (cli.args.find((arg) => !arg.startsWith('-')) !== 'run') return null;
  return { kind: 'opencode', sessionId: readFlag(cli.args, openCodeSessionFlags) };
}

/**
 * @description The folder a `claude` process keeps its login in: its `CLAUDE_CONFIG_DIR`, else `.claude` of ITS home folder — another
 * home (another instance's, a test's) is another login, not the bot's default account. `null`: neither is known, the default is assumed.
 */
function getClaudeProcessConfigDir(env: ProcProcess['env']): string | null {
  const configDir = env?.[claudeConfigDirEnvName];
  if (configDir !== undefined) return configDir;
  const home = env?.[homeEnvName];
  return home ? path.join(home, '.claude') : null;
}

/**
 * @description The workers of a process listing, each counted ONCE: two processes with the same session id are one worker, and so is a
 * process whose DIRECT parent is a worker process of the same CLI carrying the same mark (or both none) — the npm launcher and its native
 * child, a `node` running Claude Code under its launcher. A sub-worker launched through a shell or `setsid` has another parent and is a
 * worker of its own. `isBotProcess` leaves out the bot's own conversations (their session ids, their launch settings);
 * `resolveAccount` turns the folder a `claude` process keeps its login in ({@link getClaudeProcessConfigDir}) into the bot's account id,
 * `null` when it is none.
 */
export function groupWorkerProcesses(input: {
  processes: readonly ProcProcess[];
  isBotProcess: (process: ProcProcess, command: WorkerCommand) => boolean;
  resolveAccount: (configDir: string | null) => string | null;
}): WorkerProcessView[] {
  const candidates = new Map<number, { process: ProcProcess; command: WorkerCommand; mark: string | null }>();
  for (const process of input.processes) {
    const command = readWorkerCommand(process.argv);
    if (command === null || input.isBotProcess(process, command)) continue;
    candidates.set(process.pid, { process, command, mark: process.env === null ? null : readConversationMark(process.env) });
  }
  // Union-find over the candidates: a parent link of the same CLI and mark, and a shared session id, join two processes.
  const parentOf = new Map<number, number>([...candidates.keys()].map((pid) => [pid, pid]));
  const findRoot = (pid: number): number => {
    let root = pid;
    while (parentOf.get(root) !== root) root = parentOf.get(root) ?? root;
    return root;
  };
  const join = (left: number, right: number): void => {
    const leftRoot = findRoot(left);
    const rightRoot = findRoot(right);
    if (leftRoot !== rightRoot) parentOf.set(Math.max(leftRoot, rightRoot), Math.min(leftRoot, rightRoot));
  };
  const bySession = new Map<string, number>();
  for (const [pid, candidate] of candidates) {
    const parent = candidates.get(candidate.process.ppid);
    if (parent !== undefined && parent.command.kind === candidate.command.kind && parent.mark === candidate.mark) join(pid, parent.process.pid);
    if (candidate.command.sessionId === null) continue;
    const sessionKey = `${candidate.command.kind}:${candidate.command.sessionId}`;
    const known = bySession.get(sessionKey);
    if (known === undefined) bySession.set(sessionKey, pid);
    else join(pid, known);
  }
  const groups = new Map<number, number[]>();
  for (const pid of [...candidates.keys()].sort((a, b) => a - b)) {
    const root = findRoot(pid);
    groups.set(root, [...(groups.get(root) ?? []), pid]);
  }
  return [...groups.values()].map((pids) => {
    const members = pids.map((pid) => candidates.get(pid)).filter((member) => member !== undefined);
    // The top process: the one whose parent is outside the group (the launcher, not its child).
    const top = members.find((member) => !pids.includes(member.process.ppid)) ?? members[0];
    const sessionId = members.find((member) => member.command.sessionId !== null)?.command.sessionId ?? null;
    const mark = top.mark ?? members.find((member) => member.mark !== null)?.mark ?? null;
    const account = top.command.kind === 'claude' ? input.resolveAccount(getClaudeProcessConfigDir(top.process.env)) : null;
    return { id: sessionId ?? `pid:${top.process.pid}`, pid: top.process.pid, kind: top.command.kind, mark, account };
  });
}

/** The variables of a process environment the count reads. */
const readEnvNames: readonly string[] = [claudeConfigDirEnvName, homeEnvName, conversationMarkEnvName];

/** The variables of `readEnvNames` out of a raw `/proc/<pid>/environ`. */
export function parseProcEnviron(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of raw.split('\0')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    const name = entry.slice(0, separator);
    if (readEnvNames.includes(name)) env[name] = entry.slice(separator + 1);
  }
  return env;
}

/** The parent pid out of a raw `/proc/<pid>/stat` (the 4th field, after the command name in parentheses); `null` when unreadable. */
export function parseProcStatParentPid(raw: string): number | null {
  const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) ? ppid : null;
}

/** Read a file of `/proc`; `null` when the process is gone or the file is not ours to read. */
function readProcFile(procRoot: string, pid: string, name: string): string | null {
  try {
    return fs.readFileSync(path.join(procRoot, pid, name), 'utf8');
  } catch {
    return null;
  }
}

/**
 * @description The worker candidates among this OS user's processes, off Linux's `/proc` (`procRoot`, injectable for tests): every
 * process whose command line is a worker ({@link readWorkerCommand}), with its parent and the variables the count reads. Only the
 * candidates' `stat` and `environ` are read, and only a process `uid` owns. `null` off Linux (no `/proc`): workers are not counted there.
 */
export function readProcWorkerCandidates(options: { procRoot?: string; uid?: number } = {}): ProcProcess[] | null {
  const procRoot = options.procRoot ?? '/proc';
  const uid = options.uid ?? process.getuid?.();
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return null;
  }
  const processes: ProcProcess[] = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    const cmdline = readProcFile(procRoot, pid, 'cmdline');
    if (cmdline === null || cmdline === '') continue;
    const argv = cmdline.replace(/\0$/, '').split('\0');
    if (readWorkerCommand(argv) === null) continue;
    if (uid !== undefined) {
      try {
        if (fs.statSync(path.join(procRoot, pid)).uid !== uid) continue;
      } catch {
        continue;
      }
    }
    const stat = readProcFile(procRoot, pid, 'stat');
    const ppid = stat === null ? null : parseProcStatParentPid(stat);
    if (ppid === null) continue;
    const environ = readProcFile(procRoot, pid, 'environ');
    processes.push({ pid: Number(pid), ppid, argv, env: environ === null ? null : parseProcEnviron(environ) });
  }
  return processes;
}
