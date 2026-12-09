import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { commitHashRe, findAccountPaths, formatAccountPathRefusal, getCheckedMessageText, getPrePushLogArgs, noCommitRe } from './commitMessagePrivacy';

/**
 * Refuse a commit message that names a real account's folder (`commitMessagePrivacy.ts`).
 *
 *   --message-file <path>     the message being committed — the commit-msg hook (`.githooks/commit-msg`, `yarn setup-hooks`)
 *   --pre-push                every message about to be pushed — the pre-push hook (`.githooks/pre-push`), git's ref lines on
 *                             stdin: a branch's commits since the remote's head, a new branch's commits no remote-tracking branch
 *                             has yet; a deletion pushes no message. It also catches a commit made with `--no-verify`.
 *   --pushed-range <before>   every message of `<before>..HEAD` — the Tests workflow, `<before>` being the push's old head; an
 *                             all-zero or unknown one (a new branch, a force push past it) checks HEAD alone
 *
 * Exit 0: clean; 1: refused (where, never the name); 2: wrong usage or git failed.
 */

const usage = 'usage: commitMessageCheck --message-file <path> | --pre-push (ref lines on stdin) | --pushed-range <before-sha>';
const exitRefused = 1;
const exitUsage = 2;
/** The whole `git log` of a long push fits. */
const gitOutputMaxBytes = 64 * 1024 * 1024;
/** Separates a commit's short hash from its message, and one commit from the next, in `git log` output (asked for as `%x00`, `%x1e`). */
const fieldSeparator = '\x00';
const recordSeparator = '\x1e';
const logFormat = '--format=%h%x00%B%x1e';
const gitTimeoutMs = 60_000;
const standardInputFd = 0;

function runGit(args: readonly string[]): string {
  return execFileSync('git', [...args], { encoding: 'utf8', timeout: gitTimeoutMs, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: gitOutputMaxBytes });
}

function checkIsKnownCommit(revision: string): boolean {
  try {
    runGit(['cat-file', '-e', `${revision}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** @description The `git log` arguments for the pushed commits: the range from the old head, else HEAD alone. */
function getPushedLogArgs(before: string): string[] {
  if (!commitHashRe.test(before) || noCommitRe.test(before) || !checkIsKnownCommit(before)) {
    console.log(`commit messages: no known old head (${before === '' ? 'none given' : 'new branch or history not fetched'}) — checking HEAD only`);
    return ['-1', 'HEAD'];
  }
  return [`${before}..HEAD`];
}

/** @description The refusals for the messages `git log <logArgs>` lists, one per commit that names an account's folder. */
function getLogRefusals(logArgs: readonly string[]): string[] {
  const log = runGit(['log', logFormat, ...logArgs]);
  return log.split(recordSeparator).flatMap((record) => {
    const [hash, message] = record.replace(/^\n/, '').split(fieldSeparator);
    if (message === undefined) return [];
    const findings = findAccountPaths(message);
    return findings.length === 0 ? [] : [formatAccountPathRefusal(findings, `The message of commit ${hash}`)];
  });
}

/** @description The refusals for every commit the push git describes on stdin would publish. */
function getPrePushRefusals(refLines: string): string[] {
  return refLines.split('\n').flatMap((refLine) => {
    const logArgs = getPrePushLogArgs(refLine, checkIsKnownCommit);
    return logArgs === null ? [] : getLogRefusals(logArgs);
  });
}

/** @description The refusals of one run of the check, or `null` for a call that is none of its forms. */
function getRefusals(mode: string | undefined, value: string | undefined): string[] | null {
  if (mode === '--pre-push') return getPrePushRefusals(fs.readFileSync(standardInputFd, 'utf8'));
  if (value === undefined) return null;
  if (mode === '--pushed-range') return getLogRefusals(getPushedLogArgs(value));
  if (mode !== '--message-file') return null;
  const findings = findAccountPaths(getCheckedMessageText(fs.readFileSync(value, 'utf8')));
  return findings.length === 0 ? [] : [formatAccountPathRefusal(findings, 'This commit message')];
}

function main(args: readonly string[]): number {
  const [mode, value] = args;
  let refusals: string[] | null;
  try {
    refusals = getRefusals(mode, value);
  } catch (e) {
    console.error(`commit messages: cannot be read: ${e instanceof Error ? e.message : e}`);
    return exitUsage;
  }
  if (refusals === null) {
    console.error(usage);
    return exitUsage;
  }
  if (refusals.length === 0) return 0;
  console.error(refusals.join('\n\n'));
  return exitRefused;
}

process.exitCode = main(process.argv.slice(2));
