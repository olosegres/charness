/**
 * @description Tests for the terminal adapter's pure streaming helpers: the
 * "one rolling message per command" emit plan and the `tmux new-session` argv
 * builder. These pin the contract the adapter's poll loop and start path depend
 * on without booting tmux. What of a screen is new to the topic (`getNewTerminalContent`) is checked here on screens as tmux gives them;
 * the real shell on a real tmux: `terminalAdapterOutput.test.ts`.
 */

import { describe, it, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  getTerminalEmitPlan,
  getLinesAboveInput,
  getNewTerminalContent,
  buildTerminalEmitText,
  buildTerminalNewSessionArgs,
  terminalPaneCols,
  terminalPaneRows,
} from '../utils/terminalEmitPlan';
import { appendPendingOutput } from '../connectors/telegram/outputFlushPlan';

test('getTerminalEmitPlan: a fresh output is a new message, not a continuation', () => {
  assert.deepEqual(getTerminalEmitPlan(true), { isContinuation: false });
});

test('getTerminalEmitPlan: a non-fresh output continues the rolling message', () => {
  assert.deepEqual(getTerminalEmitPlan(false), { isContinuation: true });
});

test('getTerminalEmitPlan: fresh→continuation across a command, re-armed by the next command', () => {
  // Model the adapter's `nextOutputFresh` flag exactly: a submitted command
  // arms fresh; the first chunk clears it; later chunks of the SAME command
  // continue; the NEXT command (sendInput) re-arms fresh.
  let nextOutputFresh = true; // sendInput armed it for command #1

  // command #1, first output chunk → new message
  let plan = getTerminalEmitPlan(nextOutputFresh);
  nextOutputFresh = false;
  assert.equal(plan.isContinuation, false);

  // command #1, second output chunk → continuation
  plan = getTerminalEmitPlan(nextOutputFresh);
  nextOutputFresh = false;
  assert.equal(plan.isContinuation, true);

  // sendInput for command #2 re-arms fresh
  nextOutputFresh = true;

  // command #2, first output chunk → new message again
  plan = getTerminalEmitPlan(nextOutputFresh);
  nextOutputFresh = false;
  assert.equal(plan.isContinuation, false);
});

test('buildTerminalEmitText: a continuation delta is prefixed with a single newline', () => {
  assert.equal(buildTerminalEmitText('stream line 2', true), '\nstream line 2');
});

test('buildTerminalEmitText: a fresh delta is emitted unchanged (no leading newline)', () => {
  assert.equal(buildTerminalEmitText('stream line 1', false), 'stream line 1');
});

test('buildTerminalEmitText: a fresh multi-line chunk keeps its interior newlines, no leading one', () => {
  const chunk = 'line a\nline b\nline c';
  const emitted = buildTerminalEmitText(chunk, false);
  assert.equal(emitted, chunk);
  assert.ok(!emitted.startsWith('\n'));
});

test('terminal continuation deltas join with EXACTLY one newline through the bare-concat path', () => {
  // End-to-end of the actual downstream join used by BOTH transports
  // (group `queueOutput` and DM `feedDraft` both funnel into
  // `appendPendingOutput`): a continuation emit concats bare onto the pending
  // buffer, so the leading `\n` carried in the emit text IS the separator.
  const first = buildTerminalEmitText('stream line 1', false); // fresh
  const second = buildTerminalEmitText('stream line 2', true); // continuation
  const third = buildTerminalEmitText('stream line 3', true); // continuation

  let pending = appendPendingOutput(null, first, false);
  pending = appendPendingOutput(pending, second, true);
  pending = appendPendingOutput(pending, third, true);

  assert.equal(pending, 'stream line 1\nstream line 2\nstream line 3');
  // No doubled newlines anywhere — exactly one between consecutive lines.
  assert.ok(!pending.includes('\n\n'));
});

test('a fresh terminal delta never starts the message with a newline (no leading blank line)', () => {
  // A fresh delta opens a new message; the buffer is empty, so
  // `appendPendingOutput(null, …)` returns it verbatim — must not be blank-led.
  const fresh = buildTerminalEmitText('first command output', false);
  const pending = appendPendingOutput(null, fresh, false);
  assert.equal(pending, 'first command output');
  assert.ok(!pending.startsWith('\n'));
});

test('a single-poll multi-line terminal chunk keeps interior newlines, no doubling', () => {
  // The whole output of a fast command lands in ONE poll → emitted FRESH with
  // its interior newlines intact; the join must not add or duplicate any.
  const chunk = '/home/me/projects/app\ntotal 8\ndrwxr-xr-x  2 me  staff   64';
  const emitted = buildTerminalEmitText(chunk, false);
  const pending = appendPendingOutput(null, emitted, false);
  assert.equal(pending, chunk);
  assert.ok(!pending.includes('\n\n'));
});

test('buildTerminalNewSessionArgs: includes the shell command, -c workDir and size flags', () => {
  const args = buildTerminalNewSessionArgs({
    sessionName: 'term--100-7',
    workDir: '/home/me/projects/app',
    shellCommand: `'/bin/zsh'`,
    cols: terminalPaneCols,
    rows: terminalPaneRows,
  });
  assert.deepEqual(args, [
    'new-session',
    '-d',
    '-s', 'term--100-7',
    '-x', terminalPaneCols.toString(),
    '-y', terminalPaneRows.toString(),
    '-c', '/home/me/projects/app',
    `'/bin/zsh'`,
  ]);
  // The shell command is the LAST argv element (tmux execs it via $SHELL -c).
  assert.equal(args[args.length - 1], `'/bin/zsh'`);
  // No --session-id / permission / MCP flags leak into a terminal's argv.
  assert.ok(!args.includes('--session-id'));
  assert.ok(!args.some(a => a.includes('--dangerously-skip-permissions')));
  assert.ok(!args.some(a => a.includes('--mcp-config')));
});

