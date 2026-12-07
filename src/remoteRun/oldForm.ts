import { readOptionValue, readRunOptions, runValueOptions, type RemoteRunCommand } from './cliArgs';
import { parseJobId } from './jobId';
import { anyRunnerWord, getRunnerShortName, type RunnersConfig } from './runnersConfig';
import { joinShellWords, quoteShellWord } from './ssh';

/**
 * @description `charness remote-run …`, the old form of `charness runners` — kept working (a public package: scripts must not break), with ONE stderr line on
 * every call naming the same call in the new form (stdout is untouched, so `--bg` still prints only the id). Its grammar let any unknown first word run as a
 * job, so it REFUSES (exit 2, nothing sent) what was almost surely not meant as a command to run:
 *
 *   - a first word that looks like a subcommand (`jobs`, `list`, `cancel`, …) whose first argument is a job id (`cancel mac-223`, `log mac-223 --tail 50`),
 *     or with nothing after it but options and the values of the CLI's own options (`jobs --runner mac`);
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

/** A ready line from its parts: the empty ones (no options, no command) left out, so it never ends in a space. */
function joinLineParts(parts: readonly string[]): string {
  return parts.filter((part) => part !== '').join(' ');
}

/**
 * `charness runners run <runner|any> [options] <command…>` — every word quoted as a shell reads it back (an option value too: `-e 'A=a && b'`), `--` before a
 * command that starts with "-".
 */
function formatNewRunLine(words: OldFormCommandWords): string {
  const separator = words.commandWords[0]?.startsWith('-') === true ? '--' : '';
  return joinLineParts(['charness runners run', quoteShellWord(words.runner ?? anyRunnerWord), joinShellWords(words.optionWords), separator, joinShellWords(words.commandWords)]);
}

/**
 * The old form's escape hatch for a refused call: `charness remote-run [exec] [--runner <name>] [options] -- <command…>` — the call as typed, every word
 * kept (the runner and the options too: pasted, it must go where the refused call meant to, with what it meant to send) and quoted, `--` before the command.
 */
function formatOldFormEscapeLine(words: OldFormCommandWords, kind: 'run' | 'exec'): string {
  const runnerOption = words.runner === null ? '' : `--runner ${quoteShellWord(words.runner)}`;
  return joinLineParts(['charness remote-run', kind === 'exec' ? 'exec' : '', runnerOption, joinShellWords(words.optionWords), '--', joinShellWords(words.commandWords)]);
}

/** @description The same call in the new form, for the deprecation line. */
export function formatNewFormCall(argv: readonly string[], command: Exclude<RemoteRunCommand, { kind: 'help' }>): string {
  switch (command.kind) {
    case 'run':
      return formatNewRunLine(readCommandWords(argv, command));
    case 'exec': {
      const words = readCommandWords(argv, command);
      return joinLineParts(['charness runners exec', command.runner === null ? '<runner>' : quoteShellWord(command.runner), joinShellWords(words.commandWords)]);
    }
    case 'jobs':
      return `charness runners jobs${command.isAll ? ' --all' : ''}`;
    case 'runners':
      return 'charness runners';
    default:
      return joinLineParts(['charness runners', joinShellWords(argv)]);
  }
}

/** @description The line every old-form call prints on stderr before it runs. */
export function formatDeprecationLine(newFormCall: string): string {
  return `remote-run: [deprecated] \`charness remote-run\` is the old form — the same call now: ${newFormCall}\n`;
}

/**
 * The options of the CLI's own commands that take a value word (`--runner mac`, `--tail 50`): the run options and `logs`' `--tail`. `-e` is not one here —
 * no command of the old form takes it after its first word, so `top -e m` stays a program's.
 */
const cliValueOptions: readonly string[] = [...runValueOptions, '--tail'];

/**
 * Do the words after a subcommand-looking first word read as the CLI's own, not as a program's arguments? The first word that is not an option (or the value
 * of one of the CLI's own value options) is a job id (`cancel mac-223`, `log mac-223 --tail 50`) — or there is none (`jobs --runner mac`). A job id further
 * along is not looked at: a program's own word such as `server-output` reads as an old-form id (`<word>-<6 letters>`), and `tail -n 100 server-output` is a program's.
 */
function checkIsCliCommandTail(words: readonly string[]): boolean {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (!word.startsWith('-')) return parseJobId(word) !== null;
    if (cliValueOptions.includes(word)) index += 1;
  }
  return true;
}

/**
 * @description Why an old-form call is refused from its words alone — a subcommand-looking first word whose first argument is a job id, or with nothing
 * after it but options and the values of the CLI's own options, or
 * `run` as the first word — or `null` when it is not. Only a run whose command came without `--` is ever refused.
 */
export function getOldFormWordRefusal(argv: readonly string[], command: Exclude<RemoteRunCommand, { kind: 'help' }>): string | null {
  if (command.kind !== 'run') return null;
  const words = readCommandWords(argv, command);
  if (words.isAfterSeparator) return null;
  const [first, ...rest] = words.commandWords;
  if (first === runVerb) {
    // The words after `run` are the new form's own (`<runner> [options] <command…>`); old-form options typed before `run` join them after the runner.
    const [runner, ...afterRunner] = rest;
    const newForm = runner === undefined
      ? 'charness runners run <runner|any> <command…>'
      : joinLineParts(['charness runners run', quoteShellWord(runner), joinShellWords(words.optionWords), joinShellWords(afterRunner)]);
    return `remote-run: "run" is the verb of the new form, which is not this command: ${newForm}\n`
      + `(to run a program called "run": ${formatOldFormEscapeLine(words, 'run')})\n`;
  }
  if (first === undefined || !subcommandLookingWords.includes(first) || !checkIsCliCommandTail(rest)) return null;
  return `remote-run: "${first}" is not a command of remote-run, and it was not sent to a runner.\n`
    + `The jobs: charness runners jobs · the machines: charness runners · to run a program called "${first}": ${formatNewRunLine(words)}\n`;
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
  const newForm = command.kind === 'exec' ? joinLineParts(['charness runners exec', joinShellWords(words.commandWords)]) : formatNewRunLine({ ...words, runner: first, commandWords: rest });
  return `remote-run: "${first}" is a runner word of the new form, so this was not sent: ${newForm}\n`
    + `(to run a program called "${first}": ${formatOldFormEscapeLine(words, command.kind)})\n`;
}
