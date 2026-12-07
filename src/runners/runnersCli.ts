import * as os from 'os';
import { checkIsJobVerb, parseJobVerbArgs } from '../remoteRun/jobCliArgs';
import { findOtherRunnersJobRecords } from '../remoteRun/jobRecords';
import type { CliIo } from '../remoteRun/output';
import { readProbeDeadlineMs } from '../remoteRun/probeTiming';
import { exitCodesText, jobsBesideEachOtherText, runJobCommand } from '../remoteRun/remoteRunCli';
import { probeRunners, resolveRunnerWord } from '../remoteRun/runners';
import { loadRunnersCatalog } from '../remoteRun/runnersCatalog';
import { getJobsAtOnce, getRunnerShortName, jobsAtOnceSchema, maxJobsAtOnce, type RunnersConfig } from '../remoteRun/runnersConfig';
import { joinShellWords } from '../remoteRun/ssh';
import { buildAdminBootstrapLine, checkIsAccountName, defaultRunnerAccount } from './bootstrapLine';
import { ensureGateWrapper } from './gateWrapper';
import { checkHubAddress, parseHubAddress, scanHostKey, type HostKeyScanner } from './hubAddress';
import { createHubContext, type HubContext } from './hubPaths';
import { createPairing, findPairedRunner, setPairedRunnerJobsAtOnce, setPairedRunnerPaused, sweepExpiredPairings } from './hubPairing';
import { applyRunnerGroups, type RunnerGroupsOutcome } from './runnerGroups';
import { formatLifetime, readPairingLifetimeMs } from './pairingTiming';
import { HubRegistryError, readClosedCodes, readPairedFile, readPendingFile } from './hubRegistry';
import { removeRunnerAndEndItsWork } from './runnerRemoval';
import { ensureShortNamesOrSay, runMachineView } from './machineView';
import { formatListTimestamp } from './runnersList';
import { serviceKindLabels } from './runnerServiceKind';
import { formatServiceRemovalNote, formatServiceRemovalUnknownNote, readServiceRemovalForRunner } from './serviceRemoval';
import { loadShortNames, setRunnerShortName, ShortNamesUnusableError } from './shortNames';
import { getEditDistance } from '../utils/editDistance';

/**
 * @description `charness runners …` — ONE namespace for the runner machines and their jobs. The machines: the live view (`[ls]`), `pair`, `remove`, `pause`,
 * `resume`, `service-removal`, `jobs-at-once`, `short-name` — the headless twin of `/runners`. The jobs: `run <runner|any> <command…>`, `exec`, `jobs`, `status`,
 * `logs`, `wait`, `kill`, `fetch`, `clean` (`remoteRun/`). Positions decide: running needs the verb `run` and a runner word, and any other word is refused
 * with a «did you mean», never sent as a job. It works on the registry of the OS user (`~/.config/charness/runners/`), loads no env file and never touches `DATA_DIR`.
 */

/** What the admin line does to the machine it is pasted on, in the words every place that offers it uses (the Telegram message has it in each language). */
export const adminLineTrustSentence = 'It runs code from this charness host as root on that machine';

const usageExitCode = 2;
const failedExitCode = 1;
const waitPollMs = 1000;

