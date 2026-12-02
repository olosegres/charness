import { claimDataDirForInstanceJob, readInstanceLockArgument } from '../instanceLock';
import { runSttInstall } from './sttInstall';

/**
 * @description The detached install job — NOT a user command (there is no CLI
 * for voice setup). The bot launches it through `startExternallyParentedProcess`
 * so a hot reload in the middle of a 450 MB download never kills it:
 * `node dist/stt/sttInstallEntry.js <dataDir> [--force] [--instance-lock <pid>:<startedAt>:<tokenHash>]`. The last one is the
 * running instance's lock: the job claims the data dir with it (`claimDataDirForInstanceJob`) and installs nothing when the data
 * dir is not that instance's (any more); without it every write into a data dir a running instance holds is refused.
 *
 * Progress is appended to `<dataDir>/stt/install-progress.json` by
 * `runSttInstall` itself; this file only maps the outcome to an exit code:
 * 0 installed (or already was), 1 failed, 2 bad usage, 3 another install holds the lock, 4 the handed instance does not hold
 * the data dir.
 */

const exitInstalled = 0;
const exitFailed = 1;
const exitUsage = 2;
const exitLocked = 3;
const exitUnclaimed = 4;

async function main(): Promise<number> {
  const dataDir = process.argv[2];
  if (!dataDir) return exitUsage;
  const instanceLock = readInstanceLockArgument(process.argv);
  if (instanceLock && !claimDataDirForInstanceJob({ directory: dataDir, lock: instanceLock })) {
    console.error(`[STT] install job: ${dataDir} is not held by the instance that started this job (pid ${instanceLock.pid}, or a later start of the same bot); nothing installed`);
    return exitUnclaimed;
  }
  const result = await runSttInstall(dataDir, { force: process.argv.includes('--force') });
  if (result.ok) return exitInstalled;
  return result.reason === 'locked' ? exitLocked : exitFailed;
}

// Only when this file IS the job (`node dist/stt/sttInstallEntry.js <dataDir>`): importing it, as the self-check does, starts no install.
if (require.main === module) {
  main().then(
    (exitCode) => process.exit(exitCode),
    (error) => {
      console.error('[STT] install job crashed:', error instanceof Error ? error.message : error);
      process.exit(exitFailed);
    },
  );
}
