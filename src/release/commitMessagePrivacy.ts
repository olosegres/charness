/**
 * The repo is public, and so is every commit message pushed to it: a message that quotes a command run on a real machine
 * (`TMPDIR=/<volume>/<account>/tmp/…`) publishes that machine's account name. This is the check the commit-msg hook
 * (`.githooks/commit-msg`) and the Tests workflow run on messages: an absolute path into an account's folder — `/home/<name>/`,
 * `/data/<name>/`, `/bulk/<name>/`, `/Users/<name>/` — is refused unless `<name>` is a placeholder or a generic account. The
 * account name itself is never repeated in what the check prints.
 */

/** The folders whose next part is an account's name: Linux and macOS homes, and the data volumes of a dev box. */
const accountRootFolders = ['home', 'data', 'bulk', 'Users'] as const;

/**
 * Account names that name nobody: the docs' placeholders (`/home/user/…`) and the generic accounts of CI and the Docker images
 * (`runner` on GitHub Actions, `node` in Node's images, `charness` and the pre-rename `telegramcode` in this project's image).
 * A placeholder in angle brackets (`/home/<user>/`) is no name at all and never matches.
 */
export const allowedAccountNames: ReadonlySet<string> = new Set(['user', 'username', 'runner', 'node', 'charness', 'telegramcode']);

/**
 * An absolute path into an account's folder: the root folder, then a name like an account's (letters, digits, `_`, `.`, `-`; a dot
 * that ends a sentence is not part of it). Absolute means it starts the word — not preceded by a path character, so `src/data/x/` is
 * no account path.
 */
const accountPathRe = new RegExp(
  String.raw`(?<![\w.~/-])/(${accountRootFolders.join('|')})/([A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)`,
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

/** Git's comment lines in a message being written (`# Please enter the commit message…`): dropped before the commit is made. */
const commentLineRe = /^#/;
/** Git's scissors line (`commit --verbose`): everything below it is the diff, dropped too. */
const scissorsLine = '# ------------------------ >8 ------------------------';

/** @description A message as git will store it: without the comment lines and whatever follows the scissors line. */
export function getCommittedMessageText(messageFileText: string): string {
  const scissorsIndex = messageFileText.indexOf(scissorsLine);
  const beforeScissors = scissorsIndex === -1 ? messageFileText : messageFileText.slice(0, scissorsIndex);
  return beforeScissors.split('\n').filter((line) => !commentLineRe.test(line)).join('\n');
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
