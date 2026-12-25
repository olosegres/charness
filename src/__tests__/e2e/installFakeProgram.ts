import * as fs from 'fs';

/**
 * @description Put a script at `programPath`, in the place of the one there: a finished file is moved over it. The bot under test may be
 * starting the old one at that very moment; written over in place, the write (or the bot's start) then fails with `ETXTBSY`.
 */
export function installFakeProgram(programPath: string, lines: readonly string[]): void {
  const nextPath = `${programPath}.next`;
  fs.writeFileSync(nextPath, `${lines.join('\n')}\n`, { mode: 0o755 });
  fs.renameSync(nextPath, programPath);
}
