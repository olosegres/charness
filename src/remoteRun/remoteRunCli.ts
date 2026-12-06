import {
  runCleanCommand,
  runExecCommand,
  runFetchCommand,
  runJobsCommand,
  runKillCommand,
  runLogsCommand,
  runRunCommand,
  runStatusCommand,
  runWaitCommand,
  type CommandContext,
} from './commands';
import { parseRemoteRunArgs, type JobCommand } from './cliArgs';
import { createHubContext } from '../runners/hubPaths';
import { runMachineView } from '../runners/machineView';
import { probeRunners } from './runners';
import { remoteRunExitCodes } from './exitCodes';
import { addInterruptHandlerWithHardStop } from './interrupts';
import { readRemoteRunLeaseMs } from './leaseTiming';
import { createProcessIo, type CliIo } from './output';
import { RemoteRunError } from './remoteRunError';
import { readRunnerScript } from './runnerClient';
import { getRunnersConfigPath, type RunnersConfig } from './runnersConfig';
import { loadRunnersCatalog } from './runnersCatalog';
import { sleepUntilStopped } from './runnerWait';
import { readProbeDeadlineMs } from './probeTiming';
import { readRunnerWaitPollMs } from './runnerWaitTiming';
import { ensureRemoteRunCacheDir, getRemoteRunCacheDir } from './ssh';

/**
 * @description `charness remote-run …` — send a command to a runner (a machine PAIRED with this charness — `charness runners pair`, the
 * pasted line — or reached by ordinary ssh and listed in `~/.config/charness/runners.json`) and get its output, exit code and declared result files back as if it had run here. The
 * contracts are in `src/remoteRun/README.md`; the user-facing description is `docs/remote-run.md`.
 *
 * The CLI loads NO env file (it would read the PROJECT's `.env`: agents run it from project folders) and never touches `DATA_DIR` or
 * the state store: it needs nothing from an instance.
 */

export { createProcessIo };

/** @description What a runner gives a job that runs beside others, and what it must never do (the usage of `charness runners` and of the old form). */
export const jobsBesideEachOtherText = `Jobs beside each other: a runner may run several jobs at once (the operator sets how many: /runners, \`charness runners jobs-at-once\`), so a job of
  another project can be running next to yours. Every step of a job gets, besides your -e lines:
    REMOTE_RUN_PORT_BASE            the first of the 100 ports the job owns: bind from it (+0 … +99), never a fixed 8081 / 8080
    TMPDIR                          a folder of this project's copy alone (caches such as Metro's are not shared with other projects)
    REMOTE_RUN_IOS_SIMULATOR_UDID   with --needs ios on a Mac: the job's own booted Simulator (Detox: device { id }); unset when the runner could not make one
  \`exec\` has none of them. Never \`xcrun simctl shutdown|erase|delete all\` (the runner turns it into your own device, or nothing) and never \`booted\` as a device
  (it may be another job's: use the id above; \`install|launch|… booted\` are turned into it too), \`killall Simulator\` or
  \`lsof -ti tcp:<port> | xargs kill\` on a port that is not yours: stop what you started, by its pid. docs/remote-run.md, «Jobs beside each other».
`;

/** @description The exit codes of the job commands. */
export const exitCodesText = `Exit codes: the command's own; 125 remote-run failed, 124 timeout, 130/143/129 interrupted (SIGINT/SIGTERM/SIGHUP), 141 stdout closed (| head), 137 job killed, 2 bad usage.
`;

export const remoteRunUsage = `Usage:
  charness remote-run [--runner <name>] [--needs android|ios|docker|playwright] [--runner-wait <dur>] [--group <g>]
                      [--timeout <dur>] [--with-git] [--send <path>]… [-e NAME=VALUE]… [--bg] <command…>
                              run <command> on a runner, in the same folder of a copy of this git project;
                              output and exit code come back, interrupt or timeout kills the remote job.
                              --bg prints a job id and returns (long runs).
                              The words of <command…> are joined with spaces and read again by the runner's shell: pass a whole script as ONE quoted word
                              (\`bash -c '<script>'\` is quoted for you; a wrapper such as nice, env or timeout, or \`python3 -c\`, is not).
                              --send <path> sends a held-back secret-looking file (a pattern, relative to the project root) for this call only.
                              --needs with a paired runner that has it but is offline waits for it up to --runner-wait
                              (default 15m, 0 = fail at once). An iOS build or a Simulator test always carries --needs ios: an
                              always-on Mac runs such a job in its login session and refuses it with the reason when there is none.
                              Options go BEFORE the command; a command that starts with a subcommand name goes after --
                              (--runner <name> exec … is exec on that runner; other options before a subcommand name are refused)
  charness remote-run runners                 the runners: online, hardware, load, what each can do
  charness remote-run ls [--all]              jobs of this project (all projects with --all)
  charness remote-run status <id>             one job
  charness remote-run logs <id> [-f] [--tail N]
  charness remote-run wait <id>               block until the job ends, fetch its files, exit with its code
  charness remote-run kill <id>
  charness remote-run fetch <id>              bring a finished job's result files back (again)
  charness remote-run exec [--runner <name>] <command…>
                              one-off command in the runner's copy as the last job left it (no sync)
  charness remote-run clean [<slug>]
                              remove this project folder's copy from every runner (or the named one: the name a runner's disk message gives,
                              myapp-0a1b2c3d4e). The copy is shared by every task run from the folder: clean when the LAST of them is closed.
                              Frees its disk; its jobs' logs and result files go with it. Refused (exit 125) while a job of it runs or waits,
                              an exec runs in it, a job is being submitted, or a job that ended under an hour ago was not fetched (wait / fetch it).
${jobsBesideEachOtherText}${exitCodesText}Setup: docs/remote-run.md
`;