export const runnersUsage = `Usage:
  charness runners run <runner|any> [options] <command…>
        run <command…> on a runner, in the same folder of a copy of this git project; output and exit code come back,
        an interrupt or the time limit kills the remote job. Every word after the options is the command (no quoting needed).
        <runner|any>   a runner's name or short name (\`charness runners\` lists them), or any = the first online runner that fits
        --needs ios|android|docker|playwright
                       with any: a runner that can do it; a paired one that has it but is offline is waited for up to
                       --runner-wait (default 15m, 0 = fail at once). A named runner that cannot do it is refused.
                       An iOS build or a Simulator test always carries --needs ios: an always-on Mac runs such a job in its
                       login session and refuses it with the reason when there is none
        --bg           print the job id and return (long runs); then \`charness runners wait <job id>\`
        --timeout <dur> (default 3h) · --runner-wait <dur> · --group <g> · --with-git (send .git too)
        --send <path>… a held-back secret-looking file (a pattern, relative to the project root), for this call only
        -e NAME=VALUE… an environment variable of the job
        Options go between the runner and the command; a command that starts with "-" goes after --.
        The words are joined with spaces and read again by the runner's shell: pass a whole script as ONE quoted word
        (\`bash -c '<script>'\` is quoted for you; a wrapper such as nice, env or timeout, or \`python3 -c\`, is not).
  charness runners exec <runner> <command…>
        one-off command in that runner's copy of this project as the last job left it (no sync)

  Jobs — a job id names its runner: mac-223
  charness runners jobs [<runner>] [--all]     this project's jobs (every project's with --all), on every runner or one
  charness runners status <job id>
  charness runners logs <job id> [-f] [--tail N]
  charness runners wait <job id>               block until the job ends, fetch its files, exit with its code
  charness runners kill <job id>
  charness runners fetch <job id>              bring a finished job's result files back (again)
  charness runners clean [<copy name>]         remove this project folder's copy from every runner (or the named one: the name a
                                               runner's disk message gives, myapp-0a1b2c3d4e). The copy is shared by every task run from
                                               the folder: clean when the LAST of them is closed. Frees its disk; its jobs' logs and result
                                               files go with it. Refused (exit 125) while a job of it runs or waits, an exec runs in it, a job
                                               is being submitted, or a job that ended under an hour ago was not fetched (wait / fetch it).

  Machines
  charness runners [ls]                        every runner: online, hardware, load, what it can do, how it is kept running
  charness runners pair --host <host[:port]> [--label <text>] [--account <name>] [--jobs-at-once <n>] [--wait]
                                               make two pairing lines (valid 10 minutes, single use, the first one used wins) to run on
                                               the runner machine: one for an ADMIN account there (it pairs <name>, default "runner", and
                                               installs its always-on service), one for the runner account itself;
                                               <host[:port]> is the address the runner dials to reach this machine's sshd;
                                               --jobs-at-once <n> (1-8, default 1) is how many jobs the new runner runs side by side;
                                               --wait blocks until a line is used or the code expires (a line pasted for a machine that
                                               was already paired ends it too, with exit 0: nothing new was paired)
  charness runners remove <runner>             detach a runner: its key is deleted and its link cut (a machine that runs as an always-on
                                               service keeps it until an admin there removes it: the commands are printed)
  charness runners service-removal <runner>    the admin's commands that remove a runner's always-on service on its machine
  charness runners pause <runner>              keep a runner attached but send it no jobs
  charness runners resume <runner>
  charness runners jobs-at-once <runner> <n>   how many jobs a runner runs at once (1-8; default 1): told to the runner now when it is online, else
                                               at its next job. A job that runs is never stopped by a lower number: it only keeps the next ones waiting.
                                               Jobs side by side must use the ports and the simulator the runner gives them (docs/remote-run.md)
  charness runners short-name <runner> <short name>   what job ids start with (mac → mac-223): letters and digits, a letter first, at most 12

${jobsBesideEachOtherText}${exitCodesText}\`charness remote-run …\` is the old form: it still works for now and prints the new one.
Setup: docs/remote-run.md
`;

/** @description What the CLI needs from outside; tests replace the scanner, the clock and the wait. */
export interface RunnersCliDeps {
  ctx: HubContext;
  /** Asks every runner what it is like now, for the machine view (default: the live probe; a test's own). */
  probe: typeof probeRunners;
  /** How long the machine view waits for the runners' answers in all. */
  probeDeadlineMs: number;
  scanHostKey: HostKeyScanner;
  /** Tells a runner its jobs-at-once limit now (default: over its link, `runners/runnerGroups.ts`; a test's own). */
  applyGroups: typeof applyRunnerGroups;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sshUser?: string;
}

export function createRunnersCliDeps(io: Pick<CliIo, 'homeDir' | 'env'>): RunnersCliDeps {
  return {
    // The cache from the CLI's own environment, as its job commands place it: the records they write are the ones the machine verbs read.
    ctx: createHubContext({ homeDir: io.homeDir, env: io.env }),
    probe: probeRunners,
    probeDeadlineMs: readProbeDeadlineMs(io.env),
    scanHostKey,
    applyGroups: applyRunnerGroups,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  };
}

