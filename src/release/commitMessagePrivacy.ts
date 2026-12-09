/**
 * The repo is public, and so is every commit message pushed to it: a message that quotes a command run on a real machine
 * (`TMPDIR=/<volume>/<account>/tmp/…`) publishes that machine's account name. This is the check the commit-msg hook
 * (`.githooks/commit-msg`), the pre-push hook and the Tests workflow run on messages: an absolute path into an account's folder —
 * `/home/<name>/`, `/data/<name>/`, `/bulk/<name>/`, `/Users/<name>/`, WSL's `/mnt/<drive>/Users/<name>/`, also inside a `file://`
 * link — is refused unless `<name>` is a placeholder or a generic account. The account name itself is never repeated in what the
 * check prints.
 */

/**
 * The folders whose next part is an account's name: Linux and macOS homes, the data volumes of a dev box, and the Windows home as
 * WSL mounts it (any drive; Windows names are case-blind, so `users` too).
 */
const accountRootFolderSources = ['home', 'data', 'bulk', 'Users', String.raw`mnt/[A-Za-z]/[Uu]sers`] as const;

/**
 * Account names that name nobody: the docs' placeholders (`/home/user/…`), the generic accounts of CI and the Docker images
 * (`runner` on GitHub Actions, `node` in Node's images, `charness` and the pre-rename `telegramcode` in this project's image), and
 * the folders no person owns (macOS's `/Users/Shared`, Homebrew's `/home/linuxbrew`).
 * A placeholder in angle brackets (`/home/<user>/`) is no name at all and never matches.
 */
export const allowedAccountNames: ReadonlySet<string> = new Set(['user', 'username', 'runner', 'node', 'charness', 'telegramcode', 'Shared', 'linuxbrew']);

/**
 * An absolute path into an account's folder: the root folder, then a name like an account's (letters, digits, `_`, `.`, `-`; a dot
 * that ends a sentence is not part of it). Absolute means no folder name ends right before it — so `src/data/x/` and `~/home/x` are no
 * account paths, while `file:///home/x` (slashes before it) and a path after a space, quote, bracket or `=` are.
 */
const accountPathRe = new RegExp(
  String.raw`(?<![\w.~-])/(${accountRootFolderSources.join('|')})/([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)`,
  'g',
);

/** @name AccountPathFinding @description One account path in a message: where it is (the root folder) and on which line, never the name. */
export interface AccountPathFinding {
  rootFolder: string;
  lineNumber: number;
}

/** @description The account paths a text names, by root folder and line; generic names and placeholders are not findings. */
export function findAccountPaths(text: string): AccountPathFinding[] {
  const findings: AccountPathFinding[] = [];
  text.split('\n').forEach((line, lineIndex) => {
    for (const match of line.matchAll(accountPathRe)) {
      const [, rootFolder, accountName] = match;
      if (!allowedAccountNames.has(accountName)) findings.push({ rootFolder, lineNumber: lineIndex + 1 });
    }
  });
  return findings;
}

/** Git's scissors line (`commit --verbose`, any comment character): everything below it is the diff, never part of the message. */
const scissorsLineRe = /^\S+ -{24} >8 -{24}$/m;

/**
 * @description The part of a message file the hook checks: all of it above the scissors line. Comment lines are checked too: git
 * drops them only when the message was edited in an editor — a `-m` or `-F` message keeps a `#` line (`--cleanup`'s default is
 * `whitespace` then), and so does a repo whose comment character is another. The lines git writes itself name repo paths only.
 */
export function getCheckedMessageText(messageFileText: string): string {
  const scissors = scissorsLineRe.exec(messageFileText);
  return scissors === null ? messageFileText : messageFileText.slice(0, scissors.index);
}

/**
 * @description What the check prints for a message with findings: where (`line 3: /bulk/<account>/…`) and how to write it instead —
 * the account name itself is not repeated, the log may be public.
 */
export function formatAccountPathRefusal(findings: readonly AccountPathFinding[], subject: string): string {
  const places = findings.map((finding) => `  line ${finding.lineNumber}: /${finding.rootFolder}/<account>/…`);
  return [
    `${subject} names a real account's folder — the repo is public:`,
    ...places,
    'Write a placeholder instead (`/home/user/…`, `/<volume>/<user>/…`, `$TMPDIR`), or leave the path out.',
  ].join('\n');
}

/** The old head of a push that created a branch, or the new head of one that deletes it: no commit. */
export const noCommitRe = /^0+$/;
/** A commit hash: anything else (from a push event, a hook's stdin) is not handed to git — it could read as an option. */
export const commitHashRe = /^[0-9a-f]{4,64}$/;

/**
 * @description The `git log` arguments for one of git's pre-push lines (`<local ref> <local sha> <remote ref> <remote sha>`), or
 * `null` for a line that pushes no commit (a deletion) or is not one git writes.
 */
export function getPrePushLogArgs(refLine: string, isKnownCommit: (sha: string) => boolean): string[] | null {
  const [, localSha, , remoteSha] = refLine.trim().split(/\s+/);
  if (localSha === undefined || remoteSha === undefined || !commitHashRe.test(localSha) || !commitHashRe.test(remoteSha)) return null;
  if (noCommitRe.test(localSha)) return null;
  // A new branch, or a remote head this clone never fetched: the commits no remote-tracking branch has yet.
  if (noCommitRe.test(remoteSha) || !isKnownCommit(remoteSha)) return [localSha, '--not', '--remotes'];
  return [`${remoteSha}..${localSha}`];
}
