import { execFileSync } from 'child_process';
import * as path from 'path';

/**
 * @description Locate the Claude CLI binary.
 *
 * Resolution order:
 *   1. `process.env.CLAUDE_BIN` (returned even if the file does not exist —
 *      preserves long-standing behaviour where setting `CLAUDE_BIN` was
 *      authoritative; downstream code surfaces the missing-file error itself).
 *   2. `which claude` (1.5 s timeout).
 *   3. `$HOME/.npm-global/bin/claude` fallback (also returned without
 *      existence check, by historical contract).
 *
 * Always returns a string — never `null`. This matches the prior in-adapter
 * helper at `claudeCliAdapter.ts:57-69`, which the `claude-cli` runtime path
 * depends on for module-load-time `const claudePath = resolveClaudeBinary()`.
 */
export function resolveClaudeBinary(): string {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  try {
    const which = execFileSync('which', ['claude'], {
      encoding: 'utf8',
      timeout: 1500,
      // Silence the "which: no claude in ..." noise on stderr when PATH is
      // empty or claude isn't installed. We only care about stdout; the
      // catch block handles the non-zero exit.
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (which) return which;
  } catch {
    // PATH lookup failed; fall through.
  }
  return path.join(process.env.HOME || '/tmp', '.npm-global', 'bin', 'claude');
}

let processClaudeBinary: string | null = null;

/**
 * @description The Claude CLI binary this bot process launches, resolved by {@link resolveClaudeBinary} on the first call
 * and kept: the launches, the version read before them and `/version` / `/doctor` key the shared version read on this one
 * string, and a command handler never pays the synchronous `which` again.
 */
export function getClaudeBinary(): string {
  processClaudeBinary ??= resolveClaudeBinary();
  return processClaudeBinary;
}

/**
 * @description Locate the OpenCode CLI binary. Mirrors {@link resolveClaudeBinary}:
 * `OPENCODE_BIN` env wins (returned even if the file is absent — authoritative
 * override), else `which opencode`, else the `.npm-global/bin/opencode` fallback.
 * Used by the bot-driven out-of-band `/connect` OAuth flow (`opencode auth login`
 * in a pty), so it must always return a string.
 */
export function resolveOpenCodeBinary(): string {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  try {
    const which = execFileSync('which', ['opencode'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (which) return which;
  } catch {
    // PATH lookup failed; fall through.
  }
  return path.join(process.env.HOME || '/tmp', '.npm-global', 'bin', 'opencode');
}
