import * as path from 'path';
import { hotReloadEnvName, hotSupervisorPidEnvName, openCodeProcessFileEnvName, sttOwnerPidEnvName, sttOwnerStartTokenEnvName } from '../legacyNames';

/**
 * @description The environment an agent of a tracker conversation starts with
 * (Jira connector plan R32): a short allowlist of what a shell and Claude Code's
 * own login need, read from the process environment — never a variable the
 * instance's `ENV_FILE` set. Everything else the instance holds (the tracker
 * account's API token among it) stays out of reach of an agent that a
 * prompt-injected issue could steer. The same set is what tmux calls on a
 * PRIVATE tmux server run with, so that server's global environment — which
 * every session on it inherits and any process on it can read back — holds no
 * secret either.
 */

/**
 * The variables passed on: the user, the home folder (Claude Code's login lives
 * there), the search path, the shell, the locale, the terminal type, the
 * temporary folder and the timezone (`/timezone` sets it on the process).
 * Claude Code 2.1.287 starts and finds its login in HOME with this list alone
 * (probed under `env -i`). A deployment that relies on `CLAUDE_CONFIG_DIR`, an
 * HTTP(S) proxy or `NODE_EXTRA_CA_CERTS` must add the name here: a missing one
 * fails silently (no login found, no network), never with an error.
 * `IS_SANDBOX` lets Claude Code run `--dangerously-skip-permissions` as root,
 * which the whole bot in a rootless Docker container is (the image sets it);
 * without it every agent there refuses to start. It holds no secret.
 * `XDG_CACHE_HOME` is a path: with it the agent and the bot (and the other agents) use ONE local cache —
 * `charness remote-run` keeps its ssh control sockets, the last probe of each runner and its record of
 * which project a job came from there; without it a tracker agent's cache followed `HOME` while the bot's
 * did not, and what one wrote the other could not read.
 */
export const agentEnvironmentNames = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'IS_SANDBOX',
  'XDG_CACHE_HOME',
] as const;

/**
 * Allowlisted names that reach the agent even when the instance's `ENV_FILE` set them: a PATH or TZ from that file is the instance's own
 * business, but `XDG_CACHE_HOME` is a path the BOT then follows too — and the agent must follow the bot, or the two keep separate
 * `charness remote-run` caches (probes, ssh connections, job records) and cannot read each other's. It holds no secret.
 */
const namesPassedEvenFromEnvFile: ReadonlySet<string> = new Set(['XDG_CACHE_HOME']);

/** Names the instance's `ENV_FILE` set — recorded by the env loader on every load (the hot worker loads it again). */
const envFileVariableNames = new Set<string>();

/** @description Remember which variables came from the instance's `ENV_FILE`: none of them reaches an agent. */
export function addEnvFileVariableNames(names: Iterable<string>): void {
  for (const name of names) envFileVariableNames.add(name);
}

/** @description Forget the recorded names — for tests only, so each case starts from a process that loaded no env file. */
export function resetEnvFileVariableNamesForTests(): void {
  envFileVariableNames.clear();
}

/**
 * @description The allowlisted variables `env` holds, minus any the `ENV_FILE`
 * set — an instance file that sets `PATH` leaves the agent on the shell's default
 * search path rather than handing it a value from the file (`XDG_CACHE_HOME` excepted, see above).
 */
export function getAgentEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of agentEnvironmentNames) {
    const value = env[name];
    if (value !== undefined && (!envFileVariableNames.has(name) || namesPassedEvenFromEnvFile.has(name))) environment[name] = value;
  }
  return environment;
}

/**
 * The bot's own secrets in its environment — what it reads for ITS connections, which no child it starts needs: the
 * Telegram bot token (an agent reaches Telegram only through the bot's MCP server, whose per-session token rides the MCP
 * config, not the environment) and the operator's OpenCode server password (the bot starts its server with
 * `OPENCODE_SERVER_PASSWORD` and sends the password itself). Anything a child runs could print or send them: a
 * dependency's install script, a test, an agent's `env`. The tracker's credentials live in `jira.json` and the bot MCP's
 * signing secret in `state.json`, never in the environment. The user's other variables — provider keys, tool tokens a
 * shell gives the agents for their work — are not the bot's and stay.
 */
export const botSecretEnvironmentNames = ['TELEGRAM_BOT_TOKEN', 'OPENCODE_PASSWORD'] as const;

/**
 * The hot-mode handshake the supervisor hands its worker (`charness hot`, `buildHotWorkerEnv`), under the current and the
 * pre-rename names: "you are a hot worker", "this is the instance's OpenCode ownership file", "this supervisor is the owner the
 * speech engine's sidecar dies with" and "this supervisor's hold on the data dir lets you take its lock". It belongs to the bot's own processes only. A child
 * that inherits it — an agent's shell, and through it a test or a script the agent runs — passes for the live worker: it
 * reads and overwrites the live instance's OpenCode server credential and ownership record (it locked the bot out of its
 * own server once). `DATA_DIR` is NOT in it: the agents' `charness claude-profiles` reads the live instance's state through it.
 */
export const botHandshakeEnvironmentNames = [
  hotReloadEnvName.current,
  hotReloadEnvName.legacy,
  openCodeProcessFileEnvName.current,
  openCodeProcessFileEnvName.legacy,
  sttOwnerPidEnvName,
  sttOwnerStartTokenEnvName,
  hotSupervisorPidEnvName,
] as const;

/** Every variable of the bot's environment that no child it starts for an agent or for foreign code may inherit. */
export const botOnlyEnvironmentNames: readonly string[] = [...botSecretEnvironmentNames, ...botHandshakeEnvironmentNames];

/**
 * @description `env` without the bot's own secrets ({@link botSecretEnvironmentNames}) and its hot-mode handshake
 * ({@link botHandshakeEnvironmentNames}): the environment of every child the bot starts for an agent or for code it does not
 * own — the tmux server its agents and terminals run on, the OpenCode server, a scheduled check, a sign-in, an install or
 * update. Only the bot's own processes keep it (the hot worker, a restart in place).
 */
export function getChildProcessEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const childEnvironment = { ...env };
  for (const name of botOnlyEnvironmentNames) delete childEnvironment[name];
  return childEnvironment;
}

/**
 * @description `-u <name>` for each of the bot's secrets and handshake variables — for the `env` a command run by a tmux
 * server starts with (an agent's process, a terminal's shell): that server's environment is not the bot's to choose when
 * another process (or an older bot) started it, and tmux cannot unset a variable for one session.
 */
export function getBotOnlyUnsetArguments(): string[] {
  return botOnlyEnvironmentNames.flatMap((name) => ['-u', name]);
}

/** What a shell searches when the environment holds no PATH of its own. */
const defaultAgentPath = '/usr/local/bin:/usr/bin:/bin';

/** A folder of tools the agents of non-Telegram conversations should find first on their PATH (Jira `agentBinaries`). */
let agentBinDir: string | null = null;

/** @description Set (or, with `null`, clear) the folder {@link addAgentBinDirToPath} puts first on the PATH. */
export function registerAgentBinDir(dir: string | null): void {
  agentBinDir = dir;
}

/**
 * @description `environment` with the registered tool folder at the front of its PATH — the environment of a
 * tracker conversation's agent process. Without a registered folder it is returned as it is.
 */
export function addAgentBinDirToPath(environment: Record<string, string>): Record<string, string> {
  if (agentBinDir === null) return environment;
  return { ...environment, PATH: `${agentBinDir}${path.delimiter}${environment.PATH ?? defaultAgentPath}` };
}