/**
 * @description The runners as they are right now, for a look in the middle of a command (the wait for an offline runner re-reads them at
 * every look). A file that is half-way through an edit, or a name that clashes for a moment, must not end a wait that may be 15 minutes
 * in: the list that last loaded is used. Only when nothing ever loaded does a broken file or registry stop the caller with its errors.
 * No runner at all is an empty list.
 */
export function readCurrentRunners(homeDir: string): RunnersConfig {
  const load = loadRunnersCatalog(homeDir);
  if (load.status === 'invalid') {
    if (load.config !== null) return load.config;
    throw new RemoteRunError(load.errors.join('\n'));
  }
  return load.config;
}

function createContext(io: CliIo): CommandContext {
  const load = loadRunnersCatalog(io.homeDir);
  if (load.status === 'missing') {
    throw new RemoteRunError(`no runners are set up: ${getRunnersConfigPath(io.homeDir)} does not exist and none is paired (docs/remote-run.md explains how to add one; \`charness runners pair\` pairs one)`);
  }
  if (load.status === 'invalid') throw new RemoteRunError(load.errors.join('\n'));
  if (load.config.runners.length === 0) throw new RemoteRunError(`${getRunnersConfigPath(io.homeDir)} lists no runners and none is paired`);
  const cacheDir = getRemoteRunCacheDir(io.env, io.homeDir);
  ensureRemoteRunCacheDir(cacheDir);
  return {
    io,
    config: load.config,
    cacheDir,
    script: readRunnerScript(),
    leaseMs: readRemoteRunLeaseMs(io.env),
    now: Date.now,
    loadRunners: () => readCurrentRunners(io.homeDir),
    runnerPollMs: readRunnerWaitPollMs(io.env),
    probeDeadlineMs: readProbeDeadlineMs(io.env),
    sleep: sleepUntilStopped,
    watchInterrupts: addInterruptHandlerWithHardStop,
  };
}

/** The head of remote-run's own lines (progress, and a failure of the job machinery): kept in `charness runners` too — the runner script writes it into job logs. */
const jobMachineryPrefix = 'remote-run';

/**
 * @description Run one job command — `charness runners run|exec|jobs|status|logs|wait|kill|fetch|clean`, and the old `charness remote-run` form — against
 * the runners; resolves with the exit code. A usage error (exit 2: a runner word that names none, `exec any`) is one line on stderr headed
 * `<usagePrefix>:`; any other failure is the job machinery's own and keeps its `remote-run:` head.
 */
export async function runJobCommand(command: JobCommand, io: CliIo, usagePrefix: string): Promise<number> {
  try {
    const context = createContext(io);
    switch (command.kind) {
      case 'run': return await runRunCommand(command, context);
      case 'jobs': return await runJobsCommand(command, context);
      case 'status': return await runStatusCommand(command, context);
      case 'logs': return await runLogsCommand(command, context);
      case 'wait': return await runWaitCommand(command, context);
      case 'fetch': return await runFetchCommand(command, context);
      case 'kill': return await runKillCommand(command, context);
      case 'exec': return await runExecCommand(command, context);
      case 'clean': return await runCleanCommand(command, context);
    }
  } catch (error) {
    if (error instanceof RemoteRunError) {
      io.stderr(`${error.exitCode === remoteRunExitCodes.usage ? usagePrefix : jobMachineryPrefix}: ${error.message}\n`);
      return error.exitCode;
    }
    io.stderr(`${jobMachineryPrefix}: unexpected error: ${error instanceof Error ? error.message : 'unknown'}\n`);
    return remoteRunExitCodes.failed;
  }
}

/** @description Run the command line (the words after `remote-run`); resolves with the exit code. */
export async function runRemoteRunCli(argv: readonly string[], io: CliIo = createProcessIo()): Promise<number> {
  const parsed = parseRemoteRunArgs(argv);
  if (!parsed.ok) {
    io.stderr(`remote-run: ${parsed.error}\n\n${remoteRunUsage}`);
    return remoteRunExitCodes.usage;
  }
  const { command } = parsed;
  if (parsed.note !== undefined) io.stderr(`remote-run: ${parsed.note}\n`);
  if (command.kind === 'help') {
    if (argv.length === 0) {
      io.stderr(remoteRunUsage);
      return remoteRunExitCodes.usage;
    }
    io.stdout(remoteRunUsage);
    return 0;
  }
  if (command.kind === 'runners') {
    try {
      return await runMachineView(io, { ctx: createHubContext({ homeDir: io.homeDir }), cacheDir: getRemoteRunCacheDir(io.env, io.homeDir), probe: probeRunners, probeDeadlineMs: readProbeDeadlineMs(io.env), now: Date.now });
    } catch (error) {
      io.stderr(`remote-run: ${error instanceof Error ? error.message : 'unknown error'}\n`);
      return remoteRunExitCodes.failed;
    }
  }
  return runJobCommand(command, io, 'remote-run');
}
