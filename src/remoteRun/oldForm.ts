import { readOptionValue, readRunOptions, type RemoteRunCommand } from './cliArgs';
import { parseJobId } from './jobId';
import { anyRunnerWord, getRunnerShortName, type RunnersConfig } from './runnersConfig';
import { joinShellWords } from './ssh';

/**
 * @description `charness remote-run …`, the old form of `charness runners` — kept working (a public package: scripts must not break), with ONE stderr line on
 * every call naming the same call in the new form (stdout is untouched, so `--bg` still prints only the id). Its grammar let any unknown first word run as a
 * job, so it REFUSES (exit 2, nothing sent) what was almost surely not meant as a command to run:
 *
 *   - a first word that looks like a subcommand (`jobs`, `list`, `cancel`, …) when every other word is an option or a job id (`cancel mac-223` too);
 *   - `run` as the first word, whatever follows (the new form half-learned: `remote-run run mac yarn test`);
 *   - a run or `exec` whose first command word is `any` or a runner's name or short name (the new form typed after the old verb).
 *
 * `--` before the command lifts these refusals (the old escape hatch: `charness remote-run -- jobs` still sends `jobs`). The first two are decided from the
 * words alone ({@link getOldFormWordRefusal}); the third needs the runners ({@link getOldFormRunnerRefusal}).
 */

/** The words that read as a command of the old form or of `charness runners`, not as a program to run. */
const subcommandLookingWords: readonly string[] = [
  'jobs', 'job', 'list', 'ps', 'queue', 'top', 'cancel', 'stop', 'abort', 'log', 'tail', 'follow', 'show', 'info', 'state', 'result', 'results',
  'rm', 'delete', 'remove', 'pair', 'pause', 'resume', 'machines', 'runner', 'short-name', 'jobs-at-once', 'service-removal',
];

const runVerb = 'run';

/** @name OldFormCommandWords @description Where the command of an old-form run or `exec` is: its words, the option words before it, the runner `--runner` named, and whether a `--` came first. */
interface OldFormCommandWords {
  commandWords: readonly string[];
  optionWords: readonly string[];
  runner: string | null;
  isAfterSeparator: boolean;
}

/** The option words of a run without its `--runner <name>` (the new form names the runner as a word of its own). */
function dropRunnerOption(words: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const reading = readOptionValue(words, index, '--runner');
    if (reading === null) kept.push(words[index]);
    else index += reading.consumed - 1;
  }
  return kept;
}

/** The command of an old-form run (`[options] <command…>`) or `exec [--runner <name>] [--] <command…>`, as typed. */
function readCommandWords(argv: readonly string[], command: Extract<RemoteRunCommand, { kind: 'run' | 'exec' }>): OldFormCommandWords {
  if (command.kind === 'run') {
    const read = readRunOptions(argv, { isRunnerOptionAllowed: true });
    const index = read.ok ? read.index : argv.length;
    const optionWords = dropRunnerOption(argv.slice(0, read.ok && read.isCommandAfterSeparator ? index - 1 : index));
    return { commandWords: argv.slice(index), optionWords, runner: command.options.runner, isAfterSeparator: read.ok && read.isCommandAfterSeparator };
  }
  const execIndex = argv.indexOf('exec');
  const afterExec = argv.slice(execIndex + 1);
  let index = 0;
  while (index < afterExec.length && afterExec[index].startsWith('--runner')) index += afterExec[index] === '--runner' ? 2 : 1;
  const isAfterSeparator = afterExec[index] === '--';
  return { commandWords: afterExec.slice(isAfterSeparator ? index + 1 : index), optionWords: [], runner: command.runner, isAfterSeparator };
}

/** `charness runners run <runner|any> [options] <command…>` — the command words quoted as a shell reads them back, `--` before one that starts with "-". */
function formatNewRunLine(words: OldFormCommandWords): string {
  const separator = words.commandWords[0]?.startsWith('-') === true ? ['--'] : [];
  return ['charness runners run', words.runner ?? anyRunnerWord, ...words.optionWords, ...separator, joinShellWords(words.commandWords)].join(' ');
}

/** @description The same call in the new form, for the deprecation line. */
export function formatNewFormCall(argv: readonly string[], command: Exclude<RemoteRunCommand, { kind: 'help' }>): string {
  switch (command.kind) {
    case 'run':
      return formatNewRunLine(readCommandWords(argv, command));
    case 'exec': {
      const words = readCommandWords(argv, command);
      return `charness runners exec ${command.runner ?? '<runner>'} ${joinShellWords(words.commandWords)}`;
    }
    case 'jobs':
      return `charness runners jobs${command.isAll ? ' --all' : ''}`;
    case 'runners':
      return 'charness runners';
    default:
      return ['charness runners', ...argv].join(' ');
  }
}

/** @description The line every old-form call prints on stderr before it runs. */
export function formatDeprecationLine(newFormCall: string): string {
  return `remote-run: [deprecated] \`charness remote-run\` is the old form — the same call now: ${newFormCall}\n`;
}

function checkIsOptionOrJobId(word: string): boolean {
  return word.startsWith('-') || parseJobId(word) !== null;
}

/**
 * @description Why an old-form call is refused from its words alone — a subcommand-looking first word with nothing but options or job ids after it, or
 * `run` as the first word — or `null` when it is not. Only a run whose command came without `--` is ever refused.
 */
export function getOldFormWordRefusal(argv: readonly string[], command: Exclude<RemoteRunCommand, { kind: 'help' }>): string | null {
  if (command.kind !== 'run') return null;
  const words = readCommandWords(argv, command);
  if (words.isAfterSeparator) return null;
  const [first, ...rest] = words.commandWords;
  if (first === runVerb) {
    return `remote-run: "run" is the verb of the new form, which is not this command: ${['charness runners run', ...rest].join(' ')}\n`
      + `(to run a program called "run": charness remote-run -- run …)\n`;
  }
  if (first === undefined || !subcommandLookingWords.includes(first) || !rest.every(checkIsOptionOrJobId)) return null;
  return `remote-run: "${first}" is not a command of remote-run, and it was not sent to a runner.\n`
    + `The jobs: charness runners jobs · the machines: charness runners · to run a program called "${first}": charness runners run any ${joinShellWords(words.commandWords)}\n`;
}

/**
 * @description Why an old-form run or `exec` is refused because its first command word is `any` or names a runner — the new form typed after the old verb — or
 * `null`. A `--` before the command lifts it.
 */
export function getOldFormRunnerRefusal(argv: readonly string[], command: Extract<RemoteRunCommand, { kind: 'run' | 'exec' }>, config: RunnersConfig): string | null {
  const words = readCommandWords(argv, command);
  const [first, ...rest] = words.commandWords;
  if (words.isAfterSeparator || first === undefined) return null;
  const isRunnerWord = first === anyRunnerWord || config.runners.some((runner) => runner.name === first || getRunnerShortName(runner) === first);
  if (!isRunnerWord) return null;
  const newForm = command.kind === 'exec' ? `charness runners exec ${joinShellWords(words.commandWords)}` : formatNewRunLine({ ...words, runner: first, commandWords: rest });
  return `remote-run: "${first}" is a runner word of the new form, so this was not sent: ${newForm}\n`
    + `(to run a program called "${first}": charness remote-run ${command.kind === 'exec' ? 'exec ' : ''}-- ${joinShellWords(words.commandWords)})\n`;
}