interface PairOptions {
  host: string | null;
  label: string | null;
  account: string;
  jobsAtOnce: number | null;
  isWaiting: boolean;
}

/** Plain digits only: `Number()` would also take «1e1», «0x2», «  3» and the empty string. */
const plainCountPattern = /^\d{1,3}$/;

/** `text` as a number of jobs at once (a plain integer in 1..{@link maxJobsAtOnce}), or `null`. */
function parseJobsAtOnce(text: string): number | null {
  const parsed = jobsAtOnceSchema.safeParse(plainCountPattern.test(text) ? Number(text) : Number.NaN);
  return parsed.success ? parsed.data : null;
}

const jobsAtOnceRangeProblem = `the number of jobs at once must be a whole number from 1 to ${maxJobsAtOnce}`;

function parsePairOptions(args: readonly string[]): PairOptions | string {
  const options: PairOptions = { host: null, label: null, account: defaultRunnerAccount, jobsAtOnce: null, isWaiting: false };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--wait') {
      options.isWaiting = true;
    } else if (argument === '--host' || argument === '--label' || argument === '--account' || argument === '--jobs-at-once') {
      const value = args[index + 1];
      if (value === undefined) return `${argument} needs a value`;
      if (argument === '--host') options.host = value;
      else if (argument === '--label') options.label = value;
      else if (argument === '--jobs-at-once') {
        options.jobsAtOnce = parseJobsAtOnce(value);
        if (options.jobsAtOnce === null) return `--jobs-at-once: ${jobsAtOnceRangeProblem}`;
      } else if (checkIsAccountName(value)) options.account = value;
      else return '--account must be a plain account name (letters, digits, ".", "_", "-")';
      index += 1;
    } else {
      return `unknown argument: ${argument}`;
    }
  }
  return options;
}

async function runPairCommand(args: readonly string[], io: CliIo, deps: RunnersCliDeps): Promise<number> {
  const options = parsePairOptions(args);
  if (typeof options === 'string' || options.host === null) {
    io.stderr(`runners: ${typeof options === 'string' ? options : '--host <host[:port]> is required (the address runners dial to reach this machine over ssh)'}\n\n${runnersUsage}`);
    return usageExitCode;
  }
  const parsedAddress = parseHubAddress(options.host);
  if (!parsedAddress.ok) {
    io.stderr(`runners: ${parsedAddress.error}\n`);
    return usageExitCode;
  }
  const check = await checkHubAddress(parsedAddress.address, deps.scanHostKey);
  if (!check.ok) {
    io.stderr(`runners: ${check.error}\n`);
    return failedExitCode;
  }
  if (check.note !== null) io.stderr(`runners: ${check.note}\n`);
  ensureGateWrapper(deps.ctx);
  const pairing = await createPairing(deps.ctx, {
    host: parsedAddress.address.host,
    port: parsedAddress.address.port,
    hostKey: check.hostKey,
    label: options.label ?? os.hostname(),
    nowMs: deps.now(),
    lifetimeMs: readPairingLifetimeMs(io.env),
    sshUser: deps.sshUser,
    ...(options.jobsAtOnce === null ? {} : { jobsAtOnce: options.jobsAtOnce }),
  });
  io.stdout(
    `Pair a runner — valid ${formatLifetime(readPairingLifetimeMs(io.env))}, single use.\n\n` +
      `From an admin account of the runner machine; it pairs "${options.account}" and keeps it running. ${adminLineTrustSentence}:\n\n` +
      `${buildAdminBootstrapLine(pairing.payload, options.account)}\n\n` +
      `The last word, "${options.account}", is the account the runner and the agents' code run as: change it if the account is named otherwise. It must be an existing standard ` +
      `(non-admin) account, not your main one.\n` +
      `Without admin rights: run the same line in the terminal of that account itself, without the leading "sudo" — it then pairs that account only, and the always-on service is yours to set up.\n` +
      `Anyone with the line can attach a machine to this charness until it is used or expires.\n`,
  );
  return options.isWaiting ? waitForPairing(pairing.pairId, io, deps) : 0;
}

