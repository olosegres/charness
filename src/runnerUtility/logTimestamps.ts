/**
 * @description The time at the start of every line a long-running `charness-runner` command (`run`, `gui-agent`) writes to its service log (`logs/link.log`,
 * `logs/gui-agent.log`): `2026-12-06T00:27:10.123Z charness-runner: …`. Without it the link's side of a night could not be lined up with the Mac's own power log
 * (`pmset -g log`) — the investigation of the 2026-12-06 sleep had to guess at what the link did when. A terminal run keeps plain lines (its step display redraws in place).
 */

/** @description A writer that puts `<ISO time> ` before each line of what it is given, the text otherwise passed on as is (nothing held back: a line cut across two writes gets one stamp, at its start). */
export function createTimestampedWriter(write: (text: string) => void, now: () => Date = () => new Date()): (text: string) => void {
  let isAtLineStart = true;
  return (text) => {
    if (text === '') return;
    const stamp = `${now().toISOString()} `;
    const lines = text.split('\n');
    const stamped = lines.map((line, index) => {
      const startsLine = index === 0 ? isAtLineStart : true;
      // The empty piece after a final newline is no line yet: the next write starts it.
      return startsLine && !(index === lines.length - 1 && line === '') ? `${stamp}${line}` : line;
    });
    isAtLineStart = text.endsWith('\n');
    write(stamped.join('\n'));
  };
}
