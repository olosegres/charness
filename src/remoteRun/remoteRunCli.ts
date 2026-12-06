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
import { formatDeprecationLine, formatNewFormCall, getOldFormRunnerRefusal, getOldFormWordRefusal } from './oldForm';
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
 * @description The job commands of `charness runners` (`runJobCommand`: send a command to a runner — a machine PAIRED with this charness — `charness runners pair`, the
 * pasted line — or reached by ordinary ssh and listed in `~/.config/charness/runners.json` — and get its output, exit code and declared result files back as if it had
 * run here), and `charness remote-run …`, their deprecated old form (`oldForm.ts`). The contracts are in `src/remoteRun/README.md`; the user-facing description is
 * `docs/remote-run.md`.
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

/** @description What `charness remote-run --help` prints: it is the old form, and where the commands are now. */
export const remoteRunUsage = `Usage: \`charness remote-run …\` is the old form of \`charness runners\`: it still works for now, and every call prints the same call in the new form.
  charness runners run <runner|any> [options] <command…>   run a command on a runner (the runner word comes right after run)
  charness runners jobs | status | logs | wait | kill | fetch | exec | clean …
  charness runners                                         the runners
  charness runners --help                                  every command and option
The old form refuses (exit 2, nothing sent) a lone word that looks like a command (\`jobs\`, \`cancel <job id>\`), \`run …\`, and a command that starts
with a runner's name or \`any\`; \`--\` before the command sends it anyway (\`charness remote-run -- jobs\`).
Setup: docs/remote-run.md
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

/**
 * @description Run the old form's command line (the words after `remote-run`; see `oldForm.ts`); resolves with the exit code. Its grammar and defaults are kept;
 * what it was almost surely not meant to run is refused before anything is sent, and every other call says the same call in the new form first.
 */
export async function runRemoteRunCli(argv: readonly string[], io: CliIo = createProcessIo()): Promise<number> {
  const parsed = parseRemoteRunArgs(argv);
  if (!parsed.ok) {
    io.stderr(`remote-run: ${parsed.error}\n\n${remoteRunUsage}`);
    return remoteRunExitCodes.usage;
  }
  const { command } = parsed;
  if (command.kind !== 'help') {
    const wordRefusal = getOldFormWordRefusal(argv, command);
    // The runner words are read right after the runners load, before any of them is called.
    const runnerRefusal = wordRefusal === null && (command.kind === 'run' || command.kind === 'exec')
      ? getOldFormRunnerRefusal(argv, command, loadRunnersCatalog(io.homeDir).config ?? { runners: [] })
      : null;
    const refusal = wordRefusal ?? runnerRefusal;
    if (refusal !== null) {
      io.stderr(refusal);
      return remoteRunExitCodes.usage;
    }
    io.stderr(formatDeprecationLine(formatNewFormCall(argv, command)));
  }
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