async function waitForPairing(pairId: string, io: CliIo, deps: RunnersCliDeps): Promise<number> {
  for (;;) {
    const runner = readPairedFile(deps.ctx.dir).runners.find((candidate) => candidate.pairId === pairId);
    if (runner !== undefined) {
      io.stdout(`Runner "${runner.name}" paired ${formatListTimestamp(runner.pairedAtMs)}.\n`);
      return 0;
    }
    const pairing = readPendingFile(deps.ctx.dir).pending.find((candidate) => candidate.pairId === pairId);
    // A code closed unused is not a failure: its line was pasted for a machine that was already paired, and did its job (the service).
    if (pairing === undefined) {
      const { codes, problem } = readClosedCodes(deps.ctx.dir);
      if (problem !== null) io.stderr(`runners: ${problem}\n`);
      if (codes.some((entry) => entry.pairId === pairId)) {
        io.stdout('The pairing line was used on a machine that was already paired: nothing new was paired.\n');
        return 0;
      }
    }
    if (pairing === undefined || pairing.expiresAtMs <= deps.now()) {
      await sweepExpiredPairings(deps.ctx, deps.now());
      io.stderr('runners: the pairing code expired unused.\n');
      return failedExitCode;
    }
    await deps.sleep(waitPollMs);
  }
}

async function runServiceRemovalCommand(name: string, io: CliIo, deps: RunnersCliDeps): Promise<number> {
  const found = readServiceRemovalForRunner(deps.ctx, deps.ctx.cacheDir, name);
  if (found === null) {
    io.stderr(`runners: no runner named "${name}"\n`);
    return failedExitCode;
  }
  if (found.kind !== 'system-service') {
    io.stdout(`Runner "${found.runner.name}" does not run as an always-on service (${serviceKindLabels[found.kind]}): there is nothing for an admin to remove.\n`);
    return 0;
  }
  io.stdout(found.commands.length > 0 ? formatServiceRemovalNote(found.runner.name, found.commands) : formatServiceRemovalUnknownNote(found.runner.name));
  return 0;
}

async function runRemoveCommand(name: string, io: CliIo, deps: RunnersCliDeps): Promise<number> {
  // Read BEFORE the removal: it deletes the runner's last report, which says how the machine is kept running.
  const serviceRemoval = readServiceRemovalForRunner(deps.ctx, deps.ctx.cacheDir, name);
  const removal = await removeRunnerAndEndItsWork(deps.ctx, name, deps.now());
  if (removal === null) {
    io.stderr(`runners: no runner named "${name}"\n`);
    return failedExitCode;
  }
  const jobsNote = {
    stopped: 'the jobs it had running are stopped',
    failed: 'the jobs it had running could not be stopped from here (it stops them itself once it finds out it was removed)',
    offline: 'it is offline: it stops the jobs it had running itself once it finds out it was removed',
  }[removal.jobs];
  io.stdout(`Runner "${removal.runner.name}" removed: its key is deleted and its link cut; ${jobsNote}.\n`);
  // The always-on service is the machine's, and root's: removing the runner here leaves it running there until an admin removes it.
  if (serviceRemoval !== null && serviceRemoval.kind === 'system-service') {
    io.stdout(`\n${serviceRemoval.commands.length > 0 ? formatServiceRemovalNote(removal.runner.name, serviceRemoval.commands) : formatServiceRemovalUnknownNote(removal.runner.name)}`);
  }
  return 0;
}

/** What the operator is told about the number being on the runner: the three outcomes of {@link applyRunnerGroups}. */
const jobsAtOnceOutcomeNotes: Record<RunnerGroupsOutcome, string> = {
  applied: 'told to the runner now',
  offline: 'the runner is offline: it takes the number at its next job',
  failed: 'the runner did not take it now (see above): it takes the number at its next job',
};

