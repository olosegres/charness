import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { claudeAuthStatusProbeTimeoutMs, getProcessFailureReason, parseClaudeAuthStatus, readProcessErrorStdout, type ClaudeAuthStatus } from './claudeProfiles';

const execFileAsync = promisify(execFile);

/**
 * @description Runs `claude auth status --json` as `command` says. `status` is `null` when the CLI gave no answer, with the reason for a
 * log line.
 */
export async function runClaudeAuthStatus(
  claudePath: string,
  { args, environment }: { args: string[]; environment: NodeJS.ProcessEnv },
): Promise<{ status: ClaudeAuthStatus; failureReason: null } | { status: null; failureReason: string }> {
  const getAnswer = (status: ClaudeAuthStatus | null, failureReason: string) => (status === null ? { status, failureReason } : { status, failureReason: null });
  try {
    const { stdout } = await execFileAsync(claudePath, args, { timeout: claudeAuthStatusProbeTimeoutMs, env: environment });
    return getAnswer(parseClaudeAuthStatus(stdout), 'an answer of an unknown shape');
  } catch (error) {
    // A signed-out folder makes the CLI exit non-zero with its JSON on stdout: that is the answer.
    return getAnswer(parseClaudeAuthStatus(readProcessErrorStdout(error)), getProcessFailureReason(error, claudeAuthStatusProbeTimeoutMs));
  }
}
