import { anyRunnerWord } from './runnersConfig';
import { joinShellWords } from './ssh';
import {
  joinCommandWords,
  parseCleanArguments,
  parseJobIdArgument,
  parseLogsArguments,
  readRunOptions,
  type JobArgsParse,
} from './cliArgs';

/**
 * @description The job verbs of `charness runners`, parsed: positions decide, so no word can be mistaken for a command to run.
 *
 *   run <runner|any> [options] <command…>     the runner word comes right after `run`; options sit between it and the command
 *   exec <runner> <command…>
 *   jobs [<runner>] [--all]
 *   status|wait|kill|fetch <job id>
 *   logs <job id> [-f] [--tail N]
 *   clean [<copy name>]
 *
 * A runner word is NOT checked here (it is read against the catalog by the command, `resolveRunnerWord`): `any` becomes `runner: null` for `run`, and is
 * passed on for `exec`, which refuses it with the runner of this project's last job. The old form of `charness remote-run` is `cliArgs.ts`.
 */

export const jobVerbs = ['run', 'exec', 'jobs', 'status', 'logs', 'wait', 'kill', 'fetch', 'clean'] as const;
export type JobVerb = (typeof jobVerbs)[number];

/** @description Is `word` one of the job verbs of `charness runners`? */
export function checkIsJobVerb(word: string): word is JobVerb {
  return jobVerbs.some((verb) => verb === word);
}

const runShape = 'charness runners run <runner|any> [options] <command…>';

function parseRunWords(words: readonly string[]): JobArgsParse {
  const [runnerWord, ...rest] = words;
  if (runnerWord === undefined) return { ok: false, error: `run needs a runner (its name or short name, or any) and a command: ${runShape}` };
  if (runnerWord.startsWith('-')) {
    // Options before the runner word are never guessed at: the line comes back with the runner moved to its place.
    const read = readRunOptions(words, { isRunnerOptionAllowed: false });
    if (!read.ok || read.isCommandAfterSeparator || read.index >= words.length) return { ok: false, error: `the runner comes right after run: ${runShape}` };
    // Quoted as a shell reads them back: a word with an operator pasted unquoted would run part of the command here.
    const corrected = `charness runners run ${joinShellWords([words[read.index], ...words.slice(0, read.index), ...words.slice(read.index + 1)])}`;
    return { ok: false, error: `the runner comes right after run: ${corrected}` };
  }
  const read = readRunOptions(rest, { isRunnerOptionAllowed: false });
  if (!read.ok) return read;
  const commandWords = rest.slice(read.index);
  if (commandWords.length === 0) return { ok: false, error: `run needs a command after the runner: charness runners run ${runnerWord} [options] <command…>` };
  const joined = joinCommandWords(commandWords);
  const options = { ...read.options, runner: runnerWord === anyRunnerWord ? null : runnerWord };
  return { ok: true, command: { kind: 'run', options, command: joined.command }, ...(joined.note === null ? {} : { note: joined.note }) };
}

function parseExecWords(words: readonly string[]): JobArgsParse {
  const [runnerWord, ...rest] = words;
  if (runnerWord === undefined || runnerWord.startsWith('-')) return { ok: false, error: 'exec needs the runner first: charness runners exec <runner> <command…>' };
  const isAfterSeparator = rest[0] === '--';
  const commandWords = isAfterSeparator ? rest.slice(1) : rest;
  if (commandWords.length === 0) return { ok: false, error: `exec needs a command after the runner: charness runners exec ${runnerWord} <command…>` };
  // exec takes no options (the run options are run's): a word that looks like one is refused, never sent as the command (`--bg ls`: «command not found»).
  if (!isAfterSeparator && commandWords[0].startsWith('-')) {
    return { ok: false, error: `exec takes no options (${commandWords[0]}: the options are run's); a command that starts with "-" goes after --: charness runners exec ${runnerWord} -- <command…>` };
  }
  const joined = joinCommandWords(commandWords);
  return { ok: true, command: { kind: 'exec', runner: runnerWord, command: joined.command }, ...(joined.note === null ? {} : { note: joined.note }) };
}

function parseJobsWords(words: readonly string[]): JobArgsParse {
  const isAll = words.includes('--all');
  const others = words.filter((word) => word !== '--all');
  const unknownOption = others.find((word) => word.startsWith('-'));
  if (unknownOption !== undefined) return { ok: false, error: `unknown option for jobs: ${unknownOption} (charness runners jobs [<runner>] [--all])` };
  if (others.length > 1) return { ok: false, error: `jobs takes at most one runner, got: ${others.join(' ')}` };
  return { ok: true, command: { kind: 'jobs', runner: others[0] ?? null, isAll } };
}

/** @description Parse the words after `charness runners <verb>` for a job verb. */
export function parseJobVerbArgs(verb: JobVerb, words: readonly string[]): JobArgsParse {
  switch (verb) {
    case 'run':
      return parseRunWords(words);
    case 'exec':
      return parseExecWords(words);
    case 'jobs':
      return parseJobsWords(words);
    case 'logs':
      return parseLogsArguments(words);
    case 'clean':
      return parseCleanArguments(words);
    case 'status':
    case 'wait':
    case 'kill':
    case 'fetch': {
      const jobId = parseJobIdArgument(words, verb);
      return jobId.ok ? { ok: true, command: { kind: verb, jobId: jobId.jobId } } : jobId;
    }
  }
}
