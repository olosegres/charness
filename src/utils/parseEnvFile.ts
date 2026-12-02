/**
 * @description A `KEY=VALUE` env file read without a package: the runner machine's program reads its operator's `env` file with it,
 * and the bot's config-folder guard the `DATA_DIR` of its env file (`configDirFile.ts`) — code that runs on the runner machine too,
 * whose program carries only the packages its lock holds.
 */

const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** @description `KEY=VALUE` lines; blank lines and `#` comments are skipped, `export ` is allowed, one pair of quotes around a value is removed. A line that is not a pair is returned in `rejected` (its number, never its text — a value may be a secret). */
export function parseEnvFile(text: string): { values: Record<string, string>; rejected: number[] } {
  const values: Record<string, string> = {};
  const rejected: number[] = [];
  text.split('\n').forEach((rawLine, index) => {
    const line = rawLine.trim().replace(/^export\s+/, '');
    if (line === '' || line.startsWith('#')) return;
    const separator = line.indexOf('=');
    const name = separator === -1 ? '' : line.slice(0, separator).trim();
    if (!envNamePattern.test(name)) {
      rejected.push(index + 1);
      return;
    }
    let value = line.slice(separator + 1).trim();
    if (value.length >= 2 && (value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0])) value = value.slice(1, -1);
    values[name] = value;
  });
  return { values, rejected };
}
