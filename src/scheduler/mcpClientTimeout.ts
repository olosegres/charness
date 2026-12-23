/**
 * @description How long an agent's CLI waits for a call of a bot tool. The bot sets it in the MCP entry it injects
 * (`injection.ts`) and repeats it in a header, so the server knows how much time the call in its hands has
 * (`utils/sendTimeLimit.ts`): a CLI launched before keeps the entry, and the wait, of its launch.
 *
 * Measured against a loopback server (TGC-58), Claude Code 2.1.357 and OpenCode 1.18.30: without a timeout in the entry Claude Code
 * gives up after 60 s, and so does the MCP SDK inside OpenCode by its default; both obey the entry's `timeout`, Claude Code before its
 * own `MCP_TOOL_TIMEOUT`; and OpenCode ends any call at about 300 s whatever the entry says (299 s with a 900 s timeout).
 */

/** The wait the bot asks for: just under the ~300 s at which OpenCode ends a call by itself. */
export const botMcpCallTimeoutMs = 290_000;

/** The wait of a CLI whose entry names none: both CLIs' own default. */
export const defaultMcpCallTimeoutMs = 60_000;

/** The header that repeats the entry's timeout to the server, in milliseconds. */
export const mcpCallTimeoutHeader = 'x-charness-mcp-call-timeout-ms';

/** A whole number of milliseconds, of a sane length. */
const callTimeoutPattern = /^[1-9]\d{2,7}$/;

/** @description How long the client behind a request waits, from its {@link mcpCallTimeoutHeader}; one that does not say waits the default. */
export function readMcpCallTimeoutMs(headerValue: string | string[] | undefined): number {
  return typeof headerValue === 'string' && callTimeoutPattern.test(headerValue) ? Number(headerValue) : defaultMcpCallTimeoutMs;
}
