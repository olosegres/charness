import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { findAccountPaths, formatAccountPathRefusal, getCommittedMessageText } from './commitMessagePrivacy';

/**
 * Refuse a commit message that names a real account's folder (`commitMessagePrivacy.ts`).
 *
 *   --message-file <path>     the message being committed — the commit-msg hook (`.githooks/commit-msg`, `yarn setup-hooks`)
 *   --pushed-range <before>   every message of `<before>..HEAD` — the Tests workflow, `<before>` being the push's old head; an
 *                             all-zero or unknown one (a new branch, a force push past it) checks HEAD alone
 *
 * Exit 0: clean; 1: refused (where, never the name); 2: wrong usage or git failed.
 */

const usage = 'usage: commitMessageCheck --message-file <path> | --pushed-range <before-sha>';
const exitRefused = 1;
const exitUsage = 2;
/** The old head of a push that created the branch. */
const noCommitRe = /^0+$/;
/** A commit hash: anything else from the push event is not handed to git (it would read as an option). */
const commitHashRe = /^[0-9a-f]{4,64}$/;
/** The whole `git log` of a long push fits. */
const gitOutputMaxBytes = 64 * 1024 * 1024;
/** Separates a commit's short hash from its message, and one commit from the next, in `git log` output (asked for as `%x00`, `%x1e`). */
const fieldSeparator = '\x00';
const recordSeparator = '\x1e';
const logFormat = '--format=%h%x00%B%x1e';
const gitTimeoutMs = 60_000;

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

/** @description The refusals for the pushed commits' messages, one per commit that names an account's folder. */
function getPushedRangeRefusals(before: string): string[] {
  const log = runGit(['log', logFormat, ...getPushedLogArgs(before)]);
  return log.split(recordSeparator).flatMap((record) => {
    const [hash, message] = record.replace(/^\n/, '').split(fieldSeparator);
    if (message === undefined) return [];
    const findings = findAccountPaths(message);
    return findings.length === 0 ? [] : [formatAccountPathRefusal(findings, `The message of commit ${hash}`)];
  });
}

function main(args: readonly string[]): number {
  const [mode, value] = args;
  if (value === undefined || (mode !== '--message-file' && mode !== '--pushed-range')) {
    console.error(usage);
    return exitUsage;
  }
  let refusals: string[];
  try {
    if (mode === '--message-file') {
      const findings = findAccountPaths(getCommittedMessageText(fs.readFileSync(value, 'utf8')));
      refusals = findings.length === 0 ? [] : [formatAccountPathRefusal(findings, 'This commit message')];
    } else {
      refusals = getPushedRangeRefusals(value);
    }
  } catch (e) {
    console.error(`commit messages: cannot be read: ${e instanceof Error ? e.message : e}`);
    return exitUsage;
  }
  if (refusals.length === 0) return 0;
  console.error(refusals.join('\n\n'));
  return exitRefused;
}

process.exitCode = main(process.argv.slice(2));
