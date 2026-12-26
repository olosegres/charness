import { execFile } from 'child_process';
import { promisify } from 'util';
import { botOnlyEnvironmentNames, getAgentEnvironment, getChildProcessEnvironment } from './agentEnvironment';

export const execFilePromise = promisify(execFile);

const tmuxCallTimeoutMs = 5000;

/**
 * @description `-t` target naming a tmux SESSION exactly (`kill-session`). A
 * bare name falls back to a PREFIX match when no session has exactly that name
 * — on tmux 3.4, with topic 2's session gone, `kill-session -t claude-<chat>-2`
 * kills topic 20's. The leading `=` makes the match exact.
 */
export function getTmuxSessionTarget(sessionName: string): string {
  return `=${sessionName}`;
}

/**
 * @description `-t` target naming a session's current pane exactly — for every
 * pane or window command (`send-keys`, `capture-pane`, `display-message`,
 * `list-panes`). Exact for the same reason as {@link getTmuxSessionTarget}; the
 * trailing `:` is required, since `send-keys -t =name` fails "can't find pane".
 */
export function getTmuxPaneTarget(sessionName: string): string {
  return `=${sessionName}:`;
}

/**
 * @description The `send-keys` arguments that type `text` into a pane as it is: `-l` as characters, never as the name of a key («Enter»);
 * `--` ends the options, so a text that begins with a dash is not read as one and refused; and a semicolon at the very end is escaped, for
 * tmux takes it for the end of its command and drops it.
 */
export function getTmuxTypedTextArgs(text: string): string[] {
  return ['-l', '--', text.replace(/;$/, '\\;')];
}

/**
 * @description The arguments every tmux call starts with (Jira connector plan J3,
 * D8): `TMUX_SOCKET_NAME` puts the instance on its OWN tmux server (`-L`), away
 * from the default one — a boot kills every agent session it does not own, which
 * on a shared server would be another bot's. The CLI preflight validates the
 * name. This file is the only place that runs tmux; keep it so.
 */
export function getTmuxBaseArgs(): string[] {
  const socketName = process.env.TMUX_SOCKET_NAME;
  return socketName ? ['-L', socketName] : [];
}

/**
 * @description The environment a tmux call runs with: the call that starts the server hands it its global environment,
 * which every session inherits and any process on the server can read back (`show-environment -g`). On a PRIVATE server
 * (`TMUX_SOCKET_NAME`) only the agent allowlist plus where its socket lives (R32) — a tracker instance's secrets must not
 * be in it. The default server (a Telegram instance) gets the bot's environment without the bot's own secrets
 * ({@link getChildProcessEnvironment}): the user's variables reach the agents, the bot token and the hot-mode handshake do not.
 */
export function getTmuxExecEnv(): NodeJS.ProcessEnv {
  if (!process.env.TMUX_SOCKET_NAME) return getChildProcessEnvironment();
  const socketDir = process.env.TMUX_TMPDIR;
  return { ...getAgentEnvironment(), ...(socketDir ? { TMUX_TMPDIR: socketDir } : {}) };
}

/**
 * @description Drop the bot's own secrets and its hot-mode handshake ({@link botOnlyEnvironmentNames}) from the global
 * environment of the tmux server the bot's agents run on, before an agent's session is made there: a server another process
 * started — an older bot, a shell that exported the token — holds what that process had, and every new session would inherit it. Best-effort: with no server running there is
 * nothing to drop (and nothing is started).
 */
export async function removeBotOnlyEnvironmentFromTmuxServer(): Promise<void> {
  for (const name of botOnlyEnvironmentNames) await tmuxAsync('set-environment', '-g', '-u', name);
}

/** Best-effort tmux call: returns stdout on success, empty string on any error. */
export async function tmuxAsync(...args: string[]): Promise<string> {
  try {
    const { stdout } = await execFilePromise('tmux', [...getTmuxBaseArgs(), ...args], {
      encoding: 'utf-8',
      timeout: tmuxCallTimeoutMs,
      env: getTmuxExecEnv(),
    });
    return stdout.toString().trim();
  } catch {
    return '';
  }
}

