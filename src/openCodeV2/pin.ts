/**
 * @description The ONE OpenCode 2 release Charness runs and is tested against. Every caller checks a server or a binary against
 * {@link pinnedOpenCodeV2Version}. Imports nothing: the version selector (`selectOpenCodeVersion.ts`) reads it in every process.
 */

/** The pinned release (exact). */
export const pinnedOpenCodeV2Version = '2.5.1';

/** @description The version in what `opencode --version` prints (`opencode v2.5.1` → `2.5.1`), `''` when none. */
export function parseOpenCodeVersionOutput(output: string): string {
  return /v?(\d+\.\d+\.\d+[^\s]*)/.exec(output)?.[1] ?? '';
}