async function runJobsAtOnceCommand(args: readonly string[], io: CliIo, deps: RunnersCliDeps): Promise<number> {
  const [name, count, ...extra] = args;
  if (name === undefined || count === undefined || extra.length > 0) {
    io.stderr(`runners: jobs-at-once needs a runner name and a number\n\n${runnersUsage}`);
    return usageExitCode;
  }
  const jobsAtOnce = parseJobsAtOnce(count);
  if (jobsAtOnce === null) {
    io.stderr(`runners: ${jobsAtOnceRangeProblem}\n`);
    return usageExitCode;
  }
  const runner = findPairedRunner(readPairedFile(deps.ctx.dir).runners, name);
  const updated = runner === undefined ? null : await setPairedRunnerJobsAtOnce(deps.ctx, runner.id, jobsAtOnce);
  if (updated === null) {
    io.stderr(`runners: no runner named "${name}"\n`);
    return failedExitCode;
  }
  const outcome = await deps.applyGroups(deps.ctx, updated, deps.ctx.cacheDir);
  io.stdout(`Runner "${updated.name}" runs ${getJobsAtOnce(updated)} job${getJobsAtOnce(updated) === 1 ? '' : 's'} at once (${jobsAtOnceOutcomeNotes[outcome]}). A job that runs is never stopped by a lower number.\n`);
  return 0;
}

async function runPauseCommand(name: string, isPaused: boolean, io: CliIo, deps: RunnersCliDeps): Promise<number> {
  const runner = findPairedRunner(readPairedFile(deps.ctx.dir).runners, name);
  const updated = runner === undefined ? null : await setPairedRunnerPaused(deps.ctx, runner.id, isPaused);
  if (updated === null) {
    io.stderr(`runners: no runner named "${name}"\n`);
    return failedExitCode;
  }
  io.stdout(`Runner "${updated.name}" ${isPaused ? 'paused: it gets no jobs until resumed' : 'resumed'}.\n`);
  return 0;
}

/** The runners for a machine verb's word: the catalog as it loads (a broken file still yields what it can). */
function loadRunnersForWords(homeDir: string): RunnersConfig {
  return loadRunnersCatalog(homeDir).config ?? { runners: [] };
}

/**
 * The NAME of the runner a machine verb's word names: by the catalog first (its name or its short name), else by the REGISTRY (a paired runner's name or id —
 * also one the catalog leaves out, whose block in the view says «not used» and which must still be removable). A word that names none is said on stderr
 * with every runner there is (`resolveRunnerWord`'s error), and gives `null`: the verb then ends with exit 1.
 */
function resolveMachineWord(io: CliIo, deps: RunnersCliDeps, word: string): string | null {
  const resolved = resolveRunnerWord(loadRunnersForWords(io.homeDir), word, { isAnyAllowed: false });
  if (resolved.ok) return resolved.runner.name;
  const paired = findPairedRunner(readPairedFile(deps.ctx.dir).runners, word);
  if (paired !== undefined) return paired.name;
  io.stderr(`runners: ${resolved.error}\n`);
  return null;
}