/**
 * @description The environment an agent's new tmux session inherits: the running server's global one (`show-environment -g`), which is
 * whoever started it had — another bot, the person's own shell — and not the bot's; with no server running, what the bot starts it with.
 */
export async function readAgentLaunchEnvironment(): Promise<Record<string, string | undefined>> {
  const listing = await tmuxAsync('show-environment', '-g');
  if (listing === '') return getTmuxExecEnv();
  return parseTmuxEnvironment(listing);
}

/** `NAME=value` per line; `-NAME` marks a variable a new session starts without. A line of a value with line breaks of its own names nothing and belongs to the variable above it. */
export function parseTmuxEnvironment(listing: string): Record<string, string> {
  const environment: Record<string, string> = {};
  let lastName: string | null = null;
  for (const line of listing.split('\n')) {
    const assignment = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (assignment) {
      lastName = assignment[1];
      environment[lastName] = assignment[2];
    } else if (/^-[A-Za-z_][A-Za-z0-9_]*$/.test(line)) {
      lastName = null;
    } else if (lastName !== null) {
      environment[lastName] += `\n${line}`;
    }
  }
  return environment;
}

/**
 * Why a tmux call failed, in tmux's own words or by how it ended. Never node's own error: it quotes the whole command line, and the one
 * that starts an agent holds the first message to it.
 */
function getTmuxFailureReason(error: unknown): string {
  if (!error || typeof error !== 'object') return 'unknown failure';
  if ('stderr' in error && typeof error.stderr === 'string' && error.stderr.trim() !== '') return error.stderr.trim();
  if ('killed' in error && error.killed === true) return `no answer in ${tmuxCallTimeoutMs} ms`;
  if ('signal' in error && error.signal) return `tmux was ended by ${error.signal}`;
  if (!('code' in error)) return 'unknown failure';
  return error.code === 'ENOENT' ? 'tmux was not found' : `code ${error.code}`;
}

/**
 * @description Strict tmux call: throws if tmux exits non-zero (or times out), naming the tmux command and the reason only.
 * Used on critical paths (`new-session`, `send-keys` of the agent command
 * line) where silent failure would leave the bot thinking a session
 * started when it didn't. Callers should wrap and translate to a friendly
 * error for the user.
 */
export async function tmuxOrThrowAsync(...args: string[]): Promise<string> {
  try {
    const { stdout } = await execFilePromise('tmux', [...getTmuxBaseArgs(), ...args], {
      encoding: 'utf-8',
      timeout: tmuxCallTimeoutMs,
      env: getTmuxExecEnv(),
    });
    return stdout.toString().trim();
  } catch (e) {
    throw new Error(`tmux ${args[0]} failed: ${getTmuxFailureReason(e)}`);
  }
}

/**
 * @description Make the tmux session an agent or a terminal runs in (`newSessionArgs` begins with `new-session`): the
 * server's global environment is cleared of the bot's own secrets first ({@link removeBotOnlyEnvironmentFromTmuxServer}), so
 * the session cannot inherit them. Strict, like {@link tmuxOrThrowAsync}.
 */
export async function startAgentTmuxSession(...newSessionArgs: string[]): Promise<string> {
  await removeBotOnlyEnvironmentFromTmuxServer();
  return tmuxOrThrowAsync(...newSessionArgs);
}

/**
 * @description Reject `args` with NUL or other control characters before
 * passing to a backend. These are unsafe in shell-quoted contexts (the
 * `'\\''` escape doesn't protect against `\x00`), and tmux/terminals
 * treat them as control sequences. Mirrors `validateSubdir`'s reasoning.
 */
export function checkArgsAreSafe(args: string): boolean {
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(args);
}

/**
 * @description Shell-quote a path for safe inclusion in a tmux `send-keys "..."` command.
 *
 * The tmux command line concatenates: `tmux send-keys -t <name> "cd <dir> && claude ..."`.
 * The dir is interpreted by the user's shell after tmux delivers the keystrokes, so we
 * single-quote it. Embedded single quotes are escaped via the standard
 * `'\''` close-reopen idiom. This is the path a backend will `cd` into, so paths with
 * spaces or special chars (e.g. `~/my projects/foo`) must survive untouched.
 */
export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
