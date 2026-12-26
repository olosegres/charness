/**
 * @description Pure decision helpers for the terminal adapter's streaming model.
 * Kept out of `adapters/terminalAdapter.ts` so the "one rolling message per
 * command" rule and the `tmux new-session` argv are unit-testable without
 * booting tmux.
 */

import { getNewPaneContent } from './paneDiff';

/**
 * @description Default terminal pane width in columns. Wide enough that normal
 * command output (builds, logs, `ls -la`, `git status`) doesn't wrap awkwardly,
 * matching the Claude adapter's pane sizing intent.
 */
export const terminalPaneCols = 200;

/** @description Default terminal pane height in rows. */
export const terminalPaneRows = 50;

/**
 * @description Tmux session-name prefix that namespaces terminal shells on the
 * tmux server, distinct from Claude's `claude-` prefix. Parsed back to a
 * `SessionKey` via `utils/tmuxSessionName` with this prefix.
 */
export const terminalTmuxPrefix = 'term';

/** @description Shell to spawn for a terminal session — the operator's `$SHELL`, else bash. */
export const defaultShell = process.env.SHELL || '/bin/bash';

/**
 * @description Decide how a non-empty cleaned diff chunk should be emitted for a
 * terminal session, given whether the next output is "fresh" (a new command's
 * first output) or a continuation of the in-flight one.
 *
 * Mirrors OpenCode's streaming-reply contract: the FIRST chunk after a command
 * is a new message; every later chunk of the SAME command's output appends
 * (`isContinuation`). The `nextOutputFresh` flag is re-armed by `sendInput`
 * (every submitted command), so each command gets exactly one rolling message
 * that grows as its output streams.
 */
export function getTerminalEmitPlan(nextOutputFresh: boolean): { isContinuation: boolean } {
  return { isContinuation: !nextOutputFresh };
}

/** @description The lines above the one an input is typed on, which is the last of `content`. */
export function getLinesAboveInput(content: string): string[] {
  return content.split('\n').slice(0, -1);
}

/** A prompt may write itself anew once the command is entered or its data has come: at most so many of its lines stand above the input line. */
const maxPromptLinesAbove = 3;

/**
 * What of `content` stands below `linesAbove`, from the first line of the prompt that was written anew. Null when they are not on top
 * of it any more: the screen was cleared or drawn anew.
 */
function getContentBelow(content: string, linesAbove: readonly string[]): string | null {
  const lines = content.split('\n');
  // A full scrollback loses its oldest lines; while the first one is there, it lost none. One line besides the prompt must be left.
  const maxLostCount = lines[0] === linesAbove[0] ? 0 : Math.max(0, linesAbove.length - 1 - maxPromptLinesAbove);
  for (let lostCount = 0; lostCount <= maxLostCount; lostCount += 1) {
    const linesLeft = linesAbove.slice(lostCount);
    const changedIndex = linesLeft.findIndex((line, index) => line !== lines[index]);
    const standingCount = changedIndex === -1 ? linesLeft.length : changedIndex;
    if (standingCount >= linesLeft.length - maxPromptLinesAbove) return lines.slice(standingCount).join('\n');
  }
  return null;
}

/**
 * @description What of a terminal's screen the topic has not been shown yet. {@link getNewPaneContent} leaves out every line the
 * screen before had anywhere, so that a program that draws its screen again does not flood the topic; compared with the whole
 * screen, a command's output was lost where an earlier command had printed the same lines. So while the lines above the last input
 * stand where they stood (the last few may be a prompt written anew), only what is below them is compared.
 */
export function getNewTerminalContent(oldContent: string, newContent: string, linesAboveInput: readonly string[]): string {
  const newBelow = getContentBelow(newContent, linesAboveInput);
  if (newBelow === null) return getNewPaneContent(oldContent, newContent).text;
  return getNewPaneContent(getContentBelow(oldContent, linesAboveInput) ?? oldContent, newBelow).text;
}

/**
 * @description Build the text actually emitted for one terminal poll-delta so the
 * downstream bare-concat continuation join (`appendPendingOutput`: `pending +
 * output`) keeps the inter-poll line break.
 *
 * Unlike OpenCode's token tails (cut mid-word, so they MUST concat bare), each
 * terminal poll-delta is a complete line/block of shell output, so consecutive
 * deltas of one command have to be SEPARATED by a `\n`. We carry that `\n` inside
 * the emitted text (rather than a `meta` flag) so it works identically for the
 * group `queueOutput` and the DM `feedDraft` paths without touching either.
 *
 * - CONTINUATION (`isContinuation` true) → prefix one `\n`, so the bare concat
 *   yields `pending\n delta`.
 * - FRESH (`isContinuation` false) → return the chunk unchanged: a fresh delta
 *   opens a new message and a message must never start blank.
 *
 * No doubling: the chunk is already trailing-`\n`-trimmed upstream
 * (`getNewPaneContent` trims, the adapter `.trim()`s again), so a single-poll
 * multi-line chunk keeps its OWN interior newlines and gains no extra blank.
 */
export function buildTerminalEmitText(chunk: string, isContinuation: boolean): string {
  return isContinuation ? `\n${chunk}` : chunk;
}

/**
 * @description Build the `tmux new-session` argv for a terminal shell. Pure so
 * the shell-command + `-c <workDir>` + size flags are unit-testable. tmux execs
 * the trailing `shellCommand` via `$SHELL -c`; the caller passes an already
 * shell-safe command string (the bare shell path needs no quoting, but routing
 * it through the same builder keeps one assembly point).
 *
 * No `--session-id`, no permission flags, no MCP — a terminal is just a shell.
 */
export function buildTerminalNewSessionArgs(input: {
  sessionName: string;
  workDir: string;
  shellCommand: string;
  cols: number;
  rows: number;
}): string[] {
  return [
    'new-session',
    '-d',
    '-s', input.sessionName,
    '-x', input.cols.toString(),
    '-y', input.rows.toString(),
    '-c', input.workDir,
    input.shellCommand,
  ];
}