async function runShortNameCommand(args: readonly string[], io: CliIo, deps: RunnersCliDeps): Promise<number> {
  // A damaged store is said here, once, whatever refusal would come first (the verb's `ensureShortNamesOrSay` leaves it to the verb).
  const store = loadShortNames(deps.ctx.dir);
  if (store.status === 'invalid') {
    io.stderr(`runners: ${new ShortNamesUnusableError(store.errors).message}\n`);
    return usageExitCode;
  }
  const [word, shortName, ...extra] = args;
  if (word === undefined || shortName === undefined || extra.length > 0) {
    io.stderr('runners: short-name needs a runner and the short name: charness runners short-name <runner> <short name>\n');
    return usageExitCode;
  }
  const config = loadRunnersForWords(io.homeDir);
  const resolved = resolveRunnerWord(config, word, { isAnyAllowed: false });
  if (!resolved.ok) {
    io.stderr(`runners: ${resolved.error}\n`);
    return usageExitCode;
  }
  const { runner } = resolved;
  const taken = new Set(config.runners.filter((candidate) => candidate.name !== runner.name).flatMap((candidate) => [candidate.name, getRunnerShortName(candidate)]));
  // A word that still begins ids of another runner's jobs would let this runner's counter hand one of them out again (`status`/`wait` of it then reach the wrong runner).
  // The rule `checkIsShortNameHeldByJobs` asks for the defaults, here with the figures the refusal names; a record of this runner's name from before its pairing is another's.
  const asker = { runnerName: runner.name, pairedAtMs: runner.paired?.pairedAtMs ?? null };
  const others = findOtherRunnersJobRecords(deps.ctx.cacheDir, shortName, asker, deps.now());
  if (others.count > 0) {
    const owners = [
      ...(others.runnerNames.length === 0 ? [] : [`runner${others.runnerNames.length === 1 ? '' : 's'} ${others.runnerNames.map((name) => `"${name}"`).join(', ')}`]),
      ...(others.isEarlierRunnerOfAskersName ? [`an earlier runner also named "${runner.name}" (removed before this one was paired)`] : []),
    ].join(' and ');
    io.stderr(`runners: "${shortName}" still begins the ids of ${others.count} job${others.count === 1 ? '' : 's'} of ${owners} that this machine keeps records of: a job of "${runner.name}" could get one of their ids. It is free once their records expire (${formatListTimestamp(others.latestExpiryMs)}) — or choose another short name.\n`);
    return usageExitCode;
  }
  const target = runner.paired === undefined ? { kind: 'handMade' as const, name: runner.name } : { kind: 'paired' as const, runnerId: runner.paired.runnerId };
  const result = await setRunnerShortName(deps.ctx, target, shortName, taken);
  if (!result.ok) {
    io.stderr(`runners: ${result.error}\n`);
    return usageExitCode;
  }
  io.stdout(`Runner "${runner.name}" now has the short name "${shortName}": new job ids look like ${shortName}-<number> (jobs started before keep their ids).\n`);
  return 0;
}

/** What an unknown word most likely meant: the verbs it is a synonym of, or a verb it is a typo of. */
const verbSynonyms: Readonly<Record<string, readonly string[]>> = {
  list: ['jobs', 'ls'], ps: ['jobs', 'ls'], queue: ['jobs', 'ls'], top: ['jobs', 'ls'], machines: ['ls'],
  log: ['logs'], tail: ['logs'], follow: ['logs'],
  cancel: ['kill'], stop: ['kill'], abort: ['kill'],
  show: ['status'], info: ['status'], state: ['status'],
  start: ['run'], submit: ['run'],
  // `remote-run runners`, the old form's machine view.
  runners: ['ls'],
  rm: ['remove', 'clean'], delete: ['remove', 'clean'],
};

/** How each verb is shown in a «did you mean». */
const verbHints: Readonly<Record<string, string>> = {
  jobs: '`charness runners jobs` (the jobs)',
  ls: '`charness runners` (the machines)',
  logs: '`charness runners logs <job id>`',
  kill: '`charness runners kill <job id>`',
  status: '`charness runners status <job id>`',
  wait: '`charness runners wait <job id>`',
  fetch: '`charness runners fetch <job id>`',
  run: '`charness runners run <runner|any> <command…>`',
  exec: '`charness runners exec <runner> <command…>`',
  clean: '`charness runners clean` (a project\'s copy)',
  remove: '`charness runners remove <runner>` (a runner)',
  pair: '`charness runners pair --host <address>`',
  pause: '`charness runners pause <runner>`',
  resume: '`charness runners resume <runner>`',
  'service-removal': '`charness runners service-removal <runner>`',
  'jobs-at-once': '`charness runners jobs-at-once <runner> <n>`',
  'short-name': '`charness runners short-name <runner> <short name>`',
};

const maxTypoDistance = 2;

/**
 * @description What `charness runners <words…>` says when the first word is no verb: a «did you mean» from the synonyms and the verbs within two edits (a swapped
 * pair counts as one), and always the words as a ready `run` line — they are never sent as a job.
 */
