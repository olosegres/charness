#!/usr/bin/env node

/**
 * `charness-runner` — the program that attaches a machine to a charness hub as a runner (see `src/runners/README.md` for the hub side
 * and `src/runnerUtility/README.md` for this one).
 *
 *   charness-runner                        what this account is attached to and what the link is doing (= `status`)
 *   charness-runner pair <code>            attach this account with a pairing code (the line from /runners does it for you)
 *   charness-runner run                    hold the link to the hub; Ctrl-C stops (a service does the same, see the pairing text)
 *   charness-runner check                  look at this machine and install what a runner needs (Pueue, rsync)
 *   charness-runner service install        keep it running without a terminal (see `serviceManager.ts`)
 *   charness-runner pause | resume | unpair
 *   charness-runner gui-agent              (internal) the LaunchAgent of an always-on Mac's login session: runs iOS steps there, silences the Simulators
 *
 * This file is the FIRST thing a pairing runs, from a package that has no `node_modules` yet (`pair --bootstrap <folder> <code>`,
 * started by the pasted line): it imports Node built-ins only, installs the package's dependencies into a new app folder, and starts
 * the installed copy to do the pairing. Everything else is loaded after that, on demand.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installAppFromDirectory, restartExitCode } from './appInstall';
import { checkArchiveHasId, checkIsPackageId } from './packageId';
import { serviceFollowsFlag, splitServiceFollowsFlag } from './pairArgs';
import { checkIsTerminal, createStepRunner, stepLabels, stepLinePrefix, type RunStep } from './progress';
import { createTimestampedWriter } from './logTimestamps';
import { getRunnerHomePaths } from './runnerHome';

import { dataDirFs } from '../dataDirFs';
const usageExitCode = 2;
const usage = `Usage:
  charness-runner                    what this account is attached to and what the link is doing
  charness-runner pair <code>        attach this account with a pairing code
  charness-runner run                hold the link to the hub (Ctrl-C stops)
  charness-runner check              look at this machine; install Pueue and rsync when they are missing
  charness-runner service install    keep it running in the background (systemd user service on Linux, LaunchAgent on macOS)
                                     (always on, also logged out: an admin pastes the admin line from /runners, see docs/remote-run.md)
  charness-runner service uninstall  remove the services (an always-on one: prints the admin's commands)
  charness-runner pause | resume     take this machine out of rotation, or back in
  charness-runner ios-check          check the iOS Simulator again now (a failed check is also retried by itself)
  charness-runner unpair [--local]   tell the hub and forget the pairing (--local: forget it here only)
`;

/** The folder of the copy that is running: this file is `<app>/dist/runnerUtility/runnerCli.js`. */
function getOwnAppDir(): string {
  return path.resolve(__dirname, '..', '..');
}

interface BootstrapArgs {
  bootstrapDir: string;
  archivePath: string;
  packageId: string;
  code: string;
  /** An admin's line installs the service next (`pairArgs.ts`). */
  isServiceFollowing: boolean;
}

/** `--bootstrap <folder> --archive <file> --package-id <id> [--service-follows] <code>` — what the pasted line passes. */
function parseBootstrapArgs(args: readonly string[]): BootstrapArgs | null {
  const { rest: plainArgs, isServiceFollowing } = splitServiceFollowsFlag(args);
  const [bootstrapFlag, bootstrapDir, archiveFlag, archivePath, idFlag, packageId, code, ...rest] = plainArgs;
  if (bootstrapFlag !== '--bootstrap' || archiveFlag !== '--archive' || idFlag !== '--package-id' || rest.length > 0) return null;
  return bootstrapDir === undefined || archivePath === undefined || packageId === undefined || code === undefined ? null : { bootstrapDir, archivePath, packageId, code, isServiceFollowing };
}

/** `<code> [--package-id <id>] [--service-follows]` — `pair` from an installed copy. */
function parsePairArgs(args: readonly string[]): { code: string; packageId: string | null; isServiceFollowing: boolean } | null {
  const { rest: plainArgs, isServiceFollowing } = splitServiceFollowsFlag(args);
  const [code, flag, packageId, ...rest] = plainArgs;
  if (code === undefined || rest.length > 0) return null;
  if (flag === undefined) return { code, packageId: null, isServiceFollowing };
  return flag === '--package-id' && packageId !== undefined && checkIsPackageId(packageId) ? { code, packageId, isServiceFollowing } : null;
}