describe('getNewTerminalContent: what of the screen the topic is shown', () => {
  /** A topic whose terminal shows `screen`: `type` — an input goes to the shell; `show` — the next screen read, and what of it is sent. */
  function openTerminal(screen: string[]): { type: () => void; show: (next: string[]) => string[] } {
    let content = screen.join('\n');
    let linesAboveInput: string[] = [];
    return {
      type: () => { linesAboveInput = getLinesAboveInput(content); },
      show: (next) => {
        const text = getNewTerminalContent(content, next.join('\n'), linesAboveInput);
        content = next.join('\n');
        return text === '' ? [] : text.split('\n');
      },
    };
  }

  const createLines = (count: number, name = 'line'): string[] => Array.from({ length: count }, (_line, index) => `${name} ${index}`);
  /** Rows of a program that fills the whole screen. */
  const programRows = createLines(terminalPaneRows, 'row');

  it('the same command typed again: its output is shown again, also when it is read in pieces (TGC-160)', () => {
    const before = ['$ ls', 'a', 'b'];
    const terminal = openTerminal([...before, '$']);
    terminal.type();
    assert.deepEqual(terminal.show([...before, '$ ls', 'a', 'b', '$']), ['$ ls', 'a', 'b']);
    terminal.type();
    const beforeThird = [...before, ...before];
    assert.deepEqual(terminal.show([...beforeThird, '$ ls']), ['$ ls']);
    assert.deepEqual(terminal.show([...beforeThird, '$ ls', 'a']), ['a']);
    assert.deepEqual(terminal.show([...beforeThird, '$ ls', 'a', 'b', '$']), ['b', '$']);
  });

  it('another command prints lines an earlier one did: none of them is missing', () => {
    const terminal = openTerminal(['$ seq 2', '1', '2', '$']);
    terminal.type();
    assert.deepEqual(terminal.show(['$ seq 2', '1', '2', '$ seq 4', '1', '2', '3', '4', '$']), ['$ seq 4', '1', '2', '3', '4']);
  });

  it('the scrollback is full and its oldest lines are gone: the same command is shown again all the same', () => {
    const before = [...createLines(2000), '$ ls', 'a'];
    const terminal = openTerminal([...before, '$']);
    terminal.type();
    assert.deepEqual(terminal.show([...before.slice(200), '$ ls', 'a', '$']), ['$ ls', 'a']);
  });

  it('the prompt above the typed line is written anew on Enter: the same command is shown again all the same, also over a full scrollback (TGC-160)', () => {
    const prompt = ['~/app main 12:01', 'node 22', '>'];
    const output = ['> cat list', 'a', 'b'];
    for (const [lostCount, before] of [[0, output], [200, [...createLines(2000), ...output]]] as const) {
      const terminal = openTerminal([...before, ...prompt]);
      terminal.type();
      // Once entered, the command keeps its last prompt line only.
      const shown = terminal.show([...before.slice(lostCount), ...output, ...prompt]);
      assert.deepEqual(shown, [...output, ...prompt.slice(0, -1)], `${lostCount} lines lost`);
    }
  });

  it('a program that fills the screen opens over a full scrollback with little above the input: its rows are shown once, the scrollback is not', () => {
    const scrolledOut = createLines(2000);
    const terminal = openTerminal([...scrolledOut, '$ ls', 'a', '$']);
    terminal.type();
    assert.deepEqual(terminal.show([...scrolledOut, ...programRows]), programRows);
    assert.deepEqual(terminal.show([...scrolledOut, 'clock', ...programRows.slice(1)]), ['clock']);
    terminal.type();
    assert.ok(terminal.show([...scrolledOut, '$ ls', 'a', '$ top', '$']).length <= terminalPaneRows, 'at most the screen that stands there again');
  });

  it('a running program draws its screen again below the last one: only what changed is shown', () => {
    const before = ['$ ls', 'same'];
    const terminal = openTerminal([...before, '$']);
    terminal.type();
    const firstDrawn = [...before, '$ watch', 'same', 'tick 1'];
    assert.deepEqual(terminal.show(firstDrawn), ['$ watch', 'same', 'tick 1']);
    assert.deepEqual(terminal.show([...firstDrawn, 'same', 'tick 2']), ['tick 2']);
  });

  it('a program that fills the screen opens, is typed into and closes: the lines scrolled out before are not shown again', () => {
    const screen = ['$ ls', 'a', ...createLines(60, 'other'), '$ ls', 'a'];
    const scrolledOut = screen.slice(0, screen.length + 1 - terminalPaneRows);
    const terminal = openTerminal([...screen, '$']);
    terminal.type();
    assert.deepEqual(terminal.show([...scrolledOut, ...programRows]), programRows);
    terminal.type();
    assert.deepEqual(terminal.show([...scrolledOut, ...programRows.slice(1), 'one more row']), ['one more row']);
    terminal.type();
    assert.ok(terminal.show([...screen, '$ less a', '$']).length <= terminalPaneRows, 'at most the screen that stands there again');
  });

  it('the screen is cleared: nothing is shown, and what comes on it is', () => {
    const terminal = openTerminal(['$ ls', 'a', '$']);
    terminal.type();
    assert.deepEqual(terminal.show(['$']), []);
    terminal.type();
    assert.deepEqual(terminal.show(['$ ls', 'a', '$']), ['$ ls', 'a']);
  });

  it('a command clears the screen and draws it anew: the lines shown before are not shown again', () => {
    const terminal = openTerminal(['tick 1', ...createLines(6), '$']);
    terminal.type();
    assert.deepEqual(terminal.show(['tick 2', ...createLines(6), '$']), ['tick 2']);
  });
});
