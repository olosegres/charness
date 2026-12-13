/**
 * @description The Claude `PostToolUse` hook (matcher: the bot's `send_messages_to_user`) that ends the turn right at a send marked as the
 * turn's last (TGC-69): `utils/claudeCompactHook.ts` writes `node <this file> <send tool name>` into the launch settings. It reads the hook
 * input on stdin and prints `{"continue": false}` only when `scheduler/sentReplyRule.ts` `checkShouldEndTurnAfterSend` says so — the
 * agent set `end_turn: true` and the tool's result confirms every item was delivered. Claude Code then ends the turn without another
 * model request (measured on 2.1.346: `stop_reason: tool_use`, an ordinary successful `result`), so the agent writes no repeat of what
 * it sent. Anything else — another tool, no mark, a partial delivery, input it cannot read — prints nothing and the turn goes on.
 *
 * Runs inside the agent's process and must never disturb it: it imports only a pure module and always exits 0.
 */

import { checkShouldEndTurnAfterSend, sendEndTurnHookOutput } from '../scheduler/sentReplyRule';

/** @description What the hook prints for `inputText` (the raw stdin) and the send tool's name: the stop, or nothing. */
export function getSendEndTurnHookOutput(inputText: string, sendToolName: string): string {
  let hookInput: unknown;
  try {
    hookInput = JSON.parse(inputText);
  } catch {
    return '';
  }
  return checkShouldEndTurnAfterSend(hookInput, sendToolName) ? `${sendEndTurnHookOutput}\n` : '';
}

function main(): void {
  const sendToolName = process.argv[2] ?? '';
  let inputText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    inputText += chunk;
  });
  process.stdin.on('end', () => {
    const output = getSendEndTurnHookOutput(inputText, sendToolName);
    if (output !== '') process.stdout.write(output);
  });
}

if (require.main === module) main();
