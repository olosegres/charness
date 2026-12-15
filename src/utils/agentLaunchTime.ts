/**
 * @description The time the bot launched a Claude process, handed to it in its environment (`jsonStreamHost.ts` `buildWrapperScript`).
 * The skills restore's hook inherits the CLI's environment (measured on 2.1.347) and reads it to tell which skill loads THIS process
 * made — the ones Claude Code re-attaches by itself. Bot-to-hook plumbing, never a setting: nobody sets it by hand. A module of its own
 * that imports nothing, so the test setup can name it before it redirects the environment, and the hook stays free of anything that
 * reads one.
 */

/** The variable: the launch time, in ms since the epoch. */
export const agentLaunchedAtVariableName = 'CHARNESS_AGENT_LAUNCHED_AT_MS';

/** @description The launch time {@link agentLaunchedAtVariableName} holds, `null` when it is unset or no time. */
export function readAgentLaunchedAtMs(environment: Readonly<Record<string, string | undefined>>): number | null {
  const value = environment[agentLaunchedAtVariableName];
  if (value === undefined || !/^\d+$/.test(value)) return null;
  return Number(value);
}
