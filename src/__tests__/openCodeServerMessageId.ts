/**
 * @description An OpenCode message id as the SERVER would make it at `ms` — built here, never through the bot's generator
 * (`utils/openCodeMessageId.ts`), so the generator's memory of the id it made last never sees it. A test of the generator's
 * not-before bound needs exactly that: a server id the bot's own ids would already sort after makes the bound untestable.
 */
export function createServerOpenCodeMessageId(ms: number): string {
  const timePart = (BigInt(ms) * 4096n + 1n) % (1n << 48n);
  return `msg_${timePart.toString(16).padStart(12, '0')}ServerMadeId01`;
}
