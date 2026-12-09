/**
 * @description The entry of the fake `claude` the process-level tests launch through `CLAUDE_BIN` (the agent itself, its modes
 * and its contract: `fakeClaudeSession.ts`). A call that is not a session launch — `--version`, `auth status`, `auth login` — is
 * answered from the light `fakeClaudeLaunch.ts`; only a session launch loads the agent with its MCP client. A bot asks the
 * version and the sign-in status at boot and before a launch, and on a 4-CPU runner booting many instances at once the full
 * module load per call made those calls time out: the sessions then started without the bot's skills.
 */

import { checkIsFakeClaudeSessionLaunch, runFakeClaudeCliCall } from './fakeClaudeLaunch';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!checkIsFakeClaudeSessionLaunch(argv)) {
    await runFakeClaudeCliCall(argv);
    return;
  }
  const { runFakeClaudeSession } = await import('./fakeClaudeSession');
  await runFakeClaudeSession(argv);
}

void main();