export function describeUnknownVerb(words: readonly string[], config: RunnersConfig): string {
  const [word = '', ...rest] = words;
  const synonyms = verbSynonyms[word] ?? [];
  const typos = synonyms.length > 0 ? [] : Object.keys(verbHints).filter((verb) => getEditDistance(word, verb) <= maxTypoDistance);
  const hints = [...synonyms, ...typos].map((verb) => verbHints[verb]);
  const guess = hints.length === 0 ? '' : ` — did you mean ${hints.join(' or ')}?`;
  // The commonest slip is a forgotten `run`: the words as a ready line — on the runner the first word names (`charness runners mac yarn test`), else on any.
  const isRunnerWord = resolveRunnerWord(config, word, { isAnyAllowed: false }).ok;
  const runLine = !isRunnerWord
    ? `To run it as a command on a runner: charness runners run any ${joinShellWords(words)}`
    : rest.length > 0
      ? `To run it on ${word}: charness runners run ${word} ${joinShellWords(rest)}`
      : `The runners: charness runners · to run a command on ${word}: charness runners run ${word} <command…>`;
  return `runners: unknown command "${word}"${guess}\n${runLine}\n`;
}

const machineVerbsWithOneRunner: readonly string[] = ['service-removal', 'remove', 'pause', 'resume'];

/** @description Run the command line (the words after `runners`); resolves with the exit code. */
export async function runRunnersCli(argv: readonly string[], io: CliIo, deps: RunnersCliDeps = createRunnersCliDeps(io)): Promise<number> {
  const [command = 'ls', ...args] = argv;
  if (command === '--help' || command === '-h' || command === 'help') {
    io.stdout(runnersUsage);
    return 0;
  }
  if (checkIsJobVerb(command)) {
    const parsed = parseJobVerbArgs(command, args);
    if (!parsed.ok) {
      io.stderr(`runners: ${parsed.error}\n`);
      return usageExitCode;
    }
    if (parsed.note !== undefined) io.stderr(`runners: ${parsed.note}\n`);
    await ensureShortNamesOrSay(io, deps.ctx, deps.now());
    return runJobCommand(parsed.command, io, 'runners');
  }
  try {
    switch (command) {
      case 'ls':
        if (args.length > 0) {
          io.stderr(`runners: ls takes no arguments (the jobs: charness runners jobs)\n`);
          return usageExitCode;
        }
        return await runMachineView(io, { ctx: deps.ctx, probe: deps.probe, probeDeadlineMs: deps.probeDeadlineMs, now: deps.now });
      case 'pair':
        await ensureShortNamesOrSay(io, deps.ctx, deps.now());
        return await runPairCommand(args, io, deps);
      case 'short-name':
        // A damaged store is said by the verb itself, first, so not here too.
        await ensureShortNamesOrSay(io, deps.ctx, deps.now(), { isUnusableStoreShown: true });
        return await runShortNameCommand(args, io, deps);
      case 'jobs-at-once':
        await ensureShortNamesOrSay(io, deps.ctx, deps.now());
        if (args.length !== 2) return await runJobsAtOnceCommand(args, io, deps);
        {
          const name = resolveMachineWord(io, deps, args[0]);
          return name === null ? failedExitCode : await runJobsAtOnceCommand([name, args[1]], io, deps);
        }
      default: {
        if (!machineVerbsWithOneRunner.includes(command)) {
          io.stderr(describeUnknownVerb(argv, loadRunnersForWords(io.homeDir)));
          return usageExitCode;
        }
        if (args.length !== 1) {
          io.stderr(`runners: ${command} needs exactly one runner (its name or short name)\n\n${runnersUsage}`);
          return usageExitCode;
        }
        await ensureShortNamesOrSay(io, deps.ctx, deps.now());
        const name = resolveMachineWord(io, deps, args[0]);
        if (name === null) return failedExitCode;
        if (command === 'service-removal') return await runServiceRemovalCommand(name, io, deps);
        return command === 'remove' ? await runRemoveCommand(name, io, deps) : await runPauseCommand(name, command === 'pause', io, deps);
      }
    }
  } catch (error) {
    io.stderr(`runners: ${error instanceof HubRegistryError ? error.message : `failed (${error instanceof Error ? error.name : 'unknown error'}: ${error instanceof Error ? error.message : ''})`}\n`);
    return failedExitCode;
  }
}