async function runBootstrap(args: BootstrapArgs, runStep: RunStep): Promise<number> {
  const { bootstrapDir, archivePath, packageId, code, isServiceFollowing } = args;
  // The archive is checked against the id the hub announced with it, and THAT id — not whatever the hub offers a moment later — is
  // what the runner records as installed.
  if (!checkArchiveHasId(archivePath, packageId)) {
    process.stderr.write(`${stepLinePrefix}the package that was downloaded is not the one the hub announced; run the line again\n`);
    return 1;
  }
  const paths = getRunnerHomePaths();
  let appDir: string;
  try {
    appDir = await runStep(stepLabels.installProgram, () => installAppFromDirectory(bootstrapDir, paths));
  } catch (error) {
    process.stderr.write(`${stepLinePrefix}${error instanceof Error ? error.message : 'could not install'}\n`);
    return 1;
  }
  const installedCli = path.join(appDir, 'dist', 'runnerUtility', 'runnerCli.js');
  const result = spawnSync(process.execPath, [installedCli, 'pair', code, '--package-id', packageId, ...(isServiceFollowing ? [serviceFollowsFlag] : [])], { stdio: 'inherit' });
  const isCurrent = fs.existsSync(paths.currentApp) && fs.realpathSync(paths.currentApp) === fs.realpathSync(appDir);
  if (!isCurrent) dataDirFs.rmSync(appDir, { recursive: true, force: true });
  return result.status ?? 1;
}

export interface CommandOutput {
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
}

/**
 * @description Where a command writes: a service's log (`run`, `gui-agent` into a file, not a terminal) gets the time at each line (`logTimestamps.ts`) — its fatal
 * line included; a terminal and the one-shot commands keep plain lines.
 */
export function createCommandOutput(command: string, streams: CommandOutput & { isTerminal: boolean }): CommandOutput {
  const isStamped = (command === 'run' || command === 'gui-agent') && !streams.isTerminal;
  return isStamped ? { writeOut: createTimestampedWriter(streams.writeOut), writeErr: createTimestampedWriter(streams.writeErr) } : { writeOut: streams.writeOut, writeErr: streams.writeErr };
}

async function main({ writeOut, writeErr }: CommandOutput): Promise<number> {
  const [command = 'status', ...args] = process.argv.slice(2);
  const runStep = createStepRunner({ write: writeOut, isTerminal: checkIsTerminal(process.stdout), getColumns: () => process.stdout.columns });
  if (command === 'pair' && splitServiceFollowsFlag(args).rest[0] === '--bootstrap') {
    const bootstrapArgs = parseBootstrapArgs(args);
    if (bootstrapArgs === null) {
      process.stderr.write(usage);
      return usageExitCode;
    }
    return runBootstrap(bootstrapArgs, runStep);
  }
  const io = { stdout: writeOut, stderr: writeErr, runStep };
  switch (command) {
    case 'pair': {
      const pairArgs = parsePairArgs(args);
      if (pairArgs === null) {
        process.stderr.write(usage);
        return usageExitCode;
      }
      const { runPair } = await import('./runnerCommands');
      return runPair(pairArgs.code, getOwnAppDir(), pairArgs.packageId, io, os.homedir(), { isServiceFollowing: pairArgs.isServiceFollowing });
    }
    case 'run': {
      const { runLink } = await import('./runnerCommands');
      return runLink(io, getOwnAppDir());
    }
    case 'gui-agent': {
      const { runGuiAgentCommand } = await import('./runnerCommands');
      return runGuiAgentCommand(io);
    }
    case 'status': {
      const { runStatus } = await import('./runnerCommands');
      return runStatus(io);
    }
    case 'check': {
      const { runCheck } = await import('./runnerCommands');
      return runCheck(io);
    }
    case 'service': {
      const { runService } = await import('./runnerCommands');
      return runService(args, io);
    }
    case 'ios-check': {
      const { runIosRecheck } = await import('./runnerCommands');
      return runIosRecheck(io);
    }
    case 'pause':
    case 'resume': {
      const { runPause } = await import('./runnerCommands');
      return runPause(command === 'pause', io);
    }
    case 'unpair': {
      if (args.length > 1 || (args.length === 1 && args[0] !== '--local')) {
        process.stderr.write(usage);
        return usageExitCode;
      }
      const { runUnpair } = await import('./runnerCommands');
      return runUnpair({ isLocalOnly: args[0] === '--local' }, io);
    }
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(usage);
      return 0;
    default:
      process.stderr.write(`charness-runner: unknown command: ${command}\n\n${usage}`);
      return usageExitCode;
  }
}

// Only when this file IS the program (`charness-runner`, `node …/runnerCli.js`): importing it, as the self-check does, runs no command.
if (require.main === module) {
  const output = createCommandOutput(process.argv[2] ?? 'status', {
    writeOut: (text) => { process.stdout.write(text); },
    writeErr: (text) => { process.stderr.write(text); },
    isTerminal: checkIsTerminal(process.stdout),
  });
  main(output).then(
    (code) => {
      process.exitCode = code;
      // `run` holds sockets, a Pueue probe and timers: it leaves by itself — also with the restart code after an update; every other command ends when its output is flushed.
      if (process.argv[2] === 'run' || process.argv[2] === 'gui-agent' || code === restartExitCode) process.exit(code);
    },
    (error: Error) => {
      // The line that says when the link crashed: through the same writer as the rest of the log.
      output.writeErr(`charness-runner: ${error.message}\n`);
      process.exit(1);
    },
  );
}
