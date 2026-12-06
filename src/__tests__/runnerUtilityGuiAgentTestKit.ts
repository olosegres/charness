/**
 * @description What the login session's agent tests share. Not a test itself.
 */

/** The agent's error lines (`GuiAgentDeps.reportError`), as the `gui-agent` command writes them: here on the test's stderr. */
export const reportToStderr = (line: string): void => { process.stderr.write(`charness-runner: ${line}\n`); };
